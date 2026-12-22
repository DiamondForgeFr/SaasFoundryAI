import type { LineLandMode, LineStream, LineSyncMode } from '../types'

/**
 * The settings of lines in `.saasfoundry.json` (#1432, FR-LINES-001): how a line is kept current on the line before
 * it (`workflow.lines.sync`), how a milestone lands on the working branch (`workflow.lines.land`), the work streams
 * (`workflow.lines.streams`) and the branch patterns of a milestone line and a stream line
 * (`workflow.branchNaming.milestone` and `.stream`).
 *
 * The manifest holds the settings, never the lines: each line branch carries its own copy of the manifest, so a
 * release, a milestone or a stream recorded here would make the copies diverge. The lines themselves are read from
 * the branches of the repository.
 *
 * Every key is optional and **absence means the default**, in a new project and in one that was already there: the
 * schema keeps validating older manifests, nothing writes the defaults out and no migration is needed (see
 * .claude/docs/migration-framework.md, "When NOT to add a migration"). The CLI does not run the schema at run time,
 * so a hand-edited value that does not hold falls back to its default and is reported in `issues`, which
 * `sf workflow validate` prints.
 */

/** `workflow.lines.sync`: a line is updated on the line before it with a rebase or a merge. */
export const LINE_SYNC_MODES: readonly LineSyncMode[] = ['rebase', 'merge']
export const DEFAULT_LINE_SYNC: LineSyncMode = 'rebase'

/** `workflow.lines.land`: a milestone lands on the working branch with a merge commit (after a final rebase) or a rebase. */
export const LINE_LAND_MODES: readonly LineLandMode[] = ['merge', 'rebase']
export const DEFAULT_LINE_LAND: LineLandMode = 'merge'

/** `workflow.branchNaming.release`, with its one placeholder: the branch of a release line, which the manifest has always carried. */
export const DEFAULT_RELEASE_BRANCH = 'rc-{version}'

/** `workflow.branchNaming.milestone`, with its one placeholder. A release line stays `rc-{version}`. */
export const DEFAULT_MILESTONE_BRANCH = 'milestone/{version}'

/** `workflow.branchNaming.stream`, with its one placeholder. */
export const DEFAULT_STREAM_BRANCH = 'stream/{name}'

/**
 * A pattern holds its placeholder once and no other brace, nor a space: the line branch is the pattern with that one
 * placeholder filled. The schema carries the same expressions (`schemas/saasfoundry-manifest.schema.json`), and a test
 * keeps the two equal.
 */
export const MILESTONE_BRANCH_PATTERN = /^[^{}\s]*\{version\}[^{}\s]*$/
export const STREAM_BRANCH_PATTERN = /^[^{}\s]*\{name\}[^{}\s]*$/

/** A stream name is safe in a ref and in a label: lower-case words joined by one `.`, `_` or `-`. */
export const STREAM_NAME_PATTERN = /^[a-z0-9]+([._-][a-z0-9]+)*$/

export interface LineSettings {
  sync: LineSyncMode
  land: LineLandMode
  /** The streams of the project, in the order the manifest lists them; empty when it declares none. */
  streams: LineStream[]
  /** The branch patterns of the two kinds of line this Story adds; the release pattern (`rc-{version}`) is not repeated. */
  branchNaming: { milestone: string; stream: string }
}

/** A hand-edited value the reader could not use: where it is, what is wrong with it, and how to fix it. */
export interface LineSettingsIssue {
  path: string
  issue: string
  remediation: string
}

export interface LineSettingsReading {
  settings: LineSettings
  issues: LineSettingsIssue[]
}

export const isLineSyncMode = (value: unknown): value is LineSyncMode => (LINE_SYNC_MODES as readonly unknown[]).includes(value)
export const isLineLandMode = (value: unknown): value is LineLandMode => (LINE_LAND_MODES as readonly unknown[]).includes(value)

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** A value as it appears in a message: JSON, cut so that a pasted blob does not flood the output. */
function shown(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value)
  return text.length > 60 ? `${text.slice(0, 57)}...` : text
}

function readMode<T extends string>(value: unknown, modes: readonly T[], fallback: T, path: string, issues: LineSettingsIssue[]): T {
  if (value === undefined) return fallback
  if ((modes as readonly unknown[]).includes(value)) return value as T
  issues.push({
    path,
    issue: `${path} is ${shown(value)}, which is not ${modes.join(' or ')}: the default (${fallback}) applies.`,
    remediation: `Set ${path} to ${modes.join(' or ')} in .saasfoundry.json, or remove it to use the default (${fallback}).`
  })
  return fallback
}

