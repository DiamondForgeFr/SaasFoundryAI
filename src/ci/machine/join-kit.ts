import type { CiArch } from '../../types'
import { CI_ARCHES, isGithubRunnerLabel, isMachineLabel, isReservedResourceId } from '../resources'
import { RUNNER_RELEASE, RUNNER_RELEASE_ASSETS, isRunnerRelease, type RunnerRelease } from './runner-release'

/**
 * The kit of `sf ci machine join <label> --as runner` (#1420, FR-CIP-006): a POSIX shell script that registers a lent machine as a self-hosted runner of the
 * repository, under its label. **The CLI renders it and runs nothing**: the developer reads it and runs it on the machine, as an ordinary user.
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
 * **The shells it runs under.** A POSIX shell: `/bin/sh` on Linux and macOS, dash, and ksh93 (which macOS ships). Every function of the script is named `kit_*`,
 * because ksh93 predefines aliases (`stop` is `kill -STOP`, and there are `type`, `r`, `history`...) and an alias is expanded before a function of the same name
 * is looked up: a function named `stop` would never run there, and its message would go to `kill`. Nothing the script defines carries a name a shell predefines,
 * and the spec of the kit runs it under every one of those shells the host has.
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
 * - The service is `./svc.sh install|start`: on Linux `sudo ./svc.sh install [user]` installs a systemd unit that runs as that user, and on macOS `svc.sh` refuses
 *   sudo and installs a launchd agent of the user (https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application,
 *   `src/Misc/layoutbin/systemd.svc.sh.template` and `darwin.svc.sh.template`). The kit names these commands and runs none of them: the one that needs
 *   administrator rights is the developer's.
 * - **Removing the runner.** The kit prints how, and runs none of it. The page https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/remove-runners
 *   says to take the removal command and its token from Settings, Actions, Runners, the runner, Remove (the token is time-limited; it is created with
 *   `POST /repos/{owner}/{repo}/actions/runners/remove-token`, admin access), and to use "Force remove this runner" when the machine cannot be reached. That page
 *   does not name `config.sh remove`: the command is read from the runner source (`Constants.cs`: `remove`), where `GetRunnerDeletionToken` asks for the token
 *   ("Enter runner remove token:") when it is neither an argument nor in the environment, so the kit says to paste it at that prompt. Stopping and removing the
 *   service is `./svc.sh stop` and `./svc.sh uninstall` (`sudo` on Linux, not on a Mac), from the page of "configure the application" cited above.
 *   The token to remove is as secret as the one to register: the kit takes none.
 *
 * **What it does not do.** It applies none of the caps, windows or priority of the commitment to the machine (they are recorded in the manifest; limits on the
 * runner's service come with the next ticket of the epic, through `limits` below), and it installs no service. The script says both plainly.
 */

/** The environment variable of the machine that the kit reads the registration token from. The CLI never reads it. */
export const KIT_TOKEN_VARIABLE = 'SF_RUNNER_TOKEN'

/** A kit that cannot be rendered: a value does not hold. The message names the kind of value and never the value. */
export class KitError extends Error {}

/**
 * A part of the script that another module builds from validated values, rendered between the registration and the last words (#1423 renders the system
 * limits of the runner's service here). The title is one printable line, and the script holds no control or bidirectional character.
 */
export interface KitSection {
  title: string
  script: string
}

