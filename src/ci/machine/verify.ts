import { frameOf, parseIdentity, splitFrames, stateOf, type Frame } from './parse'
import { newNonce, verifyScript } from './probes'
import type { RemoteFailure, RemoteRunner } from './remote'
import type { LimitKey, SystemLimit } from './limits'
import type { AnalysisConsent } from './analysis'

/**
 * `sf ci machine verify` (#1423, FR-CIP-008, AC-1): is what the owner committed to **in effect** on the service of the runner? Over SSH, with the same consent as
 * `analyze`, with the read-only commands of a closed catalogue (`probes.ts`, `VERIFY_PROBES`), it reads what systemd holds for the services of GitHub runners and
 * what the kernel applies to the running ones, compares it with the limits the commitment gives (`systemLimitsOf`), and answers "in effect" or the exact difference.
 * This module is the engine, with no command around it: it takes a runner, builds nothing before the consent, and returns data (`verify-run.ts` prints it).
 *
 * **It never says "in effect" on a guess.** A value that is not read, or that is not in a shape this release knows, is a difference ("not read"), never a pass: the
 * formats of `systemctl show` and of the cgroup files are written from the documentation and from the source of systemd, and a machine that prints one this release
 * does not know is reported as it is, not trusted. Every property that has a limit is read twice, from what systemd holds and from what the kernel applies, and
 * both must say what the commitment says. A service that is not running is a difference too: it takes no job, so it breaks nothing, but nothing is in effect on it.
 *
 * **What the machine says is data.** The command that finds the service is a pattern, so no name ever enters a command; the services named in the answer are the
 * ones whose name has the shape of a runner's service (`actions.runner.<repository>.<runner name>.service`, a closed charset). **The service that is verified is the
 * one whose name is the one this repository gives the runner of the label** (`runnerServiceName`, the name the limits script was rendered for, matched by its exact
 * spelling first and, failing that, without regard to the case of its letters, which GitHub does not tell apart): a runner of
 * the same label that belongs to another repository has another name, is never verified and never makes a pass; it is reported as information (`homonyms`). Every
 * value is parsed to a number or to a word of a small vocabulary; free text is never kept.
 *
 * **What it cannot tell, and what it reads instead.** `Nice=` and `IOSchedulingClass=` are applied by systemd when the service **starts**, so a service started
 * before they were written and then reloaded holds them in its unit and not in its process. The niceness is therefore read from the process too: the
 * `Runner.Listener` of the service (a descendant of its main process, so it inherits what systemd applied), found by its name and its cgroup; one that carries
 * another niceness, or none that can be found, is a difference that asks for a restart. The I/O class has no reading that names no process (`ionice` takes a
 * process number, which would have to enter a command), so it is inferred from the niceness, which the same drop-in sets at the same moment: the docs say so.
 * A runner outside every service is outside every limit: a `Runner.Listener` that is in the cgroup of no runner service is a difference of its own, whether it was
 * started by hand (`./run.sh`), runs in a container (the host sees the processes of its containers), or is another project's runner: the machine does not say which, and
 * neither does the report. The processes are the ones the account of the SSH session can see (a machine that hides the processes of others hides them from it), and
 * more than 64 of them is not read.
 */

export type VerifyFailure = RemoteFailure | 'timeout' | 'no-answer'

/** One thing the commitment says and the machine does not, as a person reads it: what is read, what is expected, what was found. Built from typed values only. */
export interface Difference {
  /** A stable name of what differs, for a script: `cgroup2`, `service`, `listener`, `reload`, `cpu`, `memory`, `swap`, `tasks`, `nice`, `weight`, `io`, with a `-kernel` suffix for what the kernel applies. */
  id: string
  /** The unit it is about, absent for what concerns the machine (no cgroup v2, no runner service). */
  unit?: string
  expected: string
  found: string
}

export interface VerifiedUnit {
  unit: string
  /** `loaded` and `active` as systemd says them, or `null` when the service is not loaded (so that systemd holds nothing about it). */
  state: { load: string; active: string; sub: string } | null
  /** What the drop-in written by the limits script holds on this machine, whatever the state of the service. */
  dropIn: 'matches' | 'differs' | 'absent'
  differences: Difference[]
}

export interface VerifyReport {
  label: string
  /** The exact name of the service that was looked for: `actions.runner.<owner>-<repository>.<label>.service`. */
  unit: string
  /** The limits the commitment gives, which is what was looked for. */
  expected: SystemLimit[]
  systemd: number | null
  /** The service verified, when the machine has it (at most one). */
  units: VerifiedUnit[]
  /** Information, never a difference: services of a runner of the same label that belong to another repository. They are not verified, and nothing is said of their limits. */
  homonyms: string[]
  /** Every difference, the machine's and the units', in the order they are read. Empty: in effect. */
  differences: Difference[]
}

