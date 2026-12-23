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
 * ones whose name has the shape of a runner's service (`actions.runner.<repository>.<runner name>.service`, a closed charset), and the one of the label is chosen by
 * its last segment, which is the name the runner registered under. Every value is parsed to a number or to a word of a small vocabulary; free text is never kept.
 *
 * **What it cannot tell.** `Nice=` and `IOSchedulingClass=` are applied by systemd when the service starts: the engine reads them from the unit and cannot tell a
 * service that started before they were written from one that started after (it reads no process). A change to the limits is followed by a restart of the service.
 */

export type VerifyFailure = RemoteFailure | 'timeout' | 'no-answer'

/** One thing the commitment says and the machine does not, as a person reads it: what is read, what is expected, what was found. Built from typed values only. */
export interface Difference {
  /** A stable name of what differs, for a script: `cgroup2`, `service`, `reload`, `cpu`, `memory`, `swap`, `tasks`, `nice`, `weight`, `io`, with a `-kernel` suffix for what the kernel applies. */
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
  /** The limits the commitment gives, which is what was looked for. */
  expected: SystemLimit[]
  systemd: number | null
  units: VerifiedUnit[]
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
  dropIns: number
  cpuQuota: Quantity | undefined
  memoryMax: Quantity | undefined
  memorySwapMax: Quantity | undefined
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
    const nice = properties.get('Nice')?.trim()
    const io = properties.get('IOSchedulingClass')?.trim()
    shown.push({
      unit,
      load: word('LoadState'),
      active: word('ActiveState'),
      sub: word('SubState'),
      needDaemonReload: reload === 'yes' ? true : reload === 'no' ? false : undefined,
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
    const directive = /^(CPUQuota|MemoryMax|MemorySwapMax|TasksMax|Nice|CPUWeight|IOSchedulingClass)=([A-Za-z0-9%]{1,24})$/.exec(match[2].trim())
    if (directive !== null) entry.set(directive[1], directive[2])
  }
  return dropIns
}

// ── the comparison ─────────────────────────────────────────────────────────

const MIB = 1024 * 1024

const KEY_ID: Readonly<Record<LimitKey, string>> = { CPUQuota: 'cpu', MemoryMax: 'memory', MemorySwapMax: 'swap', TasksMax: 'tasks', Nice: 'nice', CPUWeight: 'weight', IOSchedulingClass: 'io' }

/** What the commitment says for a directive, as a person reads it. */
function expectedText(limit: SystemLimit): string {
  switch (limit.key) {
    case 'CPUQuota':
      return `${limit.value} (${Number.parseInt(limit.value, 10) / 100} core${Number.parseInt(limit.value, 10) === 100 ? '' : 's'})`
    case 'MemoryMax':
      return `${limit.value.replace(/M$/, '')} MiB`
    case 'MemorySwapMax':
      return 'no swap (0)'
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

/** The differences between one directive and what systemd holds for the service. */
function compareShown(limit: SystemLimit, shown: ShownUnit): Difference | undefined {
  const base = { id: KEY_ID[limit.key], unit: shown.unit, expected: expectedText(limit) }
  const miss = (value: Quantity | 'idle' | 'other' | undefined): Difference => ({ ...base, found: `${foundText(limit.key, value)} (systemd)` })
  switch (limit.key) {
    case 'CPUQuota':
      return quantityMeets(directiveNumber(limit) * 10_000, shown.cpuQuota) ? undefined : miss(shown.cpuQuota)
    case 'MemoryMax':
      return quantityMeets(directiveNumber(limit) * MIB, shown.memoryMax) ? undefined : miss(shown.memoryMax)
    case 'MemorySwapMax':
      return quantityMeets(0, shown.memorySwapMax) ? undefined : miss(shown.memorySwapMax)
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
    dropIns: parseDropIns(frameOf(frames, 'drop-ins'))
  }
}

/**
 * The comparison: pure, so that a spec drives every case with typed readings. The services of the label are the ones whose runner name is the label, from the unit
 * files and from what systemd has loaded; each must be in effect for the machine to be. No service of the label is a difference, never a pass.
 */
export function compareLimits(label: string, expected: readonly SystemLimit[], seen: Observed): VerifyReport {
  const differences: Difference[] = []
  if (seen.cgroup2 !== true) {
    differences.push({
      id: 'cgroup2',
      expected: 'the unified cgroup hierarchy (cgroup v2), where systemd applies these limits',
      found: seen.cgroup2 === false ? 'it is not used on this machine' : NOT_READ
    })
  }
  const names = new Set<string>()
  for (const name of [...(seen.installed ?? []), ...(seen.shown ?? []).map((entry) => entry.unit)]) if (runnerNameOf(name) === label) names.add(name)
  if (names.size === 0) {
    const others = new Set([...(seen.installed ?? []), ...(seen.shown ?? []).map((entry) => entry.unit)]).size
    differences.push({
      id: 'service',
      expected: `a service of a runner named ${label}, installed and running`,
      found: seen.installed === null && seen.shown === null ? NOT_READ : `none installed (${others} other runner service${others === 1 ? '' : 's'} found)`
    })
  }
  const units: VerifiedUnit[] = []
  for (const unit of [...names].sort()) {
    const shown = seen.shown?.find((entry) => entry.unit === unit)
    const kernel = seen.kernel?.find((entry) => entry.unit === unit)
    const dropIn = dropInState(expected, seen.dropIns.get(unit))
    const found: Difference[] = []
    if (shown === undefined) {
      found.push({
        id: 'service',
        unit,
        expected: 'loaded and running, with the limits',
        found: `not loaded: it has not been started since the machine booted, or systemd does not know it (the limits file on the machine is ${dropIn === 'matches' ? 'as the commitment says' : dropIn === 'differs' ? 'not what the commitment says' : 'absent'})`
      })
    } else {
      if (shown.load !== 'loaded') found.push({ id: 'service', unit, expected: 'loaded', found: shown.load === undefined ? NOT_READ : shown.load })
      if (shown.active !== 'active' || shown.sub !== 'running') {
        found.push({
          id: 'service',
          unit,
          expected: 'running, because limits are applied to a service that runs',
          found: `${shown.active ?? NOT_READ}${shown.sub === undefined ? '' : ` (${shown.sub})`}, so it takes no job: start it with sudo ./svc.sh start`
        })
      }
      if (shown.needDaemonReload !== false) {
        found.push({
          id: 'reload',
          unit,
          expected: 'what systemd holds is what is written on the machine',
          found: shown.needDaemonReload === true ? 'a unit file or a drop-in changed since systemd read it: sudo systemctl daemon-reload, then restart the service' : NOT_READ
        })
      }
      for (const limit of expected) {
        const difference = compareShown(limit, shown)
        if (difference !== undefined) found.push(difference)
      }
      // the kernel's own files exist for a running service only
      if (shown.active === 'active') {
        for (const limit of expected) {
          const difference = compareKernel(limit, kernel, unit)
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
  return { label, expected: [...expected], systemd: seen.systemd, units, differences: [...differences, ...units.flatMap((unit) => unit.differences)] }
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
  const report = compareLimits(options.label, options.expected, observe(frames))
  return { status: report.differences.length === 0 ? 'in-effect' : 'differs', report }
}
