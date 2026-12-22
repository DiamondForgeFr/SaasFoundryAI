import { execFile } from 'node:child_process'

import type { GithubRepository } from '../lines/protection'
import { isObject } from './config-issue'
import type { GhRunner } from './repo-context'

/**
 * What `sf ci report` reads from the forge (#1424, FR-CIP-009, AC-1): the jobs of the workflow runs of one month, with the timings and the runner
 * labels GitHub keeps for each. Nothing else is read, and no runner name is ever kept: a self-hosted runner is often named after its host, and the
 * report names a machine by the label the manifest gives it (NFR-CIP-001).
 *
 * The read is built to be wrong in a way that shows, never in a way that hides:
 *
 * - **Pagination.** Runs and jobs come 100 to a page and every page is read. GitHub returns at most 1000 results for a search of the runs by
 *   `created`, so a window that reports that many is cut in two and read again, down to one hour; an hour that still holds that many is read as far
 *   as GitHub goes, and said to be cut.
 * - **Re-runs.** The jobs of every attempt are read (`filter=all`), each attempt being time a machine really spent. A run can be re-run for 30 days
 *   after it started, so the runs created that long before the month are looked at too, and their jobs are read only when the run changed since the
 *   month began.
 * - **A read that fails or stops.** A request that fails, a rate limit, a response that is not what GitHub documents and a read that would take more
 *   than `FORGE_MAX_REQUESTS` requests leave a note and mark the reading **partial**: its totals are then a lower bound, and the report says so. A
 *   read where not one request succeeded is `unavailable`, which is not zero hours.
 */

/** Results of one page: the most GitHub gives. */
export const FORGE_PAGE_SIZE = 100
/** The most results GitHub returns for a search of the runs by `created`. */
export const FORGE_SEARCH_CAP = 1000
/** How long a run can be re-run after it started: a run older than this has no job in the month unless it was re-run before. */
export const FORGE_RERUN_DAYS = 30
/** The requests one report may make: a rate limit is 5000 an hour. */
export const FORGE_MAX_REQUESTS = 3000
/** How many requests go at once. */
export const FORGE_CONCURRENCY = 6

const MIN_SPAN_MS = 3_600_000
const MAX_JOB_PAGES = 20
const MAX_PROBLEMS = 50
const GH_TIMEOUT_MS = 60_000
const DAY_MS = 86_400_000

export interface ForgeStep {
  name: string
  conclusion: string | null
}

/** A job of a workflow run, as the forge describes it. */
export interface ForgeJob {
  id: number
  runId: number
  /** The attempt of the run that this job belongs to: 1 for the first, more for a re-run. */
  attempt: number
  name: string
  /** The labels the job asked its runner for: `self-hosted` and the label of a lent machine, or the name of a GitHub-hosted image. */
  labels: string[]
  status: string
  conclusion: string | null
  startedAt: string | null
  completedAt: string | null
  steps: ForgeStep[]
  url: string | null
}

export type ForgeReading =
  | { status: 'unavailable'; reason: string }
  | {
      status: 'read'
      jobs: ForgeJob[]
      /** The runs the forge listed for the window. */
      runs: number
      requests: number
      /** The reading is a lower bound: something was not read, and `problems` says what. */
      partial: boolean
      problems: string[]
    }

export interface ForgeParams {
  gh: GhRunner
  repository: GithubRepository
  /** The month: its first instant, and the first instant of the next one. */
  from: Date
  to: Date
  concurrency?: number
  maxRequests?: number
}

/** `gh`, run in the project: no prompt, a long enough wait and room for a page of jobs with their steps. */
export function ghRunnerIn(cwd: string): GhRunner {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile('gh', args, { cwd, timeout: GH_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' } }, (error, stdout, stderr) =>
        error ? reject(Object.assign(error, { stderr: String(stderr) })) : resolve(String(stdout))
      )
    })
}

/**
 * Why a call to `gh` failed, in words that name no repository, URL or token, and whether the next calls would fail the same way (`stop`): a rate
 * limit, a refusal and a repository that is not found do not change from one request to the next.
 */
