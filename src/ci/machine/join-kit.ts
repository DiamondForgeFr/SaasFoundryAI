import type { CiArch } from '../../types'
import { CI_ARCHES, isMachineLabel, isReservedResourceId } from '../resources'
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
 * turns tracing off first, so that a run under `sh -x` does not print its expansion.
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

/** A value as a single-quoted shell word, or a refusal. It has no quote, no backslash and no metacharacter by the time it gets here; this holds if one day it does not. */
function quote(value: string, kind: string): string {
  if (value !== '' && !QUOTABLE.test(value)) throw new KitError(`the ${kind} cannot be written into the kit.`)
  return `'${value}'`
}

function validated(input: RunnerKitInput): { label: string; owner: string; name: string; os: 'linux' | 'osx'; arch: CiArch | ''; release: RunnerRelease } {
  const { label, platform, arch, repository } = input
  if (typeof label !== 'string' || !isMachineLabel(label) || isReservedResourceId(label) || !QUOTABLE.test(label)) throw new KitError('the label of the machine does not hold.')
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
    `#   2. reads the registration token from the environment variable ${KIT_TOKEN_VARIABLE}: it never takes it as an argument and never prints it;`,
    '#   3. downloads the runner release it names, checks its SHA-256 against the value pinned below, and only then unpacks it in your home folder;',
    '#   4. registers the runner with the repository under the label, through the config.sh of the runner.',
    '# What it does not do: use sudo, install a service, or apply the caps, windows and priority of the commitment to the machine (they are recorded in the',
    '# manifest, and nothing here keeps a job within them yet). It leaves nothing outside the folder it creates in your home folder, and a temporary one it removes.',
    '#',
    '# GitHub documents the runner and its registration token (valid for one hour) at',
    '#   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners',
    '#   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application',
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
    'say() { printf \'%s\\n\' "$*"; }',
    'stop() { printf \'sf runner kit: %s\\n\' "$*" >&2; exit 1; }',
    '',
    '# 1. who runs it, and where',
    `[ "$(id -u)" -ne 0 ] || stop 'do not run this as root: the runner refuses it, and a job must never run as root. Run it as an ordinary user that is meant to run the CI jobs.'`,
    'case "$(uname -s)" in',
    '  Linux) kit_os=linux ;;',
    '  Darwin) kit_os=osx ;;',
    "  *) stop 'this kit covers Linux and macOS machines only.' ;;",
    'esac',
    'case "$(uname -m)" in',
    '  x86_64 | amd64) kit_arch=x64 ;;',
    '  aarch64 | arm64) kit_arch=arm64 ;;',
    "  *) stop 'this kit covers x64 and arm64 machines only.' ;;",
    'esac',
    '[ "$kit_os" = "$KIT_WANT_OS" ] || stop "this is not the machine recorded under the label $KIT_LABEL (that one is $KIT_WANT_OS, this one is $kit_os): run the kit on the machine the label names."',
    'if [ -n "$KIT_WANT_ARCH" ] && [ "$kit_arch" != "$KIT_WANT_ARCH" ]; then',
    '  stop "this is not the machine recorded under the label $KIT_LABEL (that one is $KIT_WANT_ARCH, this one is $kit_arch): run the kit on the machine the label names."',
    'fi',
    '',
    '# 2. the registration token, from the environment of this machine. Only its shape is checked, and nothing says what was found.',
    `token=\${${KIT_TOKEN_VARIABLE}:-}`,
    `[ -n "$token" ] || stop '${KIT_TOKEN_VARIABLE} is not set. Put the registration token of the repository in it (in bash or zsh: read -rs ${KIT_TOKEN_VARIABLE}, then export ${KIT_TOKEN_VARIABLE}), and run the kit again. The token expires after one hour.'`,
    `[ "\${#token}" -le 512 ] || stop '${KIT_TOKEN_VARIABLE} is too long to be a registration token: it must hold the token alone.'`,
    'case $token in',
    `  *[!A-Za-z0-9._~+/=-]*) stop '${KIT_TOKEN_VARIABLE} holds characters that a registration token does not have: it must hold the token alone, nothing else of what you copied.' ;;`,
    'esac',
    '',
    '# 3. what the machine needs, and where the runner goes',
    'for kit_tool in curl tar mktemp cut; do',
    '  command -v "$kit_tool" >/dev/null 2>&1 || stop "$kit_tool is needed and was not found on this machine."',
    'done',
    'kit_sha256_of() {',
    '  if command -v sha256sum >/dev/null 2>&1; then',
    '    sha256sum "$1" | cut -d \' \' -f 1',
    '  elif command -v shasum >/dev/null 2>&1; then',
    '    shasum -a 256 "$1" | cut -d \' \' -f 1',
    '  else',
    "    stop 'neither sha256sum nor shasum was found: the download cannot be checked.'",
    '  fi',
    '}',
    `[ -n "\${HOME:-}" ] && [ -d "$HOME" ] || stop 'HOME is not set to a folder: the runner is unpacked in your home folder.'`,
    'kit_dir="$HOME/actions-runner-$KIT_LABEL"',
    'if [ -e "$kit_dir" ] || [ -L "$kit_dir" ]; then',
    '  stop "a folder named actions-runner-$KIT_LABEL is already there in your home folder: this kit never reuses or replaces one. See what it is, remove it yourself if it is an earlier attempt, and run the kit again."',
    'fi',
    'kit_asset="actions-runner-$kit_os-$kit_arch-$KIT_RUNNER_VERSION.tar.gz"',
    'kit_url="https://github.com/actions/runner/releases/download/v$KIT_RUNNER_VERSION/$kit_asset"',
    'kit_expected=$(kit_sha256_for "$kit_os-$kit_arch") || stop "no checksum is pinned for $kit_os $kit_arch."',
    'kit_work=$(mktemp -d "${TMPDIR:-/tmp}/sf-runner.XXXXXXXX") || stop \'a temporary folder could not be created.\'',
    `trap 'rm -rf "$kit_work"' EXIT`,
    "trap 'exit 1' HUP INT TERM",
    '',
    '# 4. download, check, unpack',
    'say "Downloading $kit_asset (runner version $KIT_RUNNER_VERSION)..."',
    `curl --fail --silent --show-error --location --proto '=https' --output "$kit_work/$kit_asset" "$kit_url" || stop "the download failed. You can take the runner from the repository settings instead (Settings, Actions, Runners, New self-hosted runner) and register it there."`,
    'kit_actual=$(kit_sha256_of "$kit_work/$kit_asset")',
    '[ "$kit_actual" = "$kit_expected" ] || stop "the checksum of the download is not the one pinned for runner $KIT_RUNNER_VERSION: nothing was unpacked. Do not use that file. Take the runner from the repository settings instead (Settings, Actions, Runners, New self-hosted runner)."',
    'mkdir "$kit_dir"',
    'tar -xzf "$kit_work/$kit_asset" -C "$kit_dir"',
    '',
    '# 5. register: the token goes to the runner through its environment, never through an argument',
    'cd "$kit_dir"',
    'kit_repo_url="https://github.com/$KIT_REPO_OWNER/$KIT_REPO_NAME"',
    'say "Registering $KIT_LABEL with $KIT_REPO_OWNER/$KIT_REPO_NAME..."',
    'ACTIONS_RUNNER_INPUT_TOKEN="$token" ./config.sh --unattended --url "$kit_repo_url" --name "$KIT_LABEL" --labels "$KIT_LABEL" || stop "the registration failed (a token is valid for one hour and for one registration). The folder was left as it is: remove it before you run the kit again."',
    `unset token ${KIT_TOKEN_VARIABLE}`,
    ...section(input.limits),
    '',
    "say ''",
    'say "The runner is registered as $KIT_LABEL, but it is not running yet. To keep it running, install its service, from $kit_dir:"',
    'if [ "$kit_os" = linux ]; then',
    `  say '  sudo ./svc.sh install "$(id -un)"'`,
    "  say '  sudo ./svc.sh start'",
    'else',
    "  say '  ./svc.sh install'",
    "  say '  ./svc.sh start'",
    'fi',
    "say 'The runner registers under the label of the machine, beside the labels GitHub gives every self-hosted runner: a workflow written by sf ci generate asks for [self-hosted, <label>].'",
    'say "This kit does not apply the caps, windows and priority of the commitment of $KIT_LABEL to this machine: they are recorded in the manifest, and nothing here keeps a job within them yet."',
    "say 'Anyone who can change the workflow of the repository can run code on this machine as this user: keep that user without administrator rights and without access to what you do not lend.'",
    `say 'The registration token is for one registration: unset ${KIT_TOKEN_VARIABLE} in the shell where you set it.'`
  ]
  const script = `${lines.join('\n')}\n`
  if (MOVES_A_TERMINAL.test(script)) throw new KitError('the kit holds a character that moves a terminal.')
  return { script, runnerVersion: release.version, tokenVariable: KIT_TOKEN_VARIABLE }
}
