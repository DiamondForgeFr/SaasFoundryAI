import type { CiArch, CiCommitment, CiDay, CiPlatform } from '../../types'
import { assessHosting, type HostingAssessment } from './hosting'
import {
  emptyCensus,
  frameOf,
  mergeCensus,
  parseContainers,
  parseCount,
  parseDisks,
  parseIdentity,
  parseListeningLinux,
  parseListeningMac,
  parseLoadAverages,
  parseMacMemory,
  parseMeminfo,
  parseProcesses,
  parseServices,
  parseSysstat,
  splitFrames,
  stateOf,
  type ContainerReading,
  type DiskReading,
  type Frame,
  type History,
  type Identity,
  type ListeningPorts,
  type MemoryReading,
  type ServiceCensus
} from './parse'
import { factsScript, identifyScript, newNonce, probesOf, SAMPLE_PROBE_ID, type ProbePlatform } from './probes'
import type { RemoteFailure, RemoteRunner } from './remote'
import { hourlyProfile, planSampling, proposeWindow, sessionTimeoutMs, summarizeLoad, type LoadAverages, type LoadSummary, type ProposedWindow, type SamplingPlan, type WindowStatus } from './sampling'

/**
 * The analysis of a machine the developer lends (#1420, FR-CIP-006, AC-1): with the developer's consent, over SSH, with read-only commands, it reads
 * what runs, the usual load over a window and what is free, installs and changes nothing, and answers with a report that holds a proposal and the
 * questions that only the developer can answer. This module is the engine, with no command around it: it takes a runner, builds nothing before the
 * consent, and returns data. What prints it, and what records anything, comes with the commands.
 *
 * **Without consent nothing is built**: the runner is a function that is called only after the consent, so that no process is started, no socket
 * opened and no file touched on any refusal path (no consent, a window that does not hold, a dry run).
 */

/** The consent of the developer: the `--yes` flag or the answer to the prompt. Anything else is no consent. */
export type AnalysisConsent = { given: true; by: 'flag' | 'prompt' } | { given: false }

export interface AnalyzeOptions {
  consent: AnalysisConsent
  /** Builds the transport. It is called after the consent and not before. */
  runner: () => RemoteRunner
  windowMinutes?: number
  intervalSeconds?: number
  /** The nonce of the run. Generated here when it is not given (a spec gives one, so that its fixtures are replayable). */
  nonce?: () => string
}

export type AnalysisFailure = RemoteFailure | 'timeout' | 'no-answer'

export type AnalysisOutcome =
  | { status: 'no-consent' }
  | { status: 'invalid'; reason: string }
  | { status: 'unreachable'; stage: 'identify' | 'facts'; failure: AnalysisFailure }
  | { status: 'unsupported'; system: 'windows' | 'other'; message: string }
  | { status: 'done' | 'interrupted'; report: AnalysisReport }

/**
 * The probes that are not read, and why: absent is a fact about the machine (no Docker), the others are about the run. `truncated` is a probe whose
 * output went past the cap and was cut, so that what was counted from it is a minimum; `partial` is one that failed after it had printed part of what
 * it was asked (`df`, for one of its two paths).
 */
export type NotReadReason = 'absent' | 'failed' | 'interrupted' | 'missing' | 'unreadable' | 'truncated' | 'partial'

export interface Question {
  id: 'terms' | 'dedicated-or-shared' | 'protect-sites' | 'secrets' | 'quiet-hours'
  ask: string
  why: string
}

export interface Proposal {
  /** `null`: no whole core is free enough to lend. */
  maxCores: number | null
  maxMemoryGb: number | null
  maxDiskGb: number | null
  /** `null` when no window is proposed: the machine was quiet at every hour (`not-needed`), or never quiet for long enough (`none-found`). */
  window: ProposedWindow | null
  /** What the window says about the history it comes from (`sampling.ts`): measured, not needed, none found, or a default that was not measured. */
  windowStatus: WindowStatus
  lowPriority: boolean
  maxLoadPerCore: number | null
  /** Why a cap is not proposed, in words of this release. */
  notes: string[]
}

export interface Containers {
  docker: ContainerReading
  /**
   * The containers Podman or CRI-O run, counted from their `conmon` processes in the process list: their daemon is never asked, because the first
   * `podman ps` of a rootless account creates its storage and leaves a process behind.
   */
  monitors: number
}

