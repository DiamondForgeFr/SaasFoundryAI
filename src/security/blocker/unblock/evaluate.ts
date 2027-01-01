import type { GithubRepository } from '../../../lines/protection'
import type { DependencyScanReport } from '../../scan-declaration'
import { ForgeFailure, readCommitParents, readJobLog, readMergeBase, type GhApi } from '../forge'
import type { BlockingAdvisory } from '../contract'
import { FAILING, readReportOfRun, readScanRuns, unrunChecks, type ScanRun } from '../scan-runs'

/**
 * What the runs of the dependency scan say of a commit, for `sf security unblock` (#1525). Before the merge of the fix, the latest run of each check is what
 * it says. After it, a run counts only when it is **proven** to hold the fix (AC-3): GitHub runs a `pull_request` workflow on the merge commit of the pull
 * request into its base as they were at the event, and a re-run takes the same commit again, so a green run alone proves nothing.
 *
 * Every declared check has to speak: one with no run leaves a commit not green, whatever the others say.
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

/** A branch as a path of the API, each segment encoded. */
export const refPath = (branch: string): string => branch.split('/').map(encodeURIComponent).join('/')

/** The runs of each check of a commit, newest first. */
function byCheck(runs: readonly ScanRun[]): ScanRun[][] {
  const groups = new Map<string, ScanRun[]>()
  for (const run of runs) groups.set(run.group, [...(groups.get(run.group) ?? []), run])
  return [...groups.values()]
}

export interface LatestRuns {
  /** The latest run of each check that gives a verdict or is still running, or the latest one when none does. */
  latest: Array<{ run: ScanRun; result: Result }>
  /** The declared checks with no run. */
  unrun: string[]
}

export async function latestRuns(context: ScanContext, head: string): Promise<LatestRuns> {
  const runs = await readScanRuns(context.gh, context.repository, context.checks, head)
  const latest = byCheck(runs).map((check) => {
    const run = check.find((candidate) => resultOf(candidate) !== 'none') ?? check[0]
    return { run, result: resultOf(run) }
  })
  return { latest, unrun: unrunChecks(context.checks, runs) }
}

/** What a failed run of the scan says: the findings that block it, with their advisory ids, or why they cannot be told. */
export async function blockingOf(context: ScanContext, scan: ScanRun, head: string): Promise<{ findings: BlockingAdvisory[]; advisories: string[]; reason: string | null }> {
  const none = (reason: string) => ({ findings: [], advisories: [], reason })
  if (scan.run === null || scan.jobId === null) return none('not-an-actions-job')
  const read = await readReportOfRun(context.gh, context.repository, context.report, scan.run, scan.jobId, head)
  if (!read.ok) return none(read.reason)
  if (read.report.status !== 'blocked-policy' || read.report.blocking.length === 0) {
    return none(read.report.status === 'scanner-input-failure' ? 'scanner-input-failure' : 'no-blocking-advisory')
  }
  return { findings: read.report.blocking, advisories: [...new Set(read.report.blocking.map((advisory) => advisory.id))], reason: null }
}

/**
 * The merge commit a `pull_request` run checked out, as `actions/checkout` prints the fetch of it (`+<sha>:refs/remotes/pull/<n>/merge`), the first one of the
 * log: the checkout is the first step of a job. `null` when the log names none.
 */
export function testedMergeCommit(log: string, pullRequest: number): string | null {
  return new RegExp(`\\+([0-9a-f]{40}(?:[0-9a-f]{24})?):refs/remotes/pull/${pullRequest}/merge(?![\\w/])`).exec(log)?.[1] ?? null
}

/** Whether a run holds the fix: `unreadable` when what would say cannot be read. */
type Proof = 'yes' | 'no' | 'unreadable'

const UNREADABLE: ReadonlySet<string> = new Set(['not-found', 'gone', 'too-large'])

/** Does the history of `ref` (a commit, or a branch as a path of the API) hold the commit? */
const holdsCommit = async (context: ScanContext, ref: string, commit: string): Promise<boolean> => (await readMergeBase(context.gh, context.repository, commit, ref)) === commit

/**
 * Is the fix in what an ended run checked out, for a pull request whose head does not hold it? Only a `pull_request` run can say so: its log names the merge
 * commit, that commit must be the merge of this very head, its other parent, the base it was built on, must hold the fix, and the branch the pull request goes
 * into (`target`) must hold that base: retargeted since, nothing scanned it on this one. Any other event checks out the head.
 */
