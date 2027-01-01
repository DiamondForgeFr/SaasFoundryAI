import { protectedRefusalOf, rewritePolicyFor } from './rewrite-policy'
import { captureFromBranch, readLineSettings } from './settings'

/**
 * Which branch names are lines, as the guard hook needs to know it (#1473): the one question "is this branch a line, or a branch that is never rewritten?",
 * answered from the manifest alone. `line sync` rewrites the lines under a lease and refuses the branches of its deny-list (`rewrite-policy.ts`); a delegated
 * agent that force-pushes one of them by hand does what the command takes care not to. The hook runs before every `git push` of an agent, in a process
 * that must start in a few milliseconds, so this reads no git ref, no milestone and no forge, and loads nothing but the settings of the lines: the lines
 * are the branches the patterns of the manifest name.
 *
 * That is a superset of the lines `resolveLines` reports, and on purpose: a line is a branch that matches a pattern **and** whose version is an open
 * milestone, and a branch that matches the pattern alone (a stray one, a line another clone created that this one has not fetched, a stream the manifest of
 * the worktree does not declare yet) is rewritten by no agent either. The deny-list is the one `line sync` refuses (`protectedRefusalOf`), the patterns are
 * the ones `readLineSettings` and `readReleasePattern` read, and a spec checks that every line `resolveLines` reports is one here.
 */

export type LineBranchKind = 'milestone' | 'stream' | 'release' | 'protected'

export interface LineBranch {
  kind: LineBranchKind
  /** What it is, for a message that names the branch: `a milestone line`, `a stream line`, `a release line`, `the working branch`… */
  what: string
}

/** What a branch name is: a line or a protected branch, or `undefined` for any other branch (a ticket branch, a branch of a person). */
export type LineBranchReader = (branch: string) => LineBranch | undefined

/**
 * The reader of a project: its working, PR-target and release branches, the trunk names and the release lines of the deny-list of `line sync`, then the
 * branches the milestone and stream patterns of `workflow.branchNaming` name (`milestone/{version}` and `stream/{name}` by default, which also holds every
 * stream `workflow.lines.streams` declares: its branch is the pattern filled with its name). `manifest` is whatever was parsed from `.saasfoundry.json`,
 * or `undefined`: every key is optional and absence is the default, as everywhere the lines are read.
 *
 * The default patterns are read **besides** the ones the manifest names, never instead of them. The manifest is the one of the worktree the agent works in,
 * which the agent can edit: a project that renames its patterns keeps `milestone/*` and `stream/*` protected, and a manifest that was edited to rename them
 * in the worktree lifts nothing. The same holds for the trunk names and `rc-*`, which the deny-list keeps whatever the manifest says.
 *
 * The default branch of origin is not read: it takes a git call, and it is the working, the release or a trunk branch of the project in every layout the
 * harness generates.
 */
export function lineBranchReaderFor(manifest: unknown): LineBranchReader {
  const policy = rewritePolicyFor(manifest, { defaultBranch: null, rewritable: [] })
  const { settings } = readLineSettings(manifest)
  const defaults = readLineSettings(undefined).settings.branchNaming
  const milestones = [...new Set([settings.branchNaming.milestone, defaults.milestone])]
  const streams = [...new Set([settings.branchNaming.stream, defaults.stream])]
  return (branch) => {
    const guarded = protectedRefusalOf(branch, policy)
    if (guarded !== null) return { kind: guarded.release ? 'release' : 'protected', what: guarded.what }
    if (milestones.some((pattern) => captureFromBranch(pattern, '{version}', branch) !== null)) return { kind: 'milestone', what: 'a milestone line' }
    if (streams.some((pattern) => captureFromBranch(pattern, '{name}', branch) !== null)) return { kind: 'stream', what: 'a stream line' }
    return undefined
  }
}
