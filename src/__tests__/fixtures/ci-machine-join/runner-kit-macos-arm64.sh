#!/bin/sh
# Register this machine as a self-hosted runner of one GitHub repository. Rendered by sf ci machine join for the machine labelled mac-mini.
# Run it ON that machine, as an ordinary user, never as root. Read it first: nothing here runs on its own, and nothing in it was run for you.
#
# What it does:
#   1. stops unless it runs as an ordinary user on the machine the label names;
#   2. reads the registration token from the environment variable SF_RUNNER_TOKEN: it never takes it as an argument and never prints it;
#   3. downloads the runner release it names, checks its SHA-256 against the value pinned below, and only then unpacks it in your home folder;
#   4. registers the runner with the repository under the label, through the config.sh of the runner.
# What it does not do: use sudo, install a service, or apply the caps, windows and priority of the commitment to the machine (they are recorded in the
# manifest, and nothing here keeps a job within them yet). It leaves nothing outside the folder it creates in your home folder, and a temporary one it removes.
#
# GitHub documents the runner and its registration token (valid for one hour) at
#   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners
#   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application

set +x
set -eu
umask 077

# --- the values: the one part that differs from one machine to another ---
KIT_LABEL='mac-mini'
KIT_REPO_OWNER='example'
KIT_REPO_NAME='project'
KIT_RUNNER_VERSION='2.339.1'
KIT_WANT_OS='osx'
KIT_WANT_ARCH='arm64'
kit_sha256_for() {
  case "$1" in
    linux-x64) printf '%s' '54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f' ;;
    linux-arm64) printf '%s' 'e281e58381a03c67a5f4387b0323ac57c879e24872a46e14570b1ef0690f49d0' ;;
    osx-x64) printf '%s' 'f959dbe3ace5e5a606cddbdd3ea71f0fedaffcb9b65e1d1e12732a4282287c35' ;;
    osx-arm64) printf '%s' '7858ee3f0b31047857e4d2a5ab1858ac57dc585152033cc3c806434376826962' ;;
    *) return 1 ;;
  esac
}
# --- end of the values ---

say() { printf '%s\n' "$*"; }
stop() { printf 'sf runner kit: %s\n' "$*" >&2; exit 1; }

# 1. who runs it, and where
[ "$(id -u)" -ne 0 ] || stop 'do not run this as root: the runner refuses it, and a job must never run as root. Run it as an ordinary user that is meant to run the CI jobs.'
case "$(uname -s)" in
  Linux) kit_os=linux ;;
  Darwin) kit_os=osx ;;
  *) stop 'this kit covers Linux and macOS machines only.' ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) kit_arch=x64 ;;
  aarch64 | arm64) kit_arch=arm64 ;;
  *) stop 'this kit covers x64 and arm64 machines only.' ;;
esac
[ "$kit_os" = "$KIT_WANT_OS" ] || stop "this is not the machine recorded under the label $KIT_LABEL (that one is $KIT_WANT_OS, this one is $kit_os): run the kit on the machine the label names."
if [ -n "$KIT_WANT_ARCH" ] && [ "$kit_arch" != "$KIT_WANT_ARCH" ]; then
  stop "this is not the machine recorded under the label $KIT_LABEL (that one is $KIT_WANT_ARCH, this one is $kit_arch): run the kit on the machine the label names."
fi

# 2. the registration token, from the environment of this machine. Only its shape is checked, and nothing says what was found.
token=${SF_RUNNER_TOKEN:-}
[ -n "$token" ] || stop 'SF_RUNNER_TOKEN is not set. Put the registration token of the repository in it (in bash or zsh: read -rs SF_RUNNER_TOKEN, then export SF_RUNNER_TOKEN), and run the kit again. The token expires after one hour.'
[ "${#token}" -le 512 ] || stop 'SF_RUNNER_TOKEN is too long to be a registration token: it must hold the token alone.'
case $token in
  *[!A-Za-z0-9._~+/=-]*) stop 'SF_RUNNER_TOKEN holds characters that a registration token does not have: it must hold the token alone, nothing else of what you copied.' ;;