export type VerifyOutcome =
  | { status: 'no-consent' }
  | { status: 'unreachable'; failure: VerifyFailure }
  | { status: 'unsupported'; system: 'windows' | 'macos' | 'other' }
  | { status: 'interrupted' }
  | { status: 'in-effect' | 'differs'; report: VerifyReport }

export interface VerifyOptions {
  label: string
  /** The exact name of the service of this runner for this repository (`runnerServiceName`): the one service that is verified. */
  unit: string
  /** What the commitment asks of the service: never empty (a commitment with no limit has nothing to verify, and the command says so before it connects). */
  expected: readonly SystemLimit[]
  consent: AnalysisConsent
  /** Builds the transport. It is called after the consent and not before. */
  runner: () => RemoteRunner
  nonce?: () => string
}

const SESSION_TIMEOUT_MS = 60_000

function failureOf(result: { failure: RemoteFailure | null; timedOut: boolean }): VerifyFailure {
  if (result.timedOut) return 'timeout'
  return result.failure ?? 'no-answer'
}

// ── what the machine said, as typed values ─────────────────────────────────

/** The name of a runner's service: `actions.runner.<repository>.<runner name>.service`. The repository part may hold dots, the runner name never does. */
const UNIT_NAME = /^actions\.runner\.[A-Za-z0-9._-]{1,120}\.([A-Za-z0-9_-]{1,63})\.service$/
const MAX_UNITS = 32

/** The runner name a service is registered under, or `null` for a name that is not the shape of a runner's service. */
export function runnerNameOf(unit: string): string | null {
  return UNIT_NAME.exec(unit)?.[1] ?? null
}

const lineList = (frame: Frame | undefined): string[] => (frame === undefined || frame.text === '' ? [] : frame.text.split('\n'))

/** The services whose unit file is installed: the names in the folder of the unit files, of the shape of a runner's. `null` when the probe did not answer. */
export function parseUnits(frame: Frame | undefined): string[] | null {
  const state = stateOf(frame)
  if (state === 'missing' || state === 'interrupted' || state === 'absent') return null
  const names = new Set<string>()
  for (const line of lineList(frame)) {
    const name = /^\/etc\/systemd\/system\/([A-Za-z0-9._-]{1,200})$/.exec(line.trim())?.[1]
    if (name !== undefined && runnerNameOf(name) !== null) names.add(name)
    if (names.size >= MAX_UNITS) break
  }
  // `ls -d` of a pattern that matches nothing fails: that is "no runner service is installed", which is an answer
  return [...names]
}

/** The version of systemd: the first number of the first line of `systemctl --version`. */
export function parseSystemdVersion(frame: Frame | undefined): number | null {
  if (frame === undefined || stateOf(frame) !== 'ok') return null
  const match = /^systemd ([0-9]{1,4})(?:\s|$)/.exec(lineList(frame)[0]?.trim() ?? '')
  return match === null ? null : Number(match[1])
}

/** A number of systemd or of the kernel, or "none" for a limit that is not set (`infinity`, `max`, `[not set]`, the largest unsigned integer), or `null` for what is neither. */
export type Quantity = number | 'none' | null

const NO_LIMIT = new Set(['infinity', 'max', '[not set]', '18446744073709551615'])

export function quantityOf(text: string | undefined): Quantity {
  if (text === undefined) return null
  const value = text.trim()
  if (NO_LIMIT.has(value)) return 'none'
  if (!/^[0-9]{1,20}$/.test(value)) return null
  const number = Number(value)
  // past what a number holds exactly (8 PiB, 2^53 tasks) is no limit that a commitment gives
  return Number.isSafeInteger(number) ? number : 'none'
}

const TIME_UNITS: Readonly<Record<string, number>> = { us: 1, ms: 1000, s: 1_000_000, min: 60_000_000, h: 3_600_000_000, d: 86_400_000_000, w: 604_800_000_000 }

/** A span as `systemctl show` prints it (`2s`, `1s 500ms`, `1min 30s`, `infinity`), in microseconds. */
export function timespanOf(text: string | undefined): Quantity {
  if (text === undefined) return null
  const value = text.trim()
  if (NO_LIMIT.has(value)) return 'none'
  const parts = value.split(/\s+/)
  if (parts.length === 0 || parts.length > 8) return null
  let total = 0
  for (const part of parts) {
    const match = /^([0-9]{1,12}(?:\.[0-9]{1,6})?)(us|ms|s|min|h|d|w)$/.exec(part)
    if (match === null) return null
    total += Number(match[1]) * TIME_UNITS[match[2]]
  }
  return Number.isFinite(total) ? Math.round(total) : null
}

