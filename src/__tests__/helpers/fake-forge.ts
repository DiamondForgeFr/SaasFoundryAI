import type { GhRunner } from '../../ci/repo-context'

/**
 * A forge for the specs of `sf ci report` (#1424): a `gh` that answers the two calls the report makes, the list of the workflow runs of a repository
 * and the jobs of one run, from data. It keeps what the real API does that the report has to cope with, and which a looser fake would hide:
 *
 * - the runs come newest first, 100 to a page, and `created` is an inclusive range of instants;
 * - only the first `searchCap` (1000) results of a search can be reached, whatever the page, while `total_count` says how many there are;
 * - the jobs of a run are those of its **latest attempt** unless the call says `filter=all`, so a report that forgets it misses every re-run.
 *
 * Nothing here reaches GitHub, and every call is kept in `calls`, so a spec can say what was asked.
 */

export interface FakeJob {
  id: number
  run_id?: number
  run_attempt?: number
  name?: string
  labels?: string[]
  status?: string
  conclusion?: string | null
  started_at?: string | null
  completed_at?: string | null
  steps?: Array<{ name: string; conclusion: string | null }>
  html_url?: string
  runner_name?: string
}

export interface FakeRun {
  id: number
  created_at: string
  updated_at?: string
  jobs: FakeJob[]
}

export interface FakeForgeOptions {
  /** The most results a search of the runs gives. */
  searchCap?: number
  /** Makes a call fail: return an error (with a `stderr`), or nothing to let it through. */
  fail?: (path: string, query: URLSearchParams) => Error | undefined
}

export interface FakeForge {
  gh: GhRunner
  /** The endpoint of each call, with its query, in order. */
  calls: string[]
}

/** The error `gh` gives for a call that failed: the message names the command, and the reason is on its standard error. */
export const ghError = (stderr: string, extra: Record<string, unknown> = {}): Error => Object.assign(new Error(`Command failed: gh api\n${stderr}`), { stderr, ...extra })

/** A job as the jobs API lists it: finished, on the runner the labels ask for, in the time given. */
export function job(id: number, started: string, completed: string, extra: Partial<FakeJob> = {}): FakeJob {
  return { id, name: `job-${id}`, labels: ['ubuntu-latest'], status: 'completed', conclusion: 'success', started_at: started, completed_at: completed, steps: [], ...extra }
}

export function fakeForge(runs: FakeRun[], options: FakeForgeOptions = {}): FakeForge {
  const cap = options.searchCap ?? 1000
  const calls: string[] = []
  const gh: GhRunner = async (args) => {
    const endpoint = args[args.length - 1]
    calls.push(endpoint)
    const url = new URL(`https://forge.test/${endpoint}`)
    const path = url.pathname.slice(1)
    const failure = options.fail?.(path, url.searchParams)
    if (failure !== undefined) throw failure
    const page = Number(url.searchParams.get('page') ?? '1')
    const perPage = Number(url.searchParams.get('per_page') ?? '30')

    if (/^repos\/[^/]+\/[^/]+\/actions\/runs$/.test(path)) {
      const range = url.searchParams.get('created')?.split('..')
      const from = range === undefined ? Number.NEGATIVE_INFINITY : Date.parse(range[0])
      const to = range === undefined ? Number.POSITIVE_INFINITY : Date.parse(range[1])
      const matching = runs.filter((run) => Date.parse(run.created_at) >= from && Date.parse(run.created_at) <= to).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      const reachable = matching.slice(0, cap)
      const listed = reachable.slice((page - 1) * perPage, page * perPage).map((run) => ({ id: run.id, created_at: run.created_at, updated_at: run.updated_at ?? run.created_at }))
      return JSON.stringify({ total_count: matching.length, workflow_runs: listed })
    }

    const jobsOf = /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/jobs$/.exec(path)
    if (jobsOf !== null) {
      const run = runs.find((candidate) => candidate.id === Number(jobsOf[1]))
      if (run === undefined) throw ghError('gh: Not Found (HTTP 404)')
      const latest = Math.max(1, ...run.jobs.map((candidate) => candidate.run_attempt ?? 1))
      const all = url.searchParams.get('filter') === 'all' ? run.jobs : run.jobs.filter((candidate) => (candidate.run_attempt ?? 1) === latest)
      const listed = all.slice((page - 1) * perPage, page * perPage).map((candidate) => ({ run_id: run.id, run_attempt: 1, name: 'job', labels: [], steps: [], ...candidate }))
      return JSON.stringify({ total_count: all.length, jobs: listed })
    }
    throw ghError('gh: Not Found (HTTP 404)')
  }
  return { gh, calls }
}
