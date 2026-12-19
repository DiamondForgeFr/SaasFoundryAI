import type { LineSyncMode } from '../types'
import { lineBefore } from './distance'
import type { LinePullRequest, PullRequestRead } from './pull-requests'
import { isDefaultTicketBranch, rewriteRefusalOf, type LocalWorktree, type RewritePolicy } from './rewrite'
import type { Line, LineIssue, LinesReport } from './resolve'

/**
 * Keeping the lines current (#1438, FR-LINES-007): the decisions of `sf workflow line sync`, taken from what was read and nothing else.
 *
 * The lines come in the order they ship in (`LinesReport.lines`: the release line, the working branch, the milestone lines, the streams), and
 * each one is brought onto the line before it (`lineBefore`: the one above it, and for a stream the working branch). Two lines are never
 * written: the **release line**, which is first and has nothing before it, and the **working branch**, which only a reviewed pull request
 * changes (NFR-LINES-003). The cascade rebases (`workflow.lines.sync: rebase`, the default) or merges (`merge`) each of the others, nearest
 * first, so that milestone +2 goes onto the new milestone +1.
 *
 * This file reads no git and asks no forge: `planLineSync` takes the report, the facts the command read, and answers with the plan or the
 * refusal, so that every rule has a spec. What does the git work is `rewrite.ts`, and the command that runs them in order is `sync-run.ts`.
 *
 * A refusal has an exit code as the other line commands do (`.claude/docs/exit-codes.md`): `2` when a rule says no and nothing was changed, `1`
 * when the command could not tell, or the clone cannot do it, so that a caller tells "no" from "I do not know".
 */

/** Every reason a sync does not start, with the exit code it carries. */
export const LINE_SYNC_REFUSALS = {
  'git-too-old': 1,
  'shallow-clone': 1,
  'milestones-unreadable': 1,
  'ancestry-unknown': 1,
  'tickets-unread': 1,
  'worktrees-unknown': 1,
  'default-branch-unknown': 1,
  'milestones-unsupported': 2,
  'error-issue': 2,
  'line-out-of-order': 2,
  'line-not-on-origin': 2,
  'protection-refuses': 2
} as const satisfies Record<string, 1 | 2>
export type LineSyncRefusalCode = keyof typeof LINE_SYNC_REFUSALS

export interface LineSyncRefusal {
  code: LineSyncRefusalCode
  exit: 1 | 2
  /** What was found. */
  message: string
  /** What to do about it. */
  remediation: string
}

export type StepAction =
  /** The release line: first, nothing before it, never written. */
  | 'never'
  /** The working branch: never written, but the release line's fixes are checked to be on it. */
  | 'check'
  /** Already on the line before it: nothing happens. */
  | 'already'
  /**
   * Already on the line before it, and not rewritten, but some ticket branches of the line were built on commits the line no longer holds (it
   * was rewritten after they were cut: by a run that stopped, or by hand): they are moved onto it, and only they are pushed.
   */
  | 'restack'
  | 'rebase'
  | 'merge'

/** A ticket branch a line takes along: the head of an open pull request of this repository into the line, or into a ticket branch that is itself taken along. */
export interface SyncTicket {
  pr: number
  head: string
  /** The commit origin has, and the pull request shows. */
  sha: string
  draft: boolean
  title: string
  /** The commit the ticket branch was built on, when the line it follows was rewritten under it (`restack`); absent when the line's own old tip says it. */
  builtOn?: string
}

/** A ticket branch the sync lists and does not move, with why. */
export interface SyncByHand {
  pr: number
  head: string
  reason: 'fork' | 'head-moved' | 'checked-out' | 'not-rewritable' | 'not-ticket-branch' | 'stacked'
  detail: string
}

export interface LineSyncStep {
  line: string
  kind: Line['kind']
  /** The line before it; `null` for the first line. */
  before: string | null
  action: StepAction
  /** The commit origin has for the line. */
  oldSha: string | null
  /** The commit origin has for the line before it, as read (the line before may be rewritten earlier in the run). */
  beforeSha: string | null
  /** Commits a rebase would replay, by content; `null` when it was not told. */
  replay: number | null
  /** The ticket branches that move with the line (rebase mode). */
  tickets: SyncTicket[]
  byHand: SyncByHand[]
}