export interface AnalysisReport {
  platform: ProbePlatform
  arch: CiArch | null
  /** The kernel release, as a safe name: the machine's text, so untrusted wherever it goes. */
  kernelRelease: string | null
  cores: { usable: number | null; installed: number | null }
  memory: MemoryReading | null
  disks: DiskReading[]
  services: ServiceCensus
  containers: Containers
  listening: ListeningPorts | null
  sampling: SamplingPlan
  load: LoadSummary | null
  history: { days: number; hourly: Array<number | null> } | null
  hosting: HostingAssessment
  capacity: { freeCores: number | null; freeMemoryGb: number | null; freeDiskGb: number | null }
  /** `null` when the machine looks like shared hosting: nothing is proposed before the terms of the host are known to allow CI. */
  proposal: Proposal | null
  questions: Question[]
  notRead: Array<{ id: string; why: NotReadReason }>
}

const IDENTIFY_TIMEOUT_MS = 30_000

const round = (value: number, digits: number): number => Math.round(value * 10 ** digits) / 10 ** digits

const WINDOWS_MESSAGE = 'The analysis of a Windows machine is not supported: declare it by hand in .saasfoundry.json (ci.resources.machines).'

function unsupported(identity: Identity): AnalysisOutcome {
  if (identity.system === 'windows') return { status: 'unsupported', system: 'windows', message: WINDOWS_MESSAGE }
  return { status: 'unsupported', system: 'other', message: 'The analysis reads Linux and macOS machines: declare this one by hand in .saasfoundry.json (ci.resources.machines).' }
}

function failureOf(result: { failure: RemoteFailure | null; timedOut: boolean }): AnalysisFailure {
  if (result.timedOut) return 'timeout'
  return result.failure ?? 'no-answer'
}

/**
 * Runs the analysis. It never throws on what a machine does: a session that fails, ends early or writes nonsense is an outcome. It throws only when
 * the transport refuses a script (an alias that does not hold, a script that is not read-only), which is a defect of this release, never of a machine.
 */
export async function analyzeMachine(options: AnalyzeOptions): Promise<AnalysisOutcome> {
  const sampling = planSampling(options.windowMinutes, options.intervalSeconds)
  if (!sampling.ok) return { status: 'invalid', reason: sampling.reason }
  // anything that is not exactly `{ given: true }` (a missing value, a string that says "yes") is no consent
  if ((options.consent as { given?: unknown } | undefined)?.given !== true) return { status: 'no-consent' }

  const runner = options.runner()
  const nonce = (options.nonce ?? newNonce)()

  const first = await runner.run(identifyScript(nonce), { timeoutMs: IDENTIFY_TIMEOUT_MS })
  if (first.failure === 'not-posix') return { status: 'unsupported', system: 'windows', message: WINDOWS_MESSAGE }
  const identity = parseIdentity(frameOf(splitFrames(first.stdout, nonce), 'identify'))
  if (identity === null) return { status: 'unreachable', stage: 'identify', failure: failureOf(first) }
  if (identity.system === 'windows' || identity.system === 'other') return unsupported(identity)

  const platform = identity.system
  const second = await runner.run(factsScript(platform, nonce, sampling.plan), { timeoutMs: sessionTimeoutMs(sampling.plan) })
  const frames = splitFrames(second.stdout, nonce)
  if (frames.length === 0) return { status: 'unreachable', stage: 'facts', failure: failureOf(second) }

  const report = buildReport(platform, identity, frames, sampling.plan)
  const ended = second.timedOut || second.truncated || frames.some((frame) => !frame.complete)
  return { status: ended || report.load?.interrupted === true ? 'interrupted' : 'done', report }
}

/**
 * The most logical cores a count is read for. What a machine says about its own size is data, and a count past this is not one any machine has (the Linux
 * kernel itself is built for at most 8192): it is not read, so that it can never become a cap.
 */
export const MAX_CORES = 8192

/**
 * The cores the analysis works with. A machine that says two counts that differ (`nproc` and `nproc --all`) is believed on the smaller one: a cap is a
 * promise to stay under what the machine has, and the count that is too large cannot be checked.
 */
export function coreCount(usable: number | null, installed: number | null): number | null {
  if (usable !== null && installed !== null) return Math.min(usable, installed)
  return usable ?? installed
}

/** What the machine has, as it measured it: the cores, the total memory and the size of the disk the home directory is on. `null` for what was not read. */
export interface MachineCapacity {
  cores: number | null
  memoryGb: number | null
  diskGb: number | null
}

