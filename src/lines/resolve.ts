import { captureFromBranch, readBranches, type BranchPlace, type BranchesRead } from './branches'
import { MILESTONE_UNAVAILABLE, offlineMilestoneSource, workflowCliMilestoneSource, type Milestone, type MilestoneRead, type MilestoneSource, type MilestoneUnavailable } from './milestones'
import { readLineSettings, readReleasePattern, streamBranch, type LineSettings, type LineSettingsIssue } from './settings'
import { compareVersions, parseVersionTitle, type Version } from './version'

/**
 * The lines of a project and the order they ship in (#1433, FR-LINES-002): the one rule every guard, command and report
 * reads, so that none of them re-derives it.
 *
 * - A **release line** is a branch matching `workflow.branchNaming.release` (`rc-{version}`) whose version is the title of an
 *   open milestone. At most one exists: a second is an error naming both.
 * - A **milestone line** is a branch matching `workflow.branchNaming.milestone` (`milestone/{version}`) whose version is an
 *   open milestone.
 * - The **working branch** is the active milestone: the earliest open milestone that has no line of its own, or none.
 * - A **stream** is a `workflow.lines.streams` entry whose branch exists.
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
  /** Commits the line has over the line before it, and the commits it lacks: not computed yet (#1442), always `null`. */
  ahead: number | null
  behind: number | null
}

export const LINE_ISSUE_SEVERITIES = ['error', 'warning', 'info'] as const
export type LineIssueSeverity = (typeof LINE_ISSUE_SEVERITIES)[number]

/**
 * Every code an issue can carry, with its severity. `release-line-conflict` is an `error` when the milestones confirm that
 * both release lines are open, and a `warning` when they could not be read: two `rc-*` branches may then be a release that
 * shipped and whose branch nobody deleted.
 */
