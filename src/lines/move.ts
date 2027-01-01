import { captureFromBranch, type BranchRef } from './branches'
import { milestonesOfVersion } from './gate'
import type { MilestoneRead } from './milestones'
import type { Line, LinesReport } from './resolve'
import { isPlainBranchName, keyLeftGuard } from './rewrite'
import type { LineSettings } from './settings'
import { parseVersionTitle } from './version'
import { showTicket, ticketSource, type TicketKeyStyle } from '../workflow/ticket-key'

/**
 * Moving a ticket to another milestone's line (#1439, FR-LINES-008): the decisions of `sf workflow line move`, taken from what was read and nothing else.
 *
 * A ticket belongs to a milestone, and a milestone has a line (`src/lines/resolve.ts`), so moving it is two things: its milestone, which
 * the ticket tool holds, and its work, which sits on a line. The command changes both or refuses, and it never moves the milestone alone
 * for a ticket whose work would then be on the wrong line.
 *
 * Where the work is read from where the work is, never from the milestone of the ticket (which can disagree with it):
 *
 * - an **open pull request** goes into a line: moving the ticket retargets it, when the pull request into the new line would show the commits of
 *   the ticket only (`forkCheck`: the commit the branch was cut at is on the new line);
 * - a **merged pull request** put the work on a line, the first line that holds it by content. A line before it gets the work again, as a
 *   cherry-pick of the squash commit on a new branch with a new draft pull request; a line after it is refused, because the work would
 *   ship earlier than its milestone, and moving it later means reverting it.
 *
 * This file reads no git and asks no forge: `planLineMove` takes the lines as `readLines` resolved them, the milestones, the facts of the
 * ticket, what `work-present` answered for each line and the few answers git gives (`MoveGitReads`, which a spec fakes), and answers with the
 * plan or the refusal. What reads the facts is `move-facts.ts`, what runs git `move-git.ts`, what edits the pull request `forge-pulls.ts`, and the
 * command that runs them in order `move-run.ts`.
 *
 * A refusal has an exit code, as the gate has (`.claude/docs/exit-codes.md`): `2` when a rule says no and nothing was changed, `1` when the
 * command could not tell (not knowing refuses) and nothing was changed.
 */

/** Every reason a ticket is not moved, with the exit code it carries. */
export const LINE_MOVE_REFUSALS = {
  'milestones-unreadable': 1,
  unknown: 1,
  'milestones-unsupported': 2,
  epic: 2,
  stream: 2,
  'target-missing': 2,
  'target-duplicate': 2,
  'target-no-line': 2,
  'several-pull-requests': 2,
  stacked: 2,
  'cross-repository': 2,
  'line-behind': 2,
  'needs-rebase': 2,
  'shipped-earlier': 2,
  'not-squashed': 2,
  'branch-taken': 2,
  conflict: 2
} as const satisfies Record<string, 1 | 2>
export type LineMoveRefusalCode = keyof typeof LINE_MOVE_REFUSALS

export interface LineMoveRefusal {
  code: LineMoveRefusalCode
  exit: 1 | 2
  /** What was found. */
  message: string
  /** What to do about it. */
  remediation: string
}

export type LineMovePlanResult = { ok: true; plan: LineMovePlan } | { ok: false; refusal: LineMoveRefusal }

// ---- what is read ---------------------------------------------------------------------------------------------------------------

/** The ticket, as `workflow-cli.sh ticket-facts` reads it. What a person wrote in it (title, labels, branches) is data. */
export interface MoveTicket {
  number: string
  title: string
  state: 'open' | 'closed'
  /** The status on the board, `null` off the board. */
  status: string | null
  /** The issue type; `null` when the ticket tool has none to say. */
  issueType: string | null
  /** The title of the milestone the ticket is in; `null` when it has none. */
  milestone: string | null
  labels: string[]
}

export interface MoveOpenPullRequest {
  number: number
  title: string
  head: string
  base: string
  draft: boolean
  /** The head is in a fork. */
  crossRepository: boolean
  url: string
}

export interface MoveMergedPullRequest {
  number: number
  head: string
  base: string
  mergedAt: string
  /** The commit the merge put on `base`: the squash commit when the pull request was squashed. */
  mergeCommit: string
  /** The patch id of the whole diff of the pull request (`gh pr diff | git patch-id --stable`); `null` when it could not be computed. */
  patchId: string | null
}