/** The capacity of the machine of a report: what no cap of its commitment may exceed. */
export function capacityOf(report: Pick<AnalysisReport, 'cores' | 'memory' | 'disks'>): MachineCapacity {
  const disk = report.disks.find((entry) => entry.where === 'home') ?? report.disks.find((entry) => entry.where === 'root')
  return { cores: coreCount(report.cores.usable, report.cores.installed), memoryGb: report.memory?.totalGb ?? null, diskGb: disk?.sizeGb ?? null }
}

/** Reads the frames of the second session into the report. A reading that does not hold is `null` or absent, never a guess. */
export function buildReport(platform: ProbePlatform, identity: Identity, frames: readonly Frame[], plan: SamplingPlan): AnalysisReport {
  const frame = (id: string) => frameOf(frames, id)

  const usable = platform === 'linux' ? parseCount(frame('nproc'), MAX_CORES) : parseCount(frame('cores'), MAX_CORES)
  const installed = platform === 'linux' ? parseCount(frame('nproc-all'), MAX_CORES) : usable
  const cores = coreCount(usable, installed)
  const memory = platform === 'linux' ? parseMeminfo(frame('meminfo')) : parseMacMemory(frame('memsize'), frame('vmstat'))
  const disks = parseDisks(frame('disk'))

  const processes = parseProcesses(frame('processes'))
  const services = platform === 'linux' ? parseServices(frame('services')) : null
  const census = mergeCensus(...[processes, services].filter((entry): entry is ServiceCensus => entry !== null), emptyCensus())

  const containers: Containers = { docker: parseContainers(frame('docker')), monitors: census.containerMonitors }
  const listening = platform === 'linux' ? parseListeningLinux(frame('listening')) : parseListeningMac(frame('listening'))

  const samples: LoadAverages[] = frames
    .filter((entry) => entry.id === SAMPLE_PROBE_ID && entry.complete && entry.exit === 0)
    .map((entry) => parseLoadAverages(entry.text.split('\n')[0] ?? ''))
    .filter((entry): entry is LoadAverages => entry !== null)
  const load = summarizeLoad(samples, plan.count, cores)

  const sysstat: History | null = platform === 'linux' ? parseSysstat(frame('sysstat')) : null
  const history = sysstat === null ? null : { days: sysstat.days, hourly: hourlyProfile(sysstat.points, cores) }

  const hosting = assessHosting(frames, identity)

  const freeCores = cores !== null && load !== null ? Math.max(0, round(cores - load.load.p90, 1)) : null
  const home = disks.find((disk) => disk.where === 'home') ?? disks.find((disk) => disk.where === 'root')
  const capacity = { freeCores, freeMemoryGb: memory?.availableGb ?? null, freeDiskGb: home?.freeGb ?? null }

  const base = {
    platform,
    arch: identity.arch,
    kernelRelease: identity.release,
    cores: { usable, installed },
    memory,
    disks,
    services: census,
    containers,
    listening,
    sampling: plan,
    load,
    history,
    hosting,
    capacity
  }
  const withoutProposal = { ...base, proposal: null, questions: [] as Question[], notRead: notRead(platform, frames, { memory, disks, processes, services, listening, usable }) }
  const proposal = hosting.verdict === 'shared-hosting' ? null : propose({ cores, load, memory, home, census, containers, history })
  return { ...withoutProposal, proposal, questions: questionsFor(hosting, census, proposal) }
}

interface NotReadInputs {
  memory: MemoryReading | null
  disks: DiskReading[]
  processes: ServiceCensus | null
  services: ServiceCensus | null
  listening: ListeningPorts | null
  usable: number | null
}

/**
 * What of the catalogue was not read. A probe of the hosting signals is left out (its answer is yes or no and is counted by the verdict), and so is an
 * absent optional command, which is a fact the report states where it belongs (no Docker). What is listed is what the person would want to know is missing.
 */