async function holdsFix(context: ScanContext, scan: ScanRun, head: string, pullRequest: number, fix: string, target: string): Promise<Proof> {
  if (scan.run === null || scan.run.event !== 'pull_request' || scan.run.headSha !== head || scan.jobId === null) return 'no'
  try {
    const merge = testedMergeCommit(await readJobLog(context.gh, context.repository, scan.jobId), pullRequest)
    if (merge === null) return 'no'
    const parents = await readCommitParents(context.gh, context.repository, merge)
    const base = parents.find((parent) => parent !== head)
    if (parents.length !== 2 || !parents.includes(head) || base === undefined) return 'no'
    return (await holdsCommit(context, base, fix)) && (await holdsCommit(context, target, base)) ? 'yes' : 'no'
  } catch (error) {
    if (error instanceof ForgeFailure && UNREADABLE.has(error.kind)) return 'unreadable'
    throw error
  }
}

/** What the runs of a pull request that hold the fix say: `unproven` when none is proven to hold it. */
export type AfterFix = { state: 'green' | 'blocked' | 'red' | 'unknown' | 'pending' | 'no-verdict' | 'unproven'; run: number | null; advisories: string[]; reason: string | null }

/** Of the states of several checks, the one that says the most: a pull request is green when every check is. */
const ORDER: ReadonlyArray<AfterFix['state']> = ['blocked', 'red', 'unknown', 'pending', 'no-verdict', 'unproven', 'green']

const says = (state: AfterFix['state'], scan: ScanRun | null = null, extra: Partial<AfterFix> = {}): AfterFix => ({ state, run: scan?.run?.id ?? null, advisories: [], reason: null, ...extra })

/**
 * What the runs of one check say, read newest first:
 * - one still running is the answer (`pending`), whatever it checked out;
 * - a cancelled or skipped one is passed over before its log is asked for (a skipped job has none);
 * - the first one proven to hold the fix is the answer;
 * - a newer failing run is never passed over for an older green one: proven not to hold the fix, no older green counts, and with a log that cannot be read
 *   it is `red`;
 * - a newer passing run whose log cannot be read hides no older one proven green; with nothing proven green the check is `unknown`;
 * - a failing run older than a passing one is not the latest word: with a log that cannot be read it is never `red`, and nothing older than it counts.
 */
async function checkAfterFix(context: ScanContext, runs: ScanRun[], head: string, headHolds: boolean, proofOf: (scan: ScanRun) => Promise<Proof>): Promise<AfterFix> {
  let cancelled: ScanRun | null = null
  let unreadable: ScanRun | null = null
  let failedSince = false
  let passedSince = false
  for (const scan of runs) {
    const result = resultOf(scan)
    if (result === 'pending') return says('pending', scan)
    if (result === 'none') {
      cancelled ??= scan
      continue
    }
    const proof = await proofOf(scan)
    if (proof === 'unreadable') {
      if (result === 'failed') {
        if (passedSince) break
        return says('red', scan, { reason: 'log-unreadable' })
      }
      unreadable ??= scan
      passedSince = true
    } else if (proof === 'no') {
      failedSince ||= result === 'failed'
      passedSince ||= result === 'success'
    } else if (result === 'success') {
      if (failedSince) break
      return says('green', scan)
    } else {
      if (unreadable !== null) break
      const { advisories, reason } = await blockingOf(context, scan, head)
      return advisories.length > 0 ? says('blocked', scan, { advisories }) : says('red', scan, { reason })
    }
  }
  if (unreadable !== null) return says('unknown', unreadable, { reason: 'log-unreadable' })
  return cancelled !== null && headHolds ? says('no-verdict', cancelled) : says('unproven')
}

export interface AfterFixOfPull extends AfterFix {
  /** The head holds the fix: then every run on it does, and what is missing is a run, not the fix. */
  headHolds: boolean
  /** The branch it goes into holds the fix; asked, and `true` possible, only when the head does not. */
  baseHolds: boolean
  /** The declared checks with no run on the head. */
  unrun: string[]
}

/** What the scan says of a pull request after the merge of the fix, from the runs proven to hold it. */
export async function afterFix(context: ScanContext, pull: { number: number; head: string; base: string }, fix: string): Promise<AfterFixOfPull> {
  const headHolds = await holdsCommit(context, pull.head, fix)
  const target = refPath(pull.base)
  // on a branch that lacks the fix no log can prove it, so none is read
  const baseHolds = !headHolds && (await holdsCommit(context, target, fix))
  const proofOf = async (scan: ScanRun): Promise<Proof> => (headHolds ? 'yes' : baseHolds ? holdsFix(context, scan, pull.head, pull.number, fix, target) : 'no')

  const runs = await readScanRuns(context.gh, context.repository, context.checks, pull.head)
  const unrun = unrunChecks(context.checks, runs)
  const results: AfterFix[] = []
  for (const check of byCheck(runs)) results.push(await checkAfterFix(context, check, pull.head, headHolds, proofOf))
  if (unrun.length > 0 || results.length === 0) results.push(says('unproven'))
  const worst = results.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state))[0]
  return { ...worst, advisories: [...new Set(results.flatMap((result) => result.advisories))], headHolds, baseHolds, unrun }
}