function readPattern(value: unknown, shape: RegExp, placeholder: string, fallback: string, path: string, issues: LineSettingsIssue[]): string {
  if (value === undefined) return fallback
  if (typeof value === 'string' && shape.test(value)) return value
  issues.push({
    path,
    issue: `${path} is ${shown(value)}, which does not hold exactly one ${placeholder} and no other placeholder: the default (${fallback}) applies.`,
    remediation: `Set ${path} to a pattern with one ${placeholder}, such as ${fallback}, in .saasfoundry.json, or remove it to use the default.`
  })
  return fallback
}

function readMilestones(value: unknown, path: string, issues: LineSettingsIssue[]): string[] | undefined {
  if (value === undefined) return undefined
  if (Array.isArray(value) && value.every((title) => typeof title === 'string' && title.trim() !== '')) return [...(value as string[])]
  issues.push({
    path,
    issue: `${path} is ${shown(value)}, which is not a list of milestone titles: the stream owns no milestone.`,
    remediation: `Set ${path} to a list of forge milestone titles in .saasfoundry.json, or remove it.`
  })
  return undefined
}

function readStreams(value: unknown, issues: LineSettingsIssue[]): LineStream[] {
  const listPath = 'workflow.lines.streams'
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    issues.push({
      path: listPath,
      issue: `${listPath} is ${shown(value)}, which is not a list: the project declares no stream.`,
      remediation: `Set ${listPath} to a list of { name, label, milestones? } entries in .saasfoundry.json, or remove it.`
    })
    return []
  }

  const streams: LineStream[] = []
  const names = new Set<string>()
  value.forEach((entry, index) => {
    const path = `${listPath}[${index}]`
    const skipped = (issue: string, remediation: string, at = path) => issues.push({ path: at, issue: `${issue}: the entry is ignored.`, remediation })
    if (!isObject(entry)) {
      skipped(`${path} is ${shown(entry)}, which is not an object`, `Make ${path} an object with a name and a label, or remove it.`)
      return
    }
    const { name, label } = entry
    if (typeof name !== 'string' || !STREAM_NAME_PATTERN.test(name)) {
      skipped(
        `${path}.name is ${shown(name)}, which is not a stream name (lower-case letters and digits, joined by one ".", "_" or "-")`,
        `Give ${path}.name a name such as skylode or skylode-2, in .saasfoundry.json.`,
        `${path}.name`
      )
      return
    }
    if (names.has(name)) {
      skipped(`${path}.name repeats the stream ${shown(name)}`, `Give each stream its own name, or remove ${path}.`, `${path}.name`)
      return
    }
    if (typeof label !== 'string' || label.trim() === '') {
      skipped(`${path}.label is ${shown(label)}, which is not a label`, `Give ${path}.label the label that the tickets of the stream ${shown(name)} carry.`, `${path}.label`)
      return
    }
    names.add(name)
    const milestones = readMilestones(entry.milestones, `${path}.milestones`, issues)
    streams.push({ name, label, ...(milestones === undefined ? {} : { milestones }) })
  })
  return streams
}

/**
 * The line settings of a manifest, with the defaults applied: sync `rebase`, land `merge`, no stream, a milestone
 * line at `milestone/{version}` and a stream line at `stream/{name}`. `manifest` is whatever was parsed from
 * `.saasfoundry.json`, so a block that is not what the schema says (hand-edited) is read as far as it can be: a value
 * that does not hold falls back to its default and comes back in `issues`, the rest of the block is kept. An absent
 * key is the default and is no issue.
 */