export interface RunnerKitInput {
  label: string
  /** The system of the machine, as the manifest records it. Windows has its own runner script: it is declared by hand. */
  platform: 'linux' | 'macos'
  /** The architecture the manifest records, if it does. The kit stops on a machine of another one. */
  arch?: CiArch
  repository: { owner: string; name: string }
  /** The runner release to download. Absent: the one this release of the CLI pins. */
  release?: RunnerRelease
  /** What a later ticket adds to the kit. Absent today: the kit applies no limit. */
  limits?: KitSection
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

const OS_OF: Readonly<Record<RunnerKitInput['platform'], 'linux' | 'osx'>> = { linux: 'linux', macos: 'osx' }

/** `ACTIONS_RUNNER_INPUT_` as a `sed` pattern that matches it in any case: the runner reads the variables it names whatever the case of their name. */
const RUNNER_INPUT_PATTERN = [...'ACTIONS_RUNNER_INPUT_'].map((char) => (/[A-Z]/.test(char) ? `[${char}${char.toLowerCase()}]` : char)).join('')

/** A value as a single-quoted shell word, or a refusal. It has no quote, no backslash and no metacharacter by the time it gets here; this holds if one day it does not. */
function quote(value: string, kind: string): string {
  if (value !== '' && !QUOTABLE.test(value)) throw new KitError(`the ${kind} cannot be written into the kit.`)
  return `'${value}'`
}

function validated(input: RunnerKitInput): { label: string; owner: string; name: string; os: 'linux' | 'osx'; arch: CiArch | ''; release: RunnerRelease } {
  const { label, platform, arch, repository } = input
  if (typeof label !== 'string' || !isMachineLabel(label) || isReservedResourceId(label) || !QUOTABLE.test(label)) throw new KitError('the label of the machine does not hold.')
  // GitHub gives `linux`, `x64`... to every self-hosted runner: a runner registered under one would be selected by the jobs of every other machine too (#1420)
  if (isGithubRunnerLabel(label)) throw new KitError('the label of the machine is one that GitHub gives to runners: choose a label of your own.')
  if (platform !== 'linux' && platform !== 'macos') throw new KitError('the kit covers Linux and macOS machines only: a Windows machine is declared by hand.')
  if (arch !== undefined && !(CI_ARCHES as readonly unknown[]).includes(arch)) throw new KitError('the architecture of the machine does not hold.')
  const owner = repository?.owner
  const name = repository?.name
  if (typeof owner !== 'string' || !OWNER.test(owner) || !QUOTABLE.test(owner)) throw new KitError('the owner of the repository does not hold.')
  if (typeof name !== 'string' || !NAME.test(name) || name === '.' || name === '..' || !QUOTABLE.test(name)) throw new KitError('the name of the repository does not hold.')
  const release = input.release ?? RUNNER_RELEASE
  if (!isRunnerRelease(release)) throw new KitError('the runner release does not hold: a version and one SHA-256 for each archive.')
  return { label, owner, name, os: OS_OF[platform], arch: arch ?? '', release }
}

function section(limits: KitSection | undefined): string[] {
  if (limits === undefined) return []
  const { title, script } = limits
  if (typeof title !== 'string' || title === '' || title.length > 80 || /[\n\r]/.test(title) || MOVES_A_TERMINAL.test(title)) throw new KitError('the title of a section of the kit does not hold.')
  if (typeof script !== 'string' || script.length > 8192 || /[\r]/.test(script) || MOVES_A_TERMINAL.test(script)) throw new KitError('a section of the kit does not hold.')
  return ['', `# --- ${title} ---`, script.replace(/\n+$/, '')]
}

/**
 * Render the kit for a machine, or refuse. Pure: it reads nothing, runs nothing and contacts nothing; the same input gives the same bytes.
 */
export function renderRunnerKit(input: RunnerKitInput): RunnerKit {
  const { label, owner, name, os, arch, release } = validated(input)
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
    '# What it does not do: use sudo, install a service, or apply the caps, windows and priority of the commitment to the machine (they are recorded in the',
    '# manifest, and nothing here keeps a job within them yet). It leaves nothing outside the folder it creates in your home folder, and a temporary one it removes.',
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
    `KIT_WANT_OS=${quote(os, 'system')}`,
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
    'case "$(uname -s)" in',
    '  Linux) kit_os=linux ;;',
    '  Darwin) kit_os=osx ;;',
    "  *) kit_stop 'this kit covers Linux and macOS machines only.' ;;",
    'esac',
    'case "$(uname -m)" in',
    '  x86_64 | amd64) kit_arch=x64 ;;',
    '  aarch64 | arm64) kit_arch=arm64 ;;',
    "  *) kit_stop 'this kit covers x64 and arm64 machines only.' ;;",
    'esac',
    '[ "$kit_os" = "$KIT_WANT_OS" ] || kit_stop "this is not the machine recorded under the label $KIT_LABEL (that one is $KIT_WANT_OS, this one is $kit_os): run the kit on the machine the label names."',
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
    ...section(input.limits),
    '',
    "kit_say ''",
    'kit_say "The runner is registered as $KIT_LABEL, but it is not running yet. To keep it running, install its service, from $kit_dir:"',
    'if [ "$kit_os" = linux ]; then',
    `  kit_say '  sudo ./svc.sh install "$(id -un)"'`,
    "  kit_say '  sudo ./svc.sh start'",
    'else',
    "  kit_say '  ./svc.sh install'",
    "  kit_say '  ./svc.sh start'",
    'fi',
    "kit_say 'The runner registers under the label of the machine, beside the labels GitHub gives every self-hosted runner: a workflow written by sf ci generate asks for [self-hosted, <label>].'",
    'kit_say "This kit does not apply the caps, windows and priority of the commitment of $KIT_LABEL to this machine: they are recorded in the manifest, and nothing here keeps a job within them yet."',
    "kit_say 'Anyone who can change the workflow of the repository can run code on this machine as this user: keep that user without administrator rights and without access to what you do not lend.'",
    `kit_say 'The registration token is for one registration: unset ${KIT_TOKEN_VARIABLE} in the shell where you set it, so that nothing started from that shell (the runner and its service included) inherits it.'`,
    "kit_say ''",
    'kit_say "To remove this runner (from the folder $kit_dir):"',
    'if [ "$kit_os" = linux ]; then',
    "  kit_say '  sudo ./svc.sh stop        (only if you installed its service)'",
    "  kit_say '  sudo ./svc.sh uninstall'",
    'else',
    "  kit_say '  ./svc.sh stop             (only if you installed its service)'",
    "  kit_say '  ./svc.sh uninstall'",
    'fi',
    "kit_say '  ./config.sh remove        (it asks for a removal token: paste it there, never on a command line)'",
    "kit_say 'GitHub gives the removal token, which expires, under Settings, Actions, Runners, this runner, Remove. If this machine cannot be reached, use Force remove this runner on that page.'",
    "kit_say 'Remove this runner BEFORE you make the repository public: a runner left registered on a public repository runs the code of the pull requests of any fork.'"
  ]
  const script = `${lines.join('\n')}\n`
  if (MOVES_A_TERMINAL.test(script)) throw new KitError('the kit holds a character that moves a terminal.')
  return { script, runnerVersion: release.version, tokenVariable: KIT_TOKEN_VARIABLE }
}
