#!/bin/sh
# Apply the caps and the priority that the owner of the machine labelled builder committed to, to the systemd service of its GitHub runner.
# Rendered by sf ci machine join. Run it ON that machine, with sudo, from the folder of the runner, AFTER ./svc.sh install and BEFORE ./svc.sh start. Read it first:
# nothing here runs on its own, and nothing in it was run for you.
#
# What it does:
#   1. stops unless it runs as root (sudo), on a Linux system with systemd and the unified cgroup hierarchy (cgroup v2), where systemd applies these limits;
#   2. reads the name of the service in the file .service of the folder it runs in (./svc.sh install wrote it there), and stops unless it is the name below (the case of
#      its letters does not count: GitHub does not tell it apart), the unit file is installed and runs from this folder, the folder has no line break in its name, and
#      the service is not running, starting or stopping;
#   3. writes ONE file, /etc/systemd/system/<service>.d/saasfoundry-limits.conf (a systemd drop-in: it changes nothing in the unit file that svc.sh wrote), then
#      runs systemctl daemon-reload so that systemd reads it (if that fails it says what was written and what to do, and the service must not be started).
# What it does not do: start, stop, enable or disable a service, take a token, read or write anything on the network, or touch any other file.
#
# The limits, from the commitment recorded in the manifest of the project (never an address, a user or a credential):
#   CPUQuota=200%  (at most this much CPU time, 100% being one core)
#   MemoryMax=4096M  (the processes of the service are killed by the kernel past this memory)
#   MemorySwapMax=0  (no swap)
#   OOMPolicy=continue  (a job past the memory cap is killed alone, with exit code 137; the service stays up and takes the next job)
#   TasksMax=4096  (at most this many processes and threads)
#   Nice=19  (lowest scheduling priority)
#   CPUWeight=1  (the lowest share of the CPU when the machine is busy (the default is 100))
#   IOSchedulingClass=idle  (disk access only when nothing else asks for it)
#
# OOMPolicy=continue goes with the memory cap: a job that passes MemoryMax has a process killed by the kernel (its step fails with exit code 137, "Killed" in the log).
# With systemd's default, OOMPolicy=stop, the whole service is stopped after that and takes no more job until somebody starts it again by hand; with continue only that
# job is lost, and the service takes the next one. systemd documents it, since version 243, in systemd.service(5): https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html
#
# The order matters. ./svc.sh install enables the service and does not start it; run this script right after it, then ./svc.sh start: the service starts with the
# limits. Chain them so that start does not run when this script failed: sudo ./svc.sh install && sudo sh <this script> && sudo ./svc.sh start.
# If this script is never run, the service is not capped, and it starts at the next boot of the machine, because install enabled it.
# systemd reads the drop-ins of a service in the order of their file names, and a later one wins: a file that sorts after the one written here and sets the same
# directive overrides it, and this script cannot see every such file. sf ci machine verify reads what systemd holds for the service, and is the proof.
# To take the limits off again, remove this one file (not the folder: it may hold other drop-ins), then reload: sudo rm /etc/systemd/system/<service>.d/saasfoundry-limits.conf, then sudo systemctl daemon-reload (and restart the service).
# Not covered: a container that a job starts runs under the Docker daemon, outside the cgroup of this service, so these limits do not hold it.
#
# systemd documents the directives at https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html and
# https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html, and drop-ins at https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html.
# GitHub documents the service of the runner at
# https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application

set +x
set -eu
umask 022

SF_LABEL='builder'
SF_UNIT='actions.runner.example-project.builder.service'

sf_say() { printf '%s\n' "$*"; }
sf_stop() { printf 'sf limits: %s\n' "$*" >&2; exit 1; }

