import type { CiDay } from '../../types'
import { CI_DAYS } from '../resources'

/**
 * Sampling the load of a lent machine (#1420, FR-CIP-006, TC-CIP-004): one SSH session reads the load average every few seconds for a window of minutes
 * (never one connection per sample, so that a host that bans a client that logs in often does not ban the developer), and what it read is summarised
 * here. A run that ends early keeps the samples it has and says so. Where the machine kept its own history (sysstat), the hourly profile of the days
 * it kept is what can honestly propose a quiet window; without it the window is a default, marked as not measured.
 */

export const DEFAULT_WINDOW_MINUTES = 10
export const MIN_WINDOW_MINUTES = 1
export const MAX_WINDOW_MINUTES = 60
export const DEFAULT_INTERVAL_SECONDS = 30
export const MIN_INTERVAL_SECONDS = 5
export const MAX_INTERVAL_SECONDS = 120
/** The most samples of one session: the script writes each one out, so the count bounds its length. */
export const MAX_SAMPLES = 120

/** How the load is sampled: the integers the script is built from, validated here and nowhere else. */
export interface SamplingPlan {
  windowMinutes: number
  intervalSeconds: number
  /** How many samples the session takes, at least one. */
  count: number
}

export type SamplingPlanResult = { ok: true; plan: SamplingPlan } | { ok: false; reason: string }

const isWhole = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max

/**
 * The plan for a window and a pause. Both are whole numbers in range (a value that is not is refused, never rounded: it ends in a command). The pause
 * is raised when the window would take more than `MAX_SAMPLES` of it, so that a long window is sampled less often rather than refused.
 */
export function planSampling(windowMinutes: unknown = DEFAULT_WINDOW_MINUTES, intervalSeconds: unknown = DEFAULT_INTERVAL_SECONDS): SamplingPlanResult {
  if (!isWhole(windowMinutes, MIN_WINDOW_MINUTES, MAX_WINDOW_MINUTES))
    return { ok: false, reason: `The sampling window is a whole number of minutes from ${MIN_WINDOW_MINUTES} to ${MAX_WINDOW_MINUTES}.` }
  if (!isWhole(intervalSeconds, MIN_INTERVAL_SECONDS, MAX_INTERVAL_SECONDS)) {
    return { ok: false, reason: `The pause between samples is a whole number of seconds from ${MIN_INTERVAL_SECONDS} to ${MAX_INTERVAL_SECONDS}.` }
  }
  const seconds = windowMinutes * 60
  const interval = Math.max(intervalSeconds, Math.ceil(seconds / MAX_SAMPLES))
  return { ok: true, plan: { windowMinutes, intervalSeconds: interval, count: Math.max(1, Math.min(MAX_SAMPLES, Math.floor(seconds / interval))) } }
}

/** The session stops after the window and two minutes: the time to log in, to read the probes before it and the slow ones after it. */
export const sessionTimeoutMs = (plan: SamplingPlan): number => plan.windowMinutes * 60_000 + 120_000

export interface LoadAverages {
  one: number
  five: number
  fifteen: number
}

export interface LoadStats {
  min: number
  avg: number
  p90: number
  max: number
}

export interface LoadSummary {
  /** How many samples were read, of how many the plan asked. */
  samples: number
  expected: number
  /** The session ended before it took every sample (or one of them could not be read). What was read is kept. */
  interrupted: boolean
  /** The one-minute load average, as it was sampled. */
  load: LoadStats
  /** The same, divided by the cores that were read, or `null` when the cores were not read. */
  perCore: LoadStats | null
}

const round = (value: number, digits = 2): number => Math.round(value * 10 ** digits) / 10 ** digits

/** The nearest-rank percentile of a list that is not empty: the smallest value that at least `fraction` of the list does not exceed. */
export function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]
}

function statsOf(values: readonly number[]): LoadStats {
  return { min: round(Math.min(...values)), avg: round(values.reduce((sum, value) => sum + value, 0) / values.length), p90: round(percentile(values, 0.9)), max: round(Math.max(...values)) }
}

/** The summary of what was sampled, or `null` when no sample was read at all. */
export function summarizeLoad(samples: readonly LoadAverages[], expected: number, cores: number | null): LoadSummary | null {
  if (samples.length === 0) return null
  const ones = samples.map((sample) => sample.one)
  return {
    samples: samples.length,
    expected,
    interrupted: samples.length < expected,
    load: statsOf(ones),
    perCore: cores !== null && cores >= 1 ? statsOf(ones.map((one) => one / cores)) : null
  }
}

