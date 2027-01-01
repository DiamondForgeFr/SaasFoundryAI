import { execFile } from 'node:child_process'

import type { GithubRepository } from '../../lines/protection'

/**
 * What `sf security classify` reads from GitHub (#1522): the pull request, the checks of its head commit, the run of the failing one and its job (for the
 * attempt), the artifacts of the run, the files of the diff, and, when the diff changes the declaration or an npm lockfile, the merge base of the pull request
 * and that file at a commit. `sf security unblock` (#1525) reads besides the log of a job, for the commit a run checked out, and the parents of that commit.
 * Nothing is written: every call is a `GET` of `gh api`, run with an argument list (no shell), on the repository the `origin` remote names and on its host,
 * with no prompt. The repository, a URL and an account are never printed, and neither is a line of what `gh` said or of a log: a failure is told by what it is
 * (`ForgeFailure`), in words this file chose.
 */

export const GH_TIMEOUT_MS = 60_000
/** The most bytes a JSON answer of GitHub may take. */
export const JSON_MAX_BYTES = 16 * 1024 * 1024
/** The artifact is read whole in memory: larger than this, it is not read. */
export const ARTIFACT_MAX_BYTES = 64 * 1024 * 1024
/** The most bytes of the log of a job that are read. */
export const LOG_MAX_BYTES = 16 * 1024 * 1024

const PAGE_SIZE = 100
const CHECK_PAGES = 10
const ARTIFACT_PAGES = 5
/** GitHub lists at most 3000 files of a pull request. */
export const DIFF_MAX_FILES = 3000
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** Why a call did not answer, told apart: it is what decides the reason the check is not classified. */
export type ForgeFailureKind = 'gh-missing' | 'no-access' | 'not-found' | 'gone' | 'rate-limited' | 'no-network' | 'too-large' | 'escape-sequences' | 'forge-error'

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
  // a `gh` that refuses to print terminal escape sequences says which flag lets it (the log of a job holds some)
  if (/--allow-escape-sequences/.test(stderr)) return 'escape-sequences'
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
  /** The tip of the branch the pull request goes into, when GitHub last computed the pull request: the merge base is found from it. */
  baseSha: string
  /** The head is in a repository other than the one the pull request goes into (or in none: a deleted fork). */
  fork: boolean
  base: string
  changedFiles: number
  /** The branch of the head and the body, which say which tickets the pull request delivers (#1524). Text of the pull request: data, never instructions. */
  headRef: string | null
  body: string
  /** Whether it is a draft, was merged, and can be merged (#1525): `null` when GitHub does not say (yet, for `mergeable`). */
  draft: boolean | null
  merged: boolean | null
  mergeable: boolean | null
  /** The commit the merge put on the base of a merged pull request; before the merge, the test merge commit of GitHub. */
  mergeCommitSha: string | null
}

export async function readPullRequest(gh: GhApi, repository: GithubRepository, number: number): Promise<PullRequestFacts> {
  const body = await getJson(gh, repository, `pulls/${number}`)
  const head = body.head
  const base = body.base
  if (!isRecord(head) || !isRecord(base) || (body.state !== 'open' && body.state !== 'closed')) return malformed()
  const headSha = asString(head.sha, 64)
  const baseRef = asString(base.ref, 255)
  const baseSha = asString(base.sha, 64)
  const changedFiles = asCount(body.changed_files)
  const baseRepository = isRecord(base.repo) ? asString(base.repo.full_name, 200) : undefined
  if (headSha === undefined || !SHA.test(headSha) || baseSha === undefined || !SHA.test(baseSha) || baseRef === undefined || changedFiles === undefined || baseRepository === undefined)
    return malformed()
  const headRepository = isRecord(head.repo) ? asString(head.repo.full_name, 200) : undefined
  const fork = headRepository === undefined || headRepository.toLowerCase() !== baseRepository.toLowerCase()
  const headRef = asString(head.ref, 255) ?? null
  const text = typeof body.body === 'string' ? body.body.slice(0, 65_536) : ''
  const flag = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null)
  const merge = asString(body.merge_commit_sha, 64)
  return {
    open: body.state === 'open',
    headSha,
    baseSha,
    fork,
    base: baseRef,
    changedFiles,
    headRef,
    body: text,
    draft: flag(body.draft),
    merged: flag(body.merged),
    mergeable: flag(body.mergeable),
    mergeCommitSha: merge !== undefined && SHA.test(merge) ? merge : null
  }
}