/** A child ticket that is not Done: one that lands on the branch of its parent (`nature:bundled-pr`) has no line of its own, so it moves with the parent. */
export interface MoveChild {
  number: string
  title: string
  status: string | null
  bundled: boolean
  /** The title of the milestone the child is in; `null` when it has none. */
  milestone: string | null
}

export interface MoveTicketFacts {
  ticket: MoveTicket
  openPullRequests: MoveOpenPullRequest[]
  mergedPullRequests: MoveMergedPullRequest[]
  children: MoveChild[]
}

export type PresenceVerdict = 'present' | 'absent' | 'unknown'

/** What `work-present` answered for a line: the work of the ticket is on it, is not, or cannot be told. */
export interface LinePresence {
  branch: string
  verdict: PresenceVerdict
}

/** Whether a pull request from `head` into the new line shows the commits of the ticket only. */
export interface ForkCheck {
  /** The commit `head` was cut at (its merge base with the line it comes from); `null` when git cannot tell. */
  fork: string | null
  /** The commit `head` is at on origin. */
  head: string | null
  /** The fork point is on the new line; `null` when it cannot be told. */
  onTarget: boolean | null
}

export type Pickable = { ok: true; commit: string } | { ok: false; code: 'not-squashed' | 'unknown'; detail: string }

/** The answers of git the plan needs, so that the planner reads none: the run gives the real ones, a spec fakes them. */
export interface MoveGitReads {
  forkCheck(head: string, source: string, target: string): ForkCheck
  /** The commit on `line` that a merged pull request squashed into, when it is one commit with the patch of the whole pull request. */
  pickable(pullRequest: MoveMergedPullRequest, line: string): Pickable
  /** Whether `branch` of origin holds, on top of `base`, the patch of each of `commits`; `null` when it cannot be told. */
  holds(branch: string, base: string, commits: string[]): boolean | null
}

export interface LineMoveInput {
  /** The milestone the person named: `1.8.0` or `v1.8.0`. */
  version: string
  report: LinesReport
  /** The open milestones, as the ticket tool answered them. */
  milestones: MilestoneRead
  settings: LineSettings
  workingBranch: string
  /** `workflow.releaseBranch`, `''` when the project names none. */
  releaseBranch: string
  /** `workflow.prTargetBranch`, `''` when the project names none. */
  prTargetBranch: string
  releasePattern: string
  facts: MoveTicketFacts
  /** What `work-present` said for the lines, earliest first, up to the first that holds the work; `null` when it was not asked. */
  presence: LinePresence[] | null
  /** Every branch git knows, in this clone and on origin. */
  refs: BranchRef[]
  /** The status a reopened ticket goes to (`AI testing`, as the manifest spells it). */
  aiTestingStatus: string
  /** Whether a branch follows the delivery naming of this ticket (`feature/{N}-…` with the number of the ticket). */
  isTicketBranch: (branch: string) => boolean
  /** The name of a branch for this ticket when the head of its pull request gives none: the delivery pattern with a description; `null` when there is none. */
  fallbackBranch: (description: string) => string | null
  git: MoveGitReads
}

// ---- what is decided ------------------------------------------------------------------------------------------------------------

export const MOVE_STEPS = ['retarget', 'branch', 'pull-request', 'milestone', 'children', 'ticket', 'comment'] as const
export type MoveStepId = (typeof MOVE_STEPS)[number]

export interface MoveStep {
  id: MoveStepId
  /** What it will do, in a sentence for the numbered list of the plan. */
  text: string
  /** It is in place already: the step only checks it. */
  already: boolean
}

export type MoveCase = 'milestone' | 'retarget' | 'cherry-pick'

export interface MovePick {
  /** The merged pull request. */
  pullRequest: number
  /** The commit on the line that holds its squash. */
  commit: string
}

export interface LineMovePlan {
  ticket: MoveTicket
  case: MoveCase
  target: {
    /** The open milestone, as the forge titles it. */
    milestone: string
    version: string
    /** The line of that milestone; `null` when the ticket has no work to move and the milestone has none. */
    line: string | null
    lineKind: Line['kind'] | null
  }
  /** The line the work is on now; `null` when the ticket has no work. */
  source: string | null
  /** Where the work was found, in a sentence for the plan block. */
  work: string
  /** The open pull request that is retargeted. */
  pullRequest: MoveOpenPullRequest | null
  /** The new pull request of an earlier run of this very move: the branch and the pull request are already there. */
  replacement: MoveOpenPullRequest | null
  /** The squash commits to apply on the target line, in the order they were merged. */
  picks: MovePick[]
  branch: { name: string; exists: boolean } | null
  /** The ticket is closed or Done: it goes back to AI testing so that the milestone gate counts it. */
  reopen: boolean
  /** The status it goes back to, as the manifest spells it. */
  reopenStatus: string
  checks: string[]
  steps: MoveStep[]
  /** The open children that move with the ticket (bundled into its pull request), and the ones that stay where they are. */
  children: { moving: MoveChild[]; staying: MoveChild[] }
  warnings: string[]
}

