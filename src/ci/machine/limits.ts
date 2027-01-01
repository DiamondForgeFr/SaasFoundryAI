import type { CiCommitment } from '../../types'
import { isGithubRunnerLabel, isMachineLabel, isReservedResourceId } from '../resources'

/**
 * The system limits of a lent machine's runner (#1423, FR-CIP-008, AC-1): the caps and the priority that its owner committed to, written as a systemd drop-in
 * for the service of the runner, by a script that the developer reads and runs with `sudo` on the machine. **The CLI renders the script and applies nothing**:
 * the kit of `sf ci machine join --as runner` runs as an ordinary user and has no administrator rights, and a drop-in under `/etc/systemd/system` needs them, so
 * the part that needs `sudo` is a second script of its own, short enough to read in a minute, holding no token and reading nothing from the network.
 *
 * **What is enforced, and by what.** Only Linux with systemd and the unified cgroup hierarchy (cgroup v2) can hold a process to a number of cores and an amount of
 * memory, which is why a Mac and a Windows machine join only through an executor (`join.ts`, the constraint `runner-limits`). The commitment gives:
 *
 * | Commitment | Directive | Documented in |
 * | --- | --- | --- |
 * | `maxCores` | `CPUQuota=<cores x 100>%` | systemd.resource-control(5): "use values > 100% for allotting CPU time on more than one CPU" |
 * | `maxMemoryGb` | `MemoryMax=<MiB>M`, `MemorySwapMax=0` and `OOMPolicy=continue` | "If memory usage cannot be contained under the limit, out-of-memory killer is invoked inside the unit" |
 * | a cap | `TasksMax=` (below) | "the maximum number of tasks that may be created in the unit" (the `pids` controller) |
 * | `lowPriority` | `Nice=19`, `CPUWeight=1`, `IOSchedulingClass=idle` | systemd.exec(5): `Nice=` takes -20 to 19; `IOSchedulingClass=` takes `realtime`, `best-effort` or `idle` |
 *
 * `https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html`, `.../systemd.exec.html` (read on 2026-12-23) and `.../systemd.service.html`
 * (read on 2026-12-24). Four choices that the
 * pages leave to this file:
 *
 * - **`CPUWeight=1`, not `idle`.** The page documents `idle` for `CPUWeight=` without saying since which version of systemd, and a line a version does not know is
 *   ignored with a warning in the journal. The range 1 to 10000 is documented (the kernel default is 100), so the lowest weight is the one that holds everywhere
 *   the unified hierarchy does. `verify` says it when the machine did not take it.
 * - **`TasksMax=`** is not in the commitment, but a runner that has a cap and no limit on its tasks can still exhaust the process table of a machine that serves
 *   others (a fork bomb of a job). It is derived: 1024 tasks per committed core (threads count as tasks), at least 4096.
 * - **`MemoryMax=` in whole MiB**, from the gigabytes of the commitment (the suffix `M` is documented, base 1024): a fraction of a gigabyte never reaches systemd as
 *   a decimal. A cap under 64 MiB is refused: no runner starts inside it.
 * - **`OOMPolicy=continue`**, with every memory cap. A job that passes `MemoryMax=` has a process killed by the kernel (the step fails with exit code 137, "Killed"), and
 *   systemd.service(5) says what the unit then does: `continue` logs it and the unit keeps running, `stop` (the default, `DefaultOOMPolicy=`) terminates the unit's
 *   processes and "the service ultimately ends up in the oom-kill failed state", `kill` kills every process of the unit. Left at the default, one greedy job would take
 *   the whole service out of the CI until somebody started it again by hand (measured on a real machine, systemd 255: `Result=oom-kill`, `ActiveState=failed`, no
 *   restart). The directive is documented "Added in version 243": an older systemd ignores it, and `verify` says so (it reads `OOMPolicy` and `Result`). What the
 *   kernel kills is its choice, by the score of each process: the runner starts every process of a job's steps with `oom_score_adj` 500, a value its job can change
 *   with the variable `PIPELINE_JOB_OOMSCOREADJ`, so that "the agent" is protected by extension (`src/Runner.Sdk/ProcessInvoker.cs`, `DecreaseProcessPriority`, at the
 *   tag the kit pins), while `Runner.Listener` (measured at 0 on a real machine) and `Runner.Worker`, which the listener starts as a "high priority" process
 *   (`JobDispatcher.cs`), are not lowered. A job made of many small processes could in theory still cost the listener, which the kernel may take if it is the largest
 *   process of the unit; nothing here changes that, and the docs say it.
 *
 * **The unit.** The service the runner installs is `actions.runner.<owner>-<repository>.<runner name>.service` in `/etc/systemd/system`: the name is
 * `actions.runner.{0}.{1}.service` (`src/Runner.Listener/Configuration/SystemdControlManager.cs`), with every character of the repository outside
 * `[0-9a-zA-Z._-]` replaced by `-` and the runner name after it, cut with a random suffix past 150 characters (`ServiceControlManager.cs`: `MaxServiceNameLength`).
 * `./svc.sh install` writes the unit file, runs `systemctl daemon-reload`, **enables** the unit and writes its name in the file `.service` of the runner folder; it
 * **never starts it**, and `./svc.sh start` is `systemctl start` (`src/Misc/layoutbin/systemd.svc.sh.template`, at the tag the kit pins). GitHub documents the
 * commands, and a customised service, at
 * https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application. A name that would be cut is refused here, so that the
 * script never has to guess one; the script itself reads the name from `.service` and stops unless it is the one it was rendered for, whatever the case of its
 * letters (GitHub does not tell an owner or a repository by the case of its name, and the service keeps the case the runner was registered with): it then works on the
 * name the machine holds.
 *
 * **The drop-in.** `/etc/systemd/system/<unit>.d/saasfoundry-limits.conf`: systemd.unit(5) says that "along with a unit file `foo.service`, a drop-in directory
 * `foo.service.d/` may exist", that "all files with the suffix .conf" in it are merged, and that those in `/etc/` win over the other directories. The page does not
 * say what a drop-in does when its unit file does not exist, so the script runs **after** `./svc.sh install`, never before it. It changes nothing in the unit file
 * that `svc.sh` wrote, and it is taken off by removing that one file and reloading systemd (`limitsRemovalSteps`): the folder around it is not removed, because it
 * may hold drop-ins that are not this script's.
 *
 * **A later drop-in wins.** systemd reads the drop-ins of a unit in the order of their file names, and a value set by a later one overrides an earlier one (and a
 * file of `/etc` overrides a file of the same name in another folder). A file that sorts after `saasfoundry-limits.conf` and sets the same directive therefore wins
 * over this one, and the script cannot see every such file. It does not try: `sf ci machine verify` reads what systemd holds for the service, and a value that another
 * drop-in changed shows there as a difference. The script says so, and `verify` is the proof.
 *
 * **The order of the steps, and what happens when one is not run.** `./svc.sh install` first (the unit exists, is enabled and is not running), then this script,
 * then `./svc.sh start`: the service starts capped, and a job never runs before the limits are in place. The weak point is stated, not hidden: `install` enables
 * the unit, so a machine that reboots between `install` and this script starts the runner without limits, and a limits script that is never run leaves the runner
 * uncapped whenever somebody starts it. Nothing here can stop that (systemd has no "start only with a drop-in"), so `sf ci machine verify` reads what the service
 * really has and says the difference, and the printed steps put the script right after the `install`, in one block, chained with `&&` (`SERVICE_STEPS_CHAIN`) so that
 * `start` does not run when the script failed.
 *
 * **What the limits do not cover** (the docs say it too): a container that a job starts runs under the Docker daemon, not under the service, so it escapes the cgroup
 * of the runner. The workflow holds its PostgreSQL service container to half of the caps (`--cpus`, `--memory`); any other container is outside the limits.
 */