function notRead(platform: ProbePlatform, frames: readonly Frame[], read: NotReadInputs): Array<{ id: string; why: NotReadReason }> {
  const out: Array<{ id: string; why: NotReadReason }> = []
  for (const probe of probesOf(platform)) {
    const frame = frameOf(frames, probe.id)
    const state = stateOf(frame)
    // output past the cap was cut: the counts, the ports and the names read from it are a minimum, and the report must not present them as the whole
    if (frame?.truncated === true) {
      out.push({ id: probe.id, why: 'truncated' })
      continue
    }
    if (probe.id.startsWith('host-')) {
      if (state === 'missing' || state === 'interrupted') out.push({ id: probe.id, why: state })
      continue
    }
    if (state === 'missing' || state === 'interrupted') {
      out.push({ id: probe.id, why: state })
      continue
    }
    if (state === 'failed' && probe.id === 'disk' && read.disks.length > 0) {
      out.push({ id: probe.id, why: 'partial' })
      continue
    }
    if (state === 'absent' || state === 'failed') {
      // Docker, sysstat and systemd are optional: a command that is not there or is refused is a fact the report states, not a gap in it
      if (probe.id === 'docker' || probe.id === 'sysstat' || probe.id === 'services') continue
      out.push({ id: probe.id, why: state })
      continue
    }
    const unreadable: Record<string, boolean> = {
      nproc: platform === 'linux' && read.usable === null,
      cores: platform === 'macos' && read.usable === null,
      meminfo: platform === 'linux' && read.memory === null,
      memsize: platform === 'macos' && read.memory === null,
      disk: read.disks.length === 0,
      processes: read.processes === null,
      listening: read.listening === null
    }
    if (unreadable[probe.id]) out.push({ id: probe.id, why: 'unreadable' })
  }
  return out
}

/**
 * Whether a container runs: Docker answered and listed at least one (a daemon with no container serves nothing), or Podman or CRI-O has a container
 * monitor running.
 */
export const containersRun = (containers: Containers): boolean => (containers.docker.state === 'running' && containers.docker.count > 0) || containers.monitors > 0

interface ProposeInputs {
  cores: number | null
  load: LoadSummary | null
  memory: MemoryReading | null
  home: DiskReading | undefined
  census: ServiceCensus
  containers: Containers
  history: { days: number; hourly: Array<number | null> } | null
}

/** The share of the cores that is kept back for what already runs on the machine. */
export const CORE_MARGIN = 0.25
/** The share of the free memory and of the free disk that is lent: what is left is the owner's. */
export const LENT_SHARE = 0.5
/** What is added to the observed 90th percentile of the load per core to get the threshold above which no job starts. */
export const LOAD_MARGIN = 0.25
/** The lowest threshold proposed: an idle machine does not get a threshold that its own cron jobs would trip. */
export const MIN_LOAD_THRESHOLD = 0.25

/**
 * The commitment this analysis would propose, from what it measured, and the reason of each cap it does not propose. The caps are a proposal for the
 * developer to read and change, never a recording: it leaves a margin on the cores (a quarter of them, past the load of the busiest moments), lends
 * half of the free memory and half of the free disk, runs at low priority when anything serves, and sets the load threshold from what was observed.
 */
export function propose(input: ProposeInputs): Proposal {
  const notes: string[] = []
  const { cores, load, memory, home } = input

  let maxCores: number | null = null
  if (cores === null) notes.push('No core count was read, so no cores are proposed.')
  else if (load === null) notes.push('No load was sampled, so no cores are proposed.')
  else {
    const free = cores - load.load.p90 - CORE_MARGIN * cores
    if (free >= 1) maxCores = Math.floor(free)
    else notes.push('No whole core is free once the busiest moments and a margin are kept back, so no cores are proposed.')
  }

  let maxMemoryGb: number | null = null
  if (memory === null) notes.push('The free memory was not read, so no memory is proposed.')
  else {
    const lent = Math.floor(memory.availableGb * LENT_SHARE * 2) / 2
    if (lent >= 0.5) maxMemoryGb = lent
    else notes.push('Less than a gigabyte of memory is free, so no memory is proposed.')
  }

  let maxDiskGb: number | null = null
  if (home === undefined) notes.push('The free disk was not read, so no disk is proposed.')
  else {
    const lent = Math.floor(home.freeGb * LENT_SHARE)
    if (lent >= 1) maxDiskGb = lent
    else notes.push('Less than two gigabytes of disk are free, so no disk is proposed.')
  }

  const maxLoadPerCore = load === null || load.perCore === null ? null : Math.min(16, Math.max(MIN_LOAD_THRESHOLD, round(load.perCore.p90 + LOAD_MARGIN, 2)))
  if (maxLoadPerCore === null) notes.push('No load per core was measured, so no load threshold is proposed.')

  const serves = input.census.found.webServer.length > 0 || input.census.found.database.length > 0 || containersRun(input.containers)
  const proposedWindow = proposeWindow(input.history === null ? null : input.history.hourly)
  if (proposedWindow.status === 'none-found') {
    notes.push('The machine was never quiet for four hours in a row in the history it kept, so no window is proposed: with none, the caps and the load limit are what protect it.')
  }
  return { maxCores, maxMemoryGb, maxDiskGb, window: proposedWindow.window, windowStatus: proposedWindow.status, lowPriority: serves, maxLoadPerCore, notes }
}

