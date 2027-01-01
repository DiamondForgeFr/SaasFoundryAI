import { execFile } from 'node:child_process'

import { originUrls } from './cut'
import { firstGithubRepository } from './protection'

/**
 * The open pull requests of the repository, for the lines they go into (#1442, FR-LINES-011).
 *
 * `sf status` shows, for each line, the open pull requests whose base is its branch. They come from one call to the forge for the whole
 * repository, never one per line, and only with the network: `--no-network` asks nothing, and a forge that is slow, unreachable or not
 * GitHub leaves the pull requests unread, with the reason, never an error of the status. The ticket tool adapters have no pull request
 * listing of their own (the workflow CLI reads a pull request only to guard a ticket), so the source of a GitHub project is `gh`. Which
 * project that is depends on where its code is (#1513), never on which tool holds its tickets: see `codeHostPullRequestSource`.
 */

export interface LinePullRequest {
  number: number
  /** Written by whoever opened the pull request: it reaches a terminal or an agent only through `plainText`. */
  title: string
  /** The branch the pull request goes into: the branch of the line it is shown under. */
  base: string
  /**
   * The branch the pull request comes from (#1438): the ticket branch a line sync moves with its line, and the one a move or a landing
   * retargets. Whoever opened the pull request named it, so it is data: a rewrite checks it before it pushes (`assertRewritable`).
   */
  head: string
  /** The commit the head was at when the list was read: a rewrite moves the branch only while origin still has it there. */
  headSha: string
  /** The head is in a fork: this repository holds no branch to rewrite, and a push would go to the wrong repository. */
  crossRepository: boolean
  draft: boolean
  url: string
}

/** Why the pull requests were not read: not asked for (`offline`), not offered for this project (`unsupported`), or tried and failed (`failed`). */
export const PULL_REQUEST_UNAVAILABLE = ['offline', 'unsupported', 'failed'] as const
export type PullRequestUnavailable = (typeof PULL_REQUEST_UNAVAILABLE)[number]

export type PullRequestRead = { ok: true; pullRequests: LinePullRequest[] } | { ok: false; reason: PullRequestUnavailable; detail: string }

export interface PullRequestSource {
  listOpen(): Promise<PullRequestRead>
}

/** A source that answers `offline` without asking anything: what `--no-network` reads. */
export const offlinePullRequestSource: PullRequestSource = {
  listOpen: async () => ({ ok: false, reason: 'offline', detail: '--no-network was given' })
}

/** A source for a project whose ticket tool is not GitHub: it says so and asks nothing. */
export const unsupportedPullRequestSource = (detail: string): PullRequestSource => ({
  listOpen: async () => ({ ok: false, reason: 'unsupported', detail })
})

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The open pull requests in the output of `gh pr list --json` with `PULL_REQUEST_FIELDS`, or what is wrong with it. As strict as the
 * milestone contract: an answer that is something else is a failure, not a repository whose lines have no pull request. The head
 * fields are strict too: a rewrite that took a head on trust would push whatever a pull request names.
 */
export function parsePullRequests(output: string): { ok: true; pullRequests: LinePullRequest[] } | { ok: false; detail: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return { ok: false, detail: 'the pull request list is not JSON' }
  }
  if (!Array.isArray(parsed)) return { ok: false, detail: 'the pull request list is not a JSON array' }
  const pullRequests: LinePullRequest[] = []
  for (const [index, entry] of parsed.entries()) {
    const at = `pull request ${index + 1}`
    if (!isRecord(entry)) return { ok: false, detail: `${at} is not an object` }
    const { number, title, baseRefName, headRefName, headRefOid, isCrossRepository, isDraft, url } = entry
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) return { ok: false, detail: `${at} has no number` }
    if (typeof title !== 'string') return { ok: false, detail: `${at} (#${number}) has no title` }
    if (typeof baseRefName !== 'string' || baseRefName === '') return { ok: false, detail: `${at} (#${number}) has no base branch` }
    if (typeof headRefName !== 'string' || headRefName === '') return { ok: false, detail: `${at} (#${number}) has no head branch` }
    if (typeof headRefOid !== 'string' || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(headRefOid)) return { ok: false, detail: `${at} (#${number}) has no head commit` }
    if (typeof isCrossRepository !== 'boolean') return { ok: false, detail: `${at} (#${number}) does not say whether its head is in a fork` }
    if (typeof isDraft !== 'boolean') return { ok: false, detail: `${at} (#${number}) does not say whether it is a draft` }
    pullRequests.push({ number, title, base: baseRefName, head: headRefName, headSha: headRefOid, crossRepository: isCrossRepository, draft: isDraft, url: typeof url === 'string' ? url : '' })
  }
  return { ok: true, pullRequests }
}

/** A call that has not answered after this long is `failed`: `sf status` is read at the start of a session and polled by tools. */
export const DEFAULT_PULL_REQUEST_TIMEOUT_MS = 10_000