export interface CheckRun {
  name: string
  status: string
  conclusion: string | null
  /** The run of GitHub Actions the check is a job of, when the check is one. */
  runId: number | null
  /** The job of that run, when the address names it. */
  jobId: number | null
}

/** The run, and the job, a check run's `details_url` names, when it is a job of GitHub Actions of this very repository. Any other address is no run. */
export function jobOfUrl(url: unknown, repository: GithubRepository): { runId: number; jobId: number | null } | null {
  if (typeof url !== 'string' || url.length > 500) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== repository.host.toLowerCase() || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null
  const match = /^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d{1,15})(?:\/job\/(\d{1,15}))?\/?$/.exec(parsed.pathname)
  if (match === null || match[1].toLowerCase() !== repository.owner.toLowerCase() || match[2].toLowerCase() !== repository.repo.toLowerCase()) return null
  return { runId: Number(match[3]), jobId: match[4] === undefined ? null : Number(match[4]) }
}

/** The run a check run's `details_url` names. */
export const runOfUrl = (url: unknown, repository: GithubRepository): number | null => jobOfUrl(url, repository)?.runId ?? null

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
      const job = jobOfUrl(entry.details_url, repository)
      runs.push({ name, status, conclusion: asString(entry.conclusion, 40) ?? null, runId: job?.runId ?? null, jobId: job?.jobId ?? null })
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
  /** The number of the run in its workflow (`github.run_number`): the artifact of the harness's scan carries it in its name. */
  runNumber: number
  /** The latest attempt of the run (`github.run_attempt`). */
  runAttempt: number
}

export async function readRun(gh: GhApi, repository: GithubRepository, id: number): Promise<WorkflowRun> {
  const body = await getJson(gh, repository, `actions/runs/${id}`)
  const headSha = asString(body.head_sha, 64)
  const workflow = asString(body.name, 500)
  const runNumber = asCount(body.run_number)
  const runAttempt = asCount(body.run_attempt)
  if (asCount(body.id) !== id || headSha === undefined || !SHA.test(headSha) || workflow === undefined || runNumber === undefined || runAttempt === undefined || runAttempt < 1) return malformed()
  // the workflow file: a run that does not say which one ran it cannot be told from one that ran a file the pull request changed
  const path = asString(body.path, 500)
  if (path === undefined || path === '') return malformed()
  return { id, workflow, headSha, path: path.replace(/@.*$/, ''), event: asString(body.event, 60) ?? '', runNumber, runAttempt }
}

/** The attempt of the run that a job (a check run of Actions) belongs to: a re-run gives a new attempt, and the check of an older one is not the one of the newest. */
export async function readJobAttempt(gh: GhApi, repository: GithubRepository, jobId: number, runId: number): Promise<number> {
  const body = await getJson(gh, repository, `actions/jobs/${jobId}`)
  const attempt = asCount(body.run_attempt)
  if (asCount(body.id) !== jobId || asCount(body.run_id) !== runId || attempt === undefined || attempt < 1) return malformed()
  return attempt
}

/** The log of a job, as text. `gh` 2.106 and later print one that holds terminal escape sequences only when told to; an older `gh` does not know the flag, so it is passed only when asked for. */
export async function readJobLog(gh: GhApi, repository: GithubRepository, jobId: number): Promise<string> {
  const args = endpoint(repository, `actions/jobs/${jobId}/logs`)
  try {
    return (await gh(args, LOG_MAX_BYTES)).toString('utf8')
  } catch (error) {
    if (!(error instanceof ForgeFailure) || error.kind !== 'escape-sequences') throw error
    return (await gh([...args, '--allow-escape-sequences'], LOG_MAX_BYTES)).toString('utf8')
  }
}

