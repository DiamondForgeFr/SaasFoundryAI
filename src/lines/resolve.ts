import { captureFromBranch, readBranches, type BranchPlace, type BranchesRead } from './branches'
import { withDistances } from './distance'
import { MILESTONE_UNAVAILABLE, offlineMilestoneSource, workflowCliMilestoneSource, type Milestone, type MilestoneRead, type MilestoneSource, type MilestoneUnavailable } from './milestones'
import { readLineSettings, readReleasePattern, streamBranch, type LineSettings, type LineSettingsIssue } from './settings'
import { compareVersions, parseVersionTitle, type Version } from './version'

/**
 * The lines of a project and the order they ship in (#1433, FR-LINES-002): the one rule every guard, command and report
 * reads, so that none of them re-derives it.
 *
 * - A **release line** is a branch matching `workflow.branchNaming.release` (`rc-{version}`) whose version is the title of an
 *   open milestone. At most one exists: when there are two, neither is a line, and the error names both.
 * - A **milestone line** is a branch matching `workflow.branchNaming.milestone` (`milestone/{version}`) whose version is an
 *   open milestone.
 * - A version has one line. The release branch of a version wins over its milestone branch, which is then stray
 *   (`version-taken`); two milestone branches of one version are none of them a line.
 * - A version with two open milestones has no line, is never the working milestone and its branches are stray
 *   (`milestone-duplicate`): neither milestone stands for it. One open and one closed milestone of a version: the open one
 *   stands for it, and a warning says there is a duplicate.
 * - The **working branch** is the active milestone: the earliest open milestone that no branch names, or none.
 * - A **stream** is a `workflow.lines.streams` entry whose branch exists. The milestones a stream owns are outside the release
 *   order: a `milestone/{version}` branch named after one is stray (`stream-milestone`).
 * - A branch that matches a pattern and is no line is **stray**, and says why.
 *
 * The order is never stored. The milestones are ordered by due date (no date last), then by version, and when the two
 * disagree the resolver says so: the developer fixes the due date on the forge. The milestones come through the ticket
 * tool adapter (`src/lines/milestones.ts`), the branches from git (`src/lines/branches.ts`). When the milestones cannot be
 * had (`--no-network`, a tool with no milestone list, a failed call) the lines are deduced from the branch names alone,
 * ordered by version and not confirmed: the same fallback MoltenTerm applies when no CLI is installed.
 *
 * `LinesReport` is the contract of `sf workflow line list --json`, read by MoltenTerm; `schemas/lines.schema.json` is the same
 * contract and a spec keeps the two equal. A field is never renamed without a new `schemaVersion`.
 */

export const LINES_SCHEMA_VERSION = 1

// The lists below are the source of their types, so that the schema spec compares the schema with what the types are.
export const LINE_KINDS = ['release', 'working', 'milestone', 'stream'] as const
export type LineKind = (typeof LINE_KINDS)[number]

/** `read` when the forge was asked and answered; otherwise why it was not (`offline`, `unsupported`, `failed`). */
export const LINES_MILESTONES_SOURCES = ['read', ...MILESTONE_UNAVAILABLE] as const
export type LinesMilestonesSource = (typeof LINES_MILESTONES_SOURCES)[number]

export interface LineMilestone {
  /** The title as the forge spells it. */
  title: string
  /** The version the title names, without a leading `v` and without build metadata. */
  version: string
  /** The UTC date `YYYY-MM-DD`, or `null` when the milestone has none. */
  dueOn: string | null
}

export interface LineStreamInfo {
  name: string
  label: string
  /** The forge milestone titles the stream owns; empty when it owns none. */
  milestones: string[]
}

