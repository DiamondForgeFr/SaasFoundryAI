import chalk from 'chalk'

import type { CiMachine, CiMachineVia } from '../types'
import { machineText } from './placement-view'
import { CI_MACHINE_VIA_DEFAULT } from './resources'
import { formatDuration, overlapSeconds, plural, printable, type UsagePeriod } from './usage-core'
import type { ExecutorReading, ExecutorUsage } from './usage-executor'
import type { ForgeJob, ForgeReading } from './usage-forge'

/**
 * The usage report of a month, per machine (#1424, FR-CIP-009): how much CI each machine the project lends ran, within which commitments, and
 * whether a protected site crossed its threshold. This file is the reading of the facts, then what is printed of them: `buildUsageReport` takes what
 * the forge and the executor gave and counts it, and `usageLines` and `usageJson` print that one report, so that the text and the JSON of the
 * command cannot say two things.
 *
 * **Every figure is either a measurement or `null`.** A machine whose hours the forge could not give has `hours: null`, not 0; a count the
 * executor never measured has no number. A report never fills a hole with a zero, because "0 breaches" says that someone watched.
 *
 * ## Where a job ran
 *
 * By the labels the job asked its runner for, which GitHub keeps on the job (the runner's own name is never read):
 *
 * - no `self-hosted` label: a **GitHub-hosted** runner, counted apart, since it is no machine the project lends;
 * - `self-hosted` and the label of one declared machine (`ci.resources.machines[].label`, compared without regard to case, as GitHub does): that
 *   machine;
 * - `self-hosted` and the label of no declared machine, or of two: **unclaimed**, counted apart, so that its hours are neither lost nor given to a
 *   machine that may not have run them;
 * - no label at all, or a job the workflow skipped (`conclusion: skipped`, a job-level `if` that was false: GitHub still lists the labels it asked for):
 *   the job never reached a runner, so it ran nowhere and counts nowhere.
 *
 * ## Hours
 *
 * The seconds between `started_at` and `completed_at` of a finished job, clipped to the month: a job that crosses midnight of the last day counts
 * for the part that fell in each month. A job that has not finished (queued, waiting, running) is not counted, and said so. Every attempt of a run
 * counts (a re-run is time the machine spent), and `reruns` says how many of the counted jobs were one.
 *
 * ## The jobs the pre-job step skipped
 *
 * **The generated workflows do not have a pre-job step yet** (FR-CIP-008, #1423), so what makes a job "skipped by the pre-job step" is defined here, as
 * the smallest reader contract, and it is what that ticket has to honor, or to change in `skippedByPreJob` alone: the pre-job step is the step named
 * `PRE_JOB_STEP_NAME`, and a job it skipped is one that ran on a lent machine, completed that step, and then had every later step skipped (the
 * runner's own bookkeeping steps aside). A job that carries no such step says nothing about the pre-job step, so a report in which **no job of a lent
 * machine carries it** gives the skipped jobs as unavailable and never as none.
 */

export const USAGE_REPORT_VERSION = 1

/** The name of the pre-job step of the generated workflows, as the jobs API of the forge lists it among the steps of a job. */
export const PRE_JOB_STEP_NAME = 'sf-ci pre-job'

const SELF_HOSTED_LABEL = 'self-hosted'
/** The steps the runner adds around the ones the workflow writes. */
const RUNNER_STEP = /^(Set up job|Complete job|Post .*)$/

export interface Bucket {
  jobs: number
  seconds: number
  hours: number
}

export interface MachineUsage {
  label: string
  /** The platform, the trust and the commitment of the machine, as `sf ci resources list` says them. */
  commitment: string
  /** How the machine is driven. A job an executor starts over SSH is not a job of the forge: its hours are not in this report. */
  via: CiMachineVia
  /** `null`: the forge could not be read. */
  jobs: number | null
  reruns: number | null
  seconds: number | null
  hours: number | null
  /** The jobs the pre-job step skipped. `null`: unavailable. */
  skipped: number | null
  /** What the executor measured. `null`: unavailable. */
  executor: ExecutorUsage | null
}

export interface SkippedJob {
  machine: string
  job: string
  run: number
  at: string
  url: string | null
}

