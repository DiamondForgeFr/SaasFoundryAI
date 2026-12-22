import chalk from 'chalk'

import type { ExecutorUsage } from './usage-executor'
import type { Bucket, MachineUsage, UsageReport } from './usage-report'
import { formatDuration, plural } from './usage-text'

/**
 * What `sf ci report` prints, as text and as JSON, from the one report (`buildUsageReport`), so that the two cannot say different things. The
 * JSON is the report itself, versioned by `reportVersion`; a figure that is not known is `null` there and `unavailable` here, never a zero.
 */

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
