import { captureFromBranch, type BranchRef } from './branches'
import { milestonesOfVersion, type MilestoneGateResult } from './gate'
import type { Milestone, MilestoneRead, MilestoneSource, MilestoneState } from './milestones'
import { plainText } from './render'
import { compareReleases, type LinesReport, type Release } from './resolve'
import { STREAM_NAME_PATTERN, streamBranch, type LineSettings } from './settings'
import { parseVersionTitle } from './version'

/**
 * Creating a line (#1437, FR-LINES-006): the decisions of `sf workflow line create`, taken from what was read and nothing else.
 *
 * Three things are created, and each is one line of the project (`src/lines/resolve.ts`):
 *
 * - a **milestone line**, `milestone/{version}`, cut from the line before it in the release order;
 * - a **stream line**, `stream/{name}`, cut from the working branch, with the label tickets of the stream carry and the entry
 *   of `workflow.lines.streams`;
 * - the **release line**, `rc-{version}`, cut from the working branch once the milestone gate (#1436) passes: a freeze.
 *
 * This file reads no git and asks no forge, so that every refusal and every base has a spec: `planLineCreate` takes the lines as
 * `readLines` resolved them, the open milestones, the refs git has and the settings, and answers with the plan or the refusal.
 * What cuts the branch is `cut.ts`, what protects it `protection.ts`, what declares the stream `stream-declare.ts`, and the
 * command that runs them in order, `src/commands/workflow-line.ts`.
 *
 * A refusal has an exit code, as the gate has (`.claude/docs/exit-codes.md`): `2` when a rule says no and nothing was changed (a
 * line that would be out of order, a version that already has its line), `1` when the command was misused or could not tell
 * (the milestones were not read, the gate could not answer), so that a caller can tell "no" from "I do not know".
 */

export const LINE_CREATE_KINDS = ['milestone', 'stream', 'freeze'] as const
export type LineCreateKind = (typeof LINE_CREATE_KINDS)[number]

/** The kind of line the new branch is: its protection follows it (`protection.ts`). */
export type CreatedLineKind = 'release' | 'milestone' | 'stream'

export type LineCreateRequest = { kind: 'milestone'; version: string } | { kind: 'stream'; name: string; label?: string } | { kind: 'freeze'; version?: string; releaseTicket?: string }

/** Every reason a line is not created, with the exit code it carries. */
export const LINE_CREATE_REFUSALS = {
  'invalid-version': 1,
  'invalid-stream-name': 1,
  'invalid-label': 1,
  'no-version-to-freeze': 1,
  'milestones-unreadable': 1,
  'gate-unknown': 1,
  'milestones-unsupported': 2,
  'milestone-missing': 2,
  'milestone-duplicate': 2,
  'milestone-of-stream': 2,
  'version-has-release-line': 2,
  'version-has-milestone-line': 2,
  'version-has-branch': 2,
  'branch-stray': 2,
  'branch-local-only': 2,
  'not-after-active': 2,
  'base-not-on-origin': 2,
  'pattern-overlap': 2,
  'release-line-open': 2,
  'stream-label-mismatch': 2,
  'gate-refused': 2
} as const satisfies Record<string, 1 | 2>
export type LineCreateRefusalCode = keyof typeof LINE_CREATE_REFUSALS

export interface LineCreateRefusal {
  code: LineCreateRefusalCode
  exit: 1 | 2
  /** What was found. */
  message: string
  /** What to do about it. */
  remediation: string
}

export interface LineCreatePlan {
  kind: LineCreateKind
  lineKind: CreatedLineKind
  /** The branch to create. */
  branch: string
  /** The branch it is cut from, as `origin` has it; `null` when the branch already exists and nothing is cut. */
  base: string | null
  /** Why that base, in a sentence for the plan block. */
  baseReason: string
  /** The branch is already on origin: the cut is `already`, and what protects it is still checked. */
  branchExists: boolean
  /** The version of a milestone line or of a freeze, without a leading `v`. */
  version: string | null
  /** The open milestone the version stands for, as the forge titles it. */
  milestoneTitle: string | null
  /** A stream: its name, the label its tickets carry, and whether the manifest already declares exactly that. */
  stream: { name: string; label: string; labelFromOption: boolean; declared: boolean } | null
  /** A freeze asks the milestone gate, unless its release line is already open (a rerun that finishes what a failed run left). */
  gate: 'required' | 'not-needed'
}

