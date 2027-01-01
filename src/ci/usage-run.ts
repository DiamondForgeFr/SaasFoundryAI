import { readProjectManifest } from './placement-record'
import { readPushRepository, type GhRunner } from './repo-context'
import { readCiResources } from './resources'
import { usagePeriod } from './usage-core'
import { buildUsageReport, usageJson, usageLines, type UsageReport } from './usage-report'
import { executorJournalPath, ghRunnerIn, protectedSites, readExecutorJournal, readForgeJobs, type ExecutorReading, type ForgeReading } from './usage-read'
import { issueLines } from './placement-view'

/**
 * `sf ci report [--month [YYYY-MM]] [--json]` (#1424, FR-CIP-009): per machine the project lends, the hours of CI the forge's job timings give, the
 * jobs the commitment of the machine held back (#1423), and, when an executor recorded them, its breaches, suspensions and protected-site incidents. It reads the forge
 * and the clone and writes nothing, in the project or on GitHub. This file wires the readers together; the reading of the facts is
 * `usage-report.ts`, and what each reader contracts to give is in `usage-read.ts`.
 *
 * Exit codes: `0` for a report, **a partial one included** (it says so, in the text and in `partial` of the JSON); `1` when there is no report to
 * give: the month is not a month, the checkout or its manifest cannot be used, or the forge could not be read at all (the report is still printed,
 * with no hours, so that a script that reads the JSON sees `forge.available: false` and not a zero).
 */

export interface UsageReportOptions {
  /** Commander: the month for `--month <YYYY-MM>`, `true` for `--month` with no value, `undefined` without it. */
  month?: string | boolean
  json?: boolean
}

export interface UsageReportDeps {
  /** `gh`, in the project. */
  gh?: GhRunner
  now?: () => Date
  /** The journal of the executor. Defaults to the one in the Git directory of the clone. */
  journal?: string
  out?: (text: string) => void
  concurrency?: number
}

/** The report of a month for a checkout. Reads, never writes. */
export async function readUsageReport(root: string, options: UsageReportOptions = {}, deps: UsageReportDeps = {}): Promise<UsageReport> {
  const now = (deps.now ?? (() => new Date()))()
  const period = usagePeriod(options.month, now)
  const manifest = await readProjectManifest(root)
  const resources = readCiResources(manifest)

  const repository = await readPushRepository(root)
  const forge: ForgeReading =
    repository === null
      ? { status: 'unavailable', reason: 'the push remote of this clone is not a GitHub repository' }
      : await readForgeJobs({ gh: deps.gh ?? ghRunnerIn(root), repository, from: period.from, to: period.to, ...(deps.concurrency !== undefined ? { concurrency: deps.concurrency } : {}) })

  const journal = deps.journal ?? (await executorJournalPath(root))
  const executor: ExecutorReading = await readExecutorJournal(
    journal,
    period,
    resources.machines.map((machine) => machine.label),
    { sites: protectedSites(resources.machines), now: now.getTime() }
  )

  // a block that does not hold may have dropped a machine: the report says so, and `sf ci resources list` says which
  const warnings =
    resources.issues.length === 0
      ? []
      : [`ci.resources has ${resources.issues.length} issue(s), so a machine may be missing from this report (sf ci resources list says which):`, ...issueLines(resources.issues).slice(0, 5)]
  return buildUsageReport({ period, machines: resources.machines, forge, executor, now, warnings })
}

/** `sf ci report`: print the report and set the exit code. */
export async function usageReportCommand(root: string, options: UsageReportOptions = {}, deps: UsageReportDeps = {}): Promise<void> {
  const report = await readUsageReport(root, options, deps)
  const out = deps.out ?? ((text: string) => console.log(text))
  out(options.json ? JSON.stringify(usageJson(report), null, 2) : usageLines(report).join('\n'))
  if (!report.forge.available) process.exitCode = 1
}
