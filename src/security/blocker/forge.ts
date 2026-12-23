import { execFile } from 'node:child_process'

import type { GithubRepository } from '../../lines/protection'

/**
 * What `sf security classify` reads from GitHub (#1522): the pull request, the checks of its head commit, the run of the failing one, the artifacts of the
 * run and the files of the diff. Nothing is written: every call is a `GET` of `gh api`, run with an argument list (no shell), on the repository the `origin`
 * remote names and on its host, with no prompt. The repository, a URL and an account are never printed, and neither is a line of what `gh` said: a failure is
 * told by what it is (`ForgeFailure`), in words this file chose.
 */

export const GH_TIMEOUT_MS = 60_000
/** The most bytes a JSON answer of GitHub may take. */
export const JSON_MAX_BYTES = 16 * 1024 * 1024
/** The artifact is read whole in memory: larger than this, it is not read. */
export const ARTIFACT_MAX_BYTES = 64 * 1024 * 1024

const PAGE_SIZE = 100
const CHECK_PAGES = 10
const ARTIFACT_PAGES = 5
/** GitHub lists at most 3000 files of a pull request. */
export const DIFF_MAX_FILES = 3000
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** Why a call did not answer, told apart: it is what decides the reason the check is not classified. */
export type ForgeFailureKind = 'gh-missing' | 'no-access' | 'not-found' | 'gone' | 'rate-limited' | 'no-network' | 'too-large' | 'forge-error'

export class ForgeFailure extends Error {
  constructor(readonly kind: ForgeFailureKind) {
    super(kind)
  }
}

/** Runs `gh` with an argument list and resolves its standard output; rejects with a `ForgeFailure`. */
export type GhApi = (args: string[], maxBytes?: number) => Promise<Buffer>

/** Why a call failed, from what the process reports and what `gh` printed (which is read here and said nowhere). */
export function describeFailure(error: unknown, stderr: string): ForgeFailureKind {
  const failure = (typeof error === 'object' && error !== null ? error : {}) as { code?: unknown; killed?: unknown }
  if (failure.code === 'ENOENT') return 'gh-missing'
  if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'too-large'
  if (failure.killed === true || failure.code === 'ETIMEDOUT') return 'no-network'
  if (/rate limit/i.test(stderr)) return 'rate-limited'
  const status = /HTTP (\d{3})/.exec(stderr)?.[1]
  if (status === '401' || status === '403') return 'no-access'
  if (status === '404') return 'not-found'
  if (status === '410') return 'gone'
  if (/gh auth login|not logged in|authentication|bad credentials/i.test(stderr)) return 'no-access'
  if (
    /error connecting to|could not resolve|no such host|dial tcp|i\/o timeout|network is unreachable|connection (refused|reset)|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|timed? ?out/i.test(stderr)
  )
    return 'no-network'
  return 'forge-error'
}

/** The `gh` of this computer, run in `cwd`: no shell, no prompt, no colour, and a wait that ends. */
export function ghApiIn(cwd: string, env: NodeJS.ProcessEnv = process.env): GhApi {
  return (args, maxBytes = JSON_MAX_BYTES) =>
    new Promise((resolve, reject) => {
      execFile(
        'gh',
        args,
        { cwd, encoding: 'buffer', timeout: GH_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: maxBytes, env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } },
        (error, stdout, stderr) => (error ? reject(new ForgeFailure(describeFailure(error, Buffer.from(stderr).toString('utf8')))) : resolve(stdout))
      )
    })
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const asString = (value: unknown, max = 4096): string | undefined => (typeof value === 'string' && value.length <= max ? value : undefined)
const asCount = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined)

const endpoint = (repository: GithubRepository, path: string): string[] => ['api', '--hostname', repository.host, `repos/${repository.owner}/${repository.repo}/${path}`]

async function getJson(gh: GhApi, repository: GithubRepository, path: string): Promise<Record<string, unknown>> {
  const bytes = await gh(endpoint(repository, path))
  let value: unknown
  try {
    value = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new ForgeFailure('forge-error')
  }
  if (!isRecord(value)) throw new ForgeFailure('forge-error')
  return value
}

/** An answer GitHub does not document: a field is missing or of another type. */
const malformed = (): never => {
  throw new ForgeFailure('forge-error')
}

export interface PullRequestFacts {
  open: boolean
  headSha: string
  /** The head is in a repository other than the one the pull request goes into (or in none: a deleted fork). */
  fork: boolean
  base: string
  changedFiles: number
}

export async function readPullRequest(gh: GhApi, repository: GithubRepository, number: number): Promise<PullRequestFacts> {
  const body = await getJson(gh, repository, `pulls/${number}`)
  const head = body.head
  const base = body.base
  if (!isRecord(head) || !isRecord(base) || (body.state !== 'open' && body.state !== 'closed')) return malformed()
  const headSha = asString(head.sha, 64)
  const baseRef = asString(base.ref, 255)
  const changedFiles = asCount(body.changed_files)
  const baseRepository = isRecord(base.repo) ? asString(base.repo.full_name, 200) : undefined
  if (headSha === undefined || !SHA.test(headSha) || baseRef === undefined || changedFiles === undefined || baseRepository === undefined) return malformed()
  const headRepository = isRecord(head.repo) ? asString(head.repo.full_name, 200) : undefined
  return { open: body.state === 'open', headSha, fork: headRepository === undefined || headRepository.toLowerCase() !== baseRepository.toLowerCase(), base: baseRef, changedFiles }
}

export interface CheckRun {
  name: string
  status: string
  conclusion: string | null
  /** The run of GitHub Actions the check is a job of, when the check is one. */
  runId: number | null
}