/**
 * Open pull requests a read keeps. One more is asked for: when `gh` answers with it, the list was cut and the oldest pull requests are
 * missing from it, so the read is `failed` (a sync that moved the tickets it knows would leave the others on the old commits of a rewritten line).
 */
export const LIST_LIMIT = 500

const MAX_OUTPUT = 16 * 1024 * 1024

/** What `gh pr list` is asked for: the pull request and the two branches and the head commit that tell what a rewrite may move. */
export const PULL_REQUEST_FIELDS = 'number,title,baseRefName,headRefName,headRefOid,isCrossRepository,isDraft,url'

export interface GhPullRequestSourceOptions {
  /** The environment of the call; the process's own by default. */
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

const firstLine = (text: string): string =>
  text
    .trim()
    .split('\n')
    .find((line) => line.trim() !== '')
    ?.trim() ?? ''

/**
 * The source of a GitHub project: one `gh pr list --state open` run from the project root and bounded by `timeoutMs`. `gh` that is not
 * installed is `unsupported`; any other failure, a timeout and an answer that is not the contract are `failed`.
 */
export function ghPullRequestSource(projectRoot: string, options: GhPullRequestSourceOptions = {}): PullRequestSource {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PULL_REQUEST_TIMEOUT_MS
  return {
    listOpen: () =>
      new Promise<PullRequestRead>((resolve) => {
        const args = ['pr', 'list', '--state', 'open', '--limit', String(LIST_LIMIT + 1), '--json', PULL_REQUEST_FIELDS]
        // no shell, no prompt: `gh` has a terminal to ask on only when a person runs it
        execFile(
          'gh',
          args,
          { cwd: projectRoot, env: { ...(options.env ?? process.env), GH_PROMPT_DISABLED: '1' }, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT },
          (error, stdout, stderr) => {
            if (error === null) {
              const parsed = parsePullRequests(String(stdout))
              if (parsed.ok && parsed.pullRequests.length > LIST_LIMIT) {
                resolve({ ok: false, reason: 'failed', detail: `the repository has more than ${LIST_LIMIT} open pull requests, and the list is cut` })
                return
              }
              resolve(parsed.ok ? parsed : { ok: false, reason: 'failed', detail: parsed.detail })
              return
            }
            const failure = error as NodeJS.ErrnoException & { killed?: boolean }
            if (failure.code === 'ENOENT') resolve({ ok: false, reason: 'unsupported', detail: 'the GitHub CLI (gh) is not installed' })
            else if (failure.killed === true) resolve({ ok: false, reason: 'failed', detail: `the call did not answer within ${Number((timeoutMs / 1000).toFixed(1))} s` })
            else resolve({ ok: false, reason: 'failed', detail: firstLine(String(stderr)) || firstLine(failure.message) || 'gh pr list failed' })
          }
        )
      })
  }
}

/**
 * Whether the pull requests of the project are on GitHub (#1513): its tickets are GitHub issues (`workflow.tool: github-projects`, whose
 * code is there by construction), or its `origin` is a repository of github.com (or of the host `GH_HOST` names). The tool that holds the
 * tickets says nothing else about where the code is, so a project whose tickets are in Jira or Notion, or that has none, has its pull
 * requests read on GitHub when its code is there.
 */
export function pullRequestsAreOnGithub(projectRoot: string, ticketTool: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return ticketTool === 'github-projects' || firstGithubRepository(originUrls(projectRoot, { env }), env) !== null
}

/**
 * The pull request source of a project: `gh` when its code is on GitHub (whatever tool holds its tickets), else a source that says the
 * code host has no pull request list this reads, and asks nothing.
 */
export function codeHostPullRequestSource(projectRoot: string, ticketTool: string | undefined, options: GhPullRequestSourceOptions = {}): PullRequestSource {
  if (pullRequestsAreOnGithub(projectRoot, ticketTool, options.env ?? process.env)) return ghPullRequestSource(projectRoot, options)
  return unsupportedPullRequestSource('the code of the project is not on GitHub (its origin is not a repository of github.com), and only GitHub has a pull request list this reads')
}

/**
 * Whether the checks a pull request passes before review (the local CI gate, #1104, and where it is placed, #1417) apply to the project (#1578): it has a
 * workflow, and its pull requests are on GitHub. The tool that holds the tickets does not matter, as for the scripts that apply them (`code_host_is_github`).
 */
export function pullRequestGateApplies(projectRoot: string, ticketTool: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return ticketTool !== undefined && ticketTool !== 'none' && pullRequestsAreOnGithub(projectRoot, ticketTool, env)
}

/** The open pull requests of each line, by the branch they go into; a branch no pull request goes into has an empty list. */
export function groupByBase(pullRequests: LinePullRequest[], branches: string[]): Map<string, LinePullRequest[]> {
  const grouped = new Map(branches.map((branch) => [branch, [] as LinePullRequest[]]))
  for (const pullRequest of [...pullRequests].sort((a, b) => a.number - b.number)) grouped.get(pullRequest.base)?.push(pullRequest)
  return grouped
}