export interface UsageReport {
  reportVersion: typeof USAGE_REPORT_VERSION
  period: { month: string; from: string; to: string; state: UsagePeriod['state']; readAt: string }
  forge: {
    available: boolean
    reason?: string
    /** What was read is a lower bound: `problems` says what was not. */
    partial: boolean
    problems: string[]
    runs: number | null
    jobs: number | null
    requests: number | null
    /** Jobs that had not finished (queued, waiting, running) or have no usable timing: they are not counted. */
    notCounted: number
  }
  machines: MachineUsage[]
  /** GitHub-hosted runners: no machine the project lends. `null` when the forge could not be read. */
  githubHosted: Bucket | null
  /** Self-hosted jobs that no declared machine claims, or that more than one does. */
  unclaimed: Bucket | null
  skipped: { available: boolean; reason?: string; jobs: SkippedJob[] }
  executor: {
    available: boolean
    reason?: string
    partial: boolean
    problems: string[]
    totals: { breaches: number; suspensions: number; incidents: number } | null
  }
  /** Any of the figures above is a lower bound. */
  partial: boolean
  warnings: string[]
}

export interface UsageInputs {
  period: UsagePeriod
  machines: readonly CiMachine[]
  forge: ForgeReading
  executor: ExecutorReading
  now: Date
  warnings?: string[]
}

type Where = { kind: 'machine'; label: string } | { kind: 'github' } | { kind: 'unclaimed' }

/** Where a job ran, from its labels; `undefined` for a job that never reached a runner. */
export function whereRan(job: Pick<ForgeJob, 'labels'>, machines: readonly Pick<CiMachine, 'label'>[]): Where | undefined {
  const labels = job.labels.map((label) => label.toLowerCase())
  if (labels.length === 0) return undefined
  if (!labels.includes(SELF_HOSTED_LABEL)) return { kind: 'github' }
  const claimed = machines.filter((machine) => labels.includes(machine.label.toLowerCase()))
  return claimed.length === 1 ? { kind: 'machine', label: claimed[0].label } : { kind: 'unclaimed' }
}

/**
 * Whether the pre-job step skipped a job: `undefined` when the job carries no such step (it says nothing), `true` when the step completed and every
 * later step the workflow wrote was skipped, `false` otherwise (the step failed or was itself skipped, or something after it ran).
 */
export function skippedByPreJob(job: Pick<ForgeJob, 'steps'>): boolean | undefined {
  const index = job.steps.findIndex((step) => step.name === PRE_JOB_STEP_NAME)
  if (index < 0) return undefined
  if (job.steps[index].conclusion !== 'success') return false
  const after = job.steps.slice(index + 1).filter((step) => !RUNNER_STEP.test(step.name))
  return after.length > 0 && after.every((step) => step.conclusion === 'skipped')
}

interface Tally {
  jobs: number
  reruns: number
  seconds: number
  skipped: number
  carriesPreJob: boolean
}

const newTally = (): Tally => ({ jobs: 0, reruns: 0, seconds: 0, skipped: 0, carriesPreJob: false })
const hoursOf = (seconds: number): number => Math.round((seconds / 3600) * 100) / 100
const bucketOf = (tally: Tally): Bucket => ({ jobs: tally.jobs, seconds: tally.seconds, hours: hoursOf(tally.seconds) })

