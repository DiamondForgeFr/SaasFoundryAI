import type { MilestoneSource } from '../lines/milestones'
import { ghPullRequestSource, groupByBase, offlinePullRequestSource, unsupportedPullRequestSource, type PullRequestSource } from '../lines/pull-requests'
import { readLines, type Line, type LinesReport } from '../lines/resolve'
import type { SaaSFoundryManifest } from '../types'

/**
 * The lines of the project in `sf status` (#1442, FR-LINES-011): the report of `sf workflow line list` (the release line, the working
 * branch, the milestone lines, the streams, each with its distance from the line before it by content) and, for each line, the open
 * pull requests that go into it.
 *
 * Status asks the resolver once and git once per pair of lines, and the forge for the pull requests once, only with the network and
 * only for a project that has lines. A project with nothing but its working branch has none: nothing is collected, nothing is shown.
 */

export interface StatusLinePullRequest {
  number: number
  title: string
  draft: boolean
  url: string
}

export interface StatusLine extends Line {
  /** The open pull requests into the branch of the line, oldest first; `null` when they were not read (`sources.pullRequests` says why). */
  pullRequests: StatusLinePullRequest[] | null
}

/** `read` when the forge answered, otherwise why it did not. */
export const STATUS_PULL_REQUEST_SOURCES = ['read', 'offline', 'unsupported', 'failed'] as const
export type StatusPullRequestSource = (typeof STATUS_PULL_REQUEST_SOURCES)[number]

export interface StatusLinesReport extends Omit<LinesReport, 'sources' | 'lines'> {
  sources: LinesReport['sources'] & {
    /** `detail` is why the pull requests were not read; `null` when they were. */
    pullRequests: { source: StatusPullRequestSource; detail: string | null }
  }
  /** In release order, as `sf workflow line list --json` gives them. */
  lines: StatusLine[]
}

/** The lines report, or why it could not be made: status never fails on it. */
export type StatusLines = StatusLinesReport | { error: string }

export interface CollectLinesOptions {
  /** `false` asks neither the ticket tool for the milestones nor the forge for the pull requests. */
  network: boolean
  /** Where the milestones come from; the workflow CLI of the project by default. */
  milestoneSource?: MilestoneSource
  /** Where the open pull requests come from; `gh` for a GitHub Projects workflow, none for any other. */
  pullRequestSource?: PullRequestSource
  /** The environment of git, of the workflow CLI and of `gh`; the process's own by default. */
  env?: NodeJS.ProcessEnv
  /** How long each call to the ticket tool or the forge may take; `STATUS_CALL_TIMEOUT_MS` by default. */
  timeoutMs?: number
}

/** Status is read at the start of a session and polled by tools: a call to the forge that has not answered after this long is reported, not waited for. */
export const STATUS_CALL_TIMEOUT_MS = 10_000

/** A project has lines when one of its lines is not the working branch: a lone working branch is a project without. */
export const hasLines = (report: LinesReport): boolean => report.lines.some((line) => line.kind !== 'working')

function pullRequestSourceOf(projectRoot: string, manifest: SaaSFoundryManifest, options: CollectLinesOptions): PullRequestSource {
  if (!options.network) return offlinePullRequestSource
  if (options.pullRequestSource) return options.pullRequestSource
  if (manifest.workflow?.tool !== 'github-projects') {
    return unsupportedPullRequestSource(`the ticket tool of the project (${manifest.workflow?.tool ?? 'none'}) has no pull request list; only GitHub Projects does`)
  }
  return ghPullRequestSource(projectRoot, { env: options.env, timeoutMs: options.timeoutMs ?? STATUS_CALL_TIMEOUT_MS })
}

/**
 * The lines of the project and the open pull requests that go into them, or `undefined` when it has no line besides its working branch.
 * Never throws: whatever cannot be read is said in the result.
 */
export async function collectStatusLines(projectRoot: string, manifest: SaaSFoundryManifest, options: CollectLinesOptions): Promise<StatusLines | undefined> {
  try {
    const read = await readLines({
      projectRoot,
      manifest,
      network: options.network,
      milestoneSource: options.milestoneSource,
      milestoneTimeoutMs: options.timeoutMs ?? STATUS_CALL_TIMEOUT_MS,
      env: options.env
    })
    if (!read.ok) return { error: read.error }
    if (!hasLines(read.report)) return undefined

    const pullRequests = await pullRequestSourceOf(projectRoot, manifest, options).listOpen()
    const byBranch = pullRequests.ok
      ? groupByBase(
          pullRequests.pullRequests,
          read.report.lines.map((line) => line.branch)
        )
      : undefined
    return {
      ...read.report,
      sources: { ...read.report.sources, pullRequests: pullRequests.ok ? { source: 'read', detail: null } : { source: pullRequests.reason, detail: pullRequests.detail } },
      lines: read.report.lines.map((line) => ({
        ...line,
        pullRequests: byBranch?.get(line.branch)?.map(({ number, title, draft, url }) => ({ number, title, draft, url })) ?? null
      }))
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}