const QUIET_HOURS_ASK = 'When is this machine quiet: which days, which hours, on its own clock?'

/** What is asked about the quiet hours, and why, by what the window came from. A measured window and one that is not needed raise no question. */
const QUIET_HOURS: Partial<Record<WindowStatus, { ask: string; why: string }>> = {
  'default-no-history': { ask: QUIET_HOURS_ASK, why: 'No history of its load could be read, so the proposed window is a default and was not measured.' },
  'default-too-little': {
    ask: QUIET_HOURS_ASK,
    why: 'It kept too little history of its load to find a quiet stretch (under twelve hours, or not the whole day), so the proposed window is a default and was not measured.'
  },
  'none-found': {
    ask: 'Is there a time when this machine is quiet: which days, which hours, on its own clock?',
    why: 'Its load history has no stretch of four quiet hours in a row, so no window is proposed: if there is one, only you know it.'
  }
}

/**
 * The questions that only the developer can answer, from what the analysis found: the answer decides what is recorded. They are fixed texts of this
 * release, and the only thing from the machine that can reach one is a name of the vocabulary (a web server's).
 */
export function questionsFor(hosting: HostingAssessment, census: ServiceCensus, proposal: Proposal | null): Question[] {
  const questions: Question[] = []
  if (hosting.verdict === 'shared-hosting') {
    questions.push({
      id: 'terms',
      ask: 'Which provider hosts this machine, and do its terms of use allow running CI jobs on it?',
      why: 'It looks like shared web hosting, whose terms very likely forbid heavy jobs. The CLI cannot read a contract: the answer is yours, from the provider.'
    })
  }
  questions.push({
    id: 'dedicated-or-shared',
    ask: 'Is this machine yours alone, or does it also serve sites, services or other people?',
    why: 'The answer decides how much it is safe to lend and which sites to protect. It is asked, not recorded.'
  })
  if (census.found.webServer.length > 0) {
    questions.push({
      id: 'protect-sites',
      ask: 'Which sites does it serve that the CI must not slow down, and past what response time, in milliseconds, should the CI give way?',
      why: `A web server runs on it (${census.found.webServer.join(', ')}). A site is named by a label here, and its address stays on your computer.`
    })
  }
  questions.push({
    id: 'secrets',
    ask: 'May secrets (signing keys, tokens) be used by jobs that run on this machine?',
    why: 'It sets the trusted flag, which decides which work may be placed there.'
  })
  const quiet = proposal === null ? undefined : QUIET_HOURS[proposal.windowStatus]
  if (quiet !== undefined) questions.push({ id: 'quiet-hours', ...quiet })
  return questions
}

const ALL_DAYS: readonly CiDay[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']

/**
 * The proposal as the commitment the manifest holds, for the command that records it once the developer has validated it: the caps that were
 * proposed, the window, the priority and the threshold. It carries no time zone (the window is on the machine's own clock, which is what was
 * measured) and no protected site (they are the developer's answer), and the reader accepts it as it is.
 */
export function proposedCommitment(proposal: Proposal): CiCommitment {
  const commitment: CiCommitment = {}
  if (proposal.maxCores !== null) commitment.maxCores = proposal.maxCores
  if (proposal.maxMemoryGb !== null) commitment.maxMemoryGb = proposal.maxMemoryGb
  if (proposal.maxDiskGb !== null) commitment.maxDiskGb = proposal.maxDiskGb
  if (proposal.window !== null) {
    const { days, from, to } = proposal.window
    commitment.windows = [{ days: ALL_DAYS.filter((day) => days.includes(day)), from, to }]
  }
  if (proposal.lowPriority) commitment.lowPriority = true
  if (proposal.maxLoadPerCore !== null) commitment.maxLoadPerCore = proposal.maxLoadPerCore
  return commitment
}

/** The platform and architecture a report would record for the machine (`linux`, `macos`; `x64`, `arm64`), for the command that records it. */
export function platformOf(report: Pick<AnalysisReport, 'platform' | 'arch'>): { platform: CiPlatform; arch: CiArch | null } {
  return { platform: report.platform, arch: report.arch }
}