/** What systemd holds for one loaded service. A property that was not printed, or is not in a shape this release knows, is `undefined`. */
export interface ShownUnit {
  unit: string
  load: string | undefined
  active: string | undefined
  sub: string | undefined
  needDaemonReload: boolean | undefined
  /** How the last run of the service ended, as systemd says it (`success`, `oom-kill`, `exit-code`...). */
  result: string | undefined
  dropIns: number
  cpuQuota: Quantity | undefined
  memoryMax: Quantity | undefined
  memorySwapMax: Quantity | undefined
  /** What systemd does with the unit when the kernel kills one of its processes for lack of memory. */
  oomPolicy: 'continue' | 'stop' | 'kill' | undefined
  tasksMax: Quantity | undefined
  nice: number | undefined
  cpuWeight: Quantity | undefined
  ioClass: 'idle' | 'other' | undefined
}

const STATE_WORD = /^[a-z-]{1,24}$/

const PROPERTY_LINE = /^([A-Za-z]{1,32})=(.{0,1024})$/

/**
 * The blocks of `systemctl show` for a pattern: one per unit, separated by an empty line, each with its `Id=`. A block whose id is not a runner's service is
 * left out, and so is the whole answer when a block names two ids (a format this release does not know is never read as another). `null` when nothing was read.
 */
export function parseShow(frame: Frame | undefined): ShownUnit[] | null {
  const state = stateOf(frame)
  if (state === 'missing' || state === 'interrupted' || state === 'absent') return null
  const shown: ShownUnit[] = []
  const blocks: string[][] = [[]]
  for (const line of lineList(frame)) {
    if (line.trim() === '') {
      if (blocks[blocks.length - 1].length > 0) blocks.push([])
      continue
    }
    blocks[blocks.length - 1].push(line)
  }
  for (const block of blocks) {
    if (block.length === 0) continue
    const properties = new Map<string, string>()
    for (const line of block) {
      const match = PROPERTY_LINE.exec(line)
      if (match === null) continue
      if (match[1] === 'Id' && properties.has('Id')) return null
      properties.set(match[1], match[2])
    }
    const unit = properties.get('Id')?.trim()
    if (unit === undefined || runnerNameOf(unit) === null) continue
    const word = (key: string): string | undefined => {
      const value = properties.get(key)?.trim()
      return value !== undefined && STATE_WORD.test(value) ? value : undefined
    }
    const reload = properties.get('NeedDaemonReload')?.trim()
    const policy = properties.get('OOMPolicy')?.trim()
    const nice = properties.get('Nice')?.trim()
    const io = properties.get('IOSchedulingClass')?.trim()
    shown.push({
      unit,
      load: word('LoadState'),
      active: word('ActiveState'),
      sub: word('SubState'),
      needDaemonReload: reload === 'yes' ? true : reload === 'no' ? false : undefined,
      result: word('Result'),
      oomPolicy: policy === 'continue' || policy === 'stop' || policy === 'kill' ? policy : undefined,
      dropIns: (properties.get('DropInPaths') ?? '').split(/\s+/).filter((path) => /^\/[A-Za-z0-9_./-]{1,300}$/.test(path)).length,
      cpuQuota: properties.has('CPUQuotaPerSecUSec') ? timespanOf(properties.get('CPUQuotaPerSecUSec')) : undefined,
      memoryMax: properties.has('MemoryMax') ? quantityOf(properties.get('MemoryMax')) : undefined,
      memorySwapMax: properties.has('MemorySwapMax') ? quantityOf(properties.get('MemorySwapMax')) : undefined,
      tasksMax: properties.has('TasksMax') ? quantityOf(properties.get('TasksMax')) : undefined,
      nice: nice !== undefined && /^-?[0-9]{1,2}$/.test(nice) ? Number(nice) : undefined,
      cpuWeight: properties.has('CPUWeight') ? quantityOf(properties.get('CPUWeight')) : undefined,
      ioClass: io === 'idle' || io === '3' ? 'idle' : io !== undefined && /^([0-3]|none|best-effort|realtime)$/.test(io) ? 'other' : undefined
    })
    if (shown.length >= MAX_UNITS) break
  }
  return shown
}

