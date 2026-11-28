import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Memory evidence of a lifecycle lane (#1279).
 *
 * A hosted runner that loses a lane in the middle of a step leaves only its live job log:
 * the post steps that upload artifacts never run. Each sample is therefore printed to stdout
 * as the lane goes, as one `[sf-memory]` line, and also appended to a JSON-lines file under
 * the artifacts directory for the runs whose post steps do run. The last line before a kill
 * says whether the machine was out of memory (available memory near zero, memory pressure
 * stalls, an OOM kill counted by the container) or healthy, which leaves a runner shutdown.
 *
 * Inside a container without lxcfs, `/proc/meminfo` and `/proc/pressure/memory` describe the
 * whole machine and `/sys/fs/cgroup` the container itself: one sampler sees both.
 */

export interface HostMemory {
  totalMiB: number
  availableMiB: number
  swapTotalMiB: number
  swapFreeMiB: number
  shmemMiB: number
}

export interface MemoryPressure {
  /** Share of the last ten seconds in which at least one task stalled on memory, in percent. */
  someAvg10: number
  /** Share of the last ten seconds in which every non-idle task stalled on memory, in percent. */
  fullAvg10: number
}

export interface ContainerMemory {
  /** Everything the cgroup is charged for, page cache included: the kernel reclaims that cache before any OOM kill. */
  currentMiB: number
  /** Anonymous memory (heaps, stacks): what the processes really hold, from `memory.stat`. */
  anonMiB?: number
  /** Page cache, mostly files the lane wrote or read (node_modules, builds); reclaimable. */
  fileMiB?: number
  peakMiB?: number
  /** Absent when the cgroup has no limit (`max`). */
  limitMiB?: number
  oom: number
  oomKill: number
}

export interface ProcessMemory {
  name: string
  rssMiB: number
}

export interface MemorySample {
  at: string
  host?: HostMemory
  pressure?: MemoryPressure
  container?: ContainerMemory
  top: ProcessMemory[]
}

export interface MemorySources {
  /** `/proc` by default. */
  procRoot?: string
  /** `/sys/fs/cgroup` by default (cgroup v2). */
  cgroupRoot?: string
  now?: () => Date
}

export interface PhaseMemorySummary {
  samples: number
  minHostAvailableMiB?: number
  peakContainerMiB?: number
  peakContainerAnonMiB?: number
  maxPressureFullAvg10?: number
  oomKill?: number
}

const KIB_PER_MIB = 1024
const BYTES_PER_MIB = 1024 * 1024
const TOP_PROCESSES = 3

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function toMiB(bytes: number): number {
  return Math.round(bytes / BYTES_PER_MIB)
}

/** The fields of `/proc/meminfo` the evidence needs, in MiB; undefined when the file has none of them. */
export function parseMeminfo(text: string): HostMemory | undefined {
  const values = new Map<string, number>()
  for (const line of text.split('\n')) {
    const match = /^(\w+):\s+(\d+)\s*kB/.exec(line)
    if (match) values.set(match[1], Number(match[2]))
  }
  const total = values.get('MemTotal')
  const available = values.get('MemAvailable')
  if (total === undefined || available === undefined) return undefined
  return {
    totalMiB: Math.round(total / KIB_PER_MIB),
    availableMiB: Math.round(available / KIB_PER_MIB),
    swapTotalMiB: Math.round((values.get('SwapTotal') ?? 0) / KIB_PER_MIB),
    swapFreeMiB: Math.round((values.get('SwapFree') ?? 0) / KIB_PER_MIB),
    shmemMiB: Math.round((values.get('Shmem') ?? 0) / KIB_PER_MIB)
  }
}

/** The ten-second averages of a PSI file (`/proc/pressure/memory`); undefined when it has no `some` line. */
export function parsePressure(text: string): MemoryPressure | undefined {
  const avg10 = (kind: 'some' | 'full'): number | undefined => {
    const match = new RegExp(`^${kind} .*\\bavg10=([\\d.]+)`, 'm').exec(text)
    return match ? Number(match[1]) : undefined
  }
  const some = avg10('some')
  if (some === undefined) return undefined
  return { someAvg10: some, fullAvg10: avg10('full') ?? 0 }
}

/** The OOM counters of a cgroup v2 `memory.events` file. */
export function parseMemoryEvents(text: string): { oom: number; oomKill: number } {
  const count = (key: string): number => {
    const match = new RegExp(`^${key} (\\d+)$`, 'm').exec(text)
    return match ? Number(match[1]) : 0
  }
  return { oom: count('oom'), oomKill: count('oom_kill') }
}

/** The anonymous and file-backed memory of a cgroup v2 `memory.stat` file, in MiB. */
export function parseMemoryStat(text: string): { anonMiB?: number; fileMiB?: number } {
  const bytes = (key: string): number | undefined => {
    const match = new RegExp(`^${key} (\\d+)$`, 'm').exec(text)
    return match ? Number(match[1]) : undefined
  }
  const anon = bytes('anon')
  const file = bytes('file')
  return { ...(anon === undefined ? {} : { anonMiB: toMiB(anon) }), ...(file === undefined ? {} : { fileMiB: toMiB(file) }) }
}

/** The name and resident memory of a `/proc/<pid>/status` file; undefined for a kernel thread. */
export function parseProcessStatus(text: string): ProcessMemory | undefined {
  const name = /^Name:\s+(.+)$/m.exec(text)?.[1]?.trim()
  const rss = /^VmRSS:\s+(\d+)\s*kB/m.exec(text)?.[1]
  if (!name || rss === undefined) return undefined
  return { name, rssMiB: Math.round(Number(rss) / KIB_PER_MIB) }
}

function readContainer(cgroupRoot: string): ContainerMemory | undefined {
  const current = readOptional(join(cgroupRoot, 'memory.current'))
  if (current === undefined || !/^\d+/.test(current.trim())) return undefined
  const peak = readOptional(join(cgroupRoot, 'memory.peak'))?.trim()
  const limit = readOptional(join(cgroupRoot, 'memory.max'))?.trim()
  const events = parseMemoryEvents(readOptional(join(cgroupRoot, 'memory.events')) ?? '')
  return {
    currentMiB: toMiB(Number(current.trim())),
    ...parseMemoryStat(readOptional(join(cgroupRoot, 'memory.stat')) ?? ''),
    ...(peak && /^\d+$/.test(peak) ? { peakMiB: toMiB(Number(peak)) } : {}),
    ...(limit && /^\d+$/.test(limit) ? { limitMiB: toMiB(Number(limit)) } : {}),
    ...events
  }
}

/**
 * The processes holding the most resident memory, grouped by name: Chromium, Firefox and
 * WebKit each run as several processes, and the sum is what the machine pays. Only the
 * process name is read, never its command line, which can carry paths and credentials.
 */
function readTopProcesses(procRoot: string): ProcessMemory[] {
  let entries: string[]
  try {
    entries = readdirSync(procRoot)
  } catch {
    return []
  }
  const totals = new Map<string, number>()
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const status = readOptional(join(procRoot, entry, 'status'))
    const memory = status ? parseProcessStatus(status) : undefined
    if (memory && memory.rssMiB > 0) totals.set(memory.name, (totals.get(memory.name) ?? 0) + memory.rssMiB)
  }
  return [...totals.entries()]
    .map(([name, rssMiB]) => ({ name, rssMiB }))
    .sort((left, right) => right.rssMiB - left.rssMiB || left.name.localeCompare(right.name))
    .slice(0, TOP_PROCESSES)
}

