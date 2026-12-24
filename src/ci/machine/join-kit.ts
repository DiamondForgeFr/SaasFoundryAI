import type { CiArch } from '../../types'
import { CI_ARCHES, isGithubRunnerLabel, isMachineLabel, isReservedResourceId } from '../resources'
import { RUNNER_RELEASE, RUNNER_RELEASE_ASSETS, isRunnerRelease, type RunnerRelease } from './runner-release'

/**
 * The kit of `sf ci machine join <label> --as runner` (#1420, FR-CIP-006): a POSIX shell script that registers a lent Linux machine as a self-hosted runner of the
 * repository, under its label. **The CLI renders it and runs nothing**: the developer reads it and runs it on the machine, as an ordinary user.
 *
 * **Linux only (#1423).** A Mac or a Windows machine joins only through an executor: nothing holds a runner there to the cores and the memory its owner commits
 * (no cgroups, and no limit that launchd or a job object enforces), and a machine whose caps cannot be held is not lent as a runner. `join.ts` refuses it before
 * a kit is rendered, and `renderRunnerKit` refuses it too.
 *
 * **What it is made of.** Four validated values (the label, the repository, the runner version with its checksums, and the system the label names) are quoted
 * into a block of assignments at the top; everything below is a constant of this file, the same for every machine, so that what a reviewer read once is what
 * runs everywhere. A value that does not hold is refused with an error that names the kind of value and never the value: it is never escaped into a script
 * ("quote it well" is how an injection starts), and the quoting below refuses what it could not quote.
 *
 * **The registration token.** It is the one secret of the kit, and the kit never holds it as a value: the script reads it from the environment variable
 * `SF_RUNNER_TOKEN` of the machine, checks only its shape (it never says what it found), and hands it to the runner's own `config.sh` through the environment
 * of that one command (`ACTIONS_RUNNER_INPUT_TOKEN`), never as an argument, so it is on no command line that `ps` shows. Nothing prints it, and the script
 * turns tracing off first, so that a run under `sh -x` does not print its expansion. The variable is exported to every program started from the shell it was
 * set in, so the script copies it into a variable of its own and unsets the variable on the next line, before it starts any program (`id`, `curl`, `tar`...):
 * only `config.sh` is started with the token, and through the one variable that the runner reads it from.
 *
 * **The options of the runner in the environment.** The runner reads its options from `ACTIONS_RUNNER_INPUT_<NAME>` variables, whatever the case of the name
 * (`src/Runner.Listener/CommandSettings.cs`: a `StartsWith("ACTIONS_RUNNER_INPUT_", OrdinalIgnoreCase)` over the environment), so one left there (`REPLACE`, `URL`,
 * `LABELS`...) changes what the kit registers without a word of it in the script the developer read. The kit stops when one is set, names the variable and never
 * says what it holds.
 *
 * **The shells it runs under.** A POSIX shell: `/bin/sh` on Linux (dash on Debian and Ubuntu, bash elsewhere), and ksh93 where a host has it. Every function of the
 * script is named `kit_*`, because ksh93 predefines aliases (`stop` is `kill -STOP`, and there are `type`, `r`, `history`...) and an alias is expanded before a
 * function of the same name is looked up: a function named `stop` would never run there, and its message would go to `kill`. Nothing the script defines carries a
 * name a shell predefines, and the spec of the kit runs it under every one of those shells the host has.
 *
 * **Where each flag comes from** (checked on 2026-12-23, against the runner at the pinned tag):
 * - `./config.sh --url <repository> --token <token> --labels <label>`: https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/apply-labels
 *   documents `--url`, `--token` and `--labels` ("The label is created if it does not already exist."). The registration token "expires after one hour":
 *   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners, and is created with
 *   `POST /repos/{owner}/{repo}/actions/runners/registration-token` (admin access to the repository): https://docs.github.com/en/rest/actions/self-hosted-runners.
 * - `--unattended` and `--name`, and the environment variables `ACTIONS_RUNNER_INPUT_<NAME>` (read, then removed from the environment of the process, with the
 *   secrets masked) are not on those pages: they are read from the source of the runner at the pinned tag,
 *   `src/Runner.Listener/CommandSettings.cs` and `src/Runner.Common/Constants.cs`.
 * - `config.sh` refuses to run as root unless `RUNNER_ALLOW_RUNASROOT` is set (`src/Misc/layoutroot/config.sh`): the kit stops before it gets there and never sets it.
 * - The service is `./svc.sh install|start`: `sudo ./svc.sh install [user]` installs a systemd unit that runs as that user, enables it and does NOT start it, and
 *   `sudo ./svc.sh start` starts it (https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application and
 *   `src/Misc/layoutbin/systemd.svc.sh.template`; the unit is named in `limits.ts`). The kit names these commands and runs none of them: the ones that need
 *   administrator rights are the developer's.
 * - **Removing the runner.** The kit prints how, and runs none of it. The page https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/remove-runners
 *   says to take the removal command and its token from Settings, Actions, Runners, the runner, Remove (the token is time-limited; it is created with
 *   `POST /repos/{owner}/{repo}/actions/runners/remove-token`, admin access), and to use "Force remove this runner" when the machine cannot be reached. That page
 *   does not name `config.sh remove`: the command is read from the runner source (`Constants.cs`: `remove`), where `GetRunnerDeletionToken` asks for the token
 *   ("Enter runner remove token:") when it is neither an argument nor in the environment, so the kit says to paste it at that prompt. Stopping and removing the
 *   service is `sudo ./svc.sh stop` and `sudo ./svc.sh uninstall`, from the page of "configure the application" cited above.
 *   The token to remove is as secret as the one to register: the kit takes none.
 *
 * **What it does not do.** It uses no `sudo`, installs no service and applies none of the caps or the priority of the commitment to the machine: those are a second
 * script of its own, rendered by `limits.ts`, that the developer reads and runs with `sudo` between `./svc.sh install` and `./svc.sh start`. The kit says so and
 * prints the three steps in that order (`limited`). The windows, the load and the disk are checked by the workflow that `sf ci generate` writes.
 */