/** The report of a month, from what the forge and the executor gave. */
export function buildUsageReport(input: UsageInputs): UsageReport {
  const { period, machines, forge, executor } = input
  const tallies = new Map<string, Tally>(machines.map((machine) => [machine.label, newTally()]))
  const hosted = newTally()
  const unclaimed = newTally()
  const skippedJobs: SkippedJob[] = []
  let notCounted = 0

  if (forge.status === 'read') {
    for (const job of forge.jobs) {
      const where = whereRan(job, machines)
      if (where === undefined) continue
      // a job the workflow skipped (an `if` that was false) never reached a runner, although GitHub lists the labels it asked for: it ran nowhere
      if (job.conclusion === 'skipped') continue
      // a job that has not finished is time not yet spent: it is counted when it has
      const started = job.startedAt === null ? Number.NaN : Date.parse(job.startedAt)
      const ended = job.completedAt === null ? Number.NaN : Date.parse(job.completedAt)
      if (job.status !== 'completed' || Number.isNaN(started) || Number.isNaN(ended) || ended < started) {
        notCounted += 1
        continue
      }
      const seconds = overlapSeconds(started, ended, period)
      // a job with no time in the month belongs to another month; one of no length at all belongs to the month it started in
      if (seconds === 0 && !(started === ended && started >= period.from.getTime() && started < period.to.getTime())) continue
      const tally = where.kind === 'machine' ? (tallies.get(where.label) as Tally) : where.kind === 'github' ? hosted : unclaimed
      tally.jobs += 1
      tally.seconds += seconds
      if (job.attempt > 1) tally.reruns += 1
      if (where.kind !== 'machine') continue
      const skipped = skippedByPreJob(job)
      if (skipped === undefined) continue
      tally.carriesPreJob = true
      if (skipped) {
        tally.skipped += 1
        skippedJobs.push({ machine: where.label, job: printable(job.name), run: job.runId, at: new Date(ended).toISOString(), url: job.url })
      }
    }
  }
  skippedJobs.sort((a, b) => a.at.localeCompare(b.at) || a.run - b.run)

  const forgeRead = forge.status === 'read'
  const preJobSeen = [...tallies.values()].some((tally) => tally.carriesPreJob)
  const skippedAvailable = forgeRead && preJobSeen
  const executorRead = executor.available

  const rows: MachineUsage[] = machines.map((machine) => {
    const tally = tallies.get(machine.label) as Tally
    return {
      label: machine.label,
      commitment: machineText(machine),
      via: machine.via ?? CI_MACHINE_VIA_DEFAULT,
      jobs: forgeRead ? tally.jobs : null,
      reruns: forgeRead ? tally.reruns : null,
      seconds: forgeRead ? tally.seconds : null,
      hours: forgeRead ? hoursOf(tally.seconds) : null,
      skipped: skippedAvailable ? tally.skipped : null,
      executor: executor.available ? (executor.machines.get(machine.label) ?? null) : null
    }
  })

  const totals = executor.available
    ? [...executor.machines.values()].reduce(
        (sum, usage) => ({ breaches: sum.breaches + usage.breaches, suspensions: sum.suspensions + usage.suspensions, incidents: sum.incidents + usage.incidents }),
        { breaches: 0, suspensions: 0, incidents: 0 }
      )
    : null

  return {
    reportVersion: USAGE_REPORT_VERSION,
    period: { month: period.month, from: period.from.toISOString(), to: period.to.toISOString(), state: period.state, readAt: input.now.toISOString() },
    forge: forgeRead
      ? { available: true, partial: forge.partial, problems: forge.problems, runs: forge.runs, jobs: forge.jobs.length, requests: forge.requests, notCounted }
      : { available: false, reason: forge.reason, partial: false, problems: [], runs: null, jobs: null, requests: null, notCounted: 0 },
    machines: rows,
    githubHosted: forgeRead ? bucketOf(hosted) : null,
    unclaimed: forgeRead ? bucketOf(unclaimed) : null,
    skipped: skippedAvailable ? { available: true, jobs: skippedJobs } : { available: false, reason: skippedReason(forgeRead, machines.length), jobs: [] },
    executor: executor.available
      ? { available: true, partial: executor.partial, problems: executor.problems, totals }
      : { available: false, reason: executor.reason, partial: false, problems: [], totals: null },
    partial: (forgeRead && forge.partial) || (executorRead && executor.partial),
    warnings: input.warnings ?? []
  }
}

function skippedReason(forgeRead: boolean, machineCount: number): string {
  if (!forgeRead) return 'the forge could not be read'
  if (machineCount === 0) return 'no machine is lent to the CI'
  return `no job that ran on a lent machine carries the pre-job step (${PRE_JOB_STEP_NAME}): the generated workflows get it with the machine commitments (FR-CIP-008)`
}

// ---- what is printed -----------------------------------------------------------------------------------------------------------------------------
//
// The text and the JSON of `sf ci report` come from the one report above, so that the two cannot say different things. The JSON is the report
// itself, versioned by `reportVersion`; a figure that is not known is `null` there and `unavailable` in the text, never a zero.

/** The problems shown, then how many more there are: a read that fails on every run must not print a page. */
const MAX_PROBLEMS_SHOWN = 8
/** The skipped jobs listed in the text. The JSON lists them all. */
const MAX_SKIPPED_SHOWN = 20

const day = (instant: string): string => instant.slice(0, 10)
const minute = (instant: string): string => `${instant.slice(0, 10)} ${instant.slice(11, 16)}`

function rangeText(period: UsageReport['period']): string {
  const lastDay = day(new Date(Date.parse(period.to) - 86_400_000).toISOString())
  const state = period.state === 'in-progress' ? `, month to date at ${minute(period.readAt)}Z, a later run gives more` : ''
  return `${day(period.from)} to ${lastDay}, UTC${state}`
}

const countText = (bucket: Bucket): string => `${formatDuration(bucket.seconds)} over ${plural(bucket.jobs, 'job')}`

function machineHours(machine: MachineUsage): string {
  if (machine.seconds === null || machine.jobs === null) return 'unavailable'
  const reruns = machine.reruns !== null && machine.reruns > 0 ? ` (${plural(machine.reruns, 're-run')})` : ''
  return `${formatDuration(machine.seconds)} over ${plural(machine.jobs, 'job')}${reruns}`
}