/** What the kernel applies to one running service, from its cgroup files. A file that was not read is `undefined`. */
export interface KernelUnit {
  unit: string
  /** Cores: the quota over the period of `cpu.max`, or `none`. */
  cores: Quantity | undefined
  memoryMax: Quantity | undefined
  memorySwapMax: Quantity | undefined
  tasksMax: Quantity | undefined
  cpuWeight: Quantity | undefined
}

const CGROUP_LINE = /^\/sys\/fs\/cgroup\/system\.slice\/(actions\.runner\.[A-Za-z0-9._-]{1,120}\.service)\/(cpu\.max|memory\.max|memory\.swap\.max|pids\.max|cpu\.weight):(.{1,64})$/

/** The limits the kernel applies to the running services of runners. `null` when the probe did not answer at all. */
export function parseCgroup(frame: Frame | undefined): KernelUnit[] | null {
  const state = stateOf(frame)
  if (state === 'missing' || state === 'interrupted' || state === 'absent') return null
  const kernel = new Map<string, KernelUnit>()
  for (const line of lineList(frame)) {
    const match = CGROUP_LINE.exec(line.trim())
    if (match === null || runnerNameOf(match[1]) === null) continue
    if (!kernel.has(match[1]) && kernel.size >= MAX_UNITS) continue
    const entry = kernel.get(match[1]) ?? { unit: match[1], cores: undefined, memoryMax: undefined, memorySwapMax: undefined, tasksMax: undefined, cpuWeight: undefined }
    kernel.set(match[1], entry)
    const value = match[3].trim()
    switch (match[2]) {
      case 'cpu.max': {
        const parts = /^(max|[0-9]{1,15}) ([0-9]{1,10})$/.exec(value)
        const period = parts === null ? 0 : Number(parts[2])
        entry.cores = parts === null || period <= 0 ? null : parts[1] === 'max' ? 'none' : Number(parts[1]) / period
        break
      }
      case 'memory.max':
        entry.memoryMax = quantityOf(value)
        break
      case 'memory.swap.max':
        entry.memorySwapMax = quantityOf(value)
        break
      case 'pids.max':
        entry.tasksMax = quantityOf(value)
        break
      default:
        entry.cpuWeight = quantityOf(value)
    }
  }
  return [...kernel.values()]
}

/** The `key=value` lines of the limits drop-in as the machine holds it, per service. Only a known key with a short value is kept: nothing else of the file is read. */
export function parseDropIns(frame: Frame | undefined): Map<string, Map<string, string>> {
  const dropIns = new Map<string, Map<string, string>>()
  for (const line of lineList(frame)) {
    const match = /^\/etc\/systemd\/system\/(actions\.runner\.[A-Za-z0-9._-]{1,120}\.service)\.d\/saasfoundry-limits\.conf:(.{0,128})$/.exec(line.trim())
    if (match === null || runnerNameOf(match[1]) === null) continue
    const entry = dropIns.get(match[1]) ?? new Map<string, string>()
    dropIns.set(match[1], entry)
    const directive = /^(CPUQuota|MemoryMax|MemorySwapMax|OOMPolicy|TasksMax|Nice|CPUWeight|IOSchedulingClass)=([A-Za-z0-9%]{1,24})$/.exec(match[2].trim())
    if (directive !== null) entry.set(directive[1], directive[2])
  }
  return dropIns
}

/** One `Runner.Listener` process: its number, its niceness, and the service of a runner whose cgroup it is in (`null`: it is in the cgroup of none). */
export interface ListenerProcess {
  pid: number
  /** `null`: the niceness was not printed. */
  nice: number | null
  unit: string | null
}

const MAX_LISTENERS = 64
const LISTENER_LINE = /^\s*([0-9]{1,10})\s+(-?[0-9]{1,2}|-)\s+(\S{1,512})$/
/** The cgroup of a service of the unified hierarchy, as `ps` prints it: `0::/system.slice/<unit>`, possibly with a sub-group. */
const SERVICE_CGROUP = /^0::\/system\.slice\/(actions\.runner\.[A-Za-z0-9._-]{1,120}\.service)(?:\/\S*)?$/

/**
 * The `Runner.Listener` processes the machine runs: `pid, niceness, cgroup` per line. `ps` selects by name, so a process that is not one is never in the answer, and
 * it exits `1` with nothing printed when there is none, which is an answer. A line that is not in that shape is no answer at all (`null`): a format this release does
 * not know is never read as another. More than 64 of them is not read either: a difference, never a list cut short.
 */
