import type { LineLandMode } from '../types'
import { captureFromBranch, type BranchRef } from './branches'
import { milestoneOf, releaseTrain } from './create'
import type { MilestoneRead } from './milestones'
import { compareReleases, type Line, type LinesReport } from './resolve'
import { STREAM_NAME_PATTERN, streamBranch, type LineSettings } from './settings'
import { parseVersionTitle } from './version'
import { showTicket } from '../workflow/ticket-key'

/**
 * Landing a line (#1440, FR-LINES-009): the decisions of `sf workflow line land`, taken from what was read and nothing else.
 *
 * A milestone line lands on the working branch once the milestone before it has shipped: a final update of the line on the working branch (a rebase, or a
 * merge when `workflow.lines.sync` is `merge`), then the landing, which the configured `workflow.lines.land` names (a merge commit, or a rebase). The working
 * branch is protected by a ruleset that wants a pull request, so **the command never merges**: it prepares the line, opens a draft landing pull request and
 * stops. The developer merges it with the method the plan names, and the same command run again checks the merge, retargets the pull requests that still go
 * into the line and deletes the line. A stream is brought back the same way, outside the release order.
 *
 * This file reads no git and asks no forge, so that every refusal has a spec: `planLineLand` takes the lines as `readLines` resolved them, the open milestones
 * and the refs git has, and answers with the target and what stands in its way; `judgeLanding` takes the facts git and the forge gave and says where the
 * landing stands. What does the git work is `rewrite.ts`, what asks the forge `forge-pulls.ts`, and the command that runs them in order `land-run.ts`.
 *
 * A refusal has an exit code, as the other line commands have (`.claude/docs/exit-codes.md`): `2` when a rule says no and nothing was changed, `1` when the
 * command could not tell, or the clone cannot do it, so that a caller tells "no" from "I do not know".
 */

/** Every reason a landing does not go ahead, with the exit code it carries. */
export const LINE_LAND_REFUSALS = {
  'git-too-old': 1,
  'shallow-clone': 1,
  'milestones-unreadable': 1,
  'ancestry-unknown': 1,
  'forge-unread': 1,
  'default-branch-unknown': 1,
  'release-sync-unknown': 1,
  'milestones-unsupported': 2,
  'milestone-missing': 2,
  'milestone-duplicate': 2,
  'milestone-of-stream': 2,
  'error-issue': 2,
  'release-line': 2,
  'working-branch': 2,
  'not-a-line': 2,
  'line-not-on-origin': 2,
  'earlier-milestone-open': 2,
  'release-line-open': 2,
  'release-not-synced': 2,
  'stream-milestone-open': 2,
  'protection-refuses': 2,
  'deletion-refused': 2,
  'moved-after-merge': 2
} as const satisfies Record<string, 1 | 2>
export type LineLandRefusalCode = keyof typeof LINE_LAND_REFUSALS

export interface LineLandRefusal {
  code: LineLandRefusalCode
  exit: 1 | 2
  /** What was found. */
  message: string
  /** What to do about it. */
  remediation: string
}

/** A refusal with the exit code of its code. */
export const lineLandRefusal = (code: LineLandRefusalCode, message: string, remediation: string): LineLandRefusal => ({ code, exit: LINE_LAND_REFUSALS[code], message, remediation })

const refuse = (code: LineLandRefusalCode, message: string, remediation: string): { ok: false; refusal: LineLandRefusal } => ({ ok: false, refusal: lineLandRefusal(code, message, remediation) })