/** The longest name of a service the runner keeps whole (`MaxServiceNameLength` of the runner for Linux and macOS). */
export const SERVICE_NAME_MAX_LENGTH = 150

/** The smallest memory cap that is rendered, in MiB. */
export const MIN_MEMORY_MAX_MIB = 64

/** The tasks the unit may create when the commitment caps something: 1024 per committed core, and at least 4096. */
export const TASKS_PER_CORE = 1024
export const TASKS_FLOOR = 4096

export const LIMIT_KEYS = ['CPUQuota', 'MemoryMax', 'MemorySwapMax', 'OOMPolicy', 'TasksMax', 'Nice', 'CPUWeight', 'IOSchedulingClass'] as const
export type LimitKey = (typeof LIMIT_KEYS)[number]

/** One directive of the drop-in, as written: the key and its value. */
export interface SystemLimit {
  key: LimitKey
  value: string
}

/** A value of the commitment that cannot become a limit, or a name that cannot go into the script. The message names the kind of value and never the value. */
export class LimitsError extends Error {}

/** What each directive of a value looks like: nothing but what the commitment gives can be written into the script. */
const VALUE_PATTERNS: Readonly<Record<LimitKey, RegExp>> = {
  CPUQuota: /^[1-9][0-9]{0,6}%$/,
  MemoryMax: /^[1-9][0-9]{0,9}M$/,
  MemorySwapMax: /^0$/,
  OOMPolicy: /^continue$/,
  TasksMax: /^[1-9][0-9]{0,8}$/,
  Nice: /^19$/,
  CPUWeight: /^1$/,
  IOSchedulingClass: /^idle$/
}

