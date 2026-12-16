import { readLineSettings, readReleasePattern } from './settings'

/**
 * The branches of the lines in the workflows CI runs from (#1434, FR-LINES-003).
 *
 * A ticket's pull request targets its line (`milestone/1.7.0`, `stream/skylode`, or the release branch) and not only
 * the working branch, so a workflow that lists the working and release branches never runs on it: its required
 * statuses stay pending and nothing can merge. The workflows therefore name the three kinds of line next to those
 * two. They name them as globs derived from the branch patterns of the manifest (`workflow.branchNaming`), never
 * from a literal here, so a project that renamed its patterns follows them.
 */

const PLACEHOLDER = /\{(?:version|name)\}/

/** The characters a workflow filter reads as wildcards or as an escape: a branch pattern means them literally. */
const GLOB_SPECIAL = /[\\*?+[\]!]/g

const escapeGlob = (text: string): string => text.replace(GLOB_SPECIAL, '\\$&')

/**
 * The glob of a branch pattern in a workflow's `branches` filter: the pattern with its one placeholder matching
 * any name. After a `/` the placeholder becomes `**` (`milestone/{version}` is `milestone/**`), anywhere else `*`
 * (`rc-{version}` is `rc-*`), and a character of the pattern that a filter reads as a wildcard is escaped, so the
 * glob matches the branches the pattern names and no others.
 */
export function branchPatternGlob(pattern: string): string {
  const placeholder = PLACEHOLDER.exec(pattern)
  if (!placeholder) throw new Error(`Invalid branch pattern "${pattern}": it must hold one {version} or {name}.`)
  const before = pattern.slice(0, placeholder.index)
  const after = pattern.slice(placeholder.index + placeholder[0].length)
  return `${escapeGlob(before)}${before.endsWith('/') ? '**' : '*'}${escapeGlob(after)}`
}

/**
 * The globs of the lines a project can have besides its working branch: its release line, its milestone lines and its
 * stream lines, in that order, without a repeat. `workflow` is the `workflow` block of the manifest; a pattern it does
 * not hold, or holds in a form the settings refuse, is the default (`rc-{version}`, `milestone/{version}`,
 * `stream/{name}`), as every other reader of the line settings sees it.
 */
export function lineBranchGlobs(workflow: unknown): string[] {
  const manifest = { workflow }
  const { settings } = readLineSettings(manifest)
  const { pattern: release } = readReleasePattern(manifest)
  return [...new Set([release, settings.branchNaming.milestone, settings.branchNaming.stream].map(branchPatternGlob))]
}