esac

# 3. what the machine needs, and where the runner goes
for kit_tool in curl tar mktemp cut; do
  command -v "$kit_tool" >/dev/null 2>&1 || stop "$kit_tool is needed and was not found on this machine."
done
kit_sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    stop 'neither sha256sum nor shasum was found: the download cannot be checked.'
  fi
}
[ -n "${HOME:-}" ] && [ -d "$HOME" ] || stop 'HOME is not set to a folder: the runner is unpacked in your home folder.'
kit_dir="$HOME/actions-runner-$KIT_LABEL"
if [ -e "$kit_dir" ] || [ -L "$kit_dir" ]; then
  stop "a folder named actions-runner-$KIT_LABEL is already there in your home folder: this kit never reuses or replaces one. See what it is, remove it yourself if it is an earlier attempt, and run the kit again."
fi
kit_asset="actions-runner-$kit_os-$kit_arch-$KIT_RUNNER_VERSION.tar.gz"
kit_url="https://github.com/actions/runner/releases/download/v$KIT_RUNNER_VERSION/$kit_asset"
kit_expected=$(kit_sha256_for "$kit_os-$kit_arch") || stop "no checksum is pinned for $kit_os $kit_arch."
kit_work=$(mktemp -d "${TMPDIR:-/tmp}/sf-runner.XXXXXXXX") || stop 'a temporary folder could not be created.'
trap 'rm -rf "$kit_work"' EXIT
trap 'exit 1' HUP INT TERM

# 4. download, check, unpack
say "Downloading $kit_asset (runner version $KIT_RUNNER_VERSION)..."
curl --fail --silent --show-error --location --proto '=https' --output "$kit_work/$kit_asset" "$kit_url" || stop "the download failed. You can take the runner from the repository settings instead (Settings, Actions, Runners, New self-hosted runner) and register it there."
kit_actual=$(kit_sha256_of "$kit_work/$kit_asset")
[ "$kit_actual" = "$kit_expected" ] || stop "the checksum of the download is not the one pinned for runner $KIT_RUNNER_VERSION: nothing was unpacked. Do not use that file. Take the runner from the repository settings instead (Settings, Actions, Runners, New self-hosted runner)."
mkdir "$kit_dir"
tar -xzf "$kit_work/$kit_asset" -C "$kit_dir"

# 5. register: the token goes to the runner through its environment, never through an argument
cd "$kit_dir"
kit_repo_url="https://github.com/$KIT_REPO_OWNER/$KIT_REPO_NAME"
say "Registering $KIT_LABEL with $KIT_REPO_OWNER/$KIT_REPO_NAME..."
ACTIONS_RUNNER_INPUT_TOKEN="$token" ./config.sh --unattended --url "$kit_repo_url" --name "$KIT_LABEL" --labels "$KIT_LABEL" || stop "the registration failed (a token is valid for one hour and for one registration). The folder was left as it is: remove it before you run the kit again."
unset token SF_RUNNER_TOKEN

say ''
say "The runner is registered as $KIT_LABEL, but it is not running yet. To keep it running, install its service, from $kit_dir:"
if [ "$kit_os" = linux ]; then
  say '  sudo ./svc.sh install "$(id -un)"'
  say '  sudo ./svc.sh start'
else
  say '  ./svc.sh install'
  say '  ./svc.sh start'
fi
say 'The runner registers under the label of the machine, beside the labels GitHub gives every self-hosted runner: a workflow written by sf ci generate asks for [self-hosted, <label>].'
say "This kit does not apply the caps, windows and priority of the commitment of $KIT_LABEL to this machine: they are recorded in the manifest, and nothing here keeps a job within them yet."
say 'Anyone who can change the workflow of the repository can run code on this machine as this user: keep that user without administrator rights and without access to what you do not lend.'
say 'The registration token is for one registration: unset SF_RUNNER_TOKEN in the shell where you set it.'
