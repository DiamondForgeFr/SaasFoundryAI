import { ForgeFailure, type ForgeFailureKind, type GhApi } from '../../security/blocker/forge'
import { blockedReport, finding, type FindingOptions, REPOSITORY, reportZip } from './blocker-forge'

/**
 * A stand-in for GitHub for the specs of `sf security unblock` (#1525): the pull requests of a repository, the check runs of their head commits, the runs
 * and jobs behind them, their logs and report artifacts, and the history of the commits. It answers `gh api` argument lists, and keeps every call.
 *
 * It is as strict as the real forge where the specs lean on it: a check run is found by the head commit it ran on, an ancestor test is answered by the
 * merge base of the two commits (the ancestor itself when it is one, another commit otherwise), and the log of a job holds what `actions/checkout` printed
 * (the merge commit it fetched) only when the run has one.
 */

/** A commit of the spec: forty times a letter or a digit. */
export const sha = (mark: string): string => mark.repeat(40).slice(0, 40)

export const FIX_HEAD = sha('f')
/** The commit the merge of the fix put on `develop`. */
export const FIX_COMMIT = sha('e')
export const DEVELOP = sha('d')
export const BRANCH_HEAD = sha('1')

export const SCAN = 'Dependency security'
export const ADVISORY = 'GHSA-aaaa-bbbb-cccc'
export const OTHER_ADVISORY = 'GHSA-dddd-eeee-ffff'

export interface FakePull {
  number: number
  state?: 'open' | 'closed'
  merged?: boolean
  draft?: boolean
  /** What `mergeable` answers, one value for each read (the last one stays): GitHub computes it after the first read. */
  mergeable?: boolean | null | Array<boolean | null>
  mergeCommit?: string | null
  base?: string
  baseSha?: string
  headRef?: string
  head?: string
  body?: string
  fork?: boolean
  /** What the pull request is from its second read on. */
  later?: Partial<Omit<FakePull, 'number' | 'later'>>
}

export interface FakeRun {
  id: number
  /** The head commit the check run is on. */
  head: string
  name?: string
  workflow?: string
  event?: string
  status?: string
  conclusion?: string | null
  /** The findings of the report of a failing run, each an advisory id or a whole finding; `[]` for a scan that could not give a verdict. */
  blocking?: Array<string | FindingOptions>
  /** What `actions/checkout` fetched: the test merge commit of the pull request, and the base commit it was built on; `parents` gives that commit others. */
  checkout?: { pullRequest: number; merge: string; base: string; parents?: string[] }
  /** The log of the job, whole, instead of the one built from `checkout`. */
  log?: string
  /** The report artifact expired. */
  expired?: boolean
}

export interface World {
  pulls: FakePull[]
  runs?: FakeRun[]
  /** The commits each commit holds in its history, besides itself. */
  history?: Record<string, string[]>
  /** The commit at the tip of each branch, by name. */
  branches?: Record<string, string>
  /** An endpoint (its start, after `repos/acme/app/`) that fails with this kind. */
  fail?: Record<string, ForgeFailureKind>
  /** `gh` refuses to print a log with terminal escape sequences without `--allow-escape-sequences`. */
  escapes?: boolean
}

export interface FakeWorld {
  gh: GhApi
  calls: string[][]
  /** The endpoints asked, after `repos/acme/app/`. */
  endpoints: () => string[]
}

const PREFIX = `repos/${REPOSITORY.owner}/${REPOSITORY.repo}/`
const jobOf = (run: number): number => run * 10