/** What the commitment of a machine asks of the service of its runner, in the order it is written. Empty when it asks for no cap and no priority. */
export function systemLimitsOf(commitment: CiCommitment | undefined): SystemLimit[] {
  if (commitment === undefined) return []
  const limits: SystemLimit[] = []
  const cores = commitment.maxCores
  // whole percents: a fraction of a core is a multiple of one percent, and 0.29 x 100 is not 29 in floating point
  if (cores !== undefined) limits.push({ key: 'CPUQuota', value: `${Math.round(cores * 100)}%` })
  if (commitment.maxMemoryGb !== undefined) {
    const mib = Math.floor(commitment.maxMemoryGb * 1024)
    if (!Number.isFinite(mib) || mib < MIN_MEMORY_MAX_MIB) throw new LimitsError(`the memory cap is under ${MIN_MEMORY_MAX_MIB} MiB: no runner starts inside it.`)
    // OOMPolicy=continue goes with every memory cap: without it systemd stops the whole service when the kernel kills a process of a job that passed the cap
    limits.push({ key: 'MemoryMax', value: `${mib}M` }, { key: 'MemorySwapMax', value: '0' }, { key: 'OOMPolicy', value: 'continue' })
  }
  if (cores !== undefined || commitment.maxMemoryGb !== undefined) limits.push({ key: 'TasksMax', value: String(Math.max(TASKS_FLOOR, TASKS_PER_CORE * Math.ceil(cores ?? 0))) })
  if (commitment.lowPriority === true) limits.push({ key: 'Nice', value: '19' }, { key: 'CPUWeight', value: '1' }, { key: 'IOSchedulingClass', value: 'idle' })
  for (const { key, value } of limits) if (!VALUE_PATTERNS[key].test(value)) throw new LimitsError(`the value of ${key} does not hold.`)
  return limits
}

/** What a cap or a priority of the commitment means for the service, in words, for the preview of the join. */
const MEANING: Readonly<Record<LimitKey, string>> = {
  CPUQuota: 'at most this much CPU time, 100% being one core',
  MemoryMax: 'the processes of the service are killed by the kernel past this memory',
  MemorySwapMax: 'no swap',
  OOMPolicy: 'a job past the memory cap is killed alone, with exit code 137; the service stays up and takes the next job',
  TasksMax: 'at most this many processes and threads',
  Nice: 'lowest scheduling priority',
  CPUWeight: 'the lowest share of the CPU when the machine is busy (the default is 100)',
  IOSchedulingClass: 'disk access only when nothing else asks for it'
}