export function parseListeners(frame: Frame | undefined): ListenerProcess[] | null {
  if (frame === undefined) return null
  const state = stateOf(frame)
  if (state === 'interrupted' || state === 'absent') return null
  if (state === 'failed' && (frame.exit !== 1 || frame.text !== '')) return null
  const found: ListenerProcess[] = []
  for (const line of lineList(frame)) {
    if (line.trim() === '') continue
    const match = LISTENER_LINE.exec(line)
    if (match === null) return null
    // more processes than this release holds is an answer that was cut: what is not kept cannot be said to be in a service, so nothing is read
    if (found.length >= MAX_LISTENERS) return null
    const unit = SERVICE_CGROUP.exec(match[3])?.[1]
    found.push({ pid: Number(match[1]), nice: match[2] === '-' ? null : Number(match[2]), unit: unit !== undefined && runnerNameOf(unit) !== null ? unit : null })
  }
  return found
}

// ── the comparison ─────────────────────────────────────────────────────────

const MIB = 1024 * 1024

const KEY_ID: Readonly<Record<LimitKey, string>> = {
  CPUQuota: 'cpu',
  MemoryMax: 'memory',
  MemorySwapMax: 'swap',
  OOMPolicy: 'oom',
  TasksMax: 'tasks',
  Nice: 'nice',
  CPUWeight: 'weight',
  IOSchedulingClass: 'io'
}

/** What the commitment says for a directive, as a person reads it. */
function expectedText(limit: SystemLimit): string {
  switch (limit.key) {
    case 'CPUQuota':
      return `${limit.value} (${Number.parseInt(limit.value, 10) / 100} core${Number.parseInt(limit.value, 10) === 100 ? '' : 's'})`
    case 'MemoryMax':
      return `${limit.value.replace(/M$/, '')} MiB`
    case 'MemorySwapMax':
      return 'no swap (0)'
    case 'OOMPolicy':
      return 'continue (a job past the memory cap is killed alone, and the service stays up)'
    case 'IOSchedulingClass':
      return 'idle'
    default:
      return limit.value
  }
}

const NOT_READ = 'not read'

function foundText(key: LimitKey, value: Quantity | 'idle' | 'other' | undefined): string {
  if (value === undefined || value === null) return NOT_READ
  if (value === 'none') return 'no limit'
  if (value === 'idle' || value === 'other') return value === 'idle' ? 'idle' : 'not idle'
  switch (key) {
    case 'CPUQuota':
      return `${Math.round((value / 10_000) * 100) / 100}%`
    case 'MemoryMax':
      return `${Math.round((value / MIB) * 100) / 100} MiB`
    case 'MemorySwapMax':
      return value === 0 ? 'no swap (0)' : `${value} bytes of swap`
    default:
      return String(value)
  }
}

/** Whether a quantity read from the machine is what the directive asks. `null` and `undefined` (not read) are never a match. */
function quantityMeets(expected: number, found: Quantity | undefined): boolean {
  return typeof found === 'number' && found === expected
}

function directiveNumber(limit: SystemLimit): number {
  return Number.parseInt(limit.value, 10)
}

/** The first version of systemd that has `OOMPolicy=` (systemd.service(5): "Added in version 243"). */
const OOM_POLICY_SINCE = 243

/** The id of the difference that a systemd without `OOMPolicy` gives: the only one the limits script is no remedy for, besides the machine's own (`cgroup2`, `listener`). */
export const OOM_VERSION_ID = 'oom-version'