export function world(state: World): FakeWorld {
  const calls: string[][] = []
  const reads = new Map<number, number>()
  const runs = state.runs ?? []
  const parents = new Map<string, string[]>()
  for (const run of runs) if (run.checkout !== undefined) parents.set(run.checkout.merge, run.checkout.parents ?? [run.checkout.base, run.head])
  const holds = (ancestor: string, commit: string): boolean =>
    ancestor === commit || (state.history?.[commit] ?? []).includes(ancestor) || (parents.get(commit) ?? []).some((parent) => holds(ancestor, parent))

  const zipOf = (run: FakeRun): Buffer => {
    const ids = run.blocking ?? [ADVISORY]
    const report =
      ids.length === 0
        ? { schema: 1, status: 'scanner-input-failure', exitCode: 2, generatedAt: '2026-12-24T05:00:00Z', coverage: [], findings: [], reasons: ['the registry did not answer'], notes: [] }
        : blockedReport(ids.map((found) => finding(typeof found === 'string' ? { id: found } : found)))
    return reportZip(report)
  }

  const answer = (path: string): unknown => {
    const bare = path.split('?')[0]
    let match = /^pulls\/(\d+)$/.exec(bare)
    if (match !== null) {
      const number = Number(match[1])
      const known = state.pulls.find((candidate) => candidate.number === number)
      if (known === undefined) return undefined
      const read = reads.get(number) ?? 0
      reads.set(number, read + 1)
      const pull: FakePull = read > 0 ? { ...known, ...known.later } : known
      const mergeable = Array.isArray(pull.mergeable) ? pull.mergeable[Math.min(read, pull.mergeable.length - 1)] : pull.mergeable === undefined ? true : pull.mergeable
      return {
        state: pull.state ?? (pull.merged === true ? 'closed' : 'open'),
        merged: pull.merged ?? false,
        draft: pull.draft ?? false,
        mergeable,
        merge_commit_sha: pull.mergeCommit ?? null,
        changed_files: 1,
        head: {
          sha: pull.head ?? BRANCH_HEAD,
          ref: pull.headRef ?? `feature/${number}-change`,
          repo: { full_name: pull.fork ? 'someone/app' : 'acme/app' }
        },
        base: { ref: pull.base ?? 'develop', sha: pull.baseSha ?? DEVELOP, repo: { full_name: 'acme/app' } },
        body: pull.body ?? null
      }
    }
    match = /^commits\/([0-9a-f]+)\/check-runs$/.exec(bare)
    if (match !== null) {
      const mine = runs.filter((run) => run.head === match?.[1])
      return {
        total_count: mine.length,
        check_runs: mine.map((run) => ({
          name: run.name ?? SCAN,
          status: run.status ?? 'completed',
          conclusion: run.conclusion === undefined ? 'failure' : run.conclusion,
          details_url: `https://github.com/acme/app/actions/runs/${run.id}/job/${jobOf(run.id)}`
        }))
      }
    }
    match = /^actions\/runs\/(\d+)$/.exec(bare)
    if (match !== null) {
      const run = runs.find((candidate) => candidate.id === Number(match?.[1]))
      if (run === undefined) return undefined
      return {
        id: run.id,
        name: run.workflow ?? SCAN,
        head_sha: run.head,
        path: '.github/workflows/dependency-security.yml',
        event: run.event ?? 'pull_request',
        run_number: run.id,
        run_attempt: 1
      }
    }
    match = /^actions\/runs\/(\d+)\/artifacts$/.exec(bare)
    if (match !== null) {
      const run = runs.find((candidate) => candidate.id === Number(match?.[1]))
      if (run === undefined) return undefined
      return {
        total_count: 1,
        artifacts: [
          {
            id: run.id,
            name: `dependency-security-${run.id}-1`,
            size_in_bytes: zipOf(run).length,
            expired: run.expired ?? false,
            created_at: '2026-12-24T05:00:00Z',
            workflow_run: { head_sha: run.head }
          }
        ]
      }
    }
    match = /^actions\/jobs\/(\d+)$/.exec(bare)
    if (match !== null) {
      const run = runs.find((candidate) => jobOf(candidate.id) === Number(match?.[1]))
      return run === undefined ? undefined : { id: jobOf(run.id), run_id: run.id, run_attempt: 1 }
    }
    match = /^git\/commits\/([0-9a-f]+)$/.exec(bare)
    if (match !== null) {
      const found = parents.get(match[1])
      return found === undefined ? undefined : { sha: match[1], parents: found.map((parent) => ({ sha: parent })) }
    }
    match = /^compare\/([0-9a-f]+)\.\.\.(.+)$/.exec(bare)
    if (match !== null) {
      // the head of a comparison is a commit, or a branch by its name, each segment encoded
      const head = match[2].split('/').map(decodeURIComponent).join('/')
      return { merge_base_commit: { sha: holds(match[1], state.branches?.[head] ?? head) ? match[1] : sha('0') } }
    }
    return undefined
  }

  const gh: GhApi = async (args) => {
    calls.push(args)
    const [verb, flag, host, endpoint, ...rest] = args
    if (verb !== 'api' || flag !== '--hostname' || host !== REPOSITORY.host || !endpoint.startsWith(PREFIX) || rest.some((extra) => extra !== '--allow-escape-sequences'))
      throw new Error(`unexpected call: ${args.join(' ')}`)
    const path = endpoint.slice(PREFIX.length)
    for (const [start, kind] of Object.entries(state.fail ?? {})) if (path.startsWith(start)) throw new ForgeFailure(kind)
    const log = /^actions\/jobs\/(\d+)\/logs$/.exec(path)
    if (log !== null) {
      const run = runs.find((candidate) => jobOf(candidate.id) === Number(log[1]))
      // a skipped job ran no step: it has no log
      if (run === undefined || run.conclusion === 'skipped') throw new ForgeFailure('not-found')
      if (state.escapes === true && rest.length === 0) throw new ForgeFailure('escape-sequences')
      const checkout =
        run.checkout === undefined
          ? []
          : [`2026-12-24T05:00:01Z [command]/usr/bin/git -c protocol.version=2 fetch --no-tags --depth=1 origin +${run.checkout.merge}:refs/remotes/pull/${run.checkout.pullRequest}/merge`]
      return Buffer.from(run.log ?? ['2026-12-24T05:00:00Z Run actions/checkout', ...checkout, '2026-12-24T05:00:09Z \u001b[36;1mnode scripts/saasfoundry/dependency-scan.cjs\u001b[0m'].join('\n'))
    }
    const zip = /^actions\/artifacts\/(\d+)\/zip$/.exec(path)
    if (zip !== null) {
      const run = runs.find((candidate) => candidate.id === Number(zip[1]))
      if (run === undefined) throw new ForgeFailure('not-found')
      return zipOf(run)
    }
    const body = answer(path)
    if (body === undefined) throw new ForgeFailure('not-found')
    return Buffer.from(JSON.stringify(body))
  }

  return { gh, calls, endpoints: () => calls.map((call) => call[3].slice(PREFIX.length)) }
}