export type LineCreatePlanResult = { ok: true; plan: LineCreatePlan } | { ok: false; refusal: LineCreateRefusal }

/** What the planner reads. Every field is what `readLines` and `readBranches` returned, so the planner never asks again. */
export interface LineCreateInput {
  report: LinesReport
  /** The open milestones, as the ticket tool answered them. */
  milestones: MilestoneRead
  /** Every branch git knows, in this clone and on origin. */
  refs: BranchRef[]
  settings: LineSettings
  releasePattern: string
  workingBranch: string
}

const refuse = (code: LineCreateRefusalCode, message: string, remediation: string): { ok: false; refusal: LineCreateRefusal } => ({
  ok: false,
  refusal: { code, exit: LINE_CREATE_REFUSALS[code], message, remediation }
})

const shellWord = (text: string): string => (/^[A-Za-z0-9._/+:@%=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)

// ---- the names -------------------------------------------------------------------------------------------------------------

/** A label of the ticket tool: GitHub caps it at 50 characters, and a comma or a line break would split it where tickets are labelled. */
export const STREAM_LABEL_MAX_LENGTH = 50

/** What is wrong with a stream label, or `null`. */
export function streamLabelError(label: string): string | null {
  if (label.trim() === '') return 'a label is not empty'
  if (label !== label.trim()) return 'a label has no space at either end'
  if (Array.from(label).length > STREAM_LABEL_MAX_LENGTH) return `a label holds at most ${STREAM_LABEL_MAX_LENGTH} characters`
  // what a terminal would act on (plainText), plus the comma that splits a list of labels and the two Unicode line separators
  const separators = [0x2028, 0x2029].map((code) => String.fromCodePoint(code))
  if (label.includes(',') || plainText(label) !== label || separators.some((separator) => label.includes(separator))) return 'a label holds no comma and no control character'
  return null
}

/** The label the tickets of a stream carry unless `--label` says otherwise: what `base-branch` matches against `stream.label`. */
export const defaultStreamLabel = (name: string): string => `stream:${name}`

const fill = (pattern: string, placeholder: '{version}' | '{name}', value: string): string => pattern.replace(placeholder, () => value)

/** The kinds of line a branch name matches by pattern. A name that matches two is none of them (`pattern-overlap`). */
function matchingKinds(branch: string, settings: LineSettings, releasePattern: string): CreatedLineKind[] {
  const kinds: CreatedLineKind[] = []
  if (captureFromBranch(releasePattern, '{version}', branch) !== null) kinds.push('release')
  if (captureFromBranch(settings.branchNaming.milestone, '{version}', branch) !== null) kinds.push('milestone')
  if (captureFromBranch(settings.branchNaming.stream, '{name}', branch) !== null) kinds.push('stream')
  return kinds
}

/** The refusal of a name that is not exactly the kind of line it is cut as, or `null`. */
function overlap(branch: string, own: CreatedLineKind, settings: LineSettings, releasePattern: string): ReturnType<typeof refuse> | null {
  const kinds = matchingKinds(branch, settings, releasePattern)
  if (kinds.length === 1 && kinds[0] === own) return null
  return refuse(
    'pattern-overlap',
    `The branch "${branch}" would match ${kinds.length === 0 ? 'no branch pattern' : `the ${kinds.join(' and ')} patterns`} of the project, so it would be ${kinds.length === 0 ? 'no line' : 'none of them'}.`,
    'Give the patterns of workflow.branchNaming (release, milestone, stream) names that no branch can match twice, in .saasfoundry.json.'
  )
}

const onOrigin = (refs: BranchRef[], name: string): boolean => refs.some((ref) => ref.name === name && ref.where.includes('origin'))

/** The refusal of a base that origin does not have: a cut is made from what is published, never from a local branch. */
function baseMissing(base: string, refs: BranchRef[]): ReturnType<typeof refuse> | null {
  if (onOrigin(refs, base)) return null
  const here = refs.some((ref) => ref.name === base)
  return refuse(
    'base-not-on-origin',
    here ? `The base "${base}" exists in this clone only, and a line is cut from what origin has.` : `The base "${base}" exists nowhere yet.`,
    here ? `Publish it first: git push -u origin ${shellWord(base)}` : `Create "${base}" on origin first, or fix workflow.workingBranch in .saasfoundry.json.`
  )
}

/** The open milestone of a version, or the refusal that says why none stands for it (`line land`, #1440, refuses exactly what a creation refuses). */
export function milestoneOf(milestones: MilestoneRead, version: string, settings: LineSettings): { ok: true; milestone: Milestone } | ReturnType<typeof refuse> {
  if (!milestones.ok) {
    if (milestones.reason === 'unsupported' && milestones.remediation === undefined) {
      return refuse(
        'milestones-unsupported',
        `The ticket tool of this project has no milestones (${milestones.detail}), so a milestone line has nothing to stand for.`,
        'Cut the branch by hand, or use a ticket tool that has milestones. A release line (--freeze) does not need one.'
      )
    }
    return refuse(
      'milestones-unreadable',
      `The milestones could not be read (${milestones.detail}), so the line cannot be placed in the release order.`,
      milestones.remediation ?? (milestones.reason === 'offline' ? 'Run the command with the network.' : 'Fix the call to the ticket tool (the detail above), then run the command again.')
    )
  }
  const open = milestonesOfVersion(milestones.milestones, version)
  if (open.length === 0) {
    return refuse(
      'milestone-missing',
      `No open milestone is titled for version ${version}, and a milestone line stands for one.`,
      `Create the milestone first, with its due date (the release order is read from it): workflow-cli.sh milestone create v${version} --due <YYYY-MM-DD>, then run the command again.`
    )
  }
  if (open.length > 1) {
    return refuse(
      'milestone-duplicate',
      `Version ${version} has ${open.length} open milestones, ${open.map((milestone) => `"${milestone.title}"`).join(', ')}: it cannot be told which one the line stands for.`,
      'Keep one open milestone per version: move the tickets of the duplicate to the other one and close or delete it on the forge, then run the command again.'
    )
  }
  const [milestone] = open
  const owner = settings.streams.find((stream) => stream.milestones?.includes(milestone.title))
  if (owner !== undefined) {
    return refuse(
      'milestone-of-stream',
      `The milestone "${milestone.title}" belongs to the stream "${owner.name}", which is outside the release order, so it has no milestone line.`,
      `Work on it in the branch of the stream, or take the milestone out of workflow.lines.streams in .saasfoundry.json if it is a release.`
    )
  }
  return { ok: true, milestone }
}

/**
 * The release train: the open milestones that name a version, a stream does not own and no other open milestone shares, in the
 * order `resolveLines` ships them in (due date, then version). The same filter the resolver applies, so "the line before" is the
 * line the report lists before it.
 */
export function releaseTrain(milestones: Milestone[], settings: LineSettings): Release[] {
  const owned = new Set(settings.streams.flatMap((stream) => stream.milestones ?? []))
  const releases: Release[] = []
  for (const milestone of milestones) {
    if (milestone.state !== 'open' || owned.has(milestone.title)) continue
    const version = parseVersionTitle(milestone.title)
    if (version !== null) releases.push({ milestone, version })
  }
  return releases.filter((release) => releases.filter((other) => other.version.text === release.version.text).length === 1).sort(compareReleases)
}

/** The branches, other than `own`, that already name `version` as a release or a milestone line: a version has one line. */
function branchesNaming(version: string, own: string, refs: BranchRef[], settings: LineSettings, releasePattern: string): string[] {
  const names: string[] = []
  for (const ref of refs) {
    if (ref.name === own) continue
    const captures = [captureFromBranch(releasePattern, '{version}', ref.name), captureFromBranch(settings.branchNaming.milestone, '{version}', ref.name)]
    if (captures.some((capture) => capture !== null && parseVersionTitle(capture)?.text === version)) names.push(ref.name)
  }
  return names
}

/** What the report says about a branch that matches a pattern and is no line, for the refusal. */
const strayMessage = (report: LinesReport, branch: string): string =>
  report.issues.find((entry) => entry.branches.includes(branch))?.message ?? `The branch "${branch}" exists and is no line of the project.`

// ---- a milestone line ------------------------------------------------------------------------------------------------------

/**
 * `--milestone <version>`: cut `milestone/{version}` from the line before it in the release order, or from the working branch.
 *
 * 1. The version is semver, with or without a `v`.
 * 2. Exactly one open milestone stands for it, and no stream owns it: the line is placed by that milestone's due date.
 * 3. A version has one line: a release branch that holds it, or another branch that names it, refuses. The branch already on
 *    origin and a line is `already`, and the rest of the command (the protection) still runs.
 * 4. The version must come after the active milestone of the working branch. The line of the active milestone is the working
 *    branch itself, and a line cut for an earlier one would make the resolver say `line-out-of-order`.
 * 5. The base is the milestone line of the open milestone just before it in the release order. When that milestone has none (it is
 *    the active one, it has no branch, or the release line holds it), it is the working branch. The base is on origin.
 */
export function planMilestoneLine(versionArg: string, input: LineCreateInput): LineCreatePlanResult {
  const { report, settings, releasePattern, workingBranch, refs } = input
  const version = parseVersionTitle(versionArg)
  if (version === null) return refuse('invalid-version', `${JSON.stringify(versionArg)} is not a version.`, 'Name the version of the milestone, such as 1.8.0 or v1.8.0.')

  const found = milestoneOf(input.milestones, version.text, settings)
  if (!found.ok) return found
  const { milestone } = found

  const branch = fill(settings.branchNaming.milestone, '{version}', version.text)
  const wrong = overlap(branch, 'milestone', settings, releasePattern)
  if (wrong !== null) return wrong

  const release = report.lines.find((line) => line.kind === 'release' && line.milestone?.version === version.text)
  if (release !== undefined) {
    return refuse(
      'version-has-release-line',
      `Version ${version.text} already has its release line, "${release.branch}": a version has one line.`,
      'The release branch is the line until it ships. Work on it there.'
    )
  }
  const others = branchesNaming(version.text, branch, refs, settings, releasePattern)
  if (others.length > 0) {
    return refuse(
      'version-has-branch',
      `Version ${version.text} is already named by ${others.map((name) => `"${name}"`).join(', ')}: a version has one line, and a second branch would leave none of them a line.`,
      `Keep one branch for version ${version.text}: merge the other into it and delete it, or delete it.`
    )
  }

  const existing = refs.find((ref) => ref.name === branch)
  const base = {
    kind: 'milestone' as const,
    lineKind: 'milestone' as const,
    branch,
    version: version.text,
    milestoneTitle: milestone.title,
    stream: null,
    gate: 'not-needed' as const
  }
  if (existing !== undefined) {
    if (!existing.where.includes('origin')) {
      return refuse(
        'branch-local-only',
        `"${branch}" exists in this clone only: it was never published, so a branch created from origin would not be it.`,
        `Publish it (git push -u origin ${shellWord(branch)}), or delete it, then run the command again.`
      )
    }
    if (!report.lines.some((line) => line.kind === 'milestone' && line.branch === branch)) {
      return refuse('branch-stray', strayMessage(report, branch), 'Fix what the message says (sf workflow line list names the remedy), then run the command again.')
    }
    return { ok: true, plan: { ...base, base: null, baseReason: 'the line already exists on origin', branchExists: true } }
  }

  const train = releaseTrain(input.milestones.ok ? input.milestones.milestones : [], settings)
  const target = train.find((release) => release.milestone.title === milestone.title)
  const active = report.lines.find((line) => line.kind === 'working')?.milestone
  const activeRelease = active === undefined || active === null ? undefined : train.find((release) => release.milestone.title === active.title)
  if (target !== undefined && activeRelease !== undefined && compareReleases(target, activeRelease) <= 0) {
    return refuse(
      'not-after-active',
      `Version ${version.text} ${target.version.text === activeRelease.version.text ? 'is the active milestone of' : 'comes before the active milestone of'} the working branch (${activeRelease.milestone.title}), whose work belongs on "${workingBranch}".`,
      `A milestone line is for a version after the active one. Work on "${workingBranch}", or fix the due dates of the milestones on the forge if the order is wrong (sf workflow line list shows it).`
    )
  }

  const previous = target === undefined ? undefined : train[train.indexOf(target) - 1]
  const previousLine = previous === undefined ? undefined : report.lines.find((line) => line.kind === 'milestone' && line.milestone?.version === previous.version.text)
  const from = previousLine?.branch ?? workingBranch
  const gone = baseMissing(from, refs)
  if (gone !== null) return gone
  const baseReason =
    previousLine !== undefined
      ? `the line before ${version.text} in release order (${previous!.milestone.title})`
      : previous === undefined
        ? `the working branch: no open milestone comes before ${version.text}`
        : `the working branch: ${previous.milestone.title}, the milestone before ${version.text}, has no milestone line`
  return { ok: true, plan: { ...base, base: from, baseReason, branchExists: false } }
}

// ---- a stream --------------------------------------------------------------------------------------------------------------

/**
 * `--stream <name>`: cut `stream/{name}` from the working branch, with the label of its tickets and its manifest entry.
 *
 * The label is `stream:<name>` unless `--label` says otherwise, and it is what the manifest records as `label`: `base-branch`
 * matches the labels a ticket carries against it, so a display name there would leave every ticket of the stream unrouted.
 * An entry that names the stream with another label is refused: changing a declared stream is a ticket of its own.
 */
export function planStreamLine(request: { name: string; label?: string }, input: LineCreateInput): LineCreatePlanResult {
  const { report, settings, releasePattern, workingBranch, refs } = input
  if (!STREAM_NAME_PATTERN.test(request.name)) {
    return refuse('invalid-stream-name', `${JSON.stringify(request.name)} is not a stream name.`, 'Use lower-case letters and digits, joined by one ".", "_" or "-", such as skylode or skylode-2.')
  }
  const labelProblem = request.label === undefined ? null : streamLabelError(request.label)
  if (labelProblem !== null) return refuse('invalid-label', `${JSON.stringify(request.label)} is not a label: ${labelProblem}.`, 'Give --label the name of the label the tickets of the stream carry.')

  const label = request.label ?? defaultStreamLabel(request.name)
  const branch = streamBranch(settings.branchNaming.stream, request.name)
  const wrong = overlap(branch, 'stream', settings, releasePattern)
  if (wrong !== null) return wrong

  const declared = settings.streams.find((stream) => stream.name === request.name)
  if (declared !== undefined && declared.label !== label) {
    return refuse(
      'stream-label-mismatch',
      `The stream "${request.name}" is declared with the label "${declared.label}", and this run would give it "${label}".`,
      request.label === undefined
        ? `Pass --label ${shellWord(declared.label)} to keep the declared label, or change the entry in workflow.lines.streams of .saasfoundry.json through a ticket.`
        : `Pass --label ${shellWord(declared.label)} to keep the declared label, or drop --label, or change the entry in workflow.lines.streams of .saasfoundry.json through a ticket.`
    )
  }

  const stream = { name: request.name, label, labelFromOption: request.label !== undefined, declared: declared !== undefined }
  const common = { kind: 'stream' as const, lineKind: 'stream' as const, branch, version: null, milestoneTitle: null, stream, gate: 'not-needed' as const }
  const existing = refs.find((ref) => ref.name === branch)
  if (existing !== undefined) {
    if (!existing.where.includes('origin')) {
      return refuse(
        'branch-local-only',
        `"${branch}" exists in this clone only: it was never published, so a branch created from origin would not be it.`,
        `Publish it (git push -u origin ${shellWord(branch)}), or delete it, then run the command again.`
      )
    }
    // a stream branch no stream declares is the one case that is no line and that this command repairs: it declares the stream
    const isLine = report.lines.some((line) => line.kind === 'stream' && line.branch === branch)
    if (!isLine && declared !== undefined) {
      return refuse('branch-stray', strayMessage(report, branch), 'Fix what the message says (sf workflow line list names the remedy), then run the command again.')
    }
    return { ok: true, plan: { ...common, base: null, baseReason: 'the stream branch already exists on origin', branchExists: true } }
  }

  const gone = baseMissing(workingBranch, refs)
  if (gone !== null) return gone
  return { ok: true, plan: { ...common, base: workingBranch, baseReason: 'the working branch', branchExists: false } }
}

// ---- the freeze ------------------------------------------------------------------------------------------------------------

/**
 * `--freeze [<version>]`: cut `rc-{version}` from the working branch, once the milestone gate passes.
 *
 * The version is the one named, or the active milestone of the working branch. One release line is open at a time, so any other
 * release branch refuses, and a version that has its own milestone line is landed on the working branch first: the freeze takes
 * the active milestone out of the working branch only. The gate is asked by the caller, from the plan: a rerun that finds this
 * very release line open needs none, because the freeze already happened and what is left is what the first run could not do.
 */
export function planFreeze(request: { version?: string }, input: LineCreateInput): LineCreatePlanResult {
  const { report, settings, releasePattern, workingBranch, refs } = input
  let versionText: string
  if (request.version !== undefined) {
    const version = parseVersionTitle(request.version)
    if (version === null) {
      return refuse('invalid-version', `${JSON.stringify(request.version)} is not a version.`, 'Name the version to freeze, such as 1.6.0 or v1.6.0.')
    }
    versionText = version.text
  } else {
    const active = report.lines.find((line) => line.kind === 'working')?.milestone
    if (active === undefined || active === null) {
      return refuse(
        'no-version-to-freeze',
        'The working branch has no active milestone to freeze (none is open, or the ticket tool did not answer).',
        'Name the version to freeze: sf workflow line create --freeze <version>.'
      )
    }
    versionText = active.version
  }

  const branch = fill(releasePattern, '{version}', versionText)
  const wrong = overlap(branch, 'release', settings, releasePattern)
  if (wrong !== null) return wrong

  const release = report.lines.find((line) => line.kind === 'release')
  const common = { kind: 'freeze' as const, lineKind: 'release' as const, branch, version: versionText, stream: null }
  const milestoneTitle = input.milestones.ok ? (milestonesOfVersion(input.milestones.milestones, versionText)[0]?.title ?? null) : null

  // the release line of this very version is open: the freeze happened, and a rerun finishes what it left undone
  if (release !== undefined && release.branch === branch && onOrigin(refs, branch)) {
    return { ok: true, plan: { ...common, milestoneTitle, base: null, baseReason: 'the release line already exists on origin', branchExists: true, gate: 'not-needed' } }
  }

  const open = refs.filter(
    (ref) => ref.name !== branch && captureFromBranch(releasePattern, '{version}', ref.name) !== null && parseVersionTitle(captureFromBranch(releasePattern, '{version}', ref.name)!) !== null
  )
  if (open.length > 0 || (release !== undefined && release.branch !== branch)) {
    const names = [...new Set([...open.map((ref) => ref.name), ...(release === undefined ? [] : [release.branch])])]
    return refuse(
      'release-line-open',
      `${names.map((name) => `"${name}"`).join(', ')} ${names.length === 1 ? 'is' : 'are'} already open as a release branch: a project has one release line at a time.`,
      'Ship it, or delete its branch if it was abandoned (a release that shipped has a closed milestone), then run the command again.'
    )
  }
  const milestoneLine = report.lines.find((line) => line.kind === 'milestone' && line.milestone?.version === versionText)
  const named = branchesNaming(versionText, branch, refs, settings, releasePattern)
  if (milestoneLine !== undefined || named.length > 0) {
    const holder = milestoneLine?.branch ?? named[0]
    return refuse(
      'version-has-milestone-line',
      `Version ${versionText} has its own line, "${holder}": a version has one line, and the release branch would leave it stray.`,
      `Land "${holder}" on "${workingBranch}" first (the freeze takes the active milestone out of the working branch), then freeze.`
    )
  }
  const existing = refs.find((ref) => ref.name === branch)
  if (existing !== undefined) {
    return refuse(
      existing.where.includes('origin') ? 'branch-stray' : 'branch-local-only',
      existing.where.includes('origin') ? strayMessage(report, branch) : `"${branch}" exists in this clone only: it was never published.`,
      existing.where.includes('origin')
        ? 'Fix what the message says (sf workflow line list names the remedy), then run the command again.'
        : `Publish it (git push -u origin ${shellWord(branch)}), or delete it, then run the command again.`
    )
  }
  const gone = baseMissing(workingBranch, refs)
  if (gone !== null) return gone
  return { ok: true, plan: { ...common, milestoneTitle, base: workingBranch, baseReason: 'the working branch', branchExists: false, gate: 'required' } }
}

/** The plan or the refusal of a request, from what was read. */
export function planLineCreate(request: LineCreateRequest, input: LineCreateInput): LineCreatePlanResult {
  if (request.kind === 'milestone') return planMilestoneLine(request.version, input)
  if (request.kind === 'stream') return planStreamLine(request, input)
  return planFreeze(request, input)
}

// ---- the gate of a freeze ----------------------------------------------------------------------------------------------------

/**
 * What the milestone gate (#1436) says about a freeze, as a refusal: `null` for a pass. A `refused` is exit 2 and an `unknown`
 * exit 1, as for `sf workflow line gate`. Nothing is cut, protected or written unless the gate passes. The release ticket is open
 * inside its own milestone, so without `--ticket` it holds its own freeze back: the message says to name it.
 */
export function gateRefusal(result: MilestoneGateResult, releaseTicketGiven: boolean): LineCreateRefusal | null {
  if (result.verdict === 'pass') return null
  const code = result.verdict === 'refused' ? 'gate-refused' : 'gate-unknown'
  const hint = result.reason === 'open-tickets' && !releaseTicketGiven ? ' If the release ticket is among them, name it: --ticket <id>.' : ''
  return {
    code,
    exit: LINE_CREATE_REFUSALS[code],
    message: `The milestone gate ${result.verdict === 'refused' ? 'refuses' : 'cannot tell about'} the freeze: ${result.detail ?? result.reason}`,
    remediation: `${result.remediation ?? 'Run the freeze again.'}${hint}`
  }
}

// ---- the milestones, asked once ----------------------------------------------------------------------------------------------

/**
 * A milestone source that asks the ticket tool once per state, however many readers share it: the lines read it, then the gate.
 * A failed answer is kept too, so a second reader sees the same failure rather than a second try that may answer differently.
 */
export function memoisedMilestoneSource(source: MilestoneSource): MilestoneSource {
  const answers = new Map<MilestoneState, Promise<MilestoneRead>>()
  return {
    list: (state) => {
      let answer = answers.get(state)
      if (answer === undefined) {
        answer = source.list(state).catch((error: unknown): MilestoneRead => ({ ok: false, reason: 'failed', detail: error instanceof Error ? error.message : String(error) }))
        answers.set(state, answer)
      }
      return answer
    }
  }
}