/** The directives as a person reads them, one per line. */
export function limitsLines(limits: readonly SystemLimit[]): string[] {
  return limits.map(({ key, value }) => `  ${key}=${value}  (${MEANING[key]})`)
}

/** The directives as the drop-in holds them. */
export function dropInBody(limits: readonly SystemLimit[]): string {
  return ['[Service]', ...limits.map(({ key, value }) => `${key}=${value}`)].join('\n')
}

/** Where the drop-in lives, relative to the folder of the unit files of the system. */
export const DROP_IN_FILE = 'saasfoundry-limits.conf'
export const UNIT_FOLDER = '/etc/systemd/system'

/**
 * How the limits are taken off again: the one file this script wrote, then a reload (the service is restarted after). The folder `<service>.d` is left alone: it may
 * hold drop-ins that are not this script's. `service` is the name in the file `.service` of the runner folder.
 */
export const limitsRemovalSteps = (service = '<service>'): string[] => [`sudo rm ${UNIT_FOLDER}/${service}.d/${DROP_IN_FILE}`, 'sudo systemctl daemon-reload']

/**
 * The three steps of a runner whose commitment has limits, in one line. Each one runs only when the one before it succeeded, so that the service is never started
 * after a limits script that failed (typed one by one, a failure of the second does not stop the third).
 */
export const SERVICE_STEPS_CHAIN = 'sudo ./svc.sh install && sudo sh <the limits script> && sudo ./svc.sh start'

const QUOTABLE = /^[A-Za-z0-9_.-]+$/
const OWNER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}$/

export interface LimitsInput {
  label: string
  repository: { owner: string; name: string }
  limits: readonly SystemLimit[]
}

/**
 * The name the runner gives its service for a repository and a runner name: `actions.runner.<owner>-<repository>.<name>.service`. A name past 150 characters is cut
 * by the runner with a random suffix, so it is not one this release can write down: it is refused, and the label is to be shorter.
 */
export function runnerServiceName(owner: string, repository: string, label: string): string {
  if (!OWNER.test(owner) || !REPOSITORY.test(repository) || repository === '.' || repository === '..') throw new LimitsError('the repository does not hold.')
  if (!isMachineLabel(label) || isReservedResourceId(label) || isGithubRunnerLabel(label) || !QUOTABLE.test(label)) throw new LimitsError('the label of the machine does not hold.')
  const name = `actions.runner.${owner}-${repository}.${label}.service`
  if (name.length > SERVICE_NAME_MAX_LENGTH) {
    throw new LimitsError(
      `the service of this runner would be named with more than ${SERVICE_NAME_MAX_LENGTH} characters, which the runner shortens with a random suffix: record the machine under a shorter label.`
    )
  }
  return name
}

/** A control character, DEL, a C1 control, or a character that reorders text: none of them goes into a script that a terminal prints. */
const MOVES_A_TERMINAL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/

/** A tag that no line of the drop-in can be: the heredoc of the script ends at it and nowhere else. */
const HEREDOC_END = 'SF_LIMITS_END'

/**
 * The script that writes the drop-in, or a refusal. Pure: it reads nothing, runs nothing and contacts nothing; the same input gives the same bytes. Four validated
 * values are quoted into it (the label, the name of the service, and the directives, each of a closed shape), and everything else is a constant of this file.
 */