# 1. who runs it, and on what
[ "$(id -u)" -eq 0 ] || sf_stop 'run this with sudo: it writes a file under /etc/systemd/system.'
[ "$(uname -s)" = Linux ] || sf_stop 'this script is for a Linux machine with systemd.'
command -v systemctl >/dev/null 2>&1 || sf_stop 'systemctl was not found: this script is for a machine that runs systemd.'
[ -r /sys/fs/cgroup/cgroup.controllers ] || sf_stop 'this machine does not use the unified cgroup hierarchy (cgroup v2), where systemd applies MemoryMax, MemorySwapMax, TasksMax and CPUWeight: nothing was written. Drive the machine through an executor instead (sf ci machine join <label> --as executor).'

# 2. which service, and that it can still be limited before it runs
[ -f ./svc.sh ] && [ -f ./.service ] || sf_stop 'run it from the folder of the runner (the one that holds svc.sh), after sudo ./svc.sh install: the file .service is not here.'
sf_found=$(cat ./.service)
# the service keeps the case of the owner and of the repository the runner was registered with, and GitHub does not tell it apart: compare the letters without it, then use the name the machine holds
[ "$(printf '%s' "$sf_found" | LC_ALL=C tr 'A-Z' 'a-z')" = "$(printf '%s' "$SF_UNIT" | LC_ALL=C tr 'A-Z' 'a-z')" ] || sf_stop "the service of this runner is not the one this script was rendered for ($SF_UNIT): run it in the folder of the runner of the machine $SF_LABEL."
SF_UNIT=$sf_found
sf_file="/etc/systemd/system/$SF_UNIT"
[ -f "$sf_file" ] || sf_stop "$SF_UNIT is not installed: run sudo ./svc.sh install first."
sf_here=$(pwd -P)
sf_nl='
'
# a line break in the name of the folder would turn the one name compared below into several (grep -F reads a pattern per line)
case "$PWD$sf_here" in
  *"$sf_nl"*) sf_stop "the folder of the runner has a line break in its name: nothing was written. Move the runner to a folder whose name has none, or register it again there." ;;
esac
grep -Fxq "WorkingDirectory=$PWD" "$sf_file" || grep -Fxq "WorkingDirectory=$sf_here" "$sf_file" || sf_stop "$SF_UNIT does not run from this folder: run this script in the folder of the runner it was installed from."
# any state but inactive, failed or unknown is a service that runs, starts or stops: activating and deactivating count (is-active --quiet answers for active only)
sf_state=$(systemctl is-active "$SF_UNIT" || true)
case "$sf_state" in
  inactive | failed | unknown) ;;
  *) sf_stop "$SF_UNIT is $sf_state, so it takes jobs, or is about to, without these limits: stop it (sudo ./svc.sh stop), wait until it is inactive, run this script again, then start it (sudo ./svc.sh start)." ;;
esac

# 3. the drop-in, and the reload that makes systemd read it
sf_dir="$sf_file.d"
mkdir -p "$sf_dir"
sf_conf="$sf_dir/saasfoundry-limits.conf"
cat > "$sf_conf" <<'SF_LIMITS_END'
[Service]
CPUQuota=200%
MemoryMax=4096M
MemorySwapMax=0
OOMPolicy=continue
TasksMax=4096
Nice=19
CPUWeight=1
IOSchedulingClass=idle
SF_LIMITS_END
chmod 644 "$sf_conf"
if ! systemctl daemon-reload; then
  sf_stop "the limits file $sf_conf was written, but systemctl daemon-reload failed, so systemd has not read it and the service is not limited. Do not start the service. Run sudo systemctl daemon-reload yourself and read what it says; or take the file off again with sudo rm $sf_conf, then sudo systemctl daemon-reload."
fi

sf_say "Limits written for $SF_UNIT in $sf_conf:"
sf_say '  CPUQuota=200%'
sf_say '  MemoryMax=4096M'
sf_say '  MemorySwapMax=0'
sf_say '  OOMPolicy=continue'
sf_say '  TasksMax=4096'
sf_say '  Nice=19'
sf_say '  CPUWeight=1'
sf_say '  IOSchedulingClass=idle'
sf_say 'Start the service now, from this folder:  sudo ./svc.sh start'
sf_say "Then, from the computer that holds the project:  sf ci machine verify $SF_LABEL"