export function describeGhFailure(error: unknown): { reason: string; stop: boolean } {
  const failure = (isObject(error) ? error : {}) as { code?: unknown; killed?: unknown; stderr?: unknown }
  const stderr = typeof failure.stderr === 'string' ? failure.stderr : ''
  const status = /HTTP (\d{3})/.exec(stderr)?.[1]
  if (failure.code === 'ENOENT') return { reason: 'gh is not installed', stop: true }
  if (/rate limit/i.test(stderr)) return { reason: "GitHub's rate limit was reached", stop: true }
  if (status === '401') return { reason: 'gh is not signed in to GitHub (HTTP 401)', stop: true }
  if (status === '403') return { reason: 'GitHub refused the read: gh has no access to the repository, or to its workflow runs (HTTP 403)', stop: true }
  if (status === '404') return { reason: 'GitHub does not know the repository, or gh has no access to it (HTTP 404)', stop: true }
  if (status !== undefined) return { reason: `GitHub answered HTTP ${status}`, stop: false }
  if (failure.killed === true || failure.code === 'ETIMEDOUT') return { reason: 'GitHub did not answer in time', stop: false }
  if (/gh auth login|not logged in|authentication/i.test(stderr)) return { reason: 'gh is not signed in to GitHub', stop: true }
  return { reason: 'gh failed', stop: false }
}

/** A call that did not give an answer: the words say why, and nothing in them locates the repository. */
class ForgeCallError extends Error {}

interface Run {
  id: number
  createdAt: number
  updatedAt: number
}

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const secondsOf = (ms: number): number => Math.floor(ms / 1000) * 1000

const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null)

function parseRun(value: unknown): Run | undefined {
  if (!isObject(value) || typeof value.id !== 'number') return undefined
  const createdAt = Date.parse(asString(value.created_at) ?? '')
  const updatedAt = Date.parse(asString(value.updated_at) ?? '')
  if (Number.isNaN(createdAt)) return undefined
  return { id: value.id, createdAt, updatedAt: Number.isNaN(updatedAt) ? createdAt : updatedAt }
}

function parseJob(value: unknown, runId: number): ForgeJob | undefined {
  if (!isObject(value) || typeof value.id !== 'number') return undefined
  const steps = Array.isArray(value.steps) ? value.steps.filter(isObject).map((step) => ({ name: asString(step.name) ?? '', conclusion: asString(step.conclusion) })) : []
  return {
    id: value.id,
    runId: typeof value.run_id === 'number' ? value.run_id : runId,
    attempt: typeof value.run_attempt === 'number' && value.run_attempt >= 1 ? value.run_attempt : 1,
    name: asString(value.name) ?? '',
    labels: Array.isArray(value.labels) ? value.labels.filter((label): label is string => typeof label === 'string') : [],
    status: asString(value.status) ?? '',
    conclusion: asString(value.conclusion),
    startedAt: asString(value.started_at),
    completedAt: asString(value.completed_at),
    steps,
    url: asString(value.html_url)
  }
}