/** The environment variable of the machine that the kit reads the registration token from. The CLI never reads it. */
export const KIT_TOKEN_VARIABLE = 'SF_RUNNER_TOKEN'

/** A kit that cannot be rendered: a value does not hold. The message names the kind of value and never the value. */
export class KitError extends Error {}

export interface RunnerKitInput {
  label: string
  /** The system of the machine, as the manifest records it. Only Linux: a Mac and a Windows machine join through an executor (#1423). */
  platform: 'linux'
  /** The architecture the manifest records, if it does. The kit stops on a machine of another one. */
  arch?: CiArch
  repository: { owner: string; name: string }
  /** The runner release to download. Absent: the one this release of the CLI pins. */
  release?: RunnerRelease
  /**
   * The commitment of the machine has caps or a priority, which a second script (`limits.ts`) applies with `sudo` between `./svc.sh install` and `./svc.sh start`.
   * The last words of the kit then print the three steps in that order, and say what happens when the second is skipped. Absent: the service is installed and
   * started in two commands, as before.
   */
  limited?: boolean
}

export interface RunnerKit {
  script: string
  /** The runner version the script downloads. */
  runnerVersion: string
  tokenVariable: string
}

const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/
const NAME = /^[A-Za-z0-9_.-]{1,100}$/
/** What may be quoted into the script as data: a conservative set, so that no shell metacharacter is ever in a value. */
const QUOTABLE = /^[A-Za-z0-9_.-]+$/
/** A control character, DEL, a C1 control, or a character that reorders text: none of them goes into a script that a terminal prints. */
const MOVES_A_TERMINAL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/

/** `ACTIONS_RUNNER_INPUT_` as a `sed` pattern that matches it in any case: the runner reads the variables it names whatever the case of their name. */
const RUNNER_INPUT_PATTERN = [...'ACTIONS_RUNNER_INPUT_'].map((char) => (/[A-Z]/.test(char) ? `[${char}${char.toLowerCase()}]` : char)).join('')

/** A value as a single-quoted shell word, or a refusal. It has no quote, no backslash and no metacharacter by the time it gets here; this holds if one day it does not. */
function quote(value: string, kind: string): string {
  if (value !== '' && !QUOTABLE.test(value)) throw new KitError(`the ${kind} cannot be written into the kit.`)
  return `'${value}'`
}

