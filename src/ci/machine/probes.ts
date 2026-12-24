import { randomBytes } from 'node:crypto'

import type { SamplingPlan } from './sampling'

/**
 * The catalogue of what the analysis of a lent machine asks it (#1420, FR-CIP-006, AC-1: "the machine is unchanged after it"). It is a closed list of
 * literals of this release: each probe is a command that only reads, written out in full, and **nothing that comes from the machine, the manifest or
 * the developer ever enters one** (the one thing the developer chooses, the SSH alias, is an argument of `ssh`, never of a remote command; the only
 * values built into a script are the nonce, the number of samples and the pause between them, which this release generates and validates).
 *
 * The list is closed twice. A probe holds one whole command and no variable part, and `checkReadOnly` accepts a script only when each of its commands
 * is, to the character, one of the forms the catalogue allows: no redirection but `2>/dev/null`, no pipe, no substitution, no package manager, no
 * `sudo`, no command that writes, starts, stops or installs. The transport runs the check on every script before it starts `ssh`
 * (`sshArgs`, `remote.ts`), so that the claim does not rest on a reader of this file.
 *
 * Every probe is `optional` in the sense that matters for a lent machine: a command that is not there (127), a service that is not running or a
 * permission that is refused (docker, for one) is a fact the report states ("not installed", "not readable"), never a failure of the analysis.
 */

export type ProbePlatform = 'linux' | 'macos'

export interface Probe {
  /** Names the frame of its output: lowercase letters, digits, `.` and `-`. */
  id: string
  /** One command, written out. It holds no single quote (the script is wrapped in single quotes) and nothing built at run time. */
  command: string
  /** What it reads, for the consent text and the docs. */
  what: string
  /**
   * A command that can stop answering (a daemon that hangs, a very large history) comes after the sampling, so that it can only cost what it reads
   * and never the samples, which the analysis exists for.
   */
  slow: boolean
}

export const PROBE_ID_PATTERN = /^[a-z0-9.-]{1,32}$/

/** The id of the frames of one sample of the load, which come as many times as there are samples. */
export const SAMPLE_PROBE_ID = 'sample'

/** A single-use token that frames the output of a session. It is generated here, never read from anywhere, and holds hex digits only. */
export const NONCE_PATTERN = /^[0-9a-f]{24}$/
export const newNonce = (): string => randomBytes(12).toString('hex')

/** The first session, which tells what the machine is before the catalogue of its kind is chosen. */
export const IDENTIFY_PROBE: Probe = { id: 'identify', command: 'uname -srm', what: 'the kernel, its release and the architecture', slow: false }

/** The home directory and the root, the two filesystems a CI job writes to. */
const DISK_COMMAND = 'df -Pk / "$HOME"'

/**
 * The processes, with the name **last**: on macOS `ps` cuts a name to 16 characters when another column follows it (`/opt/homebrew/opt` for a daemon
 * started by its full path), so a name that is not the last column is lost. The two numbers come first and are read from the left (`parse.ts`).
 */
const PS_LINUX = 'ps -eo pcpu=,pmem=,comm='
const PS_MACOS = 'ps -axo pcpu=,pmem=,comm='

/**
 * The number of processes the account may run. `ulimit -u` is not a builtin of dash, which is `/bin/sh` on Debian and Ubuntu ("Illegal option -u",
 * status 2), so on Linux the kernel is asked through the one line of a file that says it, which any shell can print. macOS's `/bin/sh` has the builtin.
 */
const HOST_PROCS_LINUX: Probe = {
  id: 'host-procs',
  command: 'grep "^Max processes" /proc/self/limits',
  what: 'the number of processes the account may run (the limit the kernel sets, from /proc/self/limits)',
  slow: false
}
const HOST_PROCS_MACOS: Probe = { id: 'host-procs', command: 'ulimit -u', what: 'the number of processes the account may run', slow: false }