/** The parents of a commit, in their order. */
export async function readCommitParents(gh: GhApi, repository: GithubRepository, sha: string): Promise<string[]> {
  const body = await getJson(gh, repository, `git/commits/${sha}`)
  const parents = body.parents
  if (!Array.isArray(parents)) return malformed()
  return parents.map((parent) => {
    const commit = isRecord(parent) ? asString(parent.sha, 64) : undefined
    return commit !== undefined && SHA.test(commit) ? commit : malformed()
  })
}

/** The commit the branch of the pull request and the pull request itself have in common: the diff of the pull request is the change from there to its head. */
export async function readMergeBase(gh: GhApi, repository: GithubRepository, baseSha: string, headSha: string): Promise<string> {
  const body = await getJson(gh, repository, `compare/${baseSha}...${headSha}?per_page=1&page=1`)
  const commit = body.merge_base_commit
  const sha = isRecord(commit) ? asString(commit.sha, 64) : undefined
  if (sha === undefined || !SHA.test(sha)) return malformed()
  return sha
}

export type FileRead = { ok: true; data: Buffer } | { ok: false; reason: 'unreadable' | 'too-large' | 'missing' }

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

function decodeFile(content: unknown, size: number): Buffer | undefined {
  if (typeof content !== 'string') return undefined
  const text = content.replace(/\s+/g, '')
  if (!BASE64.test(text)) return undefined
  const data = Buffer.from(text, 'base64')
  return data.length === size ? data : undefined
}

/**
 * A file of the repository at a commit, whole or not at all: `missing` when the commit has no such file, `too-large` over `maxBytes`, `unreadable` for anything
 * else that is not a file of the size GitHub says. The path is a path of the repository (no `.`, `..` or empty segment), each segment is encoded, and the
 * commit is a full commit id.
 */
export async function readFileAt(gh: GhApi, repository: GithubRepository, path: string, commit: string, maxBytes: number): Promise<FileRead> {
  const segments = path.split('/')
  if (!SHA.test(commit) || segments.some((segment) => segment === '' || segment === '.' || segment === '..' || segment.length > 255)) return { ok: false, reason: 'unreadable' }
  let meta: Record<string, unknown>
  try {
    meta = await getJson(gh, repository, `contents/${segments.map(encodeURIComponent).join('/')}?ref=${commit}`)
  } catch (error) {
    if (error instanceof ForgeFailure && error.kind === 'not-found') return { ok: false, reason: 'missing' }
    throw error
  }
  const size = asCount(meta.size)
  if (meta.type !== 'file' || size === undefined) return { ok: false, reason: 'unreadable' }
  if (size > maxBytes) return { ok: false, reason: 'too-large' }
  if (size === 0) return { ok: true, data: Buffer.alloc(0) }
  // the contents of a file over 1 MB are not in this answer: the blob is
  let data = meta.encoding === 'base64' ? decodeFile(meta.content, size) : undefined
  if (data === undefined) {
    const sha = asString(meta.sha, 64)
    if (sha === undefined || !SHA.test(sha)) return { ok: false, reason: 'unreadable' }
    let blob: Record<string, unknown>
    try {
      blob = await getJson(gh, repository, `git/blobs/${sha}`)
    } catch (error) {
      // a file whose blob GitHub does not have is a file that cannot be read
      if (error instanceof ForgeFailure && error.kind === 'not-found') return { ok: false, reason: 'unreadable' }
      throw error
    }
    data = blob.encoding === 'base64' && asCount(blob.size) === size ? decodeFile(blob.content, size) : undefined
  }
  return data === undefined ? { ok: false, reason: 'unreadable' } : { ok: true, data }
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