/** The load per core above which a day-long history calls an hour quiet: a machine that is quiet is one that has more than two thirds of its cores to spare. */
export const QUIET_LOAD_PER_CORE = 0.3
/** The shortest quiet stretch that is worth proposing as a window. */
export const MIN_QUIET_HOURS = 4

/** A point of the history a machine kept: the hour of the day (the machine's own clock) and the one-minute load average. */
export interface HistoryPoint {
  hour: number
  load: number
}

/** The mean load per core of each hour of the day, over every day the history holds, or `null` for an hour with no point. */
export function hourlyProfile(points: readonly HistoryPoint[], cores: number | null): Array<number | null> {
  const buckets: number[][] = Array.from({ length: 24 }, () => [])
  for (const point of points) if (Number.isInteger(point.hour) && point.hour >= 0 && point.hour < 24) buckets[point.hour].push(point.load)
  const divisor = cores !== null && cores >= 1 ? cores : 1
  return buckets.map((bucket) => (bucket.length === 0 ? null : round(bucket.reduce((sum, load) => sum + load, 0) / bucket.length / divisor)))
}

export interface ProposedWindow {
  days: CiDay[]
  from: string
  to: string
  /** `true` when it comes from what the machine kept, `false` when it is the default for a machine that kept nothing. */
  measured: boolean
}

/** The window proposed when nothing was measured: every night, from 20:00 to 07:00 on the machine's clock. It is a default, and is said to be one. */
export const DEFAULT_WINDOW: ProposedWindow = { days: [...CI_DAYS], from: '20:00', to: '07:00', measured: false }

const hourText = (hour: number): string => `${String(((hour % 24) + 24) % 24).padStart(2, '0')}:00`

/** The fewest hours of the day a history has to hold for the quiet stretch to be looked for in it: under this, it says too little. */
export const MIN_MEASURED_HOURS = 12

/**
 * What a history says about the quiet window, said as it is:
 * - `measured`: a quiet stretch was found, and it is the window;
 * - `not-needed`: every hour was quiet, so no window is needed;
 * - `none-found`: the whole day was measured and holds no quiet stretch long enough, so **no window is proposed** (the default night would put the
 *   jobs on a machine that was measured busy at that hour);
 * - `default-too-little`: the history holds too few hours, or has hours it never measured, to say there is none: the default window, said not to be measured;
 * - `default-no-history`: nothing was kept (or could be read): the default window, said not to be measured.
 */
export type WindowStatus = 'measured' | 'not-needed' | 'none-found' | 'default-too-little' | 'default-no-history'

export interface WindowProposal {
  status: WindowStatus
  /** The window to propose: `null` for `not-needed` and `none-found`. */
  window: ProposedWindow | null
}

const defaultWindow = (): ProposedWindow => ({ ...DEFAULT_WINDOW, days: [...DEFAULT_WINDOW.days] })

/**
 * The quiet window of a machine: the longest run of hours (the day wraps) whose mean load per core stays under `QUIET_LOAD_PER_CORE`, at least
 * `MIN_QUIET_HOURS` long, on every day. Nothing is claimed that was not measured: a history that holds no quiet stretch says so (`none-found`) when it
 * covers the whole day, and is too little to say otherwise, a gap in it being no proof of a busy hour.
 */
export function proposeWindow(profile: ReadonlyArray<number | null> | null): WindowProposal {
  if (profile === null) return { status: 'default-no-history', window: defaultWindow() }
  const measuredHours = profile.filter((hour) => hour !== null).length
  if (measuredHours < MIN_MEASURED_HOURS) return { status: 'default-too-little', window: defaultWindow() }
  const quiet = profile.map((hour) => hour !== null && hour <= QUIET_LOAD_PER_CORE)
  if (quiet.every(Boolean)) return { status: 'not-needed', window: null }
  let best = { start: 0, length: 0 }
  for (let start = 0; start < 24; start += 1) {
    if (!quiet[start] || quiet[(start + 23) % 24]) continue // a run begins where the hour before it is not quiet
    let length = 0
    while (length < 24 && quiet[(start + length) % 24]) length += 1
    if (length > best.length) best = { start, length }
  }
  if (best.length >= MIN_QUIET_HOURS) {
    return { status: 'measured', window: { days: [...CI_DAYS], from: hourText(best.start), to: hourText(best.start + best.length), measured: true } }
  }
  return measuredHours < profile.length ? { status: 'default-too-little', window: defaultWindow() } : { status: 'none-found', window: null }
}