/**
 * The containers Docker runs. Podman is deliberately not asked: the first `podman ps` of a rootless account creates its storage (`~/.local/share/containers`,
 * a runtime directory) and leaves a pause process behind, which is a change to the machine. A running Podman container has a `conmon` process, which the
 * process list already shows (`parse.ts`).
 */
const DOCKER_PROBE: Probe = { id: 'docker', command: 'docker ps --format "{{.Image}}"', what: 'the images of the running Docker containers (when Docker answers)', slow: true }

const sharedHostingProbes = (hostProcs: Probe): readonly Probe[] => [
  { id: 'host-cpanel', command: 'test -e /usr/local/cpanel', what: 'whether cPanel is installed', slow: false },
  { id: 'host-plesk', command: 'test -e /usr/local/psa', what: 'whether Plesk is installed', slow: false },
  { id: 'host-directadmin', command: 'test -e /usr/local/directadmin', what: 'whether DirectAdmin is installed', slow: false },
  { id: 'host-cloudlinux', command: 'test -e /etc/cloudlinux-release', what: 'whether the system is CloudLinux', slow: false },
  { id: 'host-cagefs', command: 'test -d /var/cagefs', what: 'whether accounts are jailed with CageFS', slow: false },
  { id: 'host-shell', command: 'echo "$SHELL"', what: 'the login shell of the account (a restricted one says shared hosting)', slow: false },
  hostProcs,
  { id: 'host-homes', command: 'ls -d /home/*/public_html', what: 'how many accounts keep a public_html directory (only the count is kept)', slow: false },
  { id: 'host-vhosts', command: 'ls -d /var/www/vhosts/*', what: 'how many virtual hosts a panel keeps (only the count is kept)', slow: false }
]

/** The hosting signals that do not depend on the system: they run wherever a shell does. */
const HOSTING_COMMON_IDS: readonly string[] = ['host-shell', 'host-procs']

export const LINUX_PROBES: readonly Probe[] = [
  { id: 'nproc', command: 'nproc', what: 'the number of cores this account may use', slow: false },
  { id: 'nproc-all', command: 'nproc --all', what: 'the number of cores the machine has', slow: false },
  { id: 'meminfo', command: 'head -n 5 /proc/meminfo', what: 'the total, free and available memory', slow: false },
  { id: 'disk', command: DISK_COMMAND, what: 'the size and the free space of the root and of the home directory', slow: false },
  { id: 'processes', command: PS_LINUX, what: 'the names of the running processes and their use (never their arguments, which can hold secrets)', slow: false },
  { id: 'listening', command: 'ss -ltnH', what: 'the TCP ports that listen (no process name)', slow: false },
  ...sharedHostingProbes(HOST_PROCS_LINUX),
  { id: 'services', command: 'systemctl list-units --type=service --state=running --no-pager --plain --no-legend', what: 'the services that run', slow: true },
  DOCKER_PROBE,
  {
    id: 'sysstat',
    command: 'for f in /var/log/sa/sa[0-3][0-9] /var/log/sysstat/sa[0-3][0-9]; do test -f "$f" && sar -q -i 3600 -f "$f"; done',
    what: 'the hourly load of the days sysstat kept, when it is installed',
    slow: true
  }
]

export const MACOS_PROBES: readonly Probe[] = [
  { id: 'cores', command: 'sysctl -n hw.logicalcpu', what: 'the number of logical cores', slow: false },
  { id: 'memsize', command: 'sysctl -n hw.memsize', what: 'the total memory', slow: false },
  { id: 'vmstat', command: 'vm_stat', what: 'the free memory', slow: false },
  { id: 'disk', command: DISK_COMMAND, what: 'the size and the free space of the root and of the home directory', slow: false },
  { id: 'processes', command: PS_MACOS, what: 'the names of the running processes and their use (never their arguments, which can hold secrets)', slow: false },
  {
    id: 'listening',
    command: 'netstat -anL',
    what: 'the TCP ports that listen (the queue of each listening socket and its local address: no connection, no remote address, no process)',
    slow: false
  },
  ...sharedHostingProbes(HOST_PROCS_MACOS).filter((probe) => HOSTING_COMMON_IDS.includes(probe.id)),
  DOCKER_PROBE
]