export function readLineSettings(manifest: unknown): LineSettingsReading {
  const issues: LineSettingsIssue[] = []
  const workflow = isObject(manifest) ? manifest.workflow : undefined
  const lines = isObject(workflow) ? workflow.lines : undefined
  const naming = isObject(workflow) ? workflow.branchNaming : undefined

  if (lines !== undefined && !isObject(lines)) {
    issues.push({
      path: 'workflow.lines',
      issue: `workflow.lines is ${shown(lines)}, which is not an object: every line setting takes its default.`,
      remediation: 'Make workflow.lines an object with sync, land and streams in .saasfoundry.json, or remove it.'
    })
  }
  if (naming !== undefined && !isObject(naming)) {
    issues.push({
      path: 'workflow.branchNaming',
      issue: `workflow.branchNaming is ${shown(naming)}, which is not an object: the milestone and stream patterns take their default.`,
      remediation: 'Make workflow.branchNaming an object with feature, fix, release, milestone and stream in .saasfoundry.json.'
    })
  }
  const block = isObject(lines) ? lines : {}
  const patterns = isObject(naming) ? naming : {}

  const settings: LineSettings = {
    sync: readMode(block.sync, LINE_SYNC_MODES, DEFAULT_LINE_SYNC, 'workflow.lines.sync', issues),
    land: readMode(block.land, LINE_LAND_MODES, DEFAULT_LINE_LAND, 'workflow.lines.land', issues),
    streams: readStreams(block.streams, issues),
    branchNaming: {
      milestone: readPattern(patterns.milestone, MILESTONE_BRANCH_PATTERN, '{version}', DEFAULT_MILESTONE_BRANCH, 'workflow.branchNaming.milestone', issues),
      stream: readPattern(patterns.stream, STREAM_BRANCH_PATTERN, '{name}', DEFAULT_STREAM_BRANCH, 'workflow.branchNaming.stream', issues)
    }
  }
  return { settings, issues }
}

/** The default `workflow.workingBranch`, which `sf workflow` has always recorded. */
const DEFAULT_WORKING_BRANCH = 'develop'

/** The working branch the manifest names (`workflow.workingBranch`), `develop` when it names none. */
export function workingBranchOf(manifest: unknown): string {
  const workflow = isObject(manifest) ? manifest.workflow : undefined
  const branch = isObject(workflow) ? workflow.workingBranch : undefined
  return typeof branch === 'string' && branch !== '' ? branch : DEFAULT_WORKING_BRANCH
}

/**
 * The branch pattern of a release line (`workflow.branchNaming.release`, `rc-{version}` when absent) and what is wrong with
 * the value the manifest holds. The manifest has always carried this key and never checked it, so a value that does not hold
 * exactly one `{version}` (and no other brace, nor a space) falls back to the default and comes back in `issues`, like the
 * settings of `readLineSettings`. A `branchNaming` that is not an object is that function's issue, not repeated here.
 */
export function readReleasePattern(manifest: unknown): { pattern: string; issues: LineSettingsIssue[] } {
  const workflow = isObject(manifest) ? manifest.workflow : undefined
  const naming = isObject(workflow) ? workflow.branchNaming : undefined
  const issues: LineSettingsIssue[] = []
  const pattern = readPattern(isObject(naming) ? naming.release : undefined, MILESTONE_BRANCH_PATTERN, '{version}', DEFAULT_RELEASE_BRANCH, 'workflow.branchNaming.release', issues)
  return { pattern, issues }
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * What a branch name holds in the place of the one `placeholder` of `pattern` (`{version}` or `{name}`), or `null` when the
 * branch is not that pattern. The match is anchored on both ends and the placeholder takes at least one character: `rc-{version}`
 * matches `rc-1.6.0` (and `rc-feature`, whose capture is not a version: the caller decides what that is) and does not
 * match `arc-1.6.0` or `rc-`. A pattern that does not hold the placeholder exactly once matches nothing.
 */
export function captureFromBranch(pattern: string, placeholder: '{version}' | '{name}', branch: string): string | null {
  const parts = pattern.split(placeholder)
  if (parts.length !== 2) return null
  const match = new RegExp(`^${escapeRegExp(parts[0])}(.+)${escapeRegExp(parts[1])}$`).exec(branch)
  return match === null ? null : match[1]
}

/**
 * The branch of a stream line: the stream pattern (`workflow.branchNaming.stream`) with the stream's `name` for its
 * one `{name}`. Both arguments are what `readLineSettings` returns, and a pattern or a name that is not one of those
 * throws, so that no caller builds a branch from a value the settings refuse. The `{version}` of a milestone or release
 * line is not a name: how it maps to a milestone title belongs to the commands that act on a line.
 */
export function streamBranch(pattern: string, name: string): string {
  if (!STREAM_BRANCH_PATTERN.test(pattern)) throw new Error(`Invalid stream branch pattern ${shown(pattern)}: it must hold exactly one {name} and no other placeholder.`)
  if (!STREAM_NAME_PATTERN.test(name)) throw new Error(`Invalid stream name ${shown(name)}: use lower-case letters and digits, joined by one ".", "_" or "-".`)
  return pattern.replace('{name}', () => name)
}
