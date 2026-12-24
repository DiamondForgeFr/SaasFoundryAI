#!/bin/sh
# Register this machine as a self-hosted runner of one GitHub repository. Rendered by sf ci machine join for the machine labelled builder.
# Run it ON that machine, as an ordinary user, never as root. Read it first: nothing here runs on its own, and nothing in it was run for you.
#
# What it does:
#   1. stops unless it runs as an ordinary user on the machine the label names;
#   2. reads the registration token from the environment variable SF_RUNNER_TOKEN and unsets that variable at once: it never takes it as an argument, never prints it,
#      and stops if a variable of the runner itself (ACTIONS_RUNNER_INPUT_...) is set, since it would change what is registered;
#   3. downloads the runner release it names, checks its SHA-256 against the value pinned below, and only then unpacks it in your home folder;
#   4. registers the runner with the repository under the label, through the config.sh of the runner;
#   5. says how to remove the runner again, which is to be done BEFORE the repository is made public.
# What it does not do: use sudo, install a service, or apply the caps and the priority of the commitment to the machine (that is the second script that
# sf ci machine join prints, which you run with sudo; the last words below give the order). It leaves nothing outside the folder it creates in your home
# folder, and a temporary one it removes.
#
# GitHub documents the runner and its registration token (valid for one hour) at
#   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/add-runners
#   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application
#   https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/remove-runners

set +x
set -eu
umask 077

# --- the values: the one part that differs from one machine to another ---
KIT_LABEL='builder'
KIT_REPO_OWNER='example'
KIT_REPO_NAME='project'
KIT_RUNNER_VERSION='2.339.1'
KIT_WANT_ARCH='x64'
kit_sha256_for() {
  case "$1" in
    linux-x64) printf '%s' '54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f' ;;
    linux-arm64) printf '%s' 'e281e58381a03c67a5f4387b0323ac57c879e24872a46e14570b1ef0690f49d0' ;;
    *) return 1 ;;
  esac
}
# --- end of the values ---

kit_say() { printf '%s\n' "$*"; }
kit_stop() { printf 'sf runner kit: %s\n' "$*" >&2; exit 1; }

# 1. the registration token comes first of all. The variable that holds it is exported to every program started from the shell it was set in, so it is
# copied into a variable of this script and unset on the next line, before this script starts any program: none of them is started with it.
unset token
token=${SF_RUNNER_TOKEN:-}
unset SF_RUNNER_TOKEN

# 2. who runs it, and where
[ "$(id -u)" -ne 0 ] || kit_stop 'do not run this as root: the runner refuses it, and a job must never run as root. Run it as an ordinary user that is meant to run the CI jobs.'
[ "$(uname -s)" = Linux ] || kit_stop 'this kit covers Linux machines only: a Mac or a Windows machine joins through an executor, because nothing can hold a runner there to the cores and the memory it is lent with.'
kit_os=linux
case "$(uname -m)" in
  x86_64 | amd64) kit_arch=x64 ;;
  aarch64 | arm64) kit_arch=arm64 ;;
  *) kit_stop 'this kit covers x64 and arm64 machines only.' ;;
esac
if [ -n "$KIT_WANT_ARCH" ] && [ "$kit_arch" != "$KIT_WANT_ARCH" ]; then
  kit_stop "this is not the machine recorded under the label $KIT_LABEL (that one is $KIT_WANT_ARCH, this one is $kit_arch): run the kit on the machine the label names."
fi

# 3. what the machine needs, and the options of the runner that must not be left in the environment. The runner reads its options from variables named
# like ACTIONS_RUNNER_INPUT_ (REPLACE, URL, LABELS...), whatever the case: one that is set would change what is registered, so the kit stops, and names
# the variable and never what it holds.
for kit_tool in curl tar mktemp cut env sed; do
  command -v "$kit_tool" >/dev/null 2>&1 || kit_stop "$kit_tool is needed and was not found on this machine."
done
kit_inputs=$(env | sed -n 's/^\([Aa][Cc][Tt][Ii][Oo][Nn][Ss]_[Rr][Uu][Nn][Nn][Ee][Rr]_[Ii][Nn][Pp][Uu][Tt]_[A-Za-z0-9_]*\)=.*$/\1/p')
if [ -n "$kit_inputs" ]; then
  set -- $kit_inputs
  kit_stop "the runner reads its options from variables named like ACTIONS_RUNNER_INPUT_, and these are set in your environment: $*. Each one changes what is registered, and nothing in this script says so: unset it and run the kit again."
fi

# 4. the token: only its shape is checked, and nothing says what was found
[ -n "$token" ] || kit_stop 'SF_RUNNER_TOKEN is not set. Put the registration token of the repository in it (in bash or zsh: read -rs SF_RUNNER_TOKEN, then export SF_RUNNER_TOKEN), and run the kit again. The token expires after one hour.'
[ "${#token}" -le 512 ] || kit_stop 'SF_RUNNER_TOKEN is too long to be a registration token: it must hold the token alone.'
case $token in
  *[!A-Za-z0-9._~+/=-]*) kit_stop 'SF_RUNNER_TOKEN holds characters that a registration token does not have: it must hold the token alone, nothing else of what you copied.' ;;