export function renderLimitsScript(input: LimitsInput): string {
  const { label, repository, limits } = input
  if (limits.length === 0) throw new LimitsError('there is no limit to apply.')
  for (const { key, value } of limits) {
    if (!(LIMIT_KEYS as readonly string[]).includes(key) || !VALUE_PATTERNS[key].test(value)) throw new LimitsError('a limit does not hold.')
  }
  const unit = runnerServiceName(repository.owner, repository.name, label)
  if (!QUOTABLE.test(unit)) throw new LimitsError('the name of the service does not hold.')
  const lines = [
    '#!/bin/sh',
    `# Apply the caps and the priority that the owner of the machine labelled ${label} committed to, to the systemd service of its GitHub runner.`,
    '# Rendered by sf ci machine join. Run it ON that machine, with sudo, from the folder of the runner, AFTER ./svc.sh install and BEFORE ./svc.sh start. Read it first:',
    '# nothing here runs on its own, and nothing in it was run for you.',
    '#',
    '# What it does:',
    '#   1. stops unless it runs as root (sudo), on a Linux system with systemd and the unified cgroup hierarchy (cgroup v2), where systemd applies these limits;',
    '#   2. reads the name of the service in the file .service of the folder it runs in (./svc.sh install wrote it there), and stops unless it is the name below (the case of',
    '#      its letters does not count: GitHub does not tell it apart), the unit file is installed and runs from this folder, the folder has no line break in its name, and',
    '#      the service is not running, starting or stopping;',
    `#   3. writes ONE file, ${UNIT_FOLDER}/<service>.d/${DROP_IN_FILE} (a systemd drop-in: it changes nothing in the unit file that svc.sh wrote), then`,
    '#      runs systemctl daemon-reload so that systemd reads it (if that fails it says what was written and what to do, and the service must not be started).',
    '# What it does not do: start, stop, enable or disable a service, take a token, read or write anything on the network, or touch any other file.',
    '#',
    '# The limits, from the commitment recorded in the manifest of the project (never an address, a user or a credential):',
    ...limitsLines(limits).map((line) => `# ${line}`),
    ...(limits.some(({ key }) => key === 'OOMPolicy')
      ? [
          '#',
          '# OOMPolicy=continue goes with the memory cap: a job that passes MemoryMax has a process killed by the kernel (its step fails with exit code 137, "Killed" in the log).',
          "# With systemd's default, OOMPolicy=stop, the whole service is stopped after that and takes no more job until somebody starts it again by hand; with continue only that",
          '# job is lost, and the service takes the next one. systemd documents it, since version 243, in systemd.service(5): https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html'
        ]
      : []),
    '#',
    '# The order matters. ./svc.sh install enables the service and does not start it; run this script right after it, then ./svc.sh start: the service starts with the',
    '# limits. Chain them so that start does not run when this script failed: sudo ./svc.sh install && sudo sh <this script> && sudo ./svc.sh start.',
    '# If this script is never run, the service is not capped, and it starts at the next boot of the machine, because install enabled it.',
    '# systemd reads the drop-ins of a service in the order of their file names, and a later one wins: a file that sorts after the one written here and sets the same',
    '# directive overrides it, and this script cannot see every such file. sf ci machine verify reads what systemd holds for the service, and is the proof.',
    `# To take the limits off again, remove this one file (not the folder: it may hold other drop-ins), then reload: ${limitsRemovalSteps().join(', then ')} (and restart the service).`,
    '# Not covered: a container that a job starts runs under the Docker daemon, outside the cgroup of this service, so these limits do not hold it.',
    '#',
    '# systemd documents the directives at https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html and',
    '# https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html, and drop-ins at https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html.',
    '# GitHub documents the service of the runner at',
    '# https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application',
    '',
    'set +x',
    'set -eu',
    'umask 022',
    '',
    `SF_LABEL='${label}'`,
    `SF_UNIT='${unit}'`,
    '',
    'sf_say() { printf \'%s\\n\' "$*"; }',
    'sf_stop() { printf \'sf limits: %s\\n\' "$*" >&2; exit 1; }',
    '',
    '# 1. who runs it, and on what',
    `[ "$(id -u)" -eq 0 ] || sf_stop 'run this with sudo: it writes a file under ${UNIT_FOLDER}.'`,
    `[ "$(uname -s)" = Linux ] || sf_stop 'this script is for a Linux machine with systemd.'`,
    "command -v systemctl >/dev/null 2>&1 || sf_stop 'systemctl was not found: this script is for a machine that runs systemd.'",
    "[ -r /sys/fs/cgroup/cgroup.controllers ] || sf_stop 'this machine does not use the unified cgroup hierarchy (cgroup v2), where systemd applies MemoryMax, MemorySwapMax, TasksMax and CPUWeight: nothing was written. Drive the machine through an executor instead (sf ci machine join <label> --as executor).'",
    '',
    '# 2. which service, and that it can still be limited before it runs',
    "[ -f ./svc.sh ] && [ -f ./.service ] || sf_stop 'run it from the folder of the runner (the one that holds svc.sh), after sudo ./svc.sh install: the file .service is not here.'",
    'sf_found=$(cat ./.service)',
    '# the service keeps the case of the owner and of the repository the runner was registered with, and GitHub does not tell it apart: compare the letters without it, then use the name the machine holds',
    `[ "$(printf '%s' "$sf_found" | LC_ALL=C tr 'A-Z' 'a-z')" = "$(printf '%s' "$SF_UNIT" | LC_ALL=C tr 'A-Z' 'a-z')" ] || sf_stop "the service of this runner is not the one this script was rendered for ($SF_UNIT): run it in the folder of the runner of the machine $SF_LABEL."`,
    'SF_UNIT=$sf_found',
    `sf_file="${UNIT_FOLDER}/$SF_UNIT"`,
    '[ -f "$sf_file" ] || sf_stop "$SF_UNIT is not installed: run sudo ./svc.sh install first."',
    'sf_here=$(pwd -P)',
    "sf_nl='",
    "'",
    '# a line break in the name of the folder would turn the one name compared below into several (grep -F reads a pattern per line)',
    'case "$PWD$sf_here" in',
    '  *"$sf_nl"*) sf_stop "the folder of the runner has a line break in its name: nothing was written. Move the runner to a folder whose name has none, or register it again there." ;;',
    'esac',
    'grep -Fxq "WorkingDirectory=$PWD" "$sf_file" || grep -Fxq "WorkingDirectory=$sf_here" "$sf_file" || sf_stop "$SF_UNIT does not run from this folder: run this script in the folder of the runner it was installed from."',
    '# any state but inactive, failed or unknown is a service that runs, starts or stops: activating and deactivating count (is-active --quiet answers for active only)',
    'sf_state=$(systemctl is-active "$SF_UNIT" || true)',
    'case "$sf_state" in',
    '  inactive | failed | unknown) ;;',
    '  *) sf_stop "$SF_UNIT is $sf_state, so it takes jobs, or is about to, without these limits: stop it (sudo ./svc.sh stop), wait until it is inactive, run this script again, then start it (sudo ./svc.sh start)." ;;',
    'esac',
    '',
    '# 3. the drop-in, and the reload that makes systemd read it',
    'sf_dir="$sf_file.d"',
    'mkdir -p "$sf_dir"',
    `sf_conf="$sf_dir/${DROP_IN_FILE}"`,
    `cat > "$sf_conf" <<'${HEREDOC_END}'`,
    dropInBody(limits),
    HEREDOC_END,
    'chmod 644 "$sf_conf"',
    'if ! systemctl daemon-reload; then',
    `  sf_stop "the limits file $sf_conf was written, but systemctl daemon-reload failed, so systemd has not read it and the service is not limited. Do not start the service. Run sudo systemctl daemon-reload yourself and read what it says; or take the file off again with sudo rm $sf_conf, then sudo systemctl daemon-reload."`,
    'fi',
    '',
    'sf_say "Limits written for $SF_UNIT in $sf_conf:"',
    ...limits.map(({ key, value }) => `sf_say '  ${key}=${value}'`),
    "sf_say 'Start the service now, from this folder:  sudo ./svc.sh start'",
    'sf_say "Then, from the computer that holds the project:  sf ci machine verify $SF_LABEL"'
  ]
  const script = `${lines.join('\n')}\n`
  if (MOVES_A_TERMINAL.test(script)) throw new LimitsError('the script holds a character that moves a terminal.')
  return script
}