/**
 * What `sf ci machine verify` reads of a Linux machine (#1423): whether the limits of the commitment are in effect on the service of its runner. A second
 * catalogue, closed the same way: every command is written out in full, reads and changes nothing, and holds nothing from the machine, the manifest or the
 * developer. The service is named by a **pattern** (`actions.runner.*.service`), not by a name built from the repository and the label, so that no value ever
 * enters a command: the machine's own answer says which services exist, and the engine picks the one of the label from it (`verify.ts`).
 *
 * - `show` reads what systemd holds for the loaded runner services: `systemctl show` takes a pattern, and a pattern matches the units that are loaded (the
 *   runner of a machine that was never started may not be), which the engine reports as such.
 * - `units` and `drop-ins` read the folder of the unit files and of the limits drop-in, which is what the machine has written even when the service is not loaded.
 * - `cgroup` reads the files of the kernel that hold the limits of the running service: what systemd asked for is one thing, what the kernel applies is the other.
 * - `listener` reads the `Runner.Listener` processes (`ps` selects them by name, and prints a number, a niceness and a cgroup: no argument and no other process).
 *   `Nice=` is applied by systemd when the service starts, so the unit cannot say what runs: the process can. A runner outside every service (started by hand, in a
 *   container, another project's) is in the cgroup of no service, which the same answer shows.
 */
const SERVICE_PATTERN = 'actions.runner.*.service'
const SERVICE_PROPERTIES = [
  'Id',
  'LoadState',
  'ActiveState',
  'SubState',
  'Result',
  'NeedDaemonReload',
  'DropInPaths',
  'CPUQuotaPerSecUSec',
  'MemoryMax',
  'MemorySwapMax',
  'OOMPolicy',
  'TasksMax',
  'Nice',
  'CPUWeight',
  'IOSchedulingClass'
]
const CGROUP_FILES = ['cpu.max', 'memory.max', 'memory.swap.max', 'pids.max', 'cpu.weight']

export const VERIFY_IDENTIFY: Probe = { id: 'identify', command: 'uname -srm', what: 'the kernel, its release and the architecture', slow: false }

export const VERIFY_PROBES: readonly Probe[] = [
  { id: 'cgroup2', command: 'test -e /sys/fs/cgroup/cgroup.controllers', what: 'whether the machine uses the unified cgroup hierarchy (cgroup v2)', slow: false },
  { id: 'systemd', command: 'systemctl --version', what: 'the version of systemd', slow: false },
  { id: 'units', command: `ls -d /etc/systemd/system/${SERVICE_PATTERN}`, what: 'the names of the services of GitHub runners that are installed', slow: false },
  {
    id: 'drop-ins',
    command: `grep -H "" /etc/systemd/system/actions.runner.*.service.d/saasfoundry-limits.conf`,
    what: 'the limits files this CLI renders, as they are written on the machine',
    slow: false
  },
  {
    id: 'show',
    command: `systemctl show --no-pager --property=${SERVICE_PROPERTIES.join(',')} "${SERVICE_PATTERN}"`,
    what: 'what systemd holds for the services of runners that are loaded: their state, their limits and their priority',
    slow: false
  },
  {
    id: 'cgroup',
    command: `grep -H "" ${CGROUP_FILES.map((file) => `/sys/fs/cgroup/system.slice/actions.runner.*.service/${file}`).join(' ')}`,
    what: 'the limits the kernel applies to the running services of runners (their cgroup files)',
    slow: false
  },
  {
    id: 'listener',
    command: 'ps -ww -C Runner.Listener -o pid=,ni=,cgroup=',
    what: 'the number, the niceness and the cgroup of the processes named Runner.Listener (the runner itself: never their arguments, which can hold secrets, and no other process)',
    slow: false
  }
]