export const LINE_ISSUES = {
  'milestone-duplicate-version': 'error',
  'release-line-conflict': 'error',
  'pattern-overlap': 'error',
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
export const STRAY_REASONS = ['milestone-missing', 'milestone-closed', 'not-a-version', 'stream-undeclared'] as const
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
  /** In release order: the release line(s), the working branch, the milestone lines, then the streams. */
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

interface Release {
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

/** The release order: due date ascending with the milestones that have none last, then version, then id so that it is total. */
function compareReleases(a: Release, b: Release): number {
  if (a.milestone.dueOn !== b.milestone.dueOn) {
    if (a.milestone.dueOn === null) return 1
    if (b.milestone.dueOn === null) return -1
    return compareText(a.milestone.dueOn, b.milestone.dueOn)
  }
  return compareVersions(a.version, b.version) || compareText(a.milestone.id, b.milestone.id)
}

const lineMilestone = (release: Release): LineMilestone => ({ title: release.milestone.title, version: release.version.text, dueOn: release.milestone.dueOn })

const list = (items: string[]): string => items.join(', ')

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
        how[milestones.reason],
        {
          reason: milestones.reason
        }
      )
    )
  }

  // ---- the open milestones, by version ---------------------------------------------------------------------------------
  const openByVersion = new Map<string, Release>()
  const closedVersions = new Set<string>()
  const train: Release[] = []
  if (milestones.ok) {
    const owned = new Set(settings.streams.flatMap((stream) => stream.milestones ?? []))
    const groups = new Map<string, Release[]>()
    for (const milestone of milestones.milestones) {
      const version = parseVersionTitle(milestone.title)
      if (version === null) continue // `next` and the like are not release milestones
      groups.set(version.text, [...(groups.get(version.text) ?? []), { milestone, version }])
    }
    for (const [version, group] of [...groups.entries()].sort(([a], [b]) => compareText(a, b))) {
      const open = group.filter((release) => release.milestone.state === 'open').sort(compareReleases)
      if (group.length > 1 && open.length > 0) {
        const titles = group.map((release) => release.milestone.title)
        issues.push(
          issue(
            'milestone-duplicate-version',
            `Milestones ${titles.map((title) => `"${title}"`).join(' and ')} are the same version, ${version}: the lines cannot tell which one is the release.`,
            'Keep one milestone per version: move the tickets of the duplicate to the other one and close or delete it on the forge.',
            { milestones: titles }
          )
        )
      }
      if (open.length > 0) {
        openByVersion.set(version, open[0])
        if (!owned.has(open[0].milestone.title)) train.push(open[0])
      } else closedVersions.add(version)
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
  const milestoneLines: Candidate[] = []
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
    const target = entry.kind === 'release' ? releases : milestoneLines
    if (!milestones.ok) {
      target.push({ branch: ref.name, where: ref.where, version })
      continue
    }
    const open = openByVersion.get(version.text)
    if (open !== undefined) {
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
  if (releases.length > 1) {
    const names = releases.map((line) => line.branch)
    issues.push(
      issue(
        'release-line-conflict',
        `${names.length} release lines are open at once: ${list(names.map((name) => `"${name}"`))}. A project has one release line at a time.`,
        confirmed
          ? 'Ship or abandon one of them: close the milestone of the release that shipped and delete its branch.'
          : 'Delete the branch of the release that shipped, or run the command with the network to read the milestones and confirm which release is open.',
        { branches: names, milestones: releases.flatMap((line) => (line.release === undefined ? [] : [line.release.milestone.title])) },
        confirmed ? 'error' : 'warning'
      )
    )
  }

  // ---- the working branch: the earliest open milestone without a line ---------------------------------------------------
  const inLine = new Set([...releases, ...milestoneLines].flatMap((line) => (line.version === undefined ? [] : [line.version.text])))
  const working = train.find((release) => !inLine.has(release.version.text))

  // ---- the milestone lines, in release order ----------------------------------------------------------------------------
  milestoneLines.sort((a, b) => (confirmed ? compareReleases(a.release!, b.release!) : compareVersions(a.version!, b.version!)) || compareText(a.branch, b.branch))
  if (working !== undefined) {
    for (const line of milestoneLines) {
      if (compareReleases(line.release!, working) >= 0) continue
      issues.push(
        issue(
          'line-out-of-order',
          `Milestone line "${line.branch}" (${line.release!.milestone.title}) comes before the milestone of the working branch (${working.milestone.title}) in the release order, yet it is listed after "${workingBranch}".`,
          `Land "${line.branch}" on "${workingBranch}" if it is done, or fix the due date of ${line.release!.milestone.title} or ${working.milestone.title} on the forge so that the order is the one you ship in.`,
          { branches: [line.branch], milestones: [line.release!.milestone.title, working.milestone.title] }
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
    if (train.length > 1 && undated.length > 0) {
      issues.push(
        issue(
          'milestone-without-due-date',
          `${undated.length === 1 ? 'The open milestone' : 'The open milestones'} ${list(undated.map((release) => release.milestone.title))} ${undated.length === 1 ? 'has' : 'have'} no due date: ${undated.length === 1 ? 'it sorts' : 'they sort'} after the dated ones, by version.`,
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
            `Create the branch when the stream starts, or remove the stream from workflow.lines.streams in .saasfoundry.json.`,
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
  for (const line of releases) push('release', line.branch, line.where, line.release)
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
  /** The environment of git and of the workflow CLI; the process's own by default. */
  env?: NodeJS.ProcessEnv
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
 * The lines of the project at `projectRoot`: its settings from the manifest, its branches from git and its milestones
 * from the ticket tool (unless `network` is `false`), resolved by `resolveLines`. It fails only when git cannot be read:
 * a ticket tool that cannot answer is a report with a warning, never an error.
 */
export async function readLines(options: ReadLinesOptions): Promise<ReadLinesResult> {
  const branches = readBranches(options.projectRoot, { fetch: options.fetch, env: options.env })
  if (!branches.ok) return { ok: false, error: branches.error }

  const { settings, issues } = readLineSettings(options.manifest)
  const release = readReleasePattern(options.manifest)
  const source = options.network === false ? offlineMilestoneSource : (options.milestoneSource ?? workflowCliMilestoneSource(options.projectRoot, { env: options.env }))

  return {
    ok: true,
    report: resolveLines({
      workingBranch: workingBranchOf(options.manifest),
      settings,
      releasePattern: release.pattern,
      settingIssues: [...issues, ...release.issues],
      branches: branches.read,
      milestones: await source.list()
    })
  }
}