esac

# 5. where the runner goes
kit_sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    kit_stop 'neither sha256sum nor shasum was found: the download cannot be checked.'
  fi
}
[ -n "${HOME:-}" ] && [ -d "$HOME" ] || kit_stop 'HOME is not set to a folder: the runner is unpacked in your home folder.'
kit_nl='
'
# a line break in the name of the home folder gives the runner folder one, and the unit file of its service cannot name such a folder
case "$HOME" in
  *"$kit_nl"*) kit_stop 'the name of your home folder has a line break in it: the runner is unpacked there, and its service could not be installed. Nothing was done.' ;;
esac
kit_dir="$HOME/actions-runner-$KIT_LABEL"
if [ -e "$kit_dir" ] || [ -L "$kit_dir" ]; then
  kit_stop "a folder named actions-runner-$KIT_LABEL is already there in your home folder: this kit never reuses or replaces one. See what it is, remove it yourself if it is an earlier attempt, and run the kit again."
fi
kit_asset="actions-runner-$kit_os-$kit_arch-$KIT_RUNNER_VERSION.tar.gz"
kit_url="https://github.com/actions/runner/releases/download/v$KIT_RUNNER_VERSION/$kit_asset"
kit_expected=$(kit_sha256_for "$kit_os-$kit_arch") || kit_stop "no checksum is pinned for $kit_os $kit_arch."
kit_work=$(mktemp -d "${TMPDIR:-/tmp}/sf-runner.XXXXXXXX") || kit_stop 'a temporary folder could not be created.'
trap 'rm -rf "$kit_work"' EXIT
trap 'exit 1' HUP INT TERM

# 6. download, check, unpack
kit_say "Downloading $kit_asset (runner version $KIT_RUNNER_VERSION)..."
curl --fail --silent --show-error --location --proto '=https' --output "$kit_work/$kit_asset" "$kit_url" || kit_stop "the download failed. You can take the runner from the repository settings instead (Settings, Actions, Runners, New self-hosted runner) and register it there."
kit_actual=$(kit_sha256_of "$kit_work/$kit_asset")
[ "$kit_actual" = "$kit_expected" ] || kit_stop "the checksum of the download is not the one pinned for runner $KIT_RUNNER_VERSION: nothing was unpacked. Do not use that file. Take the runner from the repository settings instead (Settings, Actions, Runners, New self-hosted runner)."
mkdir "$kit_dir"
tar -xzf "$kit_work/$kit_asset" -C "$kit_dir"

# 7. register: the token goes to the runner through its environment, never through an argument
cd "$kit_dir"
kit_repo_url="https://github.com/$KIT_REPO_OWNER/$KIT_REPO_NAME"
kit_say "Registering $KIT_LABEL with $KIT_REPO_OWNER/$KIT_REPO_NAME..."
ACTIONS_RUNNER_INPUT_TOKEN="$token" ./config.sh --unattended --url "$kit_repo_url" --name "$KIT_LABEL" --labels "$KIT_LABEL" || kit_stop "the registration failed (a token is valid for one hour and for one registration). The folder was left as it is: remove it before you run the kit again."
unset token

kit_say ''
kit_say "The runner is registered as $KIT_LABEL, but it is not running yet. The commitment of this machine has caps or a priority, so its service is installed, limited and only then started, in this order, from $kit_dir:"
kit_say '  1. sudo ./svc.sh install "$(id -un)"   (installs and enables the service; it does not start it)'
kit_say '  2. sudo sh <the limits script>         (the second script that sf ci machine join printed: save it on this machine, read it, run it from this folder)'
kit_say '  3. sudo ./svc.sh start'
kit_say '  In one line, so that 3 never runs when 2 failed (typed one by one, a failure of 2 does not stop 3):'
kit_say '  sudo ./svc.sh install "$(id -un)" && sudo sh <the limits script> && sudo ./svc.sh start'
kit_say "Do not start the service before step 2: it would take jobs without the limits. Step 1 enables the service, so a machine that restarts before step 2 starts the runner uncapped, and so does a step 2 that is never run. From the computer that holds the project, sf ci machine verify $KIT_LABEL says what the service has."
kit_say 'The runner registers under the label of the machine, beside the labels GitHub gives every self-hosted runner: a workflow written by sf ci generate asks for [self-hosted, <label>].'
kit_say 'Anyone who can change the workflow of the repository can run code on this machine as this user: keep that user without administrator rights and without access to what you do not lend.'
kit_say 'The registration token is for one registration: unset SF_RUNNER_TOKEN in the shell where you set it, so that nothing started from that shell (the runner and its service included) inherits it.'
kit_say ''
kit_say "To remove this runner (from the folder $kit_dir):"
kit_say '  sudo ./svc.sh stop        (only if you installed its service)'
kit_say '  sudo ./svc.sh uninstall'
kit_say '  ./config.sh remove        (it asks for a removal token: paste it there, never on a command line)'
kit_say 'GitHub gives the removal token, which expires, under Settings, Actions, Runners, this runner, Remove. If this machine cannot be reached, use Force remove this runner on that page.'
kit_say 'Remove this runner BEFORE you make the repository public: a runner left registered on a public repository runs the code of the pull requests of any fork.'