/** `2 breaches (maxCores 1, window 1)`: what the executor measured for a machine. */
function executorText(usage: ExecutorUsage): string {
  const by = (table: Record<string, number>): string => {
    const entries = Object.entries(table)
    return entries.length === 0 ? '' : ` (${entries.map(([key, n]) => `${key} ${n}`).join(', ')})`
  }
  const incidents = usage.incidents === 0 ? 'no protected site crossed its threshold' : `${plural(usage.incidents, 'protected-site incident')}${by(usage.bySite)}`
  return `${plural(usage.breaches, 'breach', 'breaches')}${by(usage.byCommitment)}, ${plural(usage.suspensions, 'suspension')}, ${incidents}`
}

/** The text of `sf ci report`, as lines. */
export function usageLines(report: UsageReport): string[] {
  const lines: string[] = [chalk.bold(`CI usage per machine, ${report.period.month} (${rangeText(report.period)})`), '']

  if (report.forge.available) {
    lines.push(`Hours come from the forge's job timings: ${plural(report.forge.runs ?? 0, 'run')} and ${plural(report.forge.jobs ?? 0, 'job')} read from GitHub.`)
  } else {
    lines.push(chalk.yellow(`The forge could not be read (${report.forge.reason ?? 'no reason given'}): no hours are given, and that is not zero hours.`))
  }
  const problems = [...report.forge.problems, ...report.executor.problems]
  if (report.partial) {
    lines.push(chalk.yellow('PARTIAL: what follows is a lower bound, because'))
    for (const problem of problems.slice(0, MAX_PROBLEMS_SHOWN)) lines.push(chalk.yellow(`  - ${problem}`))
    if (problems.length > MAX_PROBLEMS_SHOWN) lines.push(chalk.yellow(`  - and ${problems.length - MAX_PROBLEMS_SHOWN} more`))
  }
  if (report.forge.notCounted > 0) lines.push(`${plural(report.forge.notCounted, 'job')} not finished, or with no usable timing: not counted.`)
  lines.push('')

  if (report.machines.length === 0) {
    lines.push('Machines: none is lent to the CI (ci.resources.machines declares none).')
  } else {
    lines.push('Machines')
    const width = Math.max(...report.machines.map((machine) => machine.label.length))
    for (const machine of report.machines) {
      lines.push(`  ${machine.label.padEnd(width)}  ${machineHours(machine)}`)
      lines.push(`  ${' '.repeat(width)}  commitment: ${machine.commitment}`)
      if (machine.skipped !== null) lines.push(`  ${' '.repeat(width)}  skipped by the pre-job step: ${plural(machine.skipped, 'job')}`)
      if (machine.executor !== null) lines.push(`  ${' '.repeat(width)}  executor: ${executorText(machine.executor)}`)
    }
  }

  if (report.githubHosted !== null) lines.push('', `GitHub-hosted runners (no machine you lend): ${countText(report.githubHosted)}`)
  if (report.unclaimed !== null && report.unclaimed.jobs > 0) lines.push(`Self-hosted runners that no declared machine claims: ${countText(report.unclaimed)}`)

  lines.push('')
  if (report.skipped.available) {
    lines.push(`Jobs skipped by the pre-job step: ${report.skipped.jobs.length}`)
    for (const job of report.skipped.jobs.slice(0, MAX_SKIPPED_SHOWN)) lines.push(`  ${minute(job.at)}Z  ${job.machine}  ${job.job} (run ${job.run})`)
    if (report.skipped.jobs.length > MAX_SKIPPED_SHOWN) lines.push(`  and ${report.skipped.jobs.length - MAX_SKIPPED_SHOWN} more (--json lists them all)`)
  } else {
    lines.push(chalk.yellow(`Jobs skipped by the pre-job step: unavailable, ${report.skipped.reason ?? 'no reason given'}.`))
  }
  if (report.executor.available && report.executor.totals !== null) {
    const { breaches, suspensions, incidents } = report.executor.totals
    lines.push(`Executor measurements: ${plural(breaches, 'breach', 'breaches')}, ${plural(suspensions, 'suspension')}, ${plural(incidents, 'protected-site incident')} in all.`)
  } else {
    lines.push(chalk.yellow(`Executor measurements (breaches, suspensions, protected-site incidents): unavailable, ${report.executor.reason ?? 'no reason given'}.`))
  }
  if (report.machines.some((machine) => machine.via === 'executor')) {
    lines.push('', "The hours are the forge's: a machine driven by an executor (via executor, the default) shows the jobs the forge saw, not the ones the executor ran itself over SSH.")
  }
  for (const warning of report.warnings) lines.push('', chalk.yellow(warning))
  return lines
}

/** The JSON of `sf ci report`: the report, versioned. */
export const usageJson = (report: UsageReport): UsageReport => report