const shellWord = (text: string): string => (/^[A-Za-z0-9._/+:@%=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)

/** What a person typed after `sf workflow line land`: a version, a stream, or the name of a branch (`milestone/1.7.0`, `stream/skylode`, `rc-1.6.0`). */
export type LineLandRequest = { kind: 'milestone'; version: string } | { kind: 'stream'; name: string } | { kind: 'branch'; branch: string }

/** The line a request stands for. */
export interface LandTarget {
  kind: 'milestone' | 'stream'
  /** The branch of the line. */
  branch: string
  /** A milestone line: the version of its milestone, without a leading `v`. */
  version: string | null
  /** The open milestone the version stands for, as the forge titles it; `null` for a stream, and for a line whose branch is gone. */
  milestoneTitle: string | null
  /** A stream: its name and the label its tickets carry. */
  stream: { name: string; label: string } | null
}

export interface LineLandPlan {
  target: LandTarget
  /** The branch of the line is on origin: what a landing starts from. When it is not, the command looks for a landing that already happened. */
  onOrigin: boolean
  /** The branch is in this clone only: the command says to publish it when nothing was landed. */
  localOnly: boolean
  warnings: string[]
}

export type LineLandPlanResult = { ok: true; plan: LineLandPlan } | { ok: false; refusal: LineLandRefusal }

/** What the planner reads. Every field is what `readLines` and `readBranches` returned, so the planner never asks again. */
export interface LineLandInput {
  report: LinesReport
  /** The open milestones, as the ticket tool answered them. */
  milestones: MilestoneRead
  /** Every branch git knows, in this clone and on origin. */
  refs: BranchRef[]
  settings: LineSettings
  releasePattern: string
  workingBranch: string
}

const fill = (pattern: string, placeholder: '{version}' | '{name}', value: string): string => pattern.replace(placeholder, () => value)

/** What the report says about a branch that matches a pattern and is no line, for the refusal. */
const strayMessage = (report: LinesReport, branch: string): string => report.issues.find((entry) => entry.branches.includes(branch))?.message ?? `The branch "${branch}" is no line of this project.`

/** The version a milestone line is named after by the pattern of the project, or `null`. */
function versionOfMilestoneBranch(branch: string, settings: LineSettings): string | null {
  const capture = captureFromBranch(settings.branchNaming.milestone, '{version}', branch)
  return capture === null ? null : (parseVersionTitle(capture)?.text ?? null)
}

/** The name of the stream a branch is the line of, by the pattern of the project, or `null`. */
function nameOfStreamBranch(branch: string, settings: LineSettings): string | null {
  const capture = captureFromBranch(settings.branchNaming.stream, '{name}', branch)
  return capture !== null && STREAM_NAME_PATTERN.test(capture) ? capture : null
}

/** What a request stands for, or the refusal that says why it stands for no line to land. */
function targetOf(
  request: LineLandRequest,
  input: Pick<LineLandInput, 'report' | 'settings' | 'workingBranch' | 'releasePattern'>
): { ok: true; kind: 'milestone' | 'stream'; version: string | null; name: string | null; branch: string } | { ok: false; refusal: LineLandRefusal } {
  const { settings, report, workingBranch, releasePattern } = input
  if (request.kind === 'milestone') {
    const version = parseVersionTitle(request.version)
    if (version === null)
      return refuse('not-a-line', `${JSON.stringify(request.version)} is not a version.`, 'Name the version of the milestone line, such as 1.7.0 or v1.7.0, or the branch of the line.')
    return { ok: true, kind: 'milestone', version: version.text, name: null, branch: fill(settings.branchNaming.milestone, '{version}', version.text) }
  }
  if (request.kind === 'stream') {
    if (!STREAM_NAME_PATTERN.test(request.name))
      return refuse('not-a-line', `${JSON.stringify(request.name)} is not a stream name.`, 'Use the name of a stream of workflow.lines.streams, such as skylode.')
    return { ok: true, kind: 'stream', version: null, name: request.name, branch: streamBranch(settings.branchNaming.stream, request.name) }
  }

  const { branch } = request
  const releaseLine = (): ReturnType<typeof refuse> =>
    refuse(
      'release-line',
      `"${branch}" is a release line: a release ships through its release pull request into the release branch, never through a landing.`,
      'Ship it the way a release ships (sf workflow line gate release, then its pull request), and bring the work it holds back with the sync-back pull request.'
    )
  if (branch === workingBranch) {
    return refuse('working-branch', `"${branch}" is the working branch: it is where a line lands, never a line to land.`, 'Name a milestone line (milestone/<version>) or a stream (stream/<name>).')
  }
  const known = report.lines.find((line) => line.branch === branch)
  if (known?.kind === 'release') return releaseLine()
  if (known?.kind === 'milestone' && known.milestone !== null) return { ok: true, kind: 'milestone', version: known.milestone.version, name: null, branch }
  if (known?.kind === 'stream' && known.stream !== null) return { ok: true, kind: 'stream', version: null, name: known.stream.name, branch }
  if (captureFromBranch(releasePattern, '{version}', branch) !== null) return releaseLine()
  const version = versionOfMilestoneBranch(branch, settings)
  if (version !== null) return { ok: true, kind: 'milestone', version, name: null, branch }
  const name = nameOfStreamBranch(branch, settings)
  if (name !== null) return { ok: true, kind: 'stream', version: null, name, branch }
  return refuse(
    'not-a-line',
    `"${branch}" is no line of this project: it matches no milestone, stream or release pattern.`,
    'Name a milestone line (milestone/<version>), a stream (stream/<name>) or a version, such as 1.7.0.'
  )
}

const onOriginOf = (refs: BranchRef[], name: string): boolean => refs.some((ref) => ref.name === name && ref.where.includes('origin'))

/**
 * Which line a request stands for, from what was read: a milestone line or a stream (a release line, the working branch and a branch that is no line are
 * refused), and whether the line is on origin. A line that is not on origin has nothing to land: it may have landed already, which only the forge says, so the
 * plan answers `onOrigin: false` and the command goes and looks.
 *
 * Nothing here says whether the landing may go ahead: the rules of the release order (`checkLandingOrder`) apply to a landing that is still to be prepared,
 * which the command knows once it has read git and the forge.
 */
export function planLandTarget(request: LineLandRequest, input: Pick<LineLandInput, 'report' | 'refs' | 'settings' | 'releasePattern' | 'workingBranch'>): LineLandPlanResult {
  const { refs, settings } = input
  const found = targetOf(request, input)
  if (!found.ok) return found
  const { branch } = found

  const onOrigin = onOriginOf(refs, branch)
  const localOnly = !onOrigin && refs.some((ref) => ref.name === branch)
  const stream = found.kind === 'stream' ? (settings.streams.find((entry) => entry.name === found.name) ?? null) : null
  const target: LandTarget = {
    kind: found.kind,
    branch,
    version: found.version,
    milestoneTitle: null,
    stream: found.kind === 'stream' && found.name !== null ? { name: found.name, label: stream?.label ?? '' } : null
  }
  return { ok: true, plan: { target, onOrigin, localOnly, warnings: [] } }
}

/**
 * The rules that stand in the way of landing a line that is on origin, from what was read, for a landing that is still to be prepared. Once the line is on the
 * working branch (the developer merged the landing pull request) none of them applies: the release order is what the merge was waiting for, and a release
 * line cut since, or a milestone closed since, is no reason to leave the line, which the lease on its tip protects, undeleted.
 *
 * 1. A line on origin is a line of the report, and the report holds no error.
 * 2. A milestone line: exactly one open milestone stands for the version (what a creation refuses refuses here too), **no open milestone comes before it in the
 *    release order** (AC-3: landing before the milestone before it is released is refused) and no release line is open (one ships first). A release branch
 *    that shipped (its milestone is closed) and was never deleted is a warning.
 * 3. A stream: it is outside the release order, so only one rule applies: no open milestone the stream owns (a stream that has work in flight is not done).
 */
export function checkLandingOrder(plan: LineLandPlan, input: LineLandInput): LineLandPlanResult {
  const { report, milestones, settings, releasePattern } = input
  const { target, onOrigin, localOnly } = plan
  const { branch } = target
  if (!onOrigin) return { ok: true, plan }

  const error = report.issues.find((issue) => issue.severity === 'error')
  if (error !== undefined) return refuse('error-issue', `The lines cannot be placed in the release order: ${error.message}`, error.remediation)
  const line: Line | undefined = report.lines.find((entry) => entry.branch === branch && entry.kind === target.kind)
  if (line === undefined) return refuse('not-a-line', strayMessage(report, branch), 'Fix what the message says (sf workflow line list names the remedy), then run the command again.')

  const warnings: string[] = [...plan.warnings]

  if (target.kind === 'stream') {
    const name = target.stream?.name ?? ''
    const owned = line.stream?.milestones ?? []
    if (owned.length > 0) {
      if (!milestones.ok) {
        return refuse(
          'milestones-unreadable',
          `The milestones could not be read (${milestones.detail}), so it cannot be told whether the stream "${name}" still has work in flight.`,
          milestones.remediation ?? 'Fix the call to the ticket tool (the detail above), then run the command again.'
        )
      }
      const open = milestones.milestones.filter((milestone) => milestone.state === 'open' && owned.includes(milestone.title))
      if (open.length > 0) {
        return refuse(
          'stream-milestone-open',
          `The stream "${name}" owns ${open.length === 1 ? 'an open milestone' : 'open milestones'}, ${open.map((milestone) => `"${milestone.title}"`).join(', ')}: it still has work in flight.`,
          'Finish and close the milestone of the stream on the forge, then land the stream.'
        )
      }
    }
    return { ok: true, plan: { target: { ...target, stream: { name, label: line.stream?.label ?? '' } }, onOrigin, localOnly, warnings } }
  }

  const version = target.version!
  const owner = milestoneOf(milestones, version, settings)
  // the codes of a creation that a landing shares (the milestone is not open, is two, belongs to a stream, cannot be read) carry the same exit codes
  if (!owner.ok) return refuse(owner.refusal.code as LineLandRefusalCode, owner.refusal.message, owner.refusal.remediation)
  const { milestone } = owner
  const train = releaseTrain(milestones.ok ? milestones.milestones : [], settings)
  const mine = train.find((release) => release.milestone.title === milestone.title)
  if (mine === undefined) {
    return refuse(
      'milestone-missing',
      `The milestone "${milestone.title}" is not one of the release train, so "${branch}" has no place in the release order.`,
      'Keep one open milestone per version, outside the streams (sf workflow line list shows the order).'
    )
  }
  const earlier = train.filter((release) => compareReleases(release, mine) < 0)
  if (earlier.length > 0) {
    const [first] = earlier
    const release = report.lines.find((entry) => entry.kind === 'release' && entry.milestone?.version === first.version.text)
    return refuse(
      'earlier-milestone-open',
      `${first.version.text} is not released: its milestone "${first.milestone.title}" is open${release === undefined ? '' : ` and its release line "${release.branch}" is not shipped`}. ${branch} comes after it in the release order.`,
      `Land ${branch} once ${first.version.text} has shipped and its milestone is closed.${earlier.length > 1 ? ` ${earlier.length - 1} other milestone${earlier.length === 2 ? '' : 's'} come${earlier.length === 2 ? 's' : ''} before it too (sf workflow line list shows the order).` : ''}`
    )
  }
  const openRelease = report.lines.find((entry) => entry.kind === 'release')
  if (openRelease !== undefined) {
    return refuse(
      'release-line-open',
      `The release line "${openRelease.branch}" is open: a release ships before a milestone line lands.`,
      `Ship ${openRelease.branch} and close its milestone, then land ${branch}.`
    )
  }
  for (const issue of report.issues) {
    if (issue.code !== 'stray-branch' || issue.reason !== 'milestone-closed') continue
    for (const name of issue.branches) {
      if (captureFromBranch(releasePattern, '{version}', name) !== null)
        warnings.push(`${name} shipped (its milestone is closed) and its branch was not deleted: delete it once its sync-back is merged.`)
    }
  }
  return { ok: true, plan: { target: { ...target, milestoneTitle: milestone.title }, onOrigin, localOnly, warnings } }
}

/**
 * Which line a request stands for, and the rules that stand in the way of landing it, from what was read: the target (`planLandTarget`), then, for a line that
 * is on origin, the rules of the release order (`checkLandingOrder`). The command applies the second only to a landing that is still to be prepared; this is
 * the two together, for what asks "may this line be landed now?" of a line that has not landed.
 */
export function planLineLand(request: LineLandRequest, input: LineLandInput): LineLandPlanResult {
  const planned = planLandTarget(request, input)
  return planned.ok ? checkLandingOrder(planned.plan, input) : planned
}

// ---- where the landing stands ----------------------------------------------------------------------------------------------

/** How a line reached the working branch, as the history of the working branch shows it. */
export const LANDING_METHODS = ['merge-commit', 'fast-forward', 'rebase', 'squash', 'already-on-working'] as const
export type LandingMethod = (typeof LANDING_METHODS)[number]

/** A landing pull request of the forge, as `gh pr list` shows it. */
export interface LandingPull {
  number: number
  title: string
  draft: boolean
  /** The commit the head was at (when the pull request was merged: the commit that was merged). */
  headSha: string
  /** The commit the merge made on the base (a merge commit, a squash commit, the last replayed commit); `null` for a pull request that is not merged. */
  mergeSha: string | null
  url: string
}

/** What git and the forge say, once read. Every `null` is "could not tell". */
export interface LandingFacts {
  /** The commit origin has for the line; `null` when the line is gone from origin. */
  lineTip: string | null
  /** The commit origin has for the working branch. */
  workTip: string
  /** The line holds the working branch: the working branch is an ancestor of the line. */
  contained: boolean | null
  /** The line is on the working branch: its tip is an ancestor of the working branch. */
  tipOnWorking: boolean | null
  /** Commits of the line (merges left out) whose patch the working branch lacks, by content. */
  missing: number | null
  /** A merge commit on the first-parent chain of the working branch that has the tip as its second parent. */
  mergeCommit: string | null
  /** The open landing pull request (line into working branch), if any. */
  open: LandingPull | null
  /**
   * The newest merged landing pull request, with what git says about it: its head is on the line (`headInLine`: the line was not rewritten since, or only grew),
   * its merge commit is on the working branch (`onWorking`) and how many parents that commit has (`mergeParents`: 2 a merge commit, 1 a squash or a rebase).
   */
  merged: { pull: LandingPull; headInLine: boolean | null; onWorking: boolean | null; mergeParents: number | null } | null
}

/**
 * The newest merged pull request that landed **this** line, out of the merged pull requests (newest first) that went from a branch of its name into the working
 * branch, or `null`. A name outlives a line: a stream landed with a merge commit, deleted, and cut again from the working branch under the same name has the old
 * pull request in its history, and that pull request says nothing about the new line (it would be read as "the line grew after its merge", for ever, or as "the
 * line is gone and landed", which drops the new declaration of the stream).
 *
 * `tip` is the tip of the line as it stands (on origin, else in this clone when the line was never published, else `null`). A pull request whose merge commit is
 * **inside the line** (an ancestor of its tip, the tip itself aside) belongs to an earlier line of that name: the new line was cut from, or updated on, a working
 * branch that held that merge already. When the merge commit is the tip itself, the pull request is this line's only if it had exactly this head (a fast-forward
 * made the tip the working branch's); any other merge commit that is the tip of a line is a line cut from the working branch with nothing on it yet. When git
 * cannot tell (`null`), the pull request is kept: the other answers are the ones that refuse.
 */
export function mergedPullOfLine<T extends { mergeSha: string | null; headSha: string }>(
  merged: readonly T[],
  tip: string | null,
  isAncestor: (older: string, newer: string) => boolean | null
): T | null {
  for (const pull of merged) {
    if (pull.mergeSha === null) continue
    if (tip === null) return pull
    if (pull.mergeSha === tip) {
      if (pull.headSha === tip) return pull
      continue
    }
    if (isAncestor(pull.mergeSha, tip) !== true) return pull
  }
  return null
}

export type Landing =
  /** Git could not tell: nothing is changed, exit 1. */
  | { phase: 'unknown'; reason: string }
  /** The line is on origin and not on the working branch yet: bring it current, open the landing pull request, wait for the merge. */
  | { phase: 'prepare'; update: boolean; open: LandingPull | null }
  /** The line is on the working branch: retarget the pull requests into it, then delete it. */
  | { phase: 'landed'; method: LandingMethod; mergedBy: LandingPull | null; warnings: string[] }
  /** The line is gone from origin and a merged landing pull request put it on the working branch. */
  | { phase: 'gone-landed'; mergedBy: LandingPull }
  /** The line is gone from origin and nothing says it landed. */
  | { phase: 'gone' }
  /** The landing pull request was merged, and the line grew after it: deleting it would lose those commits. */
  | { phase: 'moved-after-merge'; mergedBy: LandingPull }

/**
 * Where the landing stands, from the facts, in the order that makes each answer safe:
 *
 * - **The line is gone from origin**: a merged landing pull request whose commit is on the working branch says it landed (`gone-landed`, the run is
 *   `already`); nothing says it landed otherwise.
 * - **The line is landed** when one of three things holds: its tip is on the working branch (a merge commit, a fast-forward, a line with nothing ahead);
 *   a pull request of the line was merged, its commit is on the working branch, and every patch of the line is there (a rebase-merge: new commit ids, the same
 *   patches, whatever was pushed to the line since that adds none); or the pull request that was merged had exactly this tip as its head and its commit is on
 *   the working branch (a squash, which no patch comparison sees). The line is deleted only then. **Patches that are on the working branch with no merged pull
 *   request to say how they got there are no landing** (they may have been cherry-picked by hand, or be the same change made twice): the line is prepared as
 *   it is (a rebase onto the working branch would leave nothing of it), and a landing pull request is opened, which the developer merges or closes.
 * - **The line grew after its landing pull request was merged** (its head is on the line, the line is not landed): refused, never deleted.
 * - Otherwise the line is **prepared**: brought onto the working branch if it does not hold it, and a landing pull request is opened if none is.
 */
export function judgeLanding(facts: LandingFacts, mode: LineLandMode): Landing {
  const { lineTip, merged } = facts
  if (lineTip === null) return merged !== null && merged.onWorking === true ? { phase: 'gone-landed', mergedBy: merged.pull } : { phase: 'gone' }

  if (facts.tipOnWorking === null) return { phase: 'unknown', reason: 'git could not tell whether the line is on the working branch.' }
  const byPullRequest = merged !== null && merged.pull.headSha === lineTip && merged.onWorking === true
  if (facts.tipOnWorking === false && facts.missing === null && !byPullRequest) return { phase: 'unknown', reason: 'git could not tell which commits of the line the working branch lacks.' }
  const byContent = facts.missing === 0 && merged !== null && merged.onWorking === true
  const landed = facts.tipOnWorking === true || byPullRequest || byContent

  if (!landed) {
    if (merged !== null && merged.headInLine === true && merged.onWorking === true) return { phase: 'moved-after-merge', mergedBy: merged.pull }
    if (facts.contained === null) return { phase: 'unknown', reason: 'git could not tell whether the line holds the working branch.' }
    // a line whose patches are all on the working branch is not rebased onto it: it would be nothing, and no pull request could be opened for it
    return { phase: 'prepare', update: facts.contained === false && facts.missing !== 0, open: facts.open }
  }

  // how it landed, from what the history of the working branch shows: a merge commit that has the tip as its second parent, a merge commit the forge made
  // (two parents), one commit that is not a merge (a squash when the patches of the line are not there one by one, a rebase when they are), the tip itself
  // on the working branch (a fast-forward when a pull request or the working tip says so), or a line that was on the working branch already (nothing ahead)
  let method: LandingMethod
  if (facts.mergeCommit !== null || (byPullRequest && merged.mergeParents === 2)) method = 'merge-commit'
  else if (byPullRequest && merged.mergeParents === 1) method = merged.pull.mergeSha === lineTip ? 'fast-forward' : facts.missing === 0 ? 'rebase' : 'squash'
  else if (facts.tipOnWorking === true) method = merged !== null ? 'fast-forward' : 'already-on-working'
  else method = 'rebase'

  const warnings: string[] = []
  if (mode === 'merge' && (method === 'rebase' || method === 'squash' || method === 'fast-forward')) {
    warnings.push(
      `The line landed by ${method === 'squash' ? 'a squash' : method === 'rebase' ? 'a rebase' : 'a fast-forward'}, and workflow.lines.land is merge: the working branch has no single merge commit that stands for the milestone, so it cannot be undone at once with git revert -m 1.`
    )
  } else if (mode === 'rebase' && method === 'merge-commit') {
    warnings.push('The line landed with a merge commit, and workflow.lines.land is rebase: the history of the working branch is not linear for this milestone.')
  } else if (mode === 'rebase' && method === 'squash') {
    warnings.push('The line landed by a squash, and workflow.lines.land is rebase: its commits are one commit on the working branch.')
  }
  return { phase: 'landed', method, mergedBy: merged?.pull ?? null, warnings }
}

// ---- the landing pull request -----------------------------------------------------------------------------------------------

export interface LandingText {
  title: string
  body: string
}

/** The method of merging the plan names, as the flag of `gh pr merge`: the GitHub button keeps the last method used, so it is named. */
export const mergeFlagOf = (mode: LineLandMode): '--merge' | '--rebase' => (mode === 'merge' ? '--merge' : '--rebase')

/**
 * The title and the body of the landing pull request. It is a draft that delivers no ticket and **holds no closing keyword** (the review listener refuses a
 * landing that has one, and GitHub would close an issue on its way into the default branch): it says what it is, which method merges it, and what runs next.
 */
export function landingText(input: { line: string; working: string; what: string; mode: LineLandMode; ticket?: string }): LandingText {
  const { line, working, what, mode } = input
  const method =
    mode === 'merge'
      ? 'a merge commit (`gh pr merge --merge`): one commit on the working branch stands for the milestone, and `git revert -m 1` undoes it at once'
      : 'a rebase (`gh pr merge --rebase`): the working branch takes the commits of the line, linear history'
  return {
    title: `chore${input.ticket === undefined ? '' : `(${showTicket(input.ticket)})`}: land ${line} on ${working}`,
    body: [
      `Lands ${what} \`${line}\` on \`${working}\`.`,
      '',
      '- Opened by `sf workflow line land`, which never merges: it is a draft, and a landing delivers no ticket.',
      '- Run the local pipeline on the head of the line, then take the pull request out of draft.',
      `- Merge it with ${method}. The method is named here because the GitHub button keeps the last one used.`,
      '- Then run `sf workflow line land` again: it checks the merge, retargets the pull requests that still go into the line, and deletes the line.',
      ''
    ].join('\n')
  }
}

/** The command that lands what was asked, as typed again after the merge. */
export function landCommand(target: LandTarget): string {
  if (target.kind === 'stream' && target.stream !== null) return `sf workflow line land --stream ${shellWord(target.stream.name)}`
  return `sf workflow line land ${shellWord(target.version ?? target.branch)}`
}