/** The differences between one directive and what systemd holds for the service. `systemd` is the version the machine runs, when it was read. */
function compareShown(limit: SystemLimit, shown: ShownUnit, systemd: number | null): Difference | undefined {
  const base = { id: KEY_ID[limit.key], unit: shown.unit, expected: expectedText(limit) }
  const miss = (value: Quantity | 'idle' | 'other' | undefined): Difference => ({ ...base, found: `${foundText(limit.key, value)} (systemd)` })
  switch (limit.key) {
    case 'CPUQuota':
      return quantityMeets(directiveNumber(limit) * 10_000, shown.cpuQuota) ? undefined : miss(shown.cpuQuota)
    case 'MemoryMax':
      return quantityMeets(directiveNumber(limit) * MIB, shown.memoryMax) ? undefined : miss(shown.memoryMax)
    case 'MemorySwapMax':
      return quantityMeets(0, shown.memorySwapMax) ? undefined : miss(shown.memorySwapMax)
    case 'OOMPolicy':
      if (shown.oomPolicy === 'continue') return undefined
      // a systemd older than 243 has no such setting: it ignores the line of the drop-in, a job past the memory cap stops the whole service, and no script of ours changes that
      if (shown.oomPolicy === undefined && systemd !== null && systemd < OOM_POLICY_SINCE) {
        return {
          ...base,
          id: OOM_VERSION_ID,
          found: `not available: systemd ${systemd} is older than ${OOM_POLICY_SINCE}, which has no OOMPolicy, so a job past the memory cap stops the whole service until somebody starts it again by hand. The limits script cannot fix it: update systemd, or lend this machine through an executor`
        }
      }
      // systemd shows the default (stop) for a unit that sets none; a version that is not known, or a property that was not printed, is "not read"
      return {
        ...base,
        found: `${shown.oomPolicy ?? NOT_READ} (systemd)${shown.oomPolicy === undefined ? '' : ': a job past the memory cap would stop the whole service until somebody starts it again by hand'}`
      }
    case 'TasksMax':
      return quantityMeets(directiveNumber(limit), shown.tasksMax) ? undefined : miss(shown.tasksMax)
    case 'Nice':
      return shown.nice === directiveNumber(limit) ? undefined : { ...base, found: `${shown.nice === undefined ? NOT_READ : shown.nice} (systemd)` }
    case 'CPUWeight':
      return quantityMeets(directiveNumber(limit), shown.cpuWeight) ? undefined : miss(shown.cpuWeight)
    case 'IOSchedulingClass':
      return shown.ioClass === 'idle' ? undefined : miss(shown.ioClass)
  }
}

/** The differences between one directive and what the kernel applies to the running service. `Nice` and the I/O class are not a cgroup file: nothing is read for them. */
function compareKernel(limit: SystemLimit, kernel: KernelUnit | undefined, unit: string): Difference | undefined {
  const base = { id: `${KEY_ID[limit.key]}-kernel`, unit, expected: expectedText(limit) }
  const found = (value: Quantity | undefined): string => (kernel === undefined ? `${NOT_READ} (kernel: no cgroup file)` : `${foundText(limit.key, value)} (kernel)`)
  switch (limit.key) {
    case 'CPUQuota': {
      const cores = kernel?.cores
      if (typeof cores === 'number' && Math.abs(cores - directiveNumber(limit) / 100) < 0.0005) return undefined
      const text = typeof cores === 'number' ? `${Math.round(cores * 10_000) / 100}%` : cores === 'none' ? 'no limit' : NOT_READ
      return { ...base, found: kernel === undefined ? found(undefined) : `${text} (kernel)` }
    }
    case 'MemoryMax':
      return quantityMeets(directiveNumber(limit) * MIB, kernel?.memoryMax) ? undefined : { ...base, found: found(kernel?.memoryMax) }
    case 'MemorySwapMax':
      return quantityMeets(0, kernel?.memorySwapMax) ? undefined : { ...base, found: found(kernel?.memorySwapMax) }
    case 'TasksMax':
      return quantityMeets(directiveNumber(limit), kernel?.tasksMax) ? undefined : { ...base, found: found(kernel?.tasksMax) }
    case 'CPUWeight':
      return quantityMeets(directiveNumber(limit), kernel?.cpuWeight) ? undefined : { ...base, found: found(kernel?.cpuWeight) }
    default:
      return undefined
  }
}

/**
 * The niceness of the running service, read from its `Runner.Listener` (`Nice=` is applied when the service starts, so the unit says what a restart would give, not
 * what runs). Every listener of the service must carry it; none that can be found, or an answer that was not read, is a difference too, because nothing proves it.
 * The I/O class is not read: it is set by the same drop-in at the same moment as the niceness, and has no reading that names no process.
 */
function compareNiceProcess(limit: SystemLimit, unit: string, listeners: readonly ListenerProcess[] | null): Difference | undefined {
  const base = { id: 'nice-kernel', unit, expected: expectedText(limit) }
  if (listeners === null) return { ...base, found: `${NOT_READ} (kernel: the processes were not read), so nothing proves it: restart the service` }
  const own = listeners.filter((process) => process.unit === unit)
  if (own.length === 0) return { ...base, found: `${NOT_READ} (kernel: no Runner.Listener of this service was found), so nothing proves it: restart the service` }
  const wrong = own.find((process) => process.nice !== directiveNumber(limit))
  if (wrong === undefined) return undefined
  return {
    ...base,
    found: `${wrong.nice === null ? NOT_READ : wrong.nice} (kernel: the running Runner.Listener of the service, which started before the limits were written): restart the service`
  }
}

/** Whether the drop-in a machine holds says what the commitment says: every directive present, with its value. */
function dropInState(expected: readonly SystemLimit[], held: Map<string, string> | undefined): VerifiedUnit['dropIn'] {
  if (held === undefined || held.size === 0) return 'absent'
  return expected.every((limit) => held.get(limit.key) === limit.value) ? 'matches' : 'differs'
}