function validated(input: RunnerKitInput): { label: string; owner: string; name: string; arch: CiArch | ''; release: RunnerRelease } {
  const { label, platform, arch, repository } = input
  if (typeof label !== 'string' || !isMachineLabel(label) || isReservedResourceId(label) || !QUOTABLE.test(label)) throw new KitError('the label of the machine does not hold.')
  // GitHub gives `linux`, `x64`... to every self-hosted runner: a runner registered under one would be selected by the jobs of every other machine too (#1420)
  if (isGithubRunnerLabel(label)) throw new KitError('the label of the machine is one that GitHub gives to runners: choose a label of your own.')
  if ((platform as string) !== 'linux') throw new KitError('the kit covers Linux machines only: a Mac or a Windows machine joins through an executor.')
  if (arch !== undefined && !(CI_ARCHES as readonly unknown[]).includes(arch)) throw new KitError('the architecture of the machine does not hold.')
  const owner = repository?.owner
  const name = repository?.name
  if (typeof owner !== 'string' || !OWNER.test(owner) || !QUOTABLE.test(owner)) throw new KitError('the owner of the repository does not hold.')
  if (typeof name !== 'string' || !NAME.test(name) || name === '.' || name === '..' || !QUOTABLE.test(name)) throw new KitError('the name of the repository does not hold.')
  const release = input.release ?? RUNNER_RELEASE
  if (!isRunnerRelease(release)) throw new KitError('the runner release does not hold: a version and one SHA-256 for each archive.')
  return { label, owner, name, arch: arch ?? '', release }
}

/**
 * Render the kit for a machine, or refuse. Pure: it reads nothing, runs nothing and contacts nothing; the same input gives the same bytes.
 */
