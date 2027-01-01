import { captureFromBranch, readReleasePattern, workingBranchOf } from './settings'

/**
 * What may be rewritten, and what never is (#1438, FR-LINES-007; read by the guard hook too, #1473): the deny-list of `line sync` and of every command that
 * pushes to a line, as plain functions of the manifest. It lives apart from the git engine (`rewrite.ts`) because the guard hook reads it on every
 * `git push` of an agent, in a process that must start in a few milliseconds: this module loads the settings of the lines and nothing else, where the
 * engine brings the processes, the temporary directories and the history. `rewrite.ts` exports all of it again, so that nothing that imports it changes.
 */

export interface RewritePolicy {
  /** `workflow.workingBranch`. */
  workingBranch: string
  /** `workflow.prTargetBranch`. */
  prTargetBranch: string
  /** `workflow.releaseBranch`. */
  releaseBranch: string
  /** `workflow.branchNaming.release`, with its default applied (`rc-{version}`). */
  releasePattern: string
  /** The default branch of origin (`refs/remotes/origin/HEAD`), `null` when this clone does not know it. */
  defaultBranch: string | null
  /** The branches this run may rewrite: the milestone and stream lines of the report, and the heads of the open pull requests of this repository into them. */
  rewritable: ReadonlySet<string>
}

/** The branches no rewrite ever pushes to, whatever the run was told: a policy without the set of branches it may rewrite. */
export type ProtectionPolicy = Omit<RewritePolicy, 'rewritable'>

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The deny-list of a run from the manifest (`workflow.workingBranch`, `prTargetBranch`, `releaseBranch`, `branchNaming.release`) and what
 * this clone knows of origin's default branch, with the set of branches the run may rewrite. A key the manifest does not carry leaves that
 * name out of the deny-list (the trunk names and `rc-*` stay in it).
 */
export function rewritePolicyFor(manifest: unknown, input: { defaultBranch: string | null; rewritable: Iterable<string> }): RewritePolicy {
  const workflow = isRecord(manifest) && isRecord(manifest.workflow) ? manifest.workflow : {}
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  const workingBranch = workingBranchOf(manifest)
  return {
    workingBranch,
    prTargetBranch: text(workflow.prTargetBranch) || workingBranch,
    releaseBranch: text(workflow.releaseBranch),
    releasePattern: readReleasePattern(manifest).pattern,
    defaultBranch: input.defaultBranch,
    rewritable: new Set(input.rewritable)
  }
}

/** The release lines by their prefix, whatever the pattern of the project says: `rc-*` is a release line for every project of this tool. */
const RELEASE_PREFIX = 'rc-'

/**
 * The names every project treats as a trunk. The manifest and `refs/remotes/origin/HEAD` name them for this project; this is the
 * floor under both, for a clone that does not know its default branch and a manifest that was edited.
 */
const TRUNK_NAMES: readonly string[] = ['main', 'master', 'develop', 'trunk']

/**
 * Why a branch is never rewritten, or `null`: the working branch, the branch pull requests go into, the release branch, the default branch of origin,
 * a trunk name and every release line. `what` says which, for a message that names the branch, and `release` tells a release line from the rest. It is the
 * deny-list half of `rewriteRefusalOf`.
 */
export function protectedRefusalOf(branch: string, policy: ProtectionPolicy): { code: 'protected'; message: string; what: string; release: boolean } | null {
  const named: Array<[string | null, string]> = [
    [policy.workingBranch, 'the working branch'],
    [policy.prTargetBranch, 'the branch pull requests go into (workflow.prTargetBranch)'],
    [policy.releaseBranch, 'the release branch (workflow.releaseBranch)'],
    [policy.defaultBranch, 'the default branch of origin']
  ]
  for (const [name, what] of named) {
    if (name !== null && name !== '' && name === branch) return { code: 'protected', message: `${branch} is ${what}: a line sync never rewrites it.`, what, release: false }
  }
  if (TRUNK_NAMES.includes(branch)) return { code: 'protected', message: `${branch} is a trunk branch: a line sync never rewrites it.`, what: 'a trunk branch', release: false }
  if (branch.startsWith(RELEASE_PREFIX) || captureFromBranch(policy.releasePattern, '{version}', branch) !== null) {
    return { code: 'protected', message: `${branch} is a release line: it is never force-pushed.`, what: 'a release line', release: true }
  }
  return null
}