/** The script of the one session of `verify`: the machine's system, then the catalogue above. */
export function verifyScript(nonce: string): string {
  return [VERIFY_IDENTIFY, ...VERIFY_PROBES].map((probe) => frame(probe.id, probe.command, nonce)).join('; ')
}

/** Every command of the verification, for the consent text: what would run, written out, in the order it runs. */
export const plannedVerifyCommands = (): string[] => [VERIFY_IDENTIFY.command, ...VERIFY_PROBES.map((probe) => probe.command)]

/** A command of the verification catalogue as the one form it may take, character for character: nothing else of its shape is accepted. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const VERIFY_FORMS: readonly RegExp[] = VERIFY_PROBES.map((probe) => new RegExp(`^${escapeRegExp(probe.command)}$`))

/** What one sample of the load reads: the same line, in the form each system gives it. */
export const SAMPLE_COMMANDS: Record<ProbePlatform, string> = { linux: 'cat /proc/loadavg', macos: 'sysctl -n vm.loadavg' }

export const probesOf = (platform: ProbePlatform): readonly Probe[] => (platform === 'linux' ? LINUX_PROBES : MACOS_PROBES)

/** One probe as it runs: its begin marker, the command with its error stream dropped, then its end marker carrying the status of the command. */
export function frame(id: string, command: string, nonce: string): string {
  if (!PROBE_ID_PATTERN.test(id)) throw new Error('A probe id holds lowercase letters, digits, "." and "-".')
  if (!NONCE_PATTERN.test(nonce)) throw new Error('The nonce is 24 hexadecimal digits.')
  return `echo "@@SF:BEGIN:${nonce}:${id}"; ${command} 2>/dev/null; echo "@@SF:END:${nonce}:${id}:$?"`
}

/** The script of the first session. */
export const identifyScript = (nonce: string): string => frame(IDENTIFY_PROBE.id, IDENTIFY_PROBE.command, nonce)

/**
 * The script of the second session: what the machine is, then the samples of its load, then the probes that can be slow. It is built from the
 * catalogue, the nonce and a plan whose integers the CLI validated: the pause is a number of seconds and the samples are written out one after the
 * other, so that no loop variable or arithmetic exists in it.
 */
export function factsScript(platform: ProbePlatform, nonce: string, plan: SamplingPlan): string {
  const probes = probesOf(platform)
  const steps = probes.filter((probe) => !probe.slow).map((probe) => frame(probe.id, probe.command, nonce))
  const samples = Array.from({ length: plan.count }, (_unused, index) => {
    const sample = frame(SAMPLE_PROBE_ID, SAMPLE_COMMANDS[platform], nonce)
    return index === plan.count - 1 ? sample : `${sample}; sleep ${plan.intervalSeconds}`
  })
  const slow = probes.filter((probe) => probe.slow).map((probe) => frame(probe.id, probe.command, nonce))
  return [...steps, ...samples, ...slow].join('; ')
}

/** Every command of the catalogue of a platform, for the consent text: what would run, written out, in the order it runs. */
export function plannedCommands(platform: ProbePlatform, plan: SamplingPlan): string[] {
  const probes = probesOf(platform)
  return [
    IDENTIFY_PROBE.command,
    ...probes.filter((probe) => !probe.slow).map((probe) => probe.command),
    `${SAMPLE_COMMANDS[platform]} (${plan.count} times, ${plan.intervalSeconds} seconds apart)`,
    ...probes.filter((probe) => probe.slow).map((probe) => probe.command)
  ]
}

/**
 * The only forms a command of a script may take. Each is matched against the whole command, so that an argument or a flag that is not listed makes
 * the command refused: `ps` is only ever `pcpu=,pmem=,comm=`, `systemctl` is only ever `list-units`, `docker` is only ever `ps` with a format, `sar`
 * never takes `-o`, `sysctl` never takes `-w`, and nothing writes, starts, stops or installs.
 */