export function renderRunnerKit(input: RunnerKitInput): RunnerKit {
  const { label, owner, name, arch, release } = validated(input)
  const limited = input.limited === true
  const sums = RUNNER_RELEASE_ASSETS.map((asset) => `    ${asset}) printf '%s' ${quote(release.checksums[asset], 'checksum')} ;;`)
  const lines = [
    '#!/bin/sh',
    `# Register this machine as a self-hosted runner of one GitHub repository. Rendered by sf ci machine join for the machine labelled ${label}.`,
    '# Run it ON that machine, as an ordinary user, never as root. Read it first: nothing here runs on its own, and nothing in it was run for you.',
    '#',
    '# What it does:',
    '#   1. stops unless it runs as an ordinary user on the machine the label names;',
    `#   2. reads the registration token from the environment variable ${KIT_TOKEN_VARIABLE} and unsets that variable at once: it never takes it as an argument, never prints it,`,
    '#      and stops if a variable of the runner itself (ACTIONS_RUNNER_INPUT_...) is set, since it would change what is registered;',
    '#   3. downloads the runner release it names, checks its SHA-256 against the value pinned below, and only then unpacks it in your home folder;',
    '#   4. registers the runner with the repository under the label, through the config.sh of the runner;',
    '#   5. says how to remove the runner again, which is to be done BEFORE the repository is made public.',
    '# What it does not do: use sudo, install a service, or apply the caps and the priority of the commitment to the machine (that is the second script that',
    '# sf ci machine join prints, which you run with sudo; the last words below give the order). It leaves nothing outside the folder it creates in your home',
    '# folder, and a temporary one it removes.',
    '#',
    '# GitHub documents the runner and its registration token (valid for one hour) at',
    '#   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners',
    '#   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application',
    '#   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/remove-runners',
    '',
    'set +x',
    'set -eu',
    'umask 077',
    '',
    '# --- the values: the one part that differs from one machine to another ---',
    `KIT_LABEL=${quote(label, 'label')}`,
    `KIT_REPO_OWNER=${quote(owner, 'owner')}`,
    `KIT_REPO_NAME=${quote(name, 'repository name')}`,
    `KIT_RUNNER_VERSION=${quote(release.version, 'version')}`,
    `KIT_WANT_ARCH=${quote(arch, 'architecture')}`,
    'kit_sha256_for() {',
    '  case "$1" in',
    ...sums,
    '    *) return 1 ;;',
    '  esac',
    '}',
    '# --- end of the values ---',
    '',
    'kit_say() { printf \'%s\\n\' "$*"; }',
    'kit_stop() { printf \'sf runner kit: %s\\n\' "$*" >&2; exit 1; }',
    '',
    '# 1. the registration token comes first of all. The variable that holds it is exported to every program started from the shell it was set in, so it is',
    '# copied into a variable of this script and unset on the next line, before this script starts any program: none of them is started with it.',
    'unset token',
    `token=\${${KIT_TOKEN_VARIABLE}:-}`,
    `unset ${KIT_TOKEN_VARIABLE}`,
    '',
    '# 2. who runs it, and where',
    `[ "$(id -u)" -ne 0 ] || kit_stop 'do not run this as root: the runner refuses it, and a job must never run as root. Run it as an ordinary user that is meant to run the CI jobs.'`,
    `[ "$(uname -s)" = Linux ] || kit_stop 'this kit covers Linux machines only: a Mac or a Windows machine joins through an executor, because nothing can hold a runner there to the cores and the memory it is lent with.'`,
    'kit_os=linux',
    'case "$(uname -m)" in',
    '  x86_64 | amd64) kit_arch=x64 ;;',
    '  aarch64 | arm64) kit_arch=arm64 ;;',
    "  *) kit_stop 'this kit covers x64 and arm64 machines only.' ;;",
    'esac',
    'if [ -n "$KIT_WANT_ARCH" ] && [ "$kit_arch" != "$KIT_WANT_ARCH" ]; then',
    '  kit_stop "this is not the machine recorded under the label $KIT_LABEL (that one is $KIT_WANT_ARCH, this one is $kit_arch): run the kit on the machine the label names."',
    'fi',
    '',
    '# 3. what the machine needs, and the options of the runner that must not be left in the environment. The runner reads its options from variables named',
    '# like ACTIONS_RUNNER_INPUT_ (REPLACE, URL, LABELS...), whatever the case: one that is set would change what is registered, so the kit stops, and names',
    '# the variable and never what it holds.',
    'for kit_tool in curl tar mktemp cut env sed; do',
    '  command -v "$kit_tool" >/dev/null 2>&1 || kit_stop "$kit_tool is needed and was not found on this machine."',
    'done',
    `kit_inputs=$(env | sed -n 's/^\\(${RUNNER_INPUT_PATTERN}[A-Za-z0-9_]*\\)=.*$/\\1/p')`,
    'if [ -n "$kit_inputs" ]; then',
    '  set -- $kit_inputs',
    '  kit_stop "the runner reads its options from variables named like ACTIONS_RUNNER_INPUT_, and these are set in your environment: $*. Each one changes what is registered, and nothing in this script says so: unset it and run the kit again."',
    'fi',
    '',
    '# 4. the token: only its shape is checked, and nothing says what was found',
    `[ -n "$token" ] || kit_stop '${KIT_TOKEN_VARIABLE} is not set. Put the registration token of the repository in it (in bash or zsh: read -rs ${KIT_TOKEN_VARIABLE}, then export ${KIT_TOKEN_VARIABLE}), and run the kit again. The token expires after one hour.'`,
    `[ "\${#token}" -le 512 ] || kit_stop '${KIT_TOKEN_VARIABLE} is too long to be a registration token: it must hold the token alone.'`,
    'case $token in',
    `  *[!A-Za-z0-9._~+/=-]*) kit_stop '${KIT_TOKEN_VARIABLE} holds characters that a registration token does not have: it must hold the token alone, nothing else of what you copied.' ;;`,
    'esac',
    '',
    '# 5. where the runner goes',
    'kit_sha256_of() {',
    '  if command -v sha256sum >/dev/null 2>&1; then',
    '    sha256sum "$1" | cut -d \' \' -f 1',
    '  elif command -v shasum >/dev/null 2>&1; then',
    '    shasum -a 256 "$1" | cut -d \' \' -f 1',
    '  else',
    "    kit_stop 'neither sha256sum nor shasum was found: the download cannot be checked.'",
    '  fi',
    '}',
    `[ -n "\${HOME:-}" ] && [ -d "$HOME" ] || kit_stop 'HOME is not set to a folder: the runner is unpacked in your home folder.'`,
    "kit_nl='",
    "'",
    '# a line break in the name of the home folder gives the runner folder one, and the unit file of its service cannot name such a folder',
    'case "$HOME" in',
    `  *"$kit_nl"*) kit_stop 'the name of your home folder has a line break in it: the runner is unpacked there, and its service could not be installed. Nothing was done.' ;;`,
    'esac',
    'kit_dir="$HOME/actions-runner-$KIT_LABEL"',
    'if [ -e "$kit_dir" ] || [ -L "$kit_dir" ]; then',
    '  kit_stop "a folder named actions-runner-$KIT_LABEL is already there in your home folder: this kit never reuses or replaces one. See what it is, remove it yourself if it is an earlier attempt, and run the kit again."',
    'fi',
    'kit_asset="actions-runner-$kit_os-$kit_arch-$KIT_RUNNER_VERSION.tar.gz"',
    'kit_url="https://github.com/actions/runner/releases/download/v$KIT_RUNNER_VERSION/$kit_asset"',
    'kit_expected=$(kit_sha256_for "$kit_os-$kit_arch") || kit_stop "no checksum is pinned for $kit_os $kit_arch."',
    'kit_work=$(mktemp -d "${TMPDIR:-/tmp}/sf-runner.XXXXXXXX") || kit_stop \'a temporary folder could not be created.\'',
    `trap 'rm -rf "$kit_work"' EXIT`,
    "trap 'exit 1' HUP INT TERM",
    '',
    '# 6. download, check, unpack',
    'kit_say "Downloading $kit_asset (runner version $KIT_RUNNER_VERSION)..."',
    `curl --fail --silent --show-error --location --proto '=https' --output "$kit_work/$kit_asset" "$kit_url" || kit_stop "the download failed. You can take the runner from the repository settings instead (Settings, Actions, Runners, New self-hosted runner) and register it there."`,
    'kit_actual=$(kit_sha256_of "$kit_work/$kit_asset")',
    '[ "$kit_actual" = "$kit_expected" ] || kit_stop "the checksum of the download is not the one pinned for runner $KIT_RUNNER_VERSION: nothing was unpacked. Do not use that file. Take the runner from the repository settings instead (Settings, Actions, Runners, New self-hosted runner)."',
    'mkdir "$kit_dir"',
    'tar -xzf "$kit_work/$kit_asset" -C "$kit_dir"',
    '',
    '# 7. register: the token goes to the runner through its environment, never through an argument',
    'cd "$kit_dir"',
    'kit_repo_url="https://github.com/$KIT_REPO_OWNER/$KIT_REPO_NAME"',
    'kit_say "Registering $KIT_LABEL with $KIT_REPO_OWNER/$KIT_REPO_NAME..."',
    'ACTIONS_RUNNER_INPUT_TOKEN="$token" ./config.sh --unattended --url "$kit_repo_url" --name "$KIT_LABEL" --labels "$KIT_LABEL" || kit_stop "the registration failed (a token is valid for one hour and for one registration). The folder was left as it is: remove it before you run the kit again."',
    'unset token',
    '',
    "kit_say ''",
    ...(limited
      ? [
          'kit_say "The runner is registered as $KIT_LABEL, but it is not running yet. The commitment of this machine has caps or a priority, so its service is installed, limited and only then started, in this order, from $kit_dir:"',
          `kit_say '  1. sudo ./svc.sh install "$(id -un)"   (installs and enables the service; it does not start it)'`,
          "kit_say '  2. sudo sh <the limits script>         (the second script that sf ci machine join printed: save it on this machine, read it, run it from this folder)'",
          "kit_say '  3. sudo ./svc.sh start'",
          `kit_say '  In one line, so that 3 never runs when 2 failed (typed one by one, a failure of 2 does not stop 3):'`,
          `kit_say '  sudo ./svc.sh install "$(id -un)" && sudo sh <the limits script> && sudo ./svc.sh start'`,
          'kit_say "Do not start the service before step 2: it would take jobs without the limits. Step 1 enables the service, so a machine that restarts before step 2 starts the runner uncapped, and so does a step 2 that is never run. From the computer that holds the project, sf ci machine verify $KIT_LABEL says what the service has."'
        ]
      : [
          'kit_say "The runner is registered as $KIT_LABEL, but it is not running yet. To keep it running, install its service, from $kit_dir:"',
          `kit_say '  sudo ./svc.sh install "$(id -un)"'`,
          "kit_say '  sudo ./svc.sh start'",
          'kit_say "The commitment of $KIT_LABEL has no cap and no priority, so no limit is applied to this machine: the windows, the load and the disk are checked by the workflow that sf ci generate writes."'
        ]),
    "kit_say 'The runner registers under the label of the machine, beside the labels GitHub gives every self-hosted runner: a workflow written by sf ci generate asks for [self-hosted, <label>].'",
    "kit_say 'Anyone who can change the workflow of the repository can run code on this machine as this user: keep that user without administrator rights and without access to what you do not lend.'",
    `kit_say 'The registration token is for one registration: unset ${KIT_TOKEN_VARIABLE} in the shell where you set it, so that nothing started from that shell (the runner and its service included) inherits it.'`,
    "kit_say ''",
    'kit_say "To remove this runner (from the folder $kit_dir):"',
    "kit_say '  sudo ./svc.sh stop        (only if you installed its service)'",
    "kit_say '  sudo ./svc.sh uninstall'",
    "kit_say '  ./config.sh remove        (it asks for a removal token: paste it there, never on a command line)'",
    "kit_say 'GitHub gives the removal token, which expires, under Settings, Actions, Runners, this runner, Remove. If this machine cannot be reached, use Force remove this runner on that page.'",
    "kit_say 'Remove this runner BEFORE you make the repository public: a runner left registered on a public repository runs the code of the pull requests of any fork.'"
  ]
  const script = `${lines.join('\n')}\n`
  if (MOVES_A_TERMINAL.test(script)) throw new KitError('the kit holds a character that moves a terminal.')
  return { script, runnerVersion: release.version, tokenVariable: KIT_TOKEN_VARIABLE }
}