export interface LineSyncPlan {
  mode: LineSyncMode
  steps: LineSyncStep[]
  /** Every branch a push of this run names, in push order: a line, then the tickets that move with it. The set `assertRewritable` is given. */
  rewrites: string[]
  warnings: string[]
  notes: string[]
}

export type LineSyncPlanResult = { ok: true; plan: LineSyncPlan } | { ok: false; refusal: LineSyncRefusal }

/** What the command read about the protection of a line that is about to be rewritten. */
export interface LineProtectionFact {
  /** A rule that refuses a non-fast-forward push on the line, said for a person: the ruleset and where it comes from. `null` when none was found. */
  refuses: string | null
  /** The protection could not be read: nothing stops the plan, and the push is refused by origin if a rule says no. */
  unknown: string | null
}

/** What the planner reads. Every field is what the command read, so the planner never asks again. */
export interface LineSyncInput {
  report: LinesReport
  mode: LineSyncMode
  /** The deny-list half of the policy of the push: the planner asks it which heads may be moved. */
  policy: Omit<RewritePolicy, 'rewritable'>
  /** The commit origin has for each branch the plan names; a branch that is not on origin is absent. */
  tips: ReadonlyMap<string, string>
  /** Whether the line before a line is an ancestor of it, on origin's commits; `null` when git could not tell. Keyed by the line. */
  contained: ReadonlyMap<string, boolean | null>
  /** Commits a rebase of each line would replay onto the line before it, by content. */
  replays: ReadonlyMap<string, number | null>
  /** Commits the release line holds that the working branch lacks, by content; `null` when it cannot be told or there is no release line. */
  releaseMissing: number | null
  /** The open pull requests, or `null` when none was asked for (merge mode moves no ticket branch). */
  pullRequests: PullRequestRead | null
  /** What protects each line, in rebase mode; a line with no entry is not known to be protected. */
  protection: ReadonlyMap<string, LineProtectionFact>
  worktrees: readonly LocalWorktree[]
  /**
   * Ticket branches built on commits their line no longer holds, by head, with the commit each was built on: the line was rewritten after they
   * were cut (rebase mode). Absent or empty, a line that holds the line before it is left alone, tickets included.
   */
  restacks?: ReadonlyMap<string, string>
  /** Whether a branch is named like the branch of a ticket; the default patterns of the harness when absent. */
  isTicketBranch?: (branch: string) => boolean
}

/**
 * The line each open pull request of this repository follows, by head: the line it goes into, or, for a pull request stacked on another
 * (its base is the head of one), the line that one follows. A pull request whose chain does not end on a line, or loops, is absent.
 * `depth` is how many ticket branches lie between the pull request and the line, so that a base is decided before what is stacked on it.
 */
export function ticketChains(pullRequests: readonly LinePullRequest[], lines: ReadonlySet<string>): Map<string, { line: string; depth: number; parent: string | null }> {
  const byHead = new Map<string, LinePullRequest>()
  for (const pr of [...pullRequests].sort((a, b) => a.number - b.number)) if (!pr.crossRepository && !byHead.has(pr.head)) byHead.set(pr.head, pr)
  const chains = new Map<string, { line: string; depth: number; parent: string | null }>()
  const resolve = (pr: LinePullRequest, trail: ReadonlySet<string>): { line: string; depth: number; parent: string | null } | null => {
    if (lines.has(pr.base)) return { line: pr.base, depth: 0, parent: null }
    const parent = byHead.get(pr.base)
    if (parent === undefined || trail.has(parent.head) || parent.head === pr.head) return null
    const up = resolve(parent, new Set([...trail, pr.head]))
    return up === null ? null : { line: up.line, depth: up.depth + 1, parent: parent.head }
  }
  for (const pr of byHead.values()) {
    const found = resolve(pr, new Set([pr.head]))
    if (found !== null) chains.set(pr.head, found)
  }
  return chains
}

