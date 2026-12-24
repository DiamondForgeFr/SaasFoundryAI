import type { GithubRepository } from '../../../lines/protection'
import type { DependencyScanReport } from '../../scan-declaration'
import { ForgeFailure, readCommitParents, readJobLog, readMergeBase, type GhApi } from '../forge'
import { FAILING, readReportOfRun, readScanRuns, type ScanRun } from '../scan-runs'

/**
 * What the runs of the dependency scan say of a commit, for `sf security unblock` (#1525). Before the merge of the fix, the latest run of each check is what
 * it says. After it, a run counts only when it is **proven** to hold the fix (AC-3): GitHub runs a `pull_request` workflow on the merge commit of the pull
 * request into its base as they were at the event, and a re-run takes the same commit again, so a green run alone proves nothing.
 */

export interface ScanContext {
  gh: GhApi
  repository: GithubRepository
  checks: readonly string[]
  report: DependencyScanReport
}

/** What one run of a check says: it passed, it failed, it has not ended, or it gave no verdict (cancelled, skipped). */
type Result = 'success' | 'failed' | 'pending' | 'none'

const resultOf = (run: ScanRun): Result => (run.status !== 'completed' ? 'pending' : run.conclusion === 'success' ? 'success' : FAILING.has(run.conclusion ?? '') ? 'failed' : 'none')

/** The runs of each check of a commit, newest first. */
function byCheck(runs: readonly ScanRun[]): ScanRun[][] {
  const groups = new Map<string, ScanRun[]>()
  for (const run of runs) groups.set(run.group, [...(groups.get(run.group) ?? []), run])
  return [...groups.values()]
}

/** The latest run of each check that gives a verdict or is still running, or the latest one when none does. */
export async function latestRuns(context: ScanContext, head: string): Promise<Array<{ run: ScanRun; result: Result }>> {
  const groups = byCheck(await readScanRuns(context.gh, context.repository, context.checks, head))
  return groups.map((runs) => {
    const run = runs.find((candidate) => resultOf(candidate) !== 'none') ?? runs[0]
    return { run, result: resultOf(run) }
  })
}

/** What a failed run of the scan says: the advisories that block it, or why they cannot be told. */
export async function blockingOf(context: ScanContext, scan: ScanRun, head: string): Promise<{ advisories: string[]; reason: string | null }> {
  if (scan.run === null || scan.jobId === null) return { advisories: [], reason: 'not-an-actions-job' }
  const read = await readReportOfRun(context.gh, context.repository, context.report, scan.run, scan.jobId, head)
  if (!read.ok) return { advisories: [], reason: read.reason }
  if (read.report.status !== 'blocked-policy' || read.report.blocking.length === 0) {
    return { advisories: [], reason: read.report.status === 'scanner-input-failure' ? 'scanner-input-failure' : 'no-blocking-advisory' }
  }
  return { advisories: [...new Set(read.report.blocking.map((advisory) => advisory.id))], reason: null }
}

/**
 * The merge commit a `pull_request` run checked out, as `actions/checkout` prints the fetch of it (`+<sha>:refs/remotes/pull/<n>/merge`), the first one of the
 * log: the checkout is the first step of a job. `null` when the log names none.
 */
export function testedMergeCommit(log: string, pullRequest: number): string | null {
  return new RegExp(`\\+([0-9a-f]{40}(?:[0-9a-f]{24})?):refs/remotes/pull/${pullRequest}/merge(?![\\w/])`).exec(log)?.[1] ?? null
}

/** Whether a run holds the fix: `unknown` when what would say cannot be read, `pending` while its log is not complete. */
type Proof = 'yes' | 'no' | 'unknown' | 'pending'

const UNREADABLE: ReadonlySet<string> = new Set(['not-found', 'gone', 'too-large'])

/**
 * Is the fix in what a run checked out, for a pull request whose head does not hold it? Only a `pull_request` run can say so: its log names the merge commit,
 * that commit must be the merge of this very head, and its other parent, the base it was built on, must hold the fix. Any other event checks out the head.
 */
async function holdsFix(context: ScanContext, scan: ScanRun, head: string, pullRequest: number, fix: string): Promise<Proof> {
  if (scan.run === null || scan.run.event !== 'pull_request' || scan.run.headSha !== head || scan.jobId === null) return 'no'
  if (scan.status !== 'completed') return 'pending'
  try {
    const merge = testedMergeCommit(await readJobLog(context.gh, context.repository, scan.jobId), pullRequest)
    if (merge === null) return 'no'
    const parents = await readCommitParents(context.gh, context.repository, merge)
    const base = parents.find((parent) => parent !== head)
    if (parents.length !== 2 || !parents.includes(head) || base === undefined) return 'no'
    return (await readMergeBase(context.gh, context.repository, fix, base)) === fix ? 'yes' : 'no'
  } catch (error) {
    if (error instanceof ForgeFailure && UNREADABLE.has(error.kind)) return 'unknown'
    throw error
  }
}

/** What the runs of a pull request that hold the fix say: `unproven` when none is proven to hold it. */
export type AfterFix = { state: 'green' | 'blocked' | 'red' | 'unknown' | 'pending' | 'no-verdict' | 'unproven'; run: number | null; advisories: string[]; reason: string | null }

/** Of the states of several checks, the one that says the most: a pull request is green when every check is. */
const ORDER: ReadonlyArray<AfterFix['state']> = ['blocked', 'red', 'unknown', 'pending', 'no-verdict', 'unproven', 'green']

async function checkAfterFix(context: ScanContext, runs: ScanRun[], head: string, pullRequest: number, fix: string, headHolds: boolean): Promise<AfterFix> {
  const says = (state: AfterFix['state'], scan: ScanRun | null = null, extra: Partial<AfterFix> = {}): AfterFix => ({ state, run: scan?.run?.id ?? null, advisories: [], reason: null, ...extra })
  let noVerdict: ScanRun | null = null
  for (const scan of runs) {
    const proof: Proof = headHolds ? 'yes' : await holdsFix(context, scan, head, pullRequest, fix)
    if (proof === 'no') continue
    if (proof === 'unknown') return says('unknown', scan, { reason: 'log-unreadable' })
    if (proof === 'pending') return says('pending', scan)
    const result = resultOf(scan)
    if (result === 'none') {
      noVerdict ??= scan
      continue
    }
    if (result === 'pending') return says('pending', scan)
    if (result === 'success') return says('green', scan)
    const { advisories, reason } = await blockingOf(context, scan, head)
    return advisories.length > 0 ? says('blocked', scan, { advisories }) : says('red', scan, { reason })
  }
  return noVerdict === null ? says('unproven') : says('no-verdict', noVerdict)
}

/**
 * What the scan says of a pull request after the merge of the fix, from the runs proven to hold it, and whether its head holds the fix: then every run on it
 * does, and what is missing is a run, not the fix.
 */
export async function afterFix(context: ScanContext, head: string, pullRequest: number, fix: string): Promise<AfterFix & { headHolds: boolean }> {
  const headHolds = (await readMergeBase(context.gh, context.repository, fix, head)) === fix
  const results: AfterFix[] = []
  for (const runs of byCheck(await readScanRuns(context.gh, context.repository, context.checks, head))) {
    results.push(await checkAfterFix(context, runs, head, pullRequest, fix, headHolds))
  }
  if (results.length === 0) return { state: 'unproven', run: null, advisories: [], reason: null, headHolds }
  const worst = results.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state))[0]
  return { ...worst, advisories: [...new Set(results.flatMap((result) => result.advisories))], headHolds }
}