/** One sample of the machine, the container and its largest processes. Every source is optional. */
export function readMemorySample(sources: MemorySources = {}): MemorySample {
  const procRoot = sources.procRoot ?? '/proc'
  const cgroupRoot = sources.cgroupRoot ?? '/sys/fs/cgroup'
  const meminfo = readOptional(join(procRoot, 'meminfo'))
  const pressure = readOptional(join(procRoot, 'pressure', 'memory'))
  const host = meminfo ? parseMeminfo(meminfo) : undefined
  const psi = pressure ? parsePressure(pressure) : undefined
  const container = readContainer(cgroupRoot)
  return {
    at: (sources.now?.() ?? new Date()).toISOString(),
    ...(host ? { host } : {}),
    ...(psi ? { pressure: psi } : {}),
    ...(container ? { container } : {}),
    top: readTopProcesses(procRoot)
  }
}

function gib(mib: number): string {
  return (mib / 1024).toFixed(1)
}

/** The `[sf-memory]` line of a sample: compact, greppable, and free of paths and command lines. */
export function formatMemorySample(sample: MemorySample): string {
  const parts = [`[sf-memory] ${sample.at.slice(11, 19)}Z`]
  if (sample.host) {
    const { availableMiB, totalMiB, swapTotalMiB, swapFreeMiB, shmemMiB } = sample.host
    parts.push(`host available ${gib(availableMiB)}/${gib(totalMiB)} GiB, swap used ${gib(swapTotalMiB - swapFreeMiB)}/${gib(swapTotalMiB)} GiB, shm ${gib(shmemMiB)} GiB`)
  }
  if (sample.pressure) parts.push(`psi some ${sample.pressure.someAvg10.toFixed(2)}% full ${sample.pressure.fullAvg10.toFixed(2)}%`)
  if (sample.container) {
    const { currentMiB, anonMiB, fileMiB, peakMiB, limitMiB, oomKill } = sample.container
    const detail = [anonMiB === undefined ? '' : `anon ${gib(anonMiB)}`, fileMiB === undefined ? '' : `file ${gib(fileMiB)}`, peakMiB === undefined ? '' : `peak ${gib(peakMiB)}`].filter(Boolean)
    const breakdown = detail.length > 0 ? ` (${detail.join(', ')})` : ''
    parts.push(`container ${gib(currentMiB)}${breakdown} GiB of ${limitMiB === undefined ? 'no limit' : `${gib(limitMiB)} GiB`}, oom_kill ${oomKill}`)
  }
  if (sample.top.length > 0) parts.push(`top ${sample.top.map((entry) => `${entry.name} ${gib(entry.rssMiB)}`).join(', ')} GiB`)
  return parts.join(' · ')
}