const refuse = (code: LineMoveRefusalCode, message: string, remediation: string): { ok: false; refusal: LineMoveRefusal } => ({
  ok: false,
  refusal: { code, exit: LINE_MOVE_REFUSALS[code], message, remediation }
})

/** The refusal of a cherry-pick that conflicts: found by the trial in the scratch repository, so it is built by the run and worded here with the others. */
export function conflictRefusal(ticket: string, target: string, files: string[], commits: string[]): LineMoveRefusal {
  const where = files.length > 0 ? `${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}` : 'a file'
  return {
    code: 'conflict',
    exit: LINE_MOVE_REFUSALS.conflict,
    message: `The work of ${showTicket(ticket)} does not apply on ${target}: ${where} conflict${files.length === 1 ? 's' : ''} when ${commits.length === 1 ? 'its commit is' : 'its commits are'} cherry-picked. Nothing was pushed or changed.`,
    remediation: `Do it by hand on a branch of ${target}: git fetch origin, then git switch -c <branch> origin/${target}, then git cherry-pick -x ${commits.join(' ')}, resolve, and open the pull request.`
  }
}

const shellWord = (text: string): string => (/^[A-Za-z0-9._/+:@%=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)
const short = (sha: string | null): string => (sha === null ? 'an unknown commit' : sha.slice(0, 7))
const normalised = (text: string | null): string => (text ?? '').toLowerCase().replace(/\s+/g, ' ').trim()

/** `feature/42-thing` moved to 1.7.0 is `feature/42-thing-1.7.0`: the same naming, so every guard still finds it as the branch of the ticket. */
export const moveBranchName = (head: string, version: string): string => `${head}-${version}`

/** A delivery pattern (`feature/{N}-{description}`) for a ticket, with a description; `null` when the pattern has not exactly one number. */
export function ticketBranchName(pattern: string, ticket: string, description: string): string | null {
  if (pattern.split('{N}').length !== 2) return null
  return pattern.replace('{N}', ticket).replace('{description}', description)
}

const DEFAULT_DELIVERY_PATTERNS = ['feature/{N}-{description}', 'fix/{N}-{description}'] as const

/**
 * The delivery patterns of the project (`workflow.branchNaming` entries that carry the ticket number `{N}`, else the two the harness generates), feature first.
 * A ticket branch of a move follows one of them with the number of THIS ticket, so that every guard of the workflow CLI finds it as the ticket's own.
 */
export function deliveryPatterns(manifest: unknown): string[] {
  const workflow = typeof manifest === 'object' && manifest !== null ? (manifest as { workflow?: unknown }).workflow : undefined
  const naming = typeof workflow === 'object' && workflow !== null ? (workflow as { branchNaming?: unknown }).branchNaming : undefined
  const values = typeof naming === 'object' && naming !== null ? Object.entries(naming as Record<string, unknown>) : []
  const own = values
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].split('{N}').length === 2)
    .sort(([a], [b]) => (a === 'feature' ? -1 : b === 'feature' ? 1 : 0))
    .map(([, pattern]) => pattern)
  return own.length > 0 ? own : [...DEFAULT_DELIVERY_PATTERNS]
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** What the line commands accept as a ticket, in the style of the project (#1575): the number of a GitHub issue, or a key of the project. */
export const lineTicketPattern = (key: TicketKeyStyle): RegExp => new RegExp(`^(?:${ticketSource(key, '[1-9][0-9]{0,8}')})$`)

/** Whether a branch follows the delivery naming of `ticket`: its number, or its key, where `{N}` stands, anything where another placeholder does. */
export function ticketBranchMatcherOf(patterns: readonly string[], ticket: string): (branch: string) => boolean {
  // A key ends where its digits end, whatever the pattern puts after it: the branch of PROJ-12 is not the one of PROJ-1
  const numbered = /^[0-9]+$/.test(ticket)
  const own = numbered ? ticket : `${escapeRegExp(ticket)}(?![0-9])`
  const expressions = patterns.map(
    (pattern) =>
      new RegExp(
        `^${pattern
          .split(/(\{[A-Za-z-]+\})/)
          .map((part, index, parts) => (part === '{N}' ? `${numbered ? '' : keyLeftGuard(parts, index)}${own}` : /^\{[A-Za-z-]+\}$/.test(part) ? '.+' : escapeRegExp(part)))
          .join('')}$`
      )
  )
  return (branch) => expressions.some((expression) => expression.test(branch))
}

/** The streams a ticket belongs to: by one of its labels (case and the spaces around it ignored) or by the milestone a stream lists. */
export function ticketStreams(settings: LineSettings, milestone: string | null, labels: readonly string[]): string[] {
  const own = new Set(labels.map((label) => label.trim().toLowerCase()).filter((label) => label !== ''))
  return settings.streams.filter((stream) => own.has(stream.label.trim().toLowerCase()) || (milestone !== null && (stream.milestones ?? []).includes(milestone))).map((stream) => stream.name)
}

const lineOfMilestone = (report: LinesReport, title: string): Line | undefined =>
  report.lines.find((line) => (line.kind === 'release' || line.kind === 'milestone' || line.kind === 'working') && line.milestone?.title === title)

/**
 * The branches a ticket's work can be on, earliest first: the release branch (work that was released), then the release line, the working branch and the
 * milestone lines that are on origin. A stream is outside the release order, and a line that is only in this clone holds nothing `work-present` can read.
 */
export function releaseOrder(report: LinesReport, releaseBranch: string, refs: readonly BranchRef[]): string[] {
  const lines = report.lines.filter((line) => line.kind !== 'stream' && line.where.includes('origin')).map((line) => line.branch)
  const released = releaseBranch !== '' && !lines.includes(releaseBranch) && refs.some((ref) => ref.name === releaseBranch && ref.where.includes('origin'))
  return released ? [releaseBranch, ...lines] : lines
}

type CorePlan = Omit<LineMovePlan, 'children' | 'reopenStatus'>
type CoreResult = { ok: true; plan: CorePlan } | { ok: false; refusal: LineMoveRefusal }

/**
 * The plan or the refusal of moving a ticket to the milestone of `version`, from what was read. The children that land on the branch of the ticket
 * (`nature:bundled-pr`) move with it: they have no line of their own. The other children are listed and stay where they are, each is its own ticket with its own line.
 */
export function planLineMove(input: LineMoveInput): LineMovePlanResult {
  const core = planCore(input)
  if (!core.ok) return core
  const { plan } = core
  const moving = input.facts.children.filter((child) => child.bundled)
  const staying = input.facts.children.filter((child) => !child.bundled)
  const steps = [...plan.steps]
  if (moving.length > 0) {
    const late = moving.filter((child) => child.milestone !== plan.target.milestone)
    const step: MoveStep = {
      id: 'children',
      text:
        late.length === 0
          ? `the bundled ${late.length === 0 && moving.length === 1 ? 'child' : 'children'} ${moving.map((child) => showTicket(child.number)).join(', ')} ${moving.length === 1 ? 'is' : 'are'} in ${plan.target.milestone} already`
          : `set the milestone of the bundled ${late.length === 1 ? 'child' : 'children'} ${late.map((child) => showTicket(child.number)).join(', ')} to ${plan.target.milestone}: ${late.length === 1 ? 'its' : 'their'} commit${late.length === 1 ? ' is' : 's are'} on the branch of ${showTicket(plan.ticket.number)}`,
      already: late.length === 0
    }
    // before the reopening of the ticket, which comes last but for the comment
    const last = steps.findIndex((entry) => entry.id === 'ticket' || entry.id === 'comment')
    steps.splice(last === -1 ? steps.length : last, 0, step)
  }
  return { ok: true, plan: { ...plan, steps, children: { moving, staying }, reopenStatus: input.aiTestingStatus } }
}

/**
 * The plan of the ticket itself, without its children.
 *
 * The refusals that come before any case (`epic`, the milestone, `stream`) hold whatever the ticket has. Then the case is the work of the ticket:
 * one open pull request (AC-1), merged pull requests (AC-2 and AC-3), or none (the milestone only). A ticket that is already where it should be
 * is a plan whose steps are all `already`, which is what a rerun of a move that was interrupted reads.
 */
function planCore(input: LineMoveInput): CoreResult {
  const { facts, report, settings, git } = input
  const { ticket } = facts
  const id = showTicket(ticket.number)

  if (ticket.issueType === 'sf-epic') {
    return refuse('epic', `${id} is an Epic: it owns no branch and no pull request, so there is no work to move.`, 'Move its child tickets one by one (sf workflow line move <child> <milestone>).')
  }

  // ---- the milestone it moves to
  const parsed = parseVersionTitle(input.version)
  if (parsed === null) return refuse('unknown', `${JSON.stringify(input.version)} is not a version.`, 'Name the version of the milestone, such as 1.8.0 or v1.8.0.')
  if (!input.milestones.ok) {
    if (input.milestones.reason === 'unsupported' && input.milestones.remediation === undefined) {
      return refuse(
        'milestones-unsupported',
        `The ticket tool of this project has no milestones (${input.milestones.detail}), so there is no milestone to move ${id} to.`,
        'Move the work by hand, or use a ticket tool that has milestones.'
      )
    }
    return refuse(
      'milestones-unreadable',
      `The milestones could not be read (${input.milestones.detail}), so the milestone to move ${id} to cannot be found.`,
      input.milestones.remediation ?? (input.milestones.reason === 'offline' ? 'Run the command with the network.' : 'Fix the call to the ticket tool (the detail above), then run the command again.')
    )
  }
  const open = milestonesOfVersion(input.milestones.milestones, parsed.text)
  if (open.length === 0) {
    return refuse(
      'target-missing',
      `No open milestone is titled for version ${parsed.text}, so ${id} has none to move to.`,
      `Create the milestone first, with its due date (the release order is read from it): workflow-cli.sh milestone create v${parsed.text} --due <YYYY-MM-DD>, then run the command again.`
    )
  }
  if (open.length > 1) {
    return refuse(
      'target-duplicate',
      `Version ${parsed.text} has ${open.length} open milestones, ${open.map((milestone) => `"${milestone.title}"`).join(', ')}: it cannot be told which one ${id} goes to.`,
      'Keep one open milestone per version: move the tickets of the duplicate to the other one and close or delete it on the forge, then run the command again.'
    )
  }
  const [milestone] = open
  const owner = settings.streams.find((stream) => stream.milestones?.includes(milestone.title))
  if (owner !== undefined) {
    return refuse(
      'stream',
      `The milestone "${milestone.title}" belongs to the stream "${owner.name}", which is outside the release order: ${id} is not moved into a stream.`,
      'Work on it in the branch of the stream, or take the milestone out of workflow.lines.streams in .saasfoundry.json if it is a release.'
    )
  }
  const streams = ticketStreams(settings, ticket.milestone, ticket.labels)
  if (streams.length > 0) {
    return refuse(
      'stream',
      `${id} belongs to the stream ${streams.join(', ')} (by its label or its milestone), which is outside the release order: it is not moved to the milestone of a release.`,
      'Moving work in or out of a stream is not this command: take the stream label off the ticket first, then run the command again.'
    )
  }

  const target = { milestone: milestone.title, version: parsed.text }
  const milestoneStep = (): MoveStep => ({
    id: 'milestone',
    text: ticket.milestone === milestone.title ? `${id} is already in ${milestone.title}` : `set the milestone of ${id} to ${milestone.title}`,
    already: ticket.milestone === milestone.title
  })
  const commentStep = (text: string): MoveStep => ({ id: 'comment', text, already: false })
  const from = ticket.milestone ?? 'no milestone'

  const line = lineOfMilestone(report, milestone.title)
  const order = releaseOrder(report, input.releaseBranch, input.refs)
  const targetLine = line !== undefined && order.includes(line.branch) ? line : undefined
  const unreadWork = (what: string): ReturnType<typeof refuse> =>
    refuse('unknown', `It cannot be told ${what}, so ${id} was not moved: not knowing refuses.`, 'Run the command again once origin and the ticket tool answer.')

  // ---- the work it has
  const merged = [...facts.mergedPullRequests].sort((a, b) => (a.mergedAt < b.mergedAt ? -1 : a.mergedAt > b.mergedAt ? 1 : a.number - b.number))
  const isReplacement = (pullRequest: MoveOpenPullRequest): boolean =>
    targetLine !== undefined && pullRequest.base === targetLine.branch && merged.some((entry) => moveBranchName(entry.head, parsed.text) === pullRequest.head)
  const replacements = facts.openPullRequests.filter(isReplacement)
  const others = facts.openPullRequests.filter((pullRequest) => !isReplacement(pullRequest))
  const listed = (): string => [...others.map((pr) => `#${pr.number} (open, into ${pr.base})`), ...merged.map((pr) => `#${pr.number} (merged into ${pr.base})`)].join(', ')

  if (others.length > 1 || (others.length === 1 && (merged.length > 0 || replacements.length > 0))) {
    return refuse(
      'several-pull-requests',
      `${id} has several pull requests (${listed()}): it cannot be told which one carries its work to ${milestone.title}.`,
      'Merge or close the ones that are not the work in flight, so that one open pull request, or merged ones into one line, are left, then run the command again.'
    )
  }
  if ([...others, ...replacements].some((pullRequest) => pullRequest.crossRepository)) {
    return refuse('cross-repository', `A pull request of ${id} comes from a fork: its branch is not in this repository, and moving it would push to the wrong one.`, 'Move it by hand on the forge.')
  }

  // ---- AC-1: one open pull request, retargeted
  if (others.length === 1) {
    const pr = others[0]
    const source = pr.base
    if (!order.includes(source) || (source === input.releaseBranch && source !== input.workingBranch)) {
      return refuse(
        'stacked',
        `The pull request #${pr.number} of ${id} goes into ${source}, which is neither a line nor the working branch (another ticket's branch, or the release branch): it is not retargeted.`,
        'Retarget it by hand on the forge once the branch it is stacked on is merged, then run the command again.'
      )
    }
    if (targetLine === undefined) return noLine(input, milestone.title, id)
    const to = targetLine.branch
    const work = `pull request #${pr.number} (${pr.head}, ${pr.draft ? 'draft' : 'ready'}) into ${source}`
    const base = {
      ticket,
      target: { ...target, line: to, lineKind: targetLine.kind },
      source,
      work,
      pullRequest: pr,
      replacement: null,
      picks: [],
      branch: null,
      reopen: false,
      warnings: pr.draft ? [] : [`Pull request #${pr.number} is ready for review: changing its base does not run the checks again, and the ones that ran were against ${source}.`]
    }
    if (source === to) {
      return {
        ok: true,
        plan: {
          ...base,
          case: 'milestone',
          checks: [`${to} is already where pull request #${pr.number} goes: only the milestone changes`],
          steps: [milestoneStep(), commentStep(`comment on ${id}: moved from ${from} to ${milestone.title}`)]
        }
      }
    }
    const fork = git.forkCheck(pr.head, source, to)
    if (fork.onTarget === null) return unreadWork(`whether ${source} is behind ${to} for ${pr.head}`)
    if (!fork.onTarget) {
      const after = order.indexOf(to) > order.indexOf(source)
      if (after) {
        return refuse(
          'line-behind',
          `${to} does not hold what ${pr.head} was cut from (${short(fork.fork)} on ${source}): a pull request into it would show the commits of ${source} as well as the ones of ${id}.`,
          `Bring the lines up to date first: sf workflow line sync, then run the command again.`
        )
      }
      return refuse(
        'needs-rebase',
        `${pr.head} was cut from ${source} and carries commits ${to} does not have (it was cut at ${short(fork.fork)}): a pull request into ${to} would show them with the commits of ${id}.`,
        `Rebase the branch onto ${to} yourself, then run the command again: git fetch origin, then git rebase --onto origin/${shellWord(to)} ${short(fork.fork)} ${shellWord(pr.head)}, then git push ${shellWord(`--force-with-lease=refs/heads/${pr.head}:${fork.head ?? '<its commit on origin>'}`)} origin ${shellWord(pr.head)}. The command never rewrites a ticket branch.`
      )
    }
    return {
      ok: true,
      plan: {
        ...base,
        case: 'retarget',
        checks: [`${source} at the fork point of ${pr.head} (${short(fork.fork)}) is an ancestor of ${to}: the pull request carries the commits of ${id} only`],
        steps: [
          { id: 'retarget', text: `retarget pull request #${pr.number} to ${to}`, already: false },
          milestoneStep(),
          commentStep(`comment on ${id}: moved from ${from} to ${milestone.title} (pull request #${pr.number} retargeted)`)
        ]
      }
    }
  }

  // ---- no open pull request, and merged ones: where is the work?
  if (merged.length > 0) {
    if (input.presence === null) return unreadWork('which line holds the work of its merged pull requests')
    // the lines are asked earliest first, up to the first that holds the work: one that cannot be told before it makes the answer unknown
    const found = input.presence.find((entry) => entry.verdict === 'present')
    const asked = found === undefined ? input.presence : input.presence.slice(0, input.presence.indexOf(found))
    const unread = asked.find((entry) => entry.verdict === 'unknown')
    if (unread !== undefined) return unreadWork(`whether the work of ${id} is on ${unread.branch}`)
    if (found === undefined) return unreadWork(`which line holds the work of ${merged.map((pr) => `#${pr.number}`).join(', ')}: it is on none of ${order.join(', ')}`)
    const earliest = found.branch
    const prs = merged.map((pr) => `#${pr.number}`).join(', ')
    const mergedText = merged.map((pr) => `#${pr.number} (merged ${pr.mergedAt.slice(0, 10)})`).join(', ')
    const work = `pull request${merged.length === 1 ? '' : 's'} ${mergedText}, on ${earliest}`
    if (targetLine === undefined) return noLine(input, milestone.title, id)
    const to = targetLine.branch

    if (to === earliest) {
      return {
        ok: true,
        plan: {
          ticket,
          case: 'milestone',
          target: { ...target, line: to, lineKind: targetLine.kind },
          source: earliest,
          work,
          pullRequest: null,
          replacement: null,
          picks: [],
          branch: null,
          reopen: false,
          checks: [`the work of ${id} is on ${to} already: only the milestone changes`],
          steps: [milestoneStep(), commentStep(`comment on ${id}: moved from ${from} to ${milestone.title}`)],
          warnings: []
        }
      }
    }
    if (order.indexOf(to) > order.indexOf(earliest)) {
      const released = earliest === input.releaseBranch && earliest !== input.workingBranch
      const holder = report.lines.find((candidate) => candidate.branch === earliest)
      const which = released
        ? `${earliest}, the release branch, which shipped it`
        : `${earliest}${holder?.milestone === null || holder?.milestone === undefined ? '' : `, the ${holder.kind === 'working' ? 'active milestone' : 'line of'} ${holder.milestone.title}`}, which ships before ${milestone.title}`
      return refuse(
        'shipped-earlier',
        `${id} cannot move to ${milestone.title}: its work is on ${which} (${mergedText}). Moving it later means reverting it on ${earliest} and applying it again on ${to}.`,
        `Do that through tickets: a revert pull request into ${earliest}, then the work again into ${to}.`
      )
    }

    // ---- AC-2: the work is on a later line, and goes to an earlier one: it is applied again there
    // each pull request is looked for on the earliest line that holds the work, by the patch of its whole diff: a line that was rebased or landed since
    // holds it under another commit id, and a pull request that was merged into a line before that one is found there too
    const picks: MovePick[] = []
    for (const pr of merged) {
      const pick = git.pickable(pr, earliest)
      if (!pick.ok) {
        return pick.code === 'unknown'
          ? unreadWork(pick.detail)
          : refuse(
              'not-squashed',
              `The pull request #${pr.number} of ${id} was not merged as one squash commit (${pick.detail}), so it cannot be applied on ${to} as one commit.`,
              `Apply it by hand on a branch of ${to}: git cherry-pick -x with the commits of the pull request, then open the pull request.`
            )
      }
      picks.push({ pullRequest: pr.number, commit: pick.commit })
    }

    // the branch: the head of the first pull request with the version, so that every guard still finds it as the branch of the ticket
    const named = moveBranchName(merged[0].head, parsed.text)
    const name = input.isTicketBranch(named) ? named : input.fallbackBranch(`move-${parsed.text}`)
    const invalid =
      name === null ||
      !isPlainBranchName(name) ||
      !input.isTicketBranch(name) ||
      [input.workingBranch, input.prTargetBranch, input.releaseBranch].includes(name) ||
      order.includes(name) ||
      captureFromBranch(input.releasePattern, '{version}', name) !== null ||
      captureFromBranch(settings.branchNaming.milestone, '{version}', name) !== null ||
      captureFromBranch(settings.branchNaming.stream, '{name}', name) !== null
    if (name === null || invalid) {
      return refuse(
        'branch-taken',
        `No branch name fits the work of ${id} on ${to}: ${name === null ? 'the delivery pattern of the project names none' : `${JSON.stringify(name)} is no branch of a ticket, or is a line`}.`,
        'Check workflow.branchNaming in .saasfoundry.json, or apply the work by hand.'
      )
    }
    const onOrigin = input.refs.some((ref) => ref.name === name && ref.where.includes('origin'))
    let exists = false
    if (onOrigin) {
      const holds = git.holds(
        name,
        to,
        picks.map((pick) => pick.commit)
      )
      if (holds === null) return unreadWork(`whether ${name} on origin holds the work of ${id}`)
      if (!holds) {
        return refuse(
          'branch-taken',
          `${name} is already on origin and does not hold the work of ${id} on top of ${to}: it was not made by this command, or ${to} has moved since.`,
          `Delete it or rename it if it is nobody's work, then run the command again.`
        )
      }
      exists = true
    }
    const replacement = replacements.find((pr) => pr.head === name) ?? null
    const reopen = ticket.state === 'closed' || normalised(ticket.status) === 'done'
    const pickText = picks.length === 1 ? `the commit ${short(picks[0].commit)}` : `${picks.length} commits`
    const steps: MoveStep[] = [
      {
        id: 'branch',
        text: exists ? `${name} is already on origin with the work` : `push ${name}: ${pickText} of ${earliest}, cherry-picked onto ${to}, only if it does not exist yet`,
        already: exists
      },
      {
        id: 'pull-request',
        text: replacement === null ? `open a draft pull request ${name} into ${to} (workflow-cli.sh create-pr)` : `pull request #${replacement.number} already goes from ${name} into ${to}`,
        already: replacement !== null
      }
    ]
    // the milestone comes before the reopening: the guards of AI Testing may refuse the reopening, and the milestone is not theirs to hold back
    steps.push(milestoneStep())
    if (reopen)
      steps.push({ id: 'ticket', text: `reopen ${id} and move it to ${input.aiTestingStatus}: its work is in a pull request again, and the milestone gate counts open tickets only`, already: false })
    steps.push(commentStep(`comment on ${id}: moved from ${from} to ${milestone.title} (${name} cherry-picked from pull request${merged.length === 1 ? '' : 's'} ${prs})`))
    return {
      ok: true,
      plan: {
        ticket,
        case: 'cherry-pick',
        target: { ...target, line: to, lineKind: targetLine.kind },
        source: earliest,
        work,
        pullRequest: null,
        replacement,
        picks,
        branch: { name, exists },
        reopen,
        checks: [`${earliest} is after ${to} in release order: the work is applied again on ${to}, and stays on ${earliest}, where the cascade of the lines drops the second copy`],
        steps,
        warnings: []
      }
    }
  }

  // ---- no pull request at all: the milestone, and a look at a pushed ticket branch
  const warnings: string[] = []
  const current = ticket.milestone === null ? undefined : lineOfMilestone(report, ticket.milestone)
  const branches = input.refs.filter((ref) => ref.where.includes('origin') && input.isTicketBranch(ref.name))
  if (targetLine !== undefined && current !== undefined && branches.length === 1 && current.branch !== targetLine.branch && order.includes(current.branch)) {
    const fork = git.forkCheck(branches[0].name, current.branch, targetLine.branch)
    if (fork.onTarget === false) {
      warnings.push(
        `${branches[0].name} was cut from ${current.branch} and carries commits ${targetLine.branch} does not have: the pull request you open for it into ${targetLine.branch} would show them. Rebase it first: git fetch origin, then git rebase --onto origin/${shellWord(targetLine.branch)} ${short(fork.fork)} ${shellWord(branches[0].name)}, then push it with --force-with-lease.`
      )
    } else if (fork.onTarget === null) {
      warnings.push(`It could not be checked whether ${branches[0].name} carries commits that ${targetLine.branch} lacks.`)
    }
  }
  return {
    ok: true,
    plan: {
      ticket,
      case: 'milestone',
      target: { ...target, line: targetLine?.branch ?? null, lineKind: targetLine?.kind ?? null },
      source: null,
      work: 'no pull request, open or merged',
      pullRequest: null,
      replacement: null,
      picks: [],
      branch: null,
      reopen: false,
      checks: [`${id} has no work on a line: only the milestone changes`],
      steps: [milestoneStep(), commentStep(`comment on ${id}: moved from ${from} to ${milestone.title}`)],
      warnings
    }
  }
}

/** The milestone has no line the work could go to: the work would land on the working branch and ship with the active milestone, before its own. */
function noLine(input: LineMoveInput, milestone: string, id: string): ReturnType<typeof refuse> {
  const version = parseVersionTitle(milestone)
  const line = input.report.lines.find((candidate) => candidate.milestone?.title === milestone && candidate.kind !== 'stream')
  if (line !== undefined && !line.where.includes('origin')) {
    return refuse(
      'target-no-line',
      `The line of ${milestone}, ${line.branch}, is only in this clone: a pull request needs it on origin, and the work of ${id} has none to go to.`,
      `Push it first: git push -u origin ${shellWord(line.branch)}, then run the command again.`
    )
  }
  return refuse(
    'target-no-line',
    `${milestone} is neither the active milestone nor a milestone with a line, so the work of ${id} has no line to go to: on the working branch it would ship with the active milestone, before its own.`,
    `Cut the line first: sf workflow line create --milestone ${version?.text ?? milestone}, then run the command again.`
  )
}