const ALLOWED_FORMS: readonly RegExp[] = [
  /^uname -srm$/,
  /^nproc( --all)?$/,
  /^cat \/proc\/loadavg$/,
  /^head -n 5 \/proc\/meminfo$/,
  /^df -Pk \/ "\$HOME"$/,
  /^ps -(eo|axo) pcpu=,pmem=,comm=$/,
  /^systemctl list-units --type=service --state=running --no-pager --plain --no-legend$/,
  /^ss -ltnH$/,
  /^docker ps --format "\{\{\.Image\}\}"$/,
  /^sar -q -i 3600 -f "\$f"$/,
  /^sysctl -n (hw\.logicalcpu|hw\.memsize|vm\.loadavg)$/,
  /^vm_stat$/,
  /^netstat -anL$/,
  /^test -[ed] \/[A-Za-z0-9_./-]+$/,
  /^test -f "\$f"$/,
  /^ls -d \/[A-Za-z0-9_./*-]+$/,
  /^ulimit -u$/,
  /^grep "\^Max processes" \/proc\/self\/limits$/,
  /^sleep [0-9]{1,3}$/,
  /^echo "\$SHELL"$/,
  /^echo "@@SF:(BEGIN|END):[0-9a-f]{24}:[a-z0-9.-]{1,32}(:\$\?)?"$/,
  ...VERIFY_FORMS
]

/** The one loop of the catalogue: over the files sysstat keeps, named by a glob of two absolute directories. */
const LOOP_HEADER = /^for f in (\/[A-Za-z0-9_./[\]*-]+)( \/[A-Za-z0-9_./[\]*-]+)*$/

const REDIRECT_TO_NULL = ' 2>/dev/null'

export interface ReadOnlyVerdict {
  ok: boolean
  /** The commands, or the pieces, that are not one of the allowed forms. */
  refused: string[]
}

/**
 * Whether a script is made only of the read-only forms of the catalogue. The script is cut at `;` and `&&` (a quoted string of the forms holds
 * neither), a trailing `2>/dev/null` is set aside, the `do` of the one loop is set aside, and each command must be one of `ALLOWED_FORMS`, the header
 * of the loop, or `done`. Anything else is refused: a redirection that writes, a pipe, a background `&`, a substitution, a backtick, a backslash, a
 * line break, a quote, a command that is not listed, or a listed one with an argument that is not.
 */
export function checkReadOnly(script: string): ReadOnlyVerdict {
  const refused: string[] = []
  if (typeof script !== 'string' || script.trim() === '') return { ok: false, refused: ['(empty)'] }
  if (/[\n\r`\\<|']/.test(script) || script.includes('$(') || script.includes('${')) refused.push('(a line break, a quote, a backtick, a backslash, a pipe, an input redirection or a substitution)')
  const withoutNull = script.split(REDIRECT_TO_NULL).join('')
  if (withoutNull.includes('>')) refused.push('(an output redirection that is not 2>/dev/null)')
  if (withoutNull.split('&&').join('').includes('&')) refused.push('(a background or a lone ampersand)')
  if (refused.length > 0) return { ok: false, refused }

  for (const segment of script.split(';')) {
    const text = segment.trim()
    if (text === '') continue
    for (const part of text.split(' && ')) {
      let command = part.trim()
      if (command.endsWith(REDIRECT_TO_NULL)) command = command.slice(0, -REDIRECT_TO_NULL.length).trim()
      if (command.startsWith('do ')) command = command.slice(3).trim()
      const allowed = command === 'done' || LOOP_HEADER.test(command) || ALLOWED_FORMS.some((form) => form.test(command))
      if (!allowed) refused.push(command)
    }
  }
  return { ok: refused.length === 0, refused }
}