/** The jobs of the runs of one month, from the forge. Never throws: a read that could not be done says why. */
export async function readForgeJobs(params: ForgeParams): Promise<ForgeReading> {
  const { gh, repository } = params
  const maxRequests = params.maxRequests ?? FORGE_MAX_REQUESTS
  const base = `repos/${repository.owner}/${repository.repo}/actions`
  const fromMs = params.from.getTime()
  const toMs = params.to.getTime()

  const problems: string[] = []
  let partial = false
  let requests = 0
  let succeeded = 0
  let halted: string | undefined
  let firstFailure: string | undefined
  const note = (text: string): void => {
    partial = true
    if (problems.length < MAX_PROBLEMS && !problems.includes(text)) problems.push(text)
  }

  async function get(path: string, query: Record<string, string | number>): Promise<Record<string, unknown>> {
    if (halted !== undefined) throw new ForgeCallError(halted)
    if (requests >= maxRequests) {
      halted = `the read stopped after ${maxRequests} requests`
      throw new ForgeCallError(halted)
    }
    requests += 1
    let text: string
    try {
      text = await gh(['api', '--hostname', repository.host, `${base}/${path}?${new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)])).toString()}`])
    } catch (error) {
      const failure = describeGhFailure(error)
      firstFailure ??= failure.reason
      if (failure.stop) halted = failure.reason
      throw new ForgeCallError(failure.reason)
    }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      body = undefined
    }
    if (!isObject(body)) {
      firstFailure ??= 'GitHub answered something that is not a JSON object'
      throw new ForgeCallError('GitHub answered something that is not a JSON object')
    }
    succeeded += 1
    return body
  }
  const reasonOf = (error: unknown): string => (error instanceof ForgeCallError ? error.message : 'the read failed')

  // ---- the runs of the window: the month and the 30 days a run can still be re-run ---------------------------------------------------------------
  const runs = new Map<number, Run>()
  const addRuns = (body: Record<string, unknown>): void => {
    const list = Array.isArray(body.workflow_runs) ? body.workflow_runs : []
    let unreadable = 0
    for (const raw of list) {
      const run = parseRun(raw)
      if (run === undefined) unreadable += 1
      else runs.set(run.id, run)
    }
    if (unreadable > 0) note(`${unreadable} run(s) listed by GitHub are not in the form it documents and were not read`)
  }

  async function listRuns(windowFrom: number, windowTo: number): Promise<void> {
    const created = `${iso(windowFrom)}..${iso(windowTo)}`
    let first: Record<string, unknown>
    try {
      first = await get('runs', { created, per_page: FORGE_PAGE_SIZE, page: 1 })
    } catch (error) {
      note(`the runs created from ${iso(windowFrom)} to ${iso(windowTo)} could not be read (${reasonOf(error)})`)
      return
    }
    const total = first.total_count
    if (typeof total !== 'number' || !Array.isArray(first.workflow_runs)) {
      note(`GitHub listed the runs from ${iso(windowFrom)} to ${iso(windowTo)} in a form it does not document: they were not read`)
      return
    }
    if (total >= FORGE_SEARCH_CAP) {
      if (windowTo - windowFrom > MIN_SPAN_MS) {
        const middle = secondsOf(windowFrom + (windowTo - windowFrom) / 2)
        await listRuns(windowFrom, middle)
        await listRuns(middle + 1000, windowTo)
        return
      }
      note(`GitHub lists at most ${FORGE_SEARCH_CAP} runs for a search and more were created from ${iso(windowFrom)} to ${iso(windowTo)}: the first ${FORGE_SEARCH_CAP} were read`)
    }
    addRuns(first)
    const pages = Math.min(Math.ceil(total / FORGE_PAGE_SIZE), FORGE_SEARCH_CAP / FORGE_PAGE_SIZE)
    for (let page = 2; page <= pages; page += 1) {
      try {
        addRuns(await get('runs', { created, per_page: FORGE_PAGE_SIZE, page }))
      } catch (error) {
        note(`page ${page} of the runs created from ${iso(windowFrom)} to ${iso(windowTo)} could not be read (${reasonOf(error)})`)
        return
      }
    }
  }

  await listRuns(fromMs - FORGE_RERUN_DAYS * DAY_MS, toMs - 1000)

  if (succeeded === 0) return { status: 'unavailable', reason: firstFailure ?? problems[0] ?? 'GitHub could not be read' }

  // ---- the jobs of the runs that can hold time of the month: created in it, or changed since it began (a re-run) ------------------------------
  const wanted = [...runs.values()].filter((run) => run.createdAt < toMs && (run.createdAt >= fromMs || run.updatedAt >= fromMs)).sort((a, b) => a.createdAt - b.createdAt)
  const jobs = new Map<number, ForgeJob>()
  const failedRuns = new Map<string, number>()
  let unreadJobs = 0
  const failRun = (reason: string): void => void failedRuns.set(reason, (failedRuns.get(reason) ?? 0) + 1)

  async function readJobs(run: Run): Promise<void> {
    let seen = 0
    for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
      let body: Record<string, unknown>
      try {
        body = await get(`runs/${run.id}/jobs`, { filter: 'all', per_page: FORGE_PAGE_SIZE, page })
      } catch (error) {
        failRun(reasonOf(error))
        return
      }
      if (!Array.isArray(body.jobs)) {
        failRun('GitHub listed the jobs in a form it does not document')
        return
      }
      for (const raw of body.jobs) {
        const job = parseJob(raw, run.id)
        if (job === undefined) unreadJobs += 1
        else jobs.set(job.id, job)
      }
      seen += body.jobs.length
      if (body.jobs.length < FORGE_PAGE_SIZE || (typeof body.total_count === 'number' && seen >= body.total_count)) return
    }
    note(`a run has more than ${MAX_JOB_PAGES * FORGE_PAGE_SIZE} jobs: its first ${MAX_JOB_PAGES * FORGE_PAGE_SIZE} were read`)
  }

  const pending = [...wanted]
  const worker = async (): Promise<void> => {
    for (let run = pending.shift(); run !== undefined; run = pending.shift()) await readJobs(run)
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(params.concurrency ?? FORGE_CONCURRENCY, wanted.length)) }, worker))

  for (const [reason, count] of failedRuns) note(`the jobs of ${count} run(s) could not be read (${reason})`)
  if (unreadJobs > 0) note(`${unreadJobs} job(s) listed by GitHub are not in the form it documents and were not read`)

  return { status: 'read', jobs: [...jobs.values()], runs: runs.size, requests, partial, problems }
}