/** The run a check run's `details_url` names, when it is a job of GitHub Actions of this very repository. Any other address is no run. */
export function runOfUrl(url: unknown, repository: GithubRepository): number | null {
  if (typeof url !== 'string' || url.length > 500) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== repository.host.toLowerCase() || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null
  const match = /^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d{1,15})(?:\/job\/\d{1,15})?\/?$/.exec(parsed.pathname)
  if (match === null || match[1].toLowerCase() !== repository.owner.toLowerCase() || match[2].toLowerCase() !== repository.repo.toLowerCase()) return null
  return Number(match[3])
}

/** The latest check run of each name on a commit. */
export async function readCheckRuns(gh: GhApi, repository: GithubRepository, sha: string): Promise<CheckRun[]> {
  const runs: CheckRun[] = []
  for (let page = 1; page <= CHECK_PAGES; page++) {
    const body = await getJson(gh, repository, `commits/${sha}/check-runs?per_page=${PAGE_SIZE}&page=${page}`)
    const entries = body.check_runs
    const total = asCount(body.total_count)
    if (!Array.isArray(entries) || total === undefined) return malformed()
    for (const entry of entries) {
      if (!isRecord(entry)) return malformed()
      const name = asString(entry.name, 500)
      const status = asString(entry.status, 40)
      if (name === undefined || status === undefined) return malformed()
      runs.push({ name, status, conclusion: asString(entry.conclusion, 40) ?? null, runId: runOfUrl(entry.details_url, repository) })
    }
    if (entries.length < PAGE_SIZE || runs.length >= total) return runs
  }
  // more checks than were read: a failing one could be among the rest
  throw new ForgeFailure('forge-error')
}

export interface WorkflowRun {
  id: number
  /** The name of the workflow, as the pull request shows it before the name of the job. */
  workflow: string
  headSha: string
  /** The workflow file, as `.github/workflows/<file>`. */
  path: string
  event: string
}

export async function readRun(gh: GhApi, repository: GithubRepository, id: number): Promise<WorkflowRun> {
  const body = await getJson(gh, repository, `actions/runs/${id}`)
  const headSha = asString(body.head_sha, 64)
  const workflow = asString(body.name, 500)
  if (asCount(body.id) !== id || headSha === undefined || !SHA.test(headSha) || workflow === undefined) return malformed()
  // the workflow file: a run that does not say which one ran it cannot be told from one that ran a file the pull request changed
  const path = asString(body.path, 500)
  if (path === undefined || path === '') return malformed()
  return { id, workflow, headSha, path: path.replace(/@.*$/, ''), event: asString(body.event, 60) ?? '' }
}

export interface RunArtifact {
  id: number
  name: string
  size: number
  expired: boolean
  createdAt: number
  /** The commit the run of the artifact was for, when GitHub says. */
  headSha: string | null
}

export async function readArtifacts(gh: GhApi, repository: GithubRepository, runId: number): Promise<RunArtifact[]> {
  const artifacts: RunArtifact[] = []
  for (let page = 1; page <= ARTIFACT_PAGES; page++) {
    const body = await getJson(gh, repository, `actions/runs/${runId}/artifacts?per_page=${PAGE_SIZE}&page=${page}`)
    const entries = body.artifacts
    const total = asCount(body.total_count)
    if (!Array.isArray(entries) || total === undefined) return malformed()
    for (const entry of entries) {
      if (!isRecord(entry)) return malformed()
      const id = asCount(entry.id)
      const name = asString(entry.name, 500)
      const size = asCount(entry.size_in_bytes)
      if (id === undefined || name === undefined || size === undefined || typeof entry.expired !== 'boolean') return malformed()
      const created = Date.parse(asString(entry.created_at, 40) ?? '')
      const run = isRecord(entry.workflow_run) ? asString(entry.workflow_run.head_sha, 64) : undefined
      artifacts.push({ id, name, size, expired: entry.expired, createdAt: Number.isNaN(created) ? 0 : created, headSha: run === undefined || !SHA.test(run) ? null : run })
    }
    if (entries.length < PAGE_SIZE || artifacts.length >= total) return artifacts
  }
  throw new ForgeFailure('forge-error')
}

/** The bytes of an artifact (a zip archive). `size` is what GitHub says it is: the read is bounded by it, and by `ARTIFACT_MAX_BYTES`. */
export function downloadArtifact(gh: GhApi, repository: GithubRepository, id: number, size: number): Promise<Buffer> {
  return gh(endpoint(repository, `actions/artifacts/${id}/zip`), Math.min(ARTIFACT_MAX_BYTES, size + 1024 * 1024))
}

export interface DiffFile {
  path: string
  previous: string | null
}

/** The files of the pull request's diff, or a `ForgeFailure('forge-error')` when the list is not the whole of it (GitHub lists 3000 at most). */
export async function readDiff(gh: GhApi, repository: GithubRepository, number: number, changedFiles: number): Promise<DiffFile[] | 'truncated'> {
  if (changedFiles > DIFF_MAX_FILES) return 'truncated'
  const files: DiffFile[] = []
  for (let page = 1; page <= Math.ceil(DIFF_MAX_FILES / PAGE_SIZE); page++) {
    if (files.length >= changedFiles) break
    const bytes = await gh(endpoint(repository, `pulls/${number}/files?per_page=${PAGE_SIZE}&page=${page}`))
    let entries: unknown
    try {
      entries = JSON.parse(bytes.toString('utf8'))
    } catch {
      return malformed()
    }
    if (!Array.isArray(entries)) return malformed()
    for (const entry of entries) {
      if (!isRecord(entry)) return malformed()
      const path = asString(entry.filename)
      if (path === undefined || path === '') return malformed()
      files.push({ path, previous: asString(entry.previous_filename) ?? null })
    }
    if (entries.length < PAGE_SIZE) break
  }
  return files.length === changedFiles ? files : 'truncated'
}