export interface Line {
  kind: LineKind
  branch: string
  /** Where the branch is: this clone, `origin`, or both. Empty for a working branch that exists nowhere yet. */
  where: BranchPlace[]
  /** The place of the line in the release order (0 first), `null` for a stream, which is outside the release train. */
  order: number | null
  /**
   * The line is backed by what defines it: an open milestone for a release or a milestone line, the declaration for a
   * stream, and for the working branch a read of the milestones. `false` when the lines were deduced from branch names.
   */
  confirmed: boolean
  /** The open milestone of a release or milestone line, the active one for the working branch (`null` when there is none), `null` for a stream. */
  milestone: LineMilestone | null
  stream: LineStreamInfo | null
  /**
   * Commits the line has over the line before it, and the commits it lacks, by content (`src/lines/distance.ts`, #1442): a commit
   * counts only when its patch is not already on the other side, so rebased work is not missing. The line before it is the one
   * above it in the order, and for a stream the working branch. `null` for the first line, for a branch that exists nowhere and
   * when it cannot be told (a shallow clone, an object this clone lacks). `resolveLines` reads no history and leaves both `null`:
   * `readLines` fills them.
   */
  ahead: number | null
  behind: number | null
}

export const LINE_ISSUE_SEVERITIES = ['error', 'warning', 'info'] as const
export type LineIssueSeverity = (typeof LINE_ISSUE_SEVERITIES)[number]

/**
 * Every code an issue can carry, with its severity. `release-line-conflict` is an `error` when the milestones confirm that
 * both release branches are open, and a `warning` when they could not be read: two `rc-*` branches may then be a release that
 * shipped and whose branch nobody deleted. Either way none of them is a line. `milestone-duplicate-version` is an `error` when
 * two milestones of one version are open (neither stands for the version), and a `warning` when the others are closed: the open
 * one then stands for the version.
 */
export const LINE_ISSUES = {
  'milestone-duplicate-version': 'error',
  'release-line-conflict': 'error',
  'pattern-overlap': 'error',
  'milestone-line-conflict': 'warning',
  'stray-branch': 'warning',
  'order-disagreement': 'warning',
  'line-out-of-order': 'warning',
  'milestones-unavailable': 'warning',
  'fetch-failed': 'warning',
  'setting-invalid': 'warning',
  'milestone-without-due-date': 'info',
  'stream-branch-missing': 'info',
  'no-remote': 'info'
} as const satisfies Record<string, LineIssueSeverity>

export type LineIssueCode = keyof typeof LINE_ISSUES

/** Why a branch that matches a pattern is no line: the `reason` of a `stray-branch` issue. */
export const STRAY_REASONS = ['milestone-missing', 'milestone-closed', 'milestone-duplicate', 'not-a-version', 'stream-milestone', 'stream-undeclared', 'version-taken'] as const
export type StrayReason = (typeof STRAY_REASONS)[number]

export interface LineIssue {
  code: LineIssueCode
  severity: LineIssueSeverity
  message: string
  /** What to do about it. */
  remediation: string
  /** The branches it is about. */
  branches: string[]
  /** The milestone titles it is about. */
  milestones: string[]
  /** `order-disagreement` only: the versions of the dated open milestones in due date order, and in version order. */
  byDueDate: string[] | null
  byVersion: string[] | null
  /**
   * `stray-branch`: one of `STRAY_REASONS`. `milestones-unavailable`: `offline`, `unsupported` or `failed`. `setting-invalid`:
   * the path of the setting in `.saasfoundry.json`. `null` for every other code.
   */
  reason: string | null
}

export interface LinesReport {
  schemaVersion: typeof LINES_SCHEMA_VERSION
  workingBranch: string
  sources: {
    /** `remote` is `origin`, or `null` when the repository has no such remote (only its local branches are read). */
    branches: { remote: 'origin' | null }
    milestones: LinesMilestonesSource
  }
  /** In release order: the release line (at most one), the working branch, the milestone lines, then the streams. */
  lines: Line[]
  /** The errors first, then the warnings, then the information. */
  issues: LineIssue[]
}

export interface ResolveInput {
  workingBranch: string
  settings: LineSettings
  /** `workflow.branchNaming.release`, with its default applied. */
  releasePattern: string
  /** Settings of the manifest that did not hold and fell back to their default: they come back as `setting-invalid`. */
  settingIssues?: LineSettingsIssue[]
  branches: BranchesRead
  milestones: MilestoneRead
}