export interface Observed {
  cgroup2: boolean | null
  systemd: number | null
  /** The services whose unit file is installed (`null`: not read). */
  installed: string[] | null
  shown: ShownUnit[] | null
  kernel: KernelUnit[] | null
  dropIns: Map<string, Map<string, string>>
  /** The `Runner.Listener` processes (`null`: not read). */
  listeners: ListenerProcess[] | null
}

/** What the session said, as typed values. */
export function observe(frames: readonly Frame[]): Observed {
  const cgroup = frameOf(frames, 'cgroup2')
  const state = stateOf(cgroup)
  return {
    cgroup2: state === 'ok' ? true : state === 'failed' ? false : null,
    systemd: parseSystemdVersion(frameOf(frames, 'systemd')),
    installed: parseUnits(frameOf(frames, 'units')),
    shown: parseShow(frameOf(frames, 'show')),
    kernel: parseCgroup(frameOf(frames, 'cgroup')),
    dropIns: parseDropIns(frameOf(frames, 'drop-ins')),
    listeners: parseListeners(frameOf(frames, 'listener'))
  }
}

/**
 * The comparison: pure, so that a spec drives every case with typed readings. The one service that is verified is `wanted`, by its name (the exact one, or the one that
 * differs from it only by case, which GitHub does not tell apart), from the unit files and from what systemd has loaded; it must be in effect for the machine to be. A machine that does not have it is a difference, never a pass, whatever other runner
 * services it has: one of the same label that belongs to another repository is listed as information (`homonyms`), and nothing is said of its limits.
 */