/** A refusal with the exit code of its code: the planner's, and the command's own (the clone cannot do it: git too old, a shallow clone). */
export const lineSyncRefusal = (code: LineSyncRefusalCode, message: string, remediation: string): LineSyncRefusal => ({ code, exit: LINE_SYNC_REFUSALS[code], message, remediation })

const REFUSAL = (code: LineSyncRefusalCode, message: string, remediation: string): { ok: false; refusal: LineSyncRefusal } => ({ ok: false, refusal: lineSyncRefusal(code, message, remediation) })

const shellWord = (text: string): string => (/^[A-Za-z0-9._/+:@%=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)

/** An issue of the report that stops a sync, as a refusal, or `null`. */
function reportRefusal(report: LinesReport): LineSyncPlanResult | null {
  const error = report.issues.find((issue) => issue.severity === 'error')
  if (error !== undefined) return REFUSAL('error-issue', `The lines cannot be placed in the release order: ${error.message}`, error.remediation)

  const milestoneLines = new Set(report.lines.filter((line) => line.kind === 'milestone').map((line) => line.branch))
  const outOfOrder: LineIssue | undefined = report.issues.find((issue) => issue.code === 'line-out-of-order' && issue.branches.some((branch) => milestoneLines.has(branch)))
  if (outOfOrder !== undefined)
    return REFUSAL(
      'line-out-of-order',
      `A milestone line is out of order, and rebasing it onto the wrong line would import the work of another milestone: ${outOfOrder.message}`,
      outOfOrder.remediation
    )

  // the order of the milestone lines is read from the milestones: a line deduced from branch names is not confirmed, and not an order to rebase by
  if (milestoneLines.size > 0 && report.sources.milestones !== 'read') {
    const reason = report.sources.milestones
    const issue = report.issues.find((entry) => entry.code === 'milestones-unavailable')
    const text = issue?.message ?? `The milestones were not read (${reason}).`
    if (reason === 'unsupported') {
      return REFUSAL(
        'milestones-unsupported',
        `The ticket tool of this project lists no milestones, so the order of its milestone lines is not confirmed: ${text}`,
        'Keep the lines current by hand, or use a ticket tool that has milestones.'
      )
    }
    return REFUSAL('milestones-unreadable', `The order of the milestone lines is not confirmed: ${text}`, issue?.remediation ?? 'Fix the call to the ticket tool, then run the command again.')
  }
  return null
}

/** The plan of a sync, or the refusal that says why there is none. Pure. */
export function planLineSync(input: LineSyncInput): LineSyncPlanResult {
  const { report, mode, policy, tips, contained, replays, protection } = input

  const early = reportRefusal(report)
  if (early !== null) return early

  const lines = report.lines
  const lineNames = new Set(lines.map((line) => line.branch))
  const warnings: string[] = []
  const notes: string[] = []

  // the branches of the lines are on origin: a line only in this clone is not what the others see, and nothing is rewritten from it
  const working = lines.find((line) => line.kind === 'working')
  const toWrite = lines.filter((line) => line.kind === 'milestone' || line.kind === 'stream')
  if (toWrite.length > 0) {
    for (const line of [...(working === undefined ? [] : [working]), ...toWrite]) {
      if (tips.has(line.branch)) continue
      const here = line.where.includes('local')
      return REFUSAL(
        'line-not-on-origin',
        here ? `${line.branch} exists in this clone only: a line is kept current from what origin has.` : `${line.branch} exists nowhere yet.`,
        here ? `Publish it first: git push -u origin ${shellWord(line.branch)}` : `Create it on origin first (sf workflow line create), or fix workflow.workingBranch in .saasfoundry.json.`
      )
    }
  }

  // the pull requests whose head follows its line: read once, grouped by the line they go into
  const prs = input.pullRequests
  const byLine = new Map<string, SyncTicket[]>()
  const byHand = new Map<string, SyncByHand[]>()
  const checkedOut = new Map(input.worktrees.flatMap((worktree) => (worktree.branch === null ? [] : [[worktree.branch, worktree.path] as const])))
  if (prs !== null && prs.ok) {
    const writeLines = new Set(toWrite.map((line) => line.branch))
    const isTicketBranch = input.isTicketBranch ?? isDefaultTicketBranch
    const chains = ticketChains(prs.pullRequests, writeLines)
    const movable = new Set<string>()
    const handed = new Set<string>()
    const ordered = [...prs.pullRequests].sort((a, b) => a.number - b.number)
    // a fork cannot be pushed to: it is listed, whatever the line it goes into (a fork is never the base another branch is stacked on)
    for (const pr of ordered.filter((entry) => entry.crossRepository && writeLines.has(entry.base))) {
      byHand.set(pr.base, [...(byHand.get(pr.base) ?? []), { pr: pr.number, head: pr.head, reason: 'fork', detail: `its head is in a fork: restack it on ${pr.base} yourself` }])
    }
    // the others, a base before what is stacked on it: a pull request goes with its line only when the branch it is stacked on does
    const sameRepository = ordered.filter((pr) => !pr.crossRepository && chains.has(pr.head)).sort((a, b) => (chains.get(a.head)?.depth ?? 0) - (chains.get(b.head)?.depth ?? 0) || a.number - b.number)
    for (const pr of sameRepository) {
      const chain = chains.get(pr.head)
      if (chain === undefined || lineNames.has(pr.head) || movable.has(pr.head) || handed.has(pr.head)) continue
      const hand = (reason: SyncByHand['reason'], detail: string): void => {
        handed.add(pr.head)
        byHand.set(chain.line, [...(byHand.get(chain.line) ?? []), { pr: pr.number, head: pr.head, reason, detail }])
      }
      const denied = rewriteRefusalOf(pr.head, { ...policy, rewritable: new Set([pr.head]) })
      if (denied !== null) {
        hand('not-rewritable', denied.message)
        continue
      }
      if (!isTicketBranch(pr.head)) {
        hand('not-ticket-branch', 'its name is not that of a ticket branch (workflow.branchNaming), so it is not taken for one of the line: restack it yourself if it is')
        continue
      }
      if (chain.parent !== null && !movable.has(chain.parent)) {
        hand('stacked', `it is stacked on ${chain.parent}, which is not moved with ${chain.line}: restack it after that one`)
        continue
      }
      if (tips.get(pr.head) !== pr.headSha) {
        hand('head-moved', tips.has(pr.head) ? 'origin has another commit than the pull request shows: it moved since the list' : 'the branch is not on origin')
        continue
      }
      const worktree = checkedOut.get(pr.head)
      if (worktree !== undefined) {
        hand('checked-out', `it is checked out in a worktree of this clone (${worktree}): somebody may be building it`)
        continue
      }
      movable.add(pr.head)
      byLine.set(chain.line, [...(byLine.get(chain.line) ?? []), { pr: pr.number, head: pr.head, sha: pr.headSha, draft: pr.draft, title: pr.title }])
    }
  }

  const steps: LineSyncStep[] = []
  const changed = new Set<string>()
  for (const [index, line] of lines.entries()) {
    const beforeIndex = lineBefore(lines, index)
    const before = beforeIndex === null ? null : lines[beforeIndex].branch
    const base: LineSyncStep = {
      line: line.branch,
      kind: line.kind,
      before,
      action: 'already',
      oldSha: tips.get(line.branch) ?? null,
      beforeSha: before === null ? null : (tips.get(before) ?? null),
      replay: null,
      tickets: [],
      byHand: []
    }
    if (line.kind === 'release') {
      steps.push({ ...base, action: 'never' })
      continue
    }
    if (line.kind === 'working') {
      steps.push({ ...base, action: 'check' })
      continue
    }

    const beforeChanged = before !== null && changed.has(before)
    const holds = contained.get(line.branch)
    if (!beforeChanged && holds === null) {
      return REFUSAL('ancestry-unknown', `git could not tell whether ${line.branch} already holds ${before ?? 'its line before'}.`, 'Run git fetch origin, then run the command again.')
    }
    if (!beforeChanged && holds === true) {
      // the line holds the line before it, but it may have been rewritten since its ticket branches were cut (a run that stopped after the
      // line was fixed by hand): the tickets that are still on its old commits follow it, and only they are listed, the others are as they were
      const restacks = mode === 'rebase' ? (input.restacks ?? new Map<string, string>()) : new Map<string, string>()
      const stale = (byLine.get(line.branch) ?? []).filter((ticket) => restacks.has(ticket.head)).map((ticket): SyncTicket => ({ ...ticket, builtOn: restacks.get(ticket.head) }))
      const left = (byHand.get(line.branch) ?? []).filter((hand) => restacks.has(hand.head))
      steps.push({ ...base, action: stale.length > 0 ? 'restack' : 'already', tickets: stale, byHand: left })
      continue
    }

    changed.add(line.branch)
    const tickets = mode === 'rebase' ? (byLine.get(line.branch) ?? []) : []
    steps.push({ ...base, action: mode, replay: replays.get(line.branch) ?? null, tickets, byHand: mode === 'rebase' ? (byHand.get(line.branch) ?? []) : [] })
  }

  const rewriting = steps.filter((step) => step.action === 'rebase' || step.action === 'merge')

  if (mode === 'rebase' && rewriting.length > 0) {
    // a rebased line takes its tickets along, and tickets that were not read would be left on the old line: not knowing refuses
    if (prs === null || !prs.ok) {
      const why = prs === null ? 'they were not asked for' : `${prs.detail}`
      return REFUSAL(
        'tickets-unread',
        `The open pull requests were not read (${why}), so the ticket branches that follow a rebased line cannot be moved with it.`,
        'Fix the access to the ticket tool (gh must be installed and signed in, and the project must use GitHub), then run the command again.'
      )
    }
    for (const step of rewriting) {
      const fact = protection.get(step.line)
      if (fact?.refuses !== null && fact?.refuses !== undefined) {
        return REFUSAL(
          'protection-refuses',
          `${step.line} refuses force pushes (${fact.refuses}), and a rebased line is pushed with a lease.`,
          `Exclude ${step.line} from that rule (a rule that is not ours is never edited here), or set workflow.lines.sync to merge. A ruleset of ours left from sync: merge goes away with sf workflow line create --milestone <version>.`
        )
      }
      if (fact?.unknown !== null && fact?.unknown !== undefined)
        warnings.push(`What protects ${step.line} could not be read (${fact.unknown}): origin refuses the push if a rule says no, and the run stops there.`)
    }
  }

  const missing = input.releaseMissing
  const release = lines.find((line) => line.kind === 'release')
  if (release !== undefined && working !== undefined && missing !== null && missing > 0) {
    warnings.push(
      `${release.branch} holds ${missing} commit${missing === 1 ? '' : 's'} that ${working.branch} lacks by content: the fixes of the release do not reach the milestone lines until they are on ${working.branch}. ` +
        `Open a pull request from ${release.branch} into ${working.branch} and merge it with a merge commit; this command never writes either of them.`
    )
  }
  for (const step of steps) {
    for (const hand of step.byHand) warnings.push(`#${hand.pr} ${hand.head} is not moved with ${step.line}: ${hand.detail}.`)
  }
  if (mode === 'merge' && rewriting.length > 0)
    notes.push('sync is merge: each line gets a merge commit of the line before it, pushed as a fast-forward. No ticket branch is touched; they merge their line when they need it.')

  // a line that is restacked is not written: only the ticket branches that follow it are
  const rewrites = steps.flatMap((step) =>
    step.action === 'rebase' || step.action === 'merge' ? [step.line, ...step.tickets.map((ticket) => ticket.head)] : step.action === 'restack' ? step.tickets.map((ticket) => ticket.head) : []
  )
  return { ok: true, plan: { mode, steps, rewrites, warnings, notes } }
}