/** An open milestone and the version its title names: what the release order is made of. */
export interface Release {
  milestone: Milestone
  version: Version
}

interface Candidate {
  branch: string
  where: BranchPlace[]
  release?: Release
  version?: Version
}

const SEVERITY_RANK: Record<LineIssueSeverity, number> = { error: 0, warning: 1, info: 2 }

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * The release order: due date ascending with the milestones that have none last, then version, then id so that it is total.
 * Exported so that what names "the next milestone" (the gate of a line, #1436) reads the order the resolver ships in.
 */
export function compareReleases(a: Release, b: Release): number {
  if (a.milestone.dueOn !== b.milestone.dueOn) {
    if (a.milestone.dueOn === null) return 1
    if (b.milestone.dueOn === null) return -1
    return compareText(a.milestone.dueOn, b.milestone.dueOn)
  }
  return compareVersions(a.version, b.version) || compareText(a.milestone.id, b.milestone.id)
}

const lineMilestone = (release: Release): LineMilestone => ({ title: release.milestone.title, version: release.version.text, dueOn: release.milestone.dueOn })

const list = (items: string[]): string => items.join(', ')

/** The command that cuts the line of a declared stream: `--label` only when the declared label is not the default one, which the command would refuse otherwise. */
function createStreamCommand(stream: { name: string; label: string }): string {
  const quoted = /^[A-Za-z0-9._/+:@%=-]+$/.test(stream.label) ? stream.label : `'${stream.label.replace(/'/g, `'\\''`)}'`
  return `sf workflow line create --stream ${stream.name}${stream.label === `stream:${stream.name}` ? '' : ` --label ${quoted}`}`
}

function issue(
  code: LineIssueCode,
  message: string,
  remediation: string,
  extra: Partial<Omit<LineIssue, 'code' | 'severity' | 'message' | 'remediation'>> = {},
  severity: LineIssueSeverity = LINE_ISSUES[code]
): LineIssue {
  return { code, severity, message, remediation, branches: [], milestones: [], byDueDate: null, byVersion: null, reason: null, ...extra }
}

/**
 * The lines of a repository from what was read of it: pure, it reads neither git nor the forge (`readLines` does).
 */
export function resolveLines(input: ResolveInput): LinesReport {
  const { workingBranch, settings, releasePattern, branches, milestones } = input
  const confirmed = milestones.ok
  const issues: LineIssue[] = []
  const refs = new Map(branches.refs.map((ref) => [ref.name, ref]))

  for (const setting of input.settingIssues ?? []) {
    issues.push(issue('setting-invalid', setting.issue, setting.remediation, { reason: setting.path }))
  }
  if (branches.remote === null) {
    issues.push(
      issue(
        'no-remote',
        'The repository has no "origin" remote: only its local branches are read, so a line that was only pushed by someone else is not seen.',
        'Add the remote (git remote add origin <url>), or ignore this when the project is local.'
      )
    )
  }
  if (branches.fetchError !== undefined) {
    issues.push(
      issue(
        'fetch-failed',
        `git fetch --prune origin failed (${branches.fetchError}): the branches are what this clone already had.`,
        'Fix the access to origin and run the command with --fetch again, or run it without --fetch.'
      )
    )
  }
  if (!milestones.ok) {
    const how: Record<MilestoneUnavailable, string> = {
      offline: 'Run the command without --no-network to confirm the lines against the milestones.',
      unsupported: 'The ticket tool of the project has no milestone list: the lines stay deduced from the branch names, which is all it can offer.',
      failed: 'Fix the call to the ticket tool (the detail above), then run the command again.'
    }
    issues.push(
      issue(
        'milestones-unavailable',
        `The milestones were not read (${milestones.detail}): the lines are deduced from the branch names, ordered by version, and none is confirmed.`,
        milestones.remediation ?? how[milestones.reason],
        {
          reason: milestones.reason
        }
      )
    )
  }

  // ---- the open milestones, by version ---------------------------------------------------------------------------------
  const openByVersion = new Map<string, Release>()
  const closedVersions = new Set<string>()
  /** The versions with two open milestones: neither stands for the version. */
  const duplicateVersions = new Set<string>()
  /** The open milestones a stream owns, by version: outside the release order, so a branch named after one is stray. */
  const streamOwned = new Map<string, { release: Release; stream: string }>()
  const train: Release[] = []
  if (milestones.ok) {
    const owner = new Map(settings.streams.flatMap((stream) => (stream.milestones ?? []).map((title) => [title, stream.name] as const)))
    const groups = new Map<string, Release[]>()
    for (const milestone of milestones.milestones) {
      const version = parseVersionTitle(milestone.title)
      if (version === null) continue // `next` and the like are not release milestones
      groups.set(version.text, [...(groups.get(version.text) ?? []), { milestone, version }])
    }
    for (const [version, group] of [...groups.entries()].sort(([a], [b]) => compareText(a, b))) {
      const open = group.filter((release) => release.milestone.state === 'open').sort(compareReleases)
      const titles = group.map((release) => release.milestone.title)
      if (open.length > 1) {
        // neither can be told from the other, so neither stands for the version: it has no line and is never the working milestone
        duplicateVersions.add(version)
        issues.push(
          issue(
            'milestone-duplicate-version',
            `Version ${version} has ${open.length} open milestones, ${list(open.map((release) => `"${release.milestone.title}"`))}: neither stands for the version, so it has no line, it is not the working milestone and its branches are reported as stray.`,
            'Keep one open milestone per version: move the tickets of the duplicate to the other one and close or delete it on the forge.',
            { milestones: titles }
          )
        )
        continue
      }
      if (open.length === 0) {
        closedVersions.add(version)
        continue
      }
      if (group.length > 1) {
        issues.push(
          issue(
            'milestone-duplicate-version',
            `Version ${version} has an open milestone, "${open[0].milestone.title}", and ${group.length === 2 ? 'a closed one' : `${group.length - 1} closed ones`}, ${list(group.filter((release) => release !== open[0]).map((release) => `"${release.milestone.title}"`))}: the open one stands for the version.`,
            'Delete the closed duplicate on the forge, or rename it after the version it is for, so that a version has one milestone.',
            { milestones: titles },
            'warning'
          )
        )
      }
      const stream = owner.get(open[0].milestone.title)
      if (stream !== undefined) streamOwned.set(version, { release: open[0], stream })
      else {
        openByVersion.set(version, open[0])
        train.push(open[0])
      }
    }
    train.sort(compareReleases)
  }

  // ---- the branches that match a pattern ---------------------------------------------------------------------------------
  const patterns = [
    { kind: 'release' as const, label: 'release', pattern: releasePattern, placeholder: '{version}' as const },
    { kind: 'milestone' as const, label: 'milestone', pattern: settings.branchNaming.milestone, placeholder: '{version}' as const },
    { kind: 'stream' as const, label: 'stream', pattern: settings.branchNaming.stream, placeholder: '{name}' as const }
  ]
  const releases: Candidate[] = []
  /** The branches that name an open milestone's version: lines once a version has only one (see below). */
  const milestoneCandidates: Candidate[] = []
  const overlapping = new Set<string>()

  const stray = (name: string, reason: StrayReason, message: string, remediation: string, titles: string[] = []) =>
    issues.push(issue('stray-branch', message, remediation, { branches: [name], milestones: titles, reason }))

  for (const ref of branches.refs) {
    if (ref.name === workingBranch) continue
    const matched = patterns.flatMap((entry) => {
      const capture = captureFromBranch(entry.pattern, entry.placeholder, ref.name)
      return capture === null ? [] : [{ ...entry, capture }]
    })
    if (matched.length === 0) continue
    if (matched.length > 1) {
      overlapping.add(ref.name)
      const named = matched.map((entry) => `the ${entry.label} pattern (${entry.pattern})`)
      issues.push(
        issue(
          'pattern-overlap',
          `Branch "${ref.name}" matches ${named.join(' and ')}: it cannot be told which kind of line it is, so it is none.`,
          'Give the patterns of workflow.branchNaming (release, milestone, stream) names that no branch can match twice, in .saasfoundry.json.',
          { branches: [ref.name] }
        )
      )
      continue
    }

    const [entry] = matched
    if (entry.kind === 'stream') {
      if (!settings.streams.some((stream) => stream.name === entry.capture)) {
        stray(
          ref.name,
          'stream-undeclared',
          `Branch "${ref.name}" matches the stream pattern (${entry.pattern}) but no stream is declared as "${entry.capture}".`,
          `Declare the stream in workflow.lines.streams ({ "name": "${entry.capture}", "label": "…" }) in .saasfoundry.json, or delete the branch.`
        )
      }
      continue
    }

    const version = parseVersionTitle(entry.capture)
    if (version === null) {
      stray(
        ref.name,
        'not-a-version',
        `Branch "${ref.name}" matches the ${entry.label} pattern (${entry.pattern}) but "${entry.capture}" is not a version.`,
        `Rename it after a version (${entry.pattern.replace('{version}', '1.7.0')}), or delete it: a line is a branch named after the version of an open milestone.`
      )
      continue
    }
    const target = entry.kind === 'release' ? releases : milestoneCandidates
    if (!milestones.ok) {
      target.push({ branch: ref.name, where: ref.where, version })
      continue
    }
    const open = openByVersion.get(version.text)
    const owned = streamOwned.get(version.text)
    if (duplicateVersions.has(version.text)) {
      stray(
        ref.name,
        'milestone-duplicate',
        `Branch "${ref.name}" matches the ${entry.label} pattern (${entry.pattern}) but version ${version.text} has two open milestones, so no line stands for it.`,
        `Keep one open milestone for version ${version.text} on the forge (see milestone-duplicate-version): the branch is a line again once there is one.`
      )
    } else if (owned !== undefined) {
      stray(
        ref.name,
        'stream-milestone',
        `Branch "${ref.name}" matches the ${entry.label} pattern (${entry.pattern}) but the milestone "${owned.release.milestone.title}" belongs to the stream "${owned.stream}", which is outside the release order.`,
        `Work on it in the stream branch of "${owned.stream}", or take the milestone out of workflow.lines.streams in .saasfoundry.json if it is a release.`,
        [owned.release.milestone.title]
      )
    } else if (open !== undefined) {
      target.push({ branch: ref.name, where: ref.where, release: open, version })
    } else if (closedVersions.has(version.text)) {
      stray(
        ref.name,
        'milestone-closed',
        `Branch "${ref.name}" matches the ${entry.label} pattern (${entry.pattern}) but the milestone of version ${version.text} is closed.`,
        `Reopen the milestone on the forge if the work goes on, or delete the branch: that release shipped.`
      )
    } else {
      stray(
        ref.name,
        'milestone-missing',
        `Branch "${ref.name}" matches the ${entry.label} pattern (${entry.pattern}) but no milestone is titled ${version.text}.`,
        `Create the milestone for version ${version.text} on the forge (open, with its due date), or delete the branch.`
      )
    }
  }

  // ---- the release line: one at a time -----------------------------------------------------------------------------------
  const byRelease = (a: Candidate, b: Candidate) => compareVersions(a.version!, b.version!) || compareText(a.branch, b.branch)
  releases.sort(byRelease)
  // with two release branches, nothing says which one is the release: neither is a line, and both are named
  if (releases.length > 1) {
    const names = releases.map((line) => line.branch)
    issues.push(
      issue(
        'release-line-conflict',
        `${names.length} release branches are open at once: ${list(names.map((name) => `"${name}"`))}. A project has one release line at a time, so none of them is a line.`,
        confirmed
          ? 'Ship or abandon one of them: close the milestone of the release that shipped and delete its branch.'
          : 'Delete the branch of the release that shipped, or run the command with the network to read the milestones and confirm which release is open.',
        { branches: names, milestones: releases.flatMap((line) => (line.release === undefined ? [] : [line.release.milestone.title])) },
        confirmed ? 'error' : 'warning'
      )
    )
  }
  const releaseLine = releases.length === 1 ? releases[0] : undefined

  // ---- one line per version ------------------------------------------------------------------------------------------------
  // The release branch of a version wins over its milestone branch; two milestone branches of one version are none of them a line.
  const releaseOf = new Map(releases.map((line) => [line.version!.text, line] as const))
  const byVersion = new Map<string, Candidate[]>()
  for (const candidate of milestoneCandidates) {
    const taken = releaseOf.get(candidate.version!.text)
    if (taken !== undefined) {
      stray(
        candidate.branch,
        'version-taken',
        `Branch "${candidate.branch}" matches the milestone pattern (${settings.branchNaming.milestone}) but version ${candidate.version!.text} already has the release branch "${taken.branch}": a version has one line, and the release branch is it.`,
        `Delete "${candidate.branch}", or merge it into "${taken.branch}": the version has its release branch until it ships.`,
        candidate.release === undefined ? [] : [candidate.release.milestone.title]
      )
      continue
    }
    byVersion.set(candidate.version!.text, [...(byVersion.get(candidate.version!.text) ?? []), candidate])
  }
  const milestoneLines: Candidate[] = []
  for (const [version, group] of byVersion) {
    if (group.length === 1) {
      milestoneLines.push(group[0])
      continue
    }
    const names = group.map((line) => line.branch).sort(compareText)
    issues.push(
      issue(
        'milestone-line-conflict',
        `Branches ${list(names.map((name) => `"${name}"`))} all name version ${version}: a version has one line, so none of them is.`,
        `Keep one branch for version ${version}: merge the others into it and delete them.`,
        { branches: names, milestones: group[0].release === undefined ? [] : [group[0].release.milestone.title] }
      )
    )
  }

  // ---- the working branch: the earliest open milestone that no branch names ---------------------------------------------
  // a version that has a branch is never the working milestone, whether or not that branch is a line
  const named = new Set([...releases, ...milestoneCandidates].map((line) => line.version!.text))
  const working = train.find((release) => !named.has(release.version.text))

  // ---- the lines that come before the working milestone in the release order, yet are listed after it ------------------
  milestoneLines.sort((a, b) => (confirmed ? compareReleases(a.release!, b.release!) : compareVersions(a.version!, b.version!)) || compareText(a.branch, b.branch))
  if (working !== undefined) {
    for (const line of milestoneLines) {
      if (compareReleases(line.release!, working) >= 0) continue
      issues.push(
        issue(
          'line-out-of-order',
          `Milestone line "${line.branch}" (${line.release!.milestone.title}) comes before the milestone of the working branch (${working.milestone.title}) in the release order, yet it is listed after "${workingBranch}".`,
          `Land "${line.branch}" on "${workingBranch}" if it is done (sf workflow line land ${line.release!.version.text}), or fix the due date of ${line.release!.milestone.title} or ${working.milestone.title} on the forge so that the order is the one you ship in.`,
          { branches: [line.branch], milestones: [line.release!.milestone.title, working.milestone.title] }
        )
      )
    }
    // ...and the release line, which is listed first, comes after it
    if (releaseLine?.release !== undefined && compareReleases(releaseLine.release, working) > 0) {
      issues.push(
        issue(
          'line-out-of-order',
          `Release line "${releaseLine.branch}" (${releaseLine.release.milestone.title}) comes after the milestone of the working branch (${working.milestone.title}) in the release order, yet it is listed before "${workingBranch}".`,
          `Ship "${releaseLine.branch}" first if it is the release in flight, or fix the due date of ${releaseLine.release.milestone.title} or ${working.milestone.title} on the forge so that the order is the one you ship in.`,
          { branches: [releaseLine.branch], milestones: [releaseLine.release.milestone.title, working.milestone.title] }
        )
      )
    }
  }

  // ---- the order of the milestones: the due dates against the versions --------------------------------------------------
  if (milestones.ok) {
    const dated = train.filter((release) => release.milestone.dueOn !== null)
    const byDueDate = [...dated].sort(compareReleases)
    const byVersion = [...dated].sort((a, b) => compareVersions(a.version, b.version))
    if (byDueDate.some((release, index) => release !== byVersion[index])) {
      issues.push(
        issue(
          'order-disagreement',
          `The due dates order the open milestones ${list(byDueDate.map((release) => release.version.text))}, but their versions order them ${list(byVersion.map((release) => release.version.text))}. The lines follow the due dates.`,
          'Fix the due date of the milestone that is wrong on the forge (or its title, when the version is): the order of the lines is read from them and never stored.',
          { milestones: byDueDate.map((release) => release.milestone.title), byDueDate: byDueDate.map((release) => release.version.text), byVersion: byVersion.map((release) => release.version.text) }
        )
      )
    }
    const undated = train.filter((release) => release.milestone.dueOn === null)
    if (undated.length > 0) {
      // alone it is not out of place yet, but the day another milestone opens it sorts after it: say so now
      const sorts = train.length > 1 ? `${undated.length === 1 ? 'it sorts' : 'they sort'} after the dated ones, by version` : 'it sorts after any milestone that gets a due date'
      issues.push(
        issue(
          'milestone-without-due-date',
          `${undated.length === 1 ? 'The open milestone' : 'The open milestones'} ${list(undated.map((release) => release.milestone.title))} ${undated.length === 1 ? 'has' : 'have'} no due date: ${sorts}.`,
          'Give the milestone a due date on the forge to place it among the others.',
          { milestones: undated.map((release) => release.milestone.title) }
        )
      )
    }
  }

  // ---- the streams ------------------------------------------------------------------------------------------------------
  const streamLines: Line[] = []
  for (const stream of settings.streams) {
    const branch = streamBranch(settings.branchNaming.stream, stream.name)
    const ref = refs.get(branch)
    // a branch that matched two patterns is already an error: it is not reported again as missing
    if (ref === undefined || overlapping.has(branch)) {
      if (!overlapping.has(branch)) {
        issues.push(
          issue(
            'stream-branch-missing',
            `Stream "${stream.name}" is declared but its branch "${branch}" does not exist.`,
            `Create the branch when the stream starts: ${createStreamCommand(stream)}. Or remove the stream from workflow.lines.streams in .saasfoundry.json.`,
            { branches: [branch] }
          )
        )
      }
      continue
    }
    streamLines.push({
      kind: 'stream',
      branch,
      where: ref.where,
      order: null,
      confirmed: true,
      milestone: null,
      stream: { name: stream.name, label: stream.label, milestones: [...(stream.milestones ?? [])] },
      ahead: null,
      behind: null
    })
  }

  // ---- the lines, in order --------------------------------------------------------------------------------------------------
  const lines: Line[] = []
  // the fields in the order of the contract, which is the order a person reads them in the JSON
  const push = (kind: LineKind, branch: string, where: BranchPlace[], release: Release | undefined) =>
    lines.push({ kind, branch, where, order: lines.length, confirmed, milestone: release === undefined ? null : lineMilestone(release), stream: null, ahead: null, behind: null })
  if (releaseLine !== undefined) push('release', releaseLine.branch, releaseLine.where, releaseLine.release)
  push('working', workingBranch, refs.get(workingBranch)?.where ?? [], working)
  for (const line of milestoneLines) push('milestone', line.branch, line.where, line.release)
  lines.push(...streamLines)

  issues.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  return {
    schemaVersion: LINES_SCHEMA_VERSION,
    workingBranch,
    sources: { branches: { remote: branches.remote }, milestones: milestones.ok ? 'read' : milestones.reason },
    lines,
    issues
  }
}

export interface ReadLinesOptions {
  projectRoot: string
  /** The parsed `.saasfoundry.json`, or whatever of it could be read. */
  manifest: unknown
  /** `false` reads no milestone: the lines are deduced from the branch names (`--no-network`). */
  network?: boolean
  /** Run `git fetch --prune origin` first (`--fetch`): the only thing that reaches the network besides the milestones. */
  fetch?: boolean
  /** Where the milestones come from; the project's workflow CLI by default. */
  milestoneSource?: MilestoneSource
  /** How long each call of the default source may take; `DEFAULT_MILESTONE_TIMEOUT_MS` when absent. Not used by another `milestoneSource`. */
  milestoneTimeoutMs?: number
  /** The environment of git and of the workflow CLI; the process's own by default. */
  env?: NodeJS.ProcessEnv
  /** `false` leaves `ahead` and `behind` null and reads no history: what a caller that only needs which line is which asks for. */
  distances?: boolean
}

export type ReadLinesResult = { ok: true; report: LinesReport } | { ok: false; error: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The default `workflow.workingBranch`, which `sf workflow` has always recorded. */
const DEFAULT_WORKING_BRANCH = 'develop'

/** The working branch the manifest names (`workflow.workingBranch`), `develop` when it names none. */
export function workingBranchOf(manifest: unknown): string {
  const workflow = isRecord(manifest) ? manifest.workflow : undefined
  const branch = isRecord(workflow) ? workflow.workingBranch : undefined
  return typeof branch === 'string' && branch !== '' ? branch : DEFAULT_WORKING_BRANCH
}

/**
 * The versions the branches name as a release or a milestone line: the ones a milestone has to exist for. A branch that matches
 * another pattern too is counted as well, which is more than the resolver makes of it and harmless: it can only cost one more
 * call.
 */
export function branchVersions(refs: BranchesRead['refs'], workingBranch: string, patterns: string[]): Set<string> {
  const versions = new Set<string>()
  for (const ref of refs) {
    if (ref.name === workingBranch) continue
    for (const pattern of patterns) {
      const capture = captureFromBranch(pattern, '{version}', ref.name)
      const version = capture === null ? null : parseVersionTitle(capture)
      if (version !== null) versions.add(version.text)
    }
  }
  return versions
}

/**
 * The milestones of the project, asked as little as the answer needs: the open ones first, and the closed ones only when a
 * branch names a version that has no open milestone (to tell a release that shipped from a branch with no milestone at all).
 * A call that fails fails the read: lines resolved from half of the milestones would be confirmed on a guess.
 */
async function readMilestones(source: MilestoneSource, versions: Set<string>): Promise<MilestoneRead> {
  const open = await source.list('open')
  if (!open.ok) return open
  const known = new Set(open.milestones.flatMap((milestone) => parseVersionTitle(milestone.title)?.text ?? []))
  if ([...versions].every((version) => known.has(version))) return open
  const closed = await source.list('closed')
  return closed.ok ? { ok: true, milestones: [...open.milestones, ...closed.milestones] } : closed
}

/**
 * The lines of the project at `projectRoot`: its settings from the manifest, its branches from git and its milestones
 * from the ticket tool (unless `network` is `false`), resolved by `resolveLines`. It fails only when git cannot be read:
 * a ticket tool that cannot answer is a report with a warning, never an error.
 */
export async function readLines(options: ReadLinesOptions): Promise<ReadLinesResult> {
  const branches = readBranches(options.projectRoot, { fetch: options.fetch, env: options.env })
  if (!branches.ok) return { ok: false, error: branches.error }

  const { settings, issues } = readLineSettings(options.manifest)
  const release = readReleasePattern(options.manifest)
  const workingBranch = workingBranchOf(options.manifest)
  const source =
    options.network === false ? offlineMilestoneSource : (options.milestoneSource ?? workflowCliMilestoneSource(options.projectRoot, { env: options.env, timeoutMs: options.milestoneTimeoutMs }))
  const versions = branchVersions(branches.read.refs, workingBranch, [release.pattern, settings.branchNaming.milestone])

  const report = resolveLines({
    workingBranch,
    settings,
    releasePattern: release.pattern,
    settingIssues: [...issues, ...release.issues],
    branches: branches.read,
    milestones: await readMilestones(source, versions)
  })
  // `resolveLines` is pure: how far each line is from the line before it is read from the history, here, one git call per pair
  if (options.distances === false) return { ok: true, report }
  return { ok: true, report: { ...report, lines: await withDistances(options.projectRoot, report.lines, options.env) } }
}