export function compareLimits(label: string, wanted: string, expected: readonly SystemLimit[], seen: Observed): VerifyReport {
  const differences: Difference[] = []
  if (seen.cgroup2 !== true) {
    differences.push({
      id: 'cgroup2',
      expected: 'the unified cgroup hierarchy (cgroup v2), where systemd applies these limits',
      found: seen.cgroup2 === false ? 'it is not used on this machine' : NOT_READ
    })
  }
  const known = new Set([...(seen.installed ?? []), ...(seen.shown ?? []).map((entry) => entry.unit)])
  // GitHub does not tell an owner or a repository by the case of its name (github.com/Acme/App and github.com/acme/app are one repository), and the service carries the case
  // the runner was registered with: the name is matched as it is first, and without regard to case when that finds one service. Two services that differ only by case are
  // not told apart: nothing says which is this repository's.
  const sameName = [...known].filter((name) => name.toLowerCase() === wanted.toLowerCase()).sort()
  const exact = sameName.includes(wanted)
  const ambiguous = !exact && sameName.length > 1
  const held = exact ? wanted : sameName.length === 1 ? sameName[0] : undefined
  const present = held !== undefined
  const homonyms = [...known].filter((name) => !sameName.includes(name) && runnerNameOf(name) === label).sort()
  if (!present) {
    differences.push({
      id: 'service',
      expected: `the service ${wanted}, installed and running`,
      found: ambiguous
        ? `${sameName.length} services that differ only by the case of their name (${sameName.join(', ')}): nothing says which one is this repository's, so none was verified`
        : seen.installed === null && seen.shown === null
          ? NOT_READ
          : `none installed (${known.size} other runner service${known.size === 1 ? '' : 's'} found)`
    })
  }
  // a Runner.Listener that is in the cgroup of no runner service is held by none of these limits: started by hand, in a container (the host sees its processes), or the
  // runner of another project. The machine cannot tell which of them it is, and the report does not guess
  const outside = seen.listeners?.filter((process) => process.unit === null) ?? []
  if (seen.listeners === null || outside.length > 0) {
    differences.push({
      id: 'listener',
      expected: 'every runner process runs inside the service of a runner, which is what the limits hold',
      found:
        seen.listeners === null
          ? NOT_READ
          : `${outside.length} Runner.Listener process${outside.length === 1 ? '' : 'es'} outside every runner service (process ${outside.map((process) => process.pid).join(', ')}): started by hand, in a container, or another project's runner. None of these limits holds it: if it is the runner of this machine, stop it and run the runner only as a service`
    })
  }
  const units: VerifiedUnit[] = []
  if (held !== undefined) {
    // from here on, the service is the one the machine holds, by the name it holds it under
    const unit = held
    const shown = seen.shown?.find((entry) => entry.unit === unit)
    const kernel = seen.kernel?.find((entry) => entry.unit === unit)
    const dropIn = dropInState(expected, seen.dropIns.get(unit))
    const found: Difference[] = []
    if (shown === undefined) {
      found.push({
        id: 'service',
        unit,
        expected: 'loaded and running, with the limits',
        found: `not loaded: it has not been started since the machine booted, or systemd does not know it (the limits file on the machine is ${dropIn === 'matches' ? 'as the commitment says' : dropIn === 'differs' ? 'not what the commitment says' : 'absent'}), so it takes no job: ${
          dropIn === 'matches' ? 'start it with sudo ./svc.sh start' : 'it is not limited yet, so put the limits in place first (the steps below), and start it after them, never before'
        }`
      })
    } else {
      // what systemd holds is read first: a service that does not run and holds no limit must not be told to start before the limits are in place
      const gap: Difference[] = []
      if (shown.needDaemonReload !== false) {
        gap.push({
          id: 'reload',
          unit,
          expected: 'what systemd holds is what is written on the machine',
          found: shown.needDaemonReload === true ? 'a unit file or a drop-in changed since systemd read it: sudo systemctl daemon-reload, then restart the service' : NOT_READ
        })
      }
      for (const limit of expected) {
        const difference = compareShown(limit, shown, seen.systemd)
        if (difference !== undefined) gap.push(difference)
      }
      if (shown.load !== 'loaded') found.push({ id: 'service', unit, expected: 'loaded', found: shown.load === undefined ? NOT_READ : shown.load })
      if (shown.active !== 'active' || shown.sub !== 'running') {
        // a service that ended in the oom-kill state says what happened: a job passed the memory cap, the kernel killed a process of it, and systemd (OOMPolicy=stop, the
        // default) stopped the whole service, which takes no job until it is started again
        const killed = shown.result === 'oom-kill' ? 'a job passed the memory cap and the kernel killed it (Result=oom-kill), and the service stopped with it; ' : ''
        found.push({
          id: 'service',
          unit,
          expected: 'running, because limits are applied to a service that runs',
          found: `${shown.active ?? NOT_READ}${shown.sub === undefined ? '' : ` (${shown.sub})`}, so it takes no job: ${killed}${
            gap.some((difference) => difference.id !== OOM_VERSION_ID)
              ? 'it is not limited yet, so put the limits in place first (the steps below), and start it after them, never before'
              : shown.result === 'oom-kill'
                ? 'start it again with sudo ./svc.sh start'
                : 'start it with sudo ./svc.sh start'
          }`
        })
      }
      found.push(...gap)
      // the kernel's own files exist for a running service only; the niceness is read from its process, because systemd applies it when the service starts
      if (shown.active === 'active') {
        for (const limit of expected) {
          const difference = limit.key === 'Nice' ? compareNiceProcess(limit, unit, seen.listeners) : compareKernel(limit, kernel, unit)
          if (difference !== undefined) found.push(difference)
        }
      }
    }
    units.push({
      unit,
      state: shown === undefined ? null : { load: shown.load ?? NOT_READ, active: shown.active ?? NOT_READ, sub: shown.sub ?? NOT_READ },
      dropIn,
      differences: found
    })
  }
  return { label, unit: held ?? wanted, expected: [...expected], systemd: seen.systemd, units, homonyms, differences: [...differences, ...units.flatMap((entry) => entry.differences)] }
}

/**
 * Verify a machine once the developer consented. It never throws on what a machine does: a session that fails, ends early or writes nonsense is an outcome. It
 * throws only when the transport refuses a script (an alias that does not hold, a script that is not read-only), which is a defect of this release.
 */
export async function verifyMachine(options: VerifyOptions): Promise<VerifyOutcome> {
  if ((options.consent as { given?: unknown } | undefined)?.given !== true) return { status: 'no-consent' }
  const runner = options.runner()
  const nonce = (options.nonce ?? newNonce)()
  const result = await runner.run(verifyScript(nonce), { timeoutMs: SESSION_TIMEOUT_MS })
  if (result.failure === 'not-posix') return { status: 'unsupported', system: 'windows' }
  const frames = splitFrames(result.stdout, nonce)
  const identity = parseIdentity(frameOf(frames, 'identify'))
  if (identity === null) return { status: 'unreachable', failure: failureOf(result) }
  if (identity.system !== 'linux') return { status: 'unsupported', system: identity.system }
  if (result.timedOut || result.truncated || frames.some((frame) => !frame.complete) || frames.length < 2) return { status: 'interrupted' }
  const report = compareLimits(options.label, options.unit, options.expected, observe(frames))
  return { status: report.differences.length === 0 ? 'in-effect' : 'differs', report }
}