/**
 * Whether the machine is short of memory: under a fifth of it available, or tasks already
 * stalling on it. The sampler then samples faster, so the last line before a kill is recent.
 */
export function isMemoryTight(sample: MemorySample): boolean {
  if (sample.host && sample.host.availableMiB < sample.host.totalMiB / 5) return true
  if (sample.pressure && sample.pressure.fullAvg10 >= 1) return true
  const container = sample.container
  // Page cache fills any limit and is reclaimed first: only what the processes hold counts.
  return Boolean(container?.limitMiB !== undefined && (container.anonMiB ?? container.currentMiB) > container.limitMiB * 0.8)
}

/** The memory of a phase, from the samples taken between its start and its end. */
export function summarizePhaseMemory(samples: readonly MemorySample[], startedAt: string, finishedAt: string): PhaseMemorySummary | undefined {
  const from = Date.parse(startedAt)
  const to = Date.parse(finishedAt)
  const window = samples.filter((sample) => {
    const at = Date.parse(sample.at)
    return at >= from && at <= to
  })
  if (window.length === 0) return undefined
  const values = <T>(pick: (sample: MemorySample) => T | undefined): T[] => window.map(pick).filter((value): value is T => value !== undefined)
  const available = values((sample) => sample.host?.availableMiB)
  const container = values((sample) => sample.container?.currentMiB)
  const anon = values((sample) => sample.container?.anonMiB)
  const pressure = values((sample) => sample.pressure?.fullAvg10)
  const oomKill = values((sample) => sample.container?.oomKill)
  return {
    samples: window.length,
    ...(available.length > 0 ? { minHostAvailableMiB: Math.min(...available) } : {}),
    ...(container.length > 0 ? { peakContainerMiB: Math.max(...container) } : {}),
    ...(anon.length > 0 ? { peakContainerAnonMiB: Math.max(...anon) } : {}),
    ...(pressure.length > 0 ? { maxPressureFullAvg10: Math.max(...pressure) } : {}),
    ...(oomKill.length > 0 ? { oomKill: Math.max(...oomKill) } : {})
  }
}

/** The samples a sampler appended to its JSON-lines file; a torn or foreign line is skipped. */
export function readMemorySamples(file: string): MemorySample[] {
  const text = readOptional(file)
  if (!text) return []
  const samples: MemorySample[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const value = JSON.parse(line) as MemorySample
      if (typeof value.at === 'string' && Array.isArray(value.top)) samples.push(value)
    } catch {
      // A line cut by a kill: the samples before it still stand.
    }
  }
  return samples
}

/** Takes one sample, prints its line and appends it to the file. Returns the sample. */
export function recordMemorySample(file: string, sources: MemorySources = {}, print: (line: string) => void = (line) => console.log(line)): MemorySample {
  const sample = readMemorySample(sources)
  print(formatMemorySample(sample))
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(sample)}\n`)
  } catch {
    // The evidence that matters most is the printed line; a full disk must not fail the lane.
  }
  return sample
}

export interface MemoryWatch {
  readonly file: string
  stop(): void
}

export interface MemoryWatchOptions {
  file: string
  intervalMs: number
  tightIntervalMs?: number
}

/**
 * Starts the sampler in a child process. The lane runs its long steps through `execSync`,
 * which blocks this process's event loop for minutes: a timer here would stay silent during
 * exactly the step a runner loses. The child has its own loop, prints to the same stdout, and
 * exits on its own once this process is gone.
 */
export function startMemoryWatch(options: MemoryWatchOptions): MemoryWatch {
  const child: ChildProcess = spawn(
    process.execPath,
    [...process.execArgv, join(__dirname, 'memory-watch.ts'), '--file', options.file, '--interval-ms', String(options.intervalMs), '--tight-interval-ms', String(options.tightIntervalMs ?? 5_000)],
    { stdio: ['ignore', 'inherit', 'inherit'] }
  )
  child.unref()
  return {
    file: options.file,
    stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    }
  }
}
