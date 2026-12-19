import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import path from 'node:path'

import { captureFromBranch, LINES_REMOTE } from './branches'
import { NETWORK_BOUNDS, WORKTREE_BOUNDS, redact, refusalMessage, runGit, spawnFailure, splitLines, type GitCallOptions } from './git-call'
import { workingBranchOf } from './resolve'
import { readReleasePattern } from './settings'

/**
 * The git engine that rewrites branches of a line (#1438, FR-LINES-007; reused by `line move`, #1439, and `line land`, #1440): it rebases
 * or merges in a scratch repository, and pushes the result with an explicit lease. Everything that can lose work is decided here, once.
 *
 * **Where the work happens.** Never in the checkout of the developer, and never on one of their branches. A linked worktree of the
 * checkout would share its `refs/heads`, and `git rebase --update-refs` moves every local branch that points into the range it replays:
 * the developer's own `milestone/1.7.0`, or a branch of theirs that sits in the middle of the line, would be rewritten silently (this was
 * measured, not assumed). So the work is done in a **scratch repository** in the temporary directory of the machine, which reads the
 * commits of the checkout through `objects/info/alternates` and holds no branch but the ones this run creates. The checkout is not
 * entered: its branch, its index and its files never change, and no local branch of it is created, moved or deleted.
 *
 * **What is pushed.** The commits the scratch repository made are fetched into the checkout under `refs/sf-line-sync/<run>/` (a
 * namespace that is no branch and no tag; deleted when the session closes, and pruned at the next run if a kill left some), so that the
 * push runs from the checkout and uses its whole configuration: its credentials, its SSH command, its `url.*.insteadOf`. The push goes to
 * the URL origin pushes to. Whether git then also moves the remote-tracking ref of a branch it pushed depends on its version (a recent one does
 * when the URL is the one of a configured remote, to the commit that was pushed; the ones before leave it): the engine relies on neither, and
 * the caller fetches the branches afterwards.
 *
 * **What is never pushed to** (`assertRewritable`, called on every ref of every push, with no flag or variable that lifts it): the working
 * branch, the PR target, the release branch, the default branch of origin, any release line (`rc-*` and `workflow.branchNaming.release`),
 * and anything that is not a branch this run was told it may rewrite. NFR-LINES-003: the working branch and the release line are never
 * force-pushed, and every rewrite is pushed with `--force-with-lease=<ref>:<sha>` on the commit that was read, never the bare form
 * (which trusts a remote-tracking ref that a background fetch moves), never `--force`, never a `+` refspec.
 */

// ---- what may be rewritten ---------------------------------------------------------------------------------------------------------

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

/** The ticket branch patterns of a project that names none: the two the harness itself generates. */
const DEFAULT_TICKET_BRANCH_PATTERNS: readonly string[] = ['feature/{N}-{description}', 'fix/{N}-{description}']

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Whether a branch is named like the branch of a ticket (`workflow.branchNaming`, the patterns that carry a ticket number `{N}`:
 * `feature/{N}-{description}`, `fix/{N}-{description}`). A pull request from any other branch (a bot's, a person's own) is not a ticket
 * of the line: the sync lists it and does not rewrite what it was not told is a ticket branch. The patterns of the manifest replace the
 * defaults when it has any with a number.
 */
export function ticketBranchMatcher(manifest: unknown): (branch: string) => boolean {
  const workflow = isRecord(manifest) && isRecord(manifest.workflow) ? manifest.workflow : {}
  const naming = isRecord(workflow.branchNaming) ? workflow.branchNaming : {}
  const own = Object.values(naming).filter((value): value is string => typeof value === 'string' && value.includes('{N}'))
  const patterns = own.length > 0 ? own : DEFAULT_TICKET_BRANCH_PATTERNS
  const expressions = patterns.map(
    (pattern) =>
      new RegExp(
        `^${pattern
          .split(/(\{[A-Za-z]+\})/)
          .map((part) => (part === '{N}' ? '\\d+' : /^\{[A-Za-z]+\}$/.test(part) ? '.+' : escapeRegExp(part)))
          .join('')}$`
      )
  )
  return (branch) => expressions.some((expression) => expression.test(branch))
}

/** `ticketBranchMatcher` for a project that names no pattern. */
export const isDefaultTicketBranch = ticketBranchMatcher(undefined)

export const REWRITE_REFUSAL_CODES = ['invalid-name', 'protected', 'not-rewritable'] as const
export type RewriteRefusalCode = (typeof REWRITE_REFUSAL_CODES)[number]

/** Thrown before git runs, when a ref may not be written. A violation is a defect of the caller, never a condition to go on from. */
export class RewriteRefusal extends Error {
  constructor(
    readonly code: RewriteRefusalCode,
    readonly branch: string,
    message: string
  ) {
    super(message)
    this.name = 'RewriteRefusal'
  }
}

/** The release lines by their prefix, whatever the pattern of the project says: `rc-*` is a release line for every project of this tool. */
const RELEASE_PREFIX = 'rc-'

/**
 * The names every project treats as a trunk. The manifest and `refs/remotes/origin/HEAD` name them for this project; this is the
 * floor under both, for a clone that does not know its default branch and a manifest that was edited.
 */
const TRUNK_NAMES: readonly string[] = ['main', 'master', 'develop', 'trunk']

/** A plain branch name: no option, no ref path, no revision syntax, no character git or a terminal treats as special. */
export function isPlainBranchName(name: string): boolean {
  if (name === '' || name.length > 255 || name === 'HEAD' || name.startsWith('-') || name.startsWith('+') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock'))
    return false
  if (name.startsWith('refs/') || name.includes('..') || name.includes('//') || name.includes('@{') || name === '@') return false
  if (/[\u0000- \u007f~^:?*[\\]/.test(name)) return false
  return name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'))
}

/** Why a branch may not be pushed to, or `null`. Pure: the same answer for the plan that lists the rewrites and for the push that makes them. */
export function rewriteRefusalOf(branch: string, policy: RewritePolicy): { code: RewriteRefusalCode; message: string } | null {
  if (!isPlainBranchName(branch)) return { code: 'invalid-name', message: `${JSON.stringify(branch)} is not a branch name a rewrite may push to.` }
  const named: Array<[string | null, string]> = [
    [policy.workingBranch, 'the working branch'],
    [policy.prTargetBranch, 'the branch pull requests go into (workflow.prTargetBranch)'],
    [policy.releaseBranch, 'the release branch (workflow.releaseBranch)'],
    [policy.defaultBranch, 'the default branch of origin']
  ]
  for (const [name, what] of named) {
    if (name !== null && name !== '' && name === branch) return { code: 'protected', message: `${branch} is ${what}: a line sync never rewrites it.` }
  }
  if (TRUNK_NAMES.includes(branch)) return { code: 'protected', message: `${branch} is a trunk branch: a line sync never rewrites it.` }
  if (branch.startsWith(RELEASE_PREFIX) || captureFromBranch(policy.releasePattern, '{version}', branch) !== null) {
    return { code: 'protected', message: `${branch} is a release line: it is never force-pushed.` }
  }
  if (!policy.rewritable.has(branch)) {
    return { code: 'not-rewritable', message: `${branch} is neither a milestone or stream line nor the head of an open pull request into one: this run was not told it may rewrite it.` }
  }
  return null
}

/** Throws a `RewriteRefusal` when `branch` may not be pushed to. */
export function assertRewritable(branch: string, policy: RewritePolicy): void {
  const refusal = rewriteRefusalOf(branch, policy)
  if (refusal !== null) throw new RewriteRefusal(refusal.code, branch, refusal.message)
}

// ---- the pushes: the only two forms there are ----------------------------------------------------------------------------

const OBJECT_NAME = /^([0-9a-f]{40}|[0-9a-f]{64})$/

export interface LeasePush {
  branch: string
  /** The commit the branch becomes. */
  sha: string
  /** The commit origin has now, as read after the fetch: the lease. Never empty: a push that must create a ref is `pushNewBranch`, not a rewrite. */
  expected: string
}

export interface FastForwardPush {
  branch: string
  sha: string
  /** The commit origin has now, as read after the fetch: the lease, so that a merge is pushed only onto the line that was read, never onto one that moved since. */
  expected: string
}

export interface NewBranchPush {
  branch: string
  /** The commit the new branch is created at. */
  sha: string
}

export interface DeletePush {
  branch: string
  /** The commit origin has now, and that was found on the working branch (`line land`, #1440): the lease, so that a line that moved since is never deleted. */
  expected: string
}

/** Arguments of a push that no caller may produce: they rewrite, delete or mirror without a lease on a commit that was read. */
const FORBIDDEN_PUSH_FLAGS = /^(--force|-f|--mirror|--delete|-d|--prune|--no-force-with-lease|--force-if-includes|--tags|--all)(=|$)|^-[a-zA-Z]*f[a-zA-Z]*$/

/** The URL a push goes to is not an option: a remote whose URL starts with `-` would be read by git as one (`--receive-pack=<command>` runs a command). */
function assertPushUrl(url: string): void {
  if (url === '' || url.startsWith('-'))
    throw new RewriteRefusal('invalid-name', url, `The URL origin pushes to (${JSON.stringify(url)}) starts with "-" or is empty: git would read it as an option, and a line sync never pushes there.`)
}

/** The last gate before a push: whatever built the arguments, none of them may force without a lease, delete or mirror. */
function assertSafePushArgs(args: string[]): void {
  for (const arg of args) {
    if (FORBIDDEN_PUSH_FLAGS.test(arg)) throw new RewriteRefusal('invalid-name', arg, `A line sync never pushes with ${arg}.`)
    if (arg.startsWith('+')) throw new RewriteRefusal('invalid-name', arg, 'A line sync never pushes a "+" refspec: a rewrite is pushed with an explicit lease.')
    if (arg === '--force-with-lease') throw new RewriteRefusal('invalid-name', arg, 'A line sync never pushes with a bare --force-with-lease: each ref has its own expected commit.')
  }
}

function assertObject(name: string, sha: string): void {
  if (!OBJECT_NAME.test(sha)) throw new RewriteRefusal('invalid-name', name, `${name} is not a full commit name: ${JSON.stringify(sha)}.`)
}

/**
 * The arguments of the push of a rewrite: one `<sha>:refs/heads/<branch>` per ref and one `--force-with-lease=refs/heads/<branch>:<expected>`
 * per ref, `--atomic` so that a line and the tickets that move with it land together or not at all. Every branch goes through
 * `assertRewritable` first. Exported for the specs that prove what a push can and cannot say.
 */
export function leasePushArgs(url: string, refs: LeasePush[], policy: RewritePolicy): string[] {
  if (refs.length === 0) throw new RewriteRefusal('invalid-name', '', 'A push of no ref.')
  assertPushUrl(url)
  const seen = new Set<string>()
  for (const ref of refs) {
    assertRewritable(ref.branch, policy)
    assertObject(`the new commit of ${ref.branch}`, ref.sha)
    assertObject(`the expected commit of ${ref.branch}`, ref.expected)
    if (seen.has(ref.branch)) throw new RewriteRefusal('invalid-name', ref.branch, `${ref.branch} is in the push twice.`)
    seen.add(ref.branch)
  }
  const args = [
    'push',
    '--no-verify',
    '--atomic',
    '--porcelain',
    url,
    ...refs.map((ref) => `${ref.sha}:refs/heads/${ref.branch}`),
    ...refs.map((ref) => `--force-with-lease=refs/heads/${ref.branch}:${ref.expected}`)
  ]
  assertSafePushArgs(args)
  return args
}

/**
 * The arguments of a push that only ever moves a branch forward: git itself refuses anything else (no force, no `+`). Each ref still carries
 * the lease on the commit that was read, so that a merge is never pushed onto a line that moved since (the lease and the fast-forward rule are two checks, not one).
 */
export function fastForwardPushArgs(url: string, refs: FastForwardPush[], policy: RewritePolicy): string[] {
  if (refs.length === 0) throw new RewriteRefusal('invalid-name', '', 'A push of no ref.')
  assertPushUrl(url)
  const seen = new Set<string>()
  for (const ref of refs) {
    assertRewritable(ref.branch, policy)
    assertObject(`the new commit of ${ref.branch}`, ref.sha)
    assertObject(`the expected commit of ${ref.branch}`, ref.expected)
    if (seen.has(ref.branch)) throw new RewriteRefusal('invalid-name', ref.branch, `${ref.branch} is in the push twice.`)
    seen.add(ref.branch)
  }
  const args = [
    'push',
    '--no-verify',
    '--atomic',
    '--porcelain',
    url,
    ...refs.map((ref) => `${ref.sha}:refs/heads/${ref.branch}`),
    ...refs.map((ref) => `--force-with-lease=refs/heads/${ref.branch}:${ref.expected}`)
  ]
  assertSafePushArgs(args)
  return args
}

/**
 * The arguments of the push that creates a branch (`line move`, #1439): `--force-with-lease=refs/heads/<branch>:` with an empty expected value
 * means "the ref must not exist", so git itself refuses a branch somebody created since it was read, and nothing that exists is ever moved. The
 * branch goes through `assertRewritable` like every other: the deny-list (working, PR-target, release and default branches, every release line)
 * holds for a new name too.
 *
 * `--no-verify`: the commits were replayed from content that was merged and reviewed already, and go to a draft pull request, whose local CI
 * is what validates them. A project's `pre-push` runs as a person pushing their own work (it asks questions on a terminal, and its branch guard
 * only knows the ticket and the long-lived names, not the line patterns).
 */
export function newBranchPushArgs(url: string, ref: NewBranchPush, policy: RewritePolicy): string[] {
  assertPushUrl(url)
  assertRewritable(ref.branch, policy)
  assertObject(`the new commit of ${ref.branch}`, ref.sha)
  const args = ['push', '--no-verify', '--atomic', '--porcelain', url, `${ref.sha}:refs/heads/${ref.branch}`, `--force-with-lease=refs/heads/${ref.branch}:`]
  assertSafePushArgs(args)
  return args
}

/**
 * The arguments of the push that deletes a line once it has landed (`line land`, #1440): the empty-source refspec `:refs/heads/<branch>` (never `--delete`,
 * which `assertSafePushArgs` refuses for every other push) under `--force-with-lease=refs/heads/<branch>:<expected>`, so that git itself refuses to delete a
 * line that has a commit nobody looked at since the one that was found on the working branch. The branch goes through `assertRewritable` like every other: the
 * working branch, the PR target, the release branch, the default branch and every release line are never deleted, whatever the caller asks.
 */
export function deleteLeasePushArgs(url: string, ref: DeletePush, policy: RewritePolicy): string[] {
  assertPushUrl(url)
  assertRewritable(ref.branch, policy)
  assertObject(`the expected commit of ${ref.branch}`, ref.expected)
  const args = ['push', '--no-verify', '--porcelain', url, `:refs/heads/${ref.branch}`, `--force-with-lease=refs/heads/${ref.branch}:${ref.expected}`]
  assertSafePushArgs(args)
  return args
}

// ---- reads of the checkout ------------------------------------------------------------------------------------------------------

/** The version of git, or `null` when it cannot be read. */
export function gitVersion(cwd: string, options: GitCallOptions = {}): { major: number; minor: number; patch: number } | null {
  const run = runGit(cwd, ['--version'], options)
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(run.status === 0 ? run.stdout : '')
  return match === null ? null : { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) }
}

/** `git rebase --update-refs` exists from git 2.38; `--empty=drop` from 2.26. */
export const MIN_GIT_FOR_UPDATE_REFS = { major: 2, minor: 38 } as const

/** Bringing the rewritten commits into the checkout runs `git fetch --no-write-fetch-head`, which exists from git 2.29: a merge sync needs that much, a rebase sync more. */
export const MIN_GIT_FOR_PUBLISH = { major: 2, minor: 29 } as const

export const gitIsAtLeast = (version: { major: number; minor: number } | null, minimum: { major: number; minor: number }): boolean =>
  version !== null && (version.major > minimum.major || (version.major === minimum.major && version.minor >= minimum.minor))

/** Whether this clone is shallow: its history stops short, and nothing is rewritten from a history that is cut. `null` when git cannot tell. */
export function isShallowClone(cwd: string, options: GitCallOptions = {}): boolean | null {
  const run = runGit(cwd, ['rev-parse', '--is-shallow-repository'], options)
  return run.status === 0 ? run.stdout.trim() === 'true' : null
}

/** The default branch origin names (`refs/remotes/origin/HEAD`), `null` when this clone has not recorded one. */
export function readDefaultBranch(cwd: string, options: GitCallOptions = {}): string | null {
  const run = runGit(cwd, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${LINES_REMOTE}/HEAD`], options)
  const prefix = `${LINES_REMOTE}/`
  const name = run.status === 0 ? run.stdout.trim() : ''
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : null
}

/**
 * The default branch origin names, asked of origin itself (`git ls-remote --symref origin HEAD`) for a clone that has no
 * `refs/remotes/origin/HEAD` (`git init` and `git remote add` leave none). `null` when origin does not say: the caller fails closed.
 */
export function readDefaultBranchFromOrigin(cwd: string, options: GitCallOptions = {}): string | null {
  const run = runGit(cwd, ['ls-remote', '--symref', LINES_REMOTE, 'HEAD'], { ...options, bounds: NETWORK_BOUNDS })
  if (run.status !== 0) return null
  const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(run.stdout)
  return match === null ? null : match[1]
}

/** The default branch of origin as this clone knows it, else as origin says it; `null` when neither can tell. */
export function resolveDefaultBranch(cwd: string, options: GitCallOptions = {}): string | null {
  return readDefaultBranch(cwd, options) ?? readDefaultBranchFromOrigin(cwd, options)
}

/** Where a push goes: the URL origin pushes to, with `url.*.insteadOf` applied. */
export function readPushUrl(cwd: string, options: GitCallOptions = {}): string | null {
  const run = runGit(cwd, ['remote', 'get-url', '--push', LINES_REMOTE], options)
  const url = run.status === 0 ? run.stdout.trim() : ''
  return url === '' ? null : url
}

/** Whether `ancestor` is reachable from `descendant`; `null` when git cannot tell. */
export function isAncestor(cwd: string, ancestor: string, descendant: string, options: GitCallOptions = {}): boolean | null {
  const run = runGit(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], options)
  if (run.status === 0) return true
  return run.status === 1 ? false : null
}

/**
 * Which of `commits` no other of them reaches (`git merge-base --independent`): the tips of a stack of branches, in one call. A commit
 * another one holds is stacked under it. `null` when git cannot tell.
 */
export function independentOf(cwd: string, commits: string[], options: GitCallOptions = {}): Set<string> | null {
  if (commits.length === 0) return new Set()
  const run = runGit(cwd, ['merge-base', '--independent', ...commits], options)
  if (run.status !== 0) return null
  return new Set(splitLines(run.stdout))
}

/**
 * The commit `commit` was built on among the earlier incarnations of `ref`, from the reflog of `ref` in this clone
 * (`git merge-base --fork-point`): after `ref` was rewritten, a branch that was built on its old commits has its fork point on the old
 * commit, which the rewritten `ref` no longer holds. `null` when there is none (no reflog, nothing in it that `commit` holds).
 */
export function forkPointOf(cwd: string, ref: string, commit: string, options: GitCallOptions = {}): string | null {
  const run = runGit(cwd, ['merge-base', '--fork-point', ref, commit], options)
  const sha = run.status === 0 ? run.stdout.trim() : ''
  return OBJECT_NAME.test(sha) ? sha : null
}

/** How many commits `line` has over `before` by content (what a rebase would replay, patch-equal commits and merges left out); `null` when git cannot tell. */
export function replayCount(cwd: string, before: string, line: string, options: GitCallOptions = {}): number | null {
  const run = runGit(cwd, ['rev-list', '--count', '--right-only', '--cherry-pick', '--no-merges', `${before}...${line}`], options)
  const count = run.status === 0 ? Number(run.stdout.trim()) : Number.NaN
  return Number.isInteger(count) ? count : null
}

/** The commit a ref names in `cwd`, `null` when it names none. */
export function revParse(cwd: string, rev: string, options: GitCallOptions = {}): string | null {
  const run = runGit(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], options)
  const sha = run.status === 0 ? run.stdout.trim() : ''
  return OBJECT_NAME.test(sha) ? sha : null
}

export interface LocalWorktree {
  path: string
  /** The branch checked out there, `null` for a detached HEAD. */
  branch: string | null
}

/**
 * The branch a worktree is in the middle of rebasing: during a rebase HEAD is detached, so `git worktree list` says no branch, and the
 * branch is only in `rebase-merge/head-name` or `rebase-apply/head-name` of the worktree's git directory. `null` when it is in none.
 */
function rebasingBranch(path_: string, options: GitCallOptions): string | null {
  const gitDir = runGit(path_, ['rev-parse', '--absolute-git-dir'], options)
  if (gitDir.status !== 0) return null
  for (const kind of ['rebase-merge', 'rebase-apply']) {
    try {
      const name = readFileSync(path.join(gitDir.stdout.trim(), kind, 'head-name'), 'utf8').trim()
      if (name.startsWith('refs/heads/')) return name.slice('refs/heads/'.length)
    } catch {
      // no rebase of this kind in progress
    }
  }
  return null
}

/**
 * The worktrees of this clone, the primary one first, with the branch each has checked out. A worktree in the middle of a rebase has the
 * branch it is rebasing: it is somebody's work in progress as much as one that is on the branch, and the sync leaves it alone.
 */
export function readWorktrees(cwd: string, options: GitCallOptions = {}): LocalWorktree[] | null {
  const run = runGit(cwd, ['worktree', 'list', '--porcelain'], options)
  if (run.status !== 0) return null
  const worktrees: LocalWorktree[] = []
  let current: LocalWorktree | null = null
  for (const line of run.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), branch: null }
      worktrees.push(current)
    } else if (line.startsWith('branch ') && current !== null) {
      current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '')
    }
  }
  for (const worktree of worktrees) {
    if (worktree.branch === null) worktree.branch = rebasingBranch(worktree.path, options)
  }
  return worktrees
}

// ---- the session ------------------------------------------------------------------------------------------------------------------

export interface MovedRef {
  branch: string
  from: string
  to: string
}

export type RebaseResult = { kind: 'ok'; tip: string; moved: MovedRef[] } | { kind: 'conflict'; files: string[]; commit: string | null; subject: string | null } | { kind: 'failed'; message: string }

export type MergeResult = { kind: 'ok'; tip: string; changed: boolean } | { kind: 'conflict'; files: string[]; commit: string | null; subject: string | null } | { kind: 'failed'; message: string }

export type CherryPickResult = { kind: 'ok'; tip: string } | { kind: 'conflict'; files: string[]; commit: string | null; subject: string | null } | { kind: 'failed'; message: string }

export type PushResult = { ok: true } | { ok: false; kind: 'lease' | 'rejected' | 'failed'; message: string }

export interface CherryPickRequest {
  /** The branch to make: it does not exist in the session yet. */
  branch: string
  /** The commit it starts at (the tip of the line the work goes to, as origin has it). */
  onto: string
  /** The commits applied on it, in order, each with `-x` so that its message names the commit it came from. Merge commits are never given. */
  commits: string[]
}

export interface RebaseRequest {
  /** A branch of the session (`seed` made it). */
  branch: string
  /** The commit the branch is replayed onto. */
  onto: string
  /**
   * The commit the branch was built on: the commits `upstream..branch` are replayed, and nothing else. Absent, git replays what the branch
   * has over `onto` and drops by content (patch id) what `onto` already holds, which is what a resume after a stop needs.
   */
  upstream?: string
  /** Carries the branches stacked under `branch` along (`--update-refs`). The default. */
  updateRefs?: boolean
}

export interface MergeRequest {
  /** A branch of the session. */
  branch: string
  /** The commit merged into it. */
  from: string
  message: string
}

export interface OpenRewriteOptions extends GitCallOptions {
  /** The checkout the commits come from and the pushes run in. */
  projectRoot: string
  policy: RewritePolicy
  /** Where the scratch repository is made; the temporary directory of the machine by default. */
  tempRoot?: string
  /** Called right before a push runs, with the refs it names: a spec uses it to move origin under a lease. */
  beforePush?: (branches: string[]) => void
}

export interface RewriteSession {
  /** The scratch repository. */
  readonly dir: string
  readonly policy: RewritePolicy
  /** Creates the branch of the session at a commit of the checkout. */
  seed(branch: string, sha: string): { ok: true } | { ok: false; message: string }
  /** The commit a branch of the session is at. */
  tip(branch: string): string | null
  rebase(request: RebaseRequest): RebaseResult
  merge(request: MergeRequest): MergeResult
  /** Makes a branch at `onto` and applies commits on it (`git cherry-pick -x`); a conflict is aborted and reported, the branch is left where it was. */
  cherryPick(request: CherryPickRequest): CherryPickResult
  /** Creates a branch of the session on origin, only if it does not exist there (the lease of an empty expected value). The commits come from `tip`. */
  pushNewBranch(ref: NewBranchPush): PushResult
  /** Pushes rewritten branches, all or none, each with its lease. The commits come from `tip`. */
  pushLeases(refs: LeasePush[]): PushResult
  /** Pushes branches that move forward only. */
  pushFastForward(refs: FastForwardPush[]): PushResult
  /** Removes the scratch repository and the temporary refs. Idempotent. */
  close(): void
}

/** `core.hooksPath` that names no directory: no hook of the checkout, of its `.husky` or of the user's global configuration runs for a call of this engine. */
const NO_HOOKS = `core.hooksPath=${devNull}`

const MARKER = 'sf-line-sync.json'
const SCRATCH_PREFIX = 'sf-line-sync-'
const PRIVATE_REF_ROOT = 'refs/sf-line-sync'
const STALE_AFTER_MS = 24 * 60 * 60 * 1000

/** Git variables that point git somewhere else than the directory it runs in: a hook or a wrapper may have set them. */
const REPOSITORY_VARIABLES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX']

const alive = (pid: unknown): boolean => {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * The repository a checkout belongs to: its common git directory, the same for the primary checkout and for every linked worktree (a run in
 * a worktree must prune what a run in the primary checkout left, and the refs `refs/sf-line-sync/` it prunes are the repository's, not the
 * worktree's). The path of the checkout is the fallback when git cannot tell.
 */
function repositoryOf(projectRoot: string, env: NodeJS.ProcessEnv | undefined): string {
  const run = runGit(projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { env })
  const found = run.status === 0 ? run.stdout.trim() : ''
  if (found !== '') {
    try {
      return realpathSync(found)
    } catch {
      return found
    }
  }
  return projectRoot
}

/**
 * What a killed run left: scratch repositories of this repository whose process is gone (or that are a day old), and the temporary refs of
 * runs whose scratch repository does not exist any more. Never touches another repository's, nor a run that is still going.
 */
export function pruneStaleRewrites(projectRoot: string, options: { tempRoot?: string; env?: NodeJS.ProcessEnv; now?: number } = {}): void {
  const root = options.tempRoot ?? tmpdir()
  const now = options.now ?? Date.now()
  let entries: string[] = []
  try {
    entries = readdirSync(root).filter((name) => name.startsWith(SCRATCH_PREFIX))
  } catch {
    entries = []
  }
  const repository = repositoryOf(projectRoot, options.env)
  const live = new Set<string>()
  for (const name of entries) {
    const dir = path.join(root, name)
    try {
      const marker = JSON.parse(readFileSync(path.join(dir, MARKER), 'utf8')) as { repository?: unknown; pid?: unknown; createdAt?: unknown }
      if (marker.repository !== repository) continue
      const age = typeof marker.createdAt === 'number' ? now - marker.createdAt : Number.POSITIVE_INFINITY
      if (alive(marker.pid) && age < STALE_AFTER_MS) {
        live.add(name.slice(SCRATCH_PREFIX.length))
        continue
      }
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // not ours to read, or already gone: leave it
    }
  }
  const listed = runGit(projectRoot, ['for-each-ref', '--format=%(refname)', `${PRIVATE_REF_ROOT}/`], { env: options.env })
  if (listed.status !== 0) return
  for (const ref of splitLines(listed.stdout)) {
    const run = ref.slice(`${PRIVATE_REF_ROOT}/`.length).split('/')[0]
    if (!live.has(run)) runGit(projectRoot, ['-c', NO_HOOKS, 'update-ref', '-d', ref], { env: options.env })
  }
}

const withoutRepositoryVariables = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const clean: NodeJS.ProcessEnv = { ...env }
  for (const name of REPOSITORY_VARIABLES) delete clean[name]
  return clean
}

/**
 * The configuration a scratch git runs with, so that nothing of the user's own changes what a rebase does to a line, and nothing waits for an
 * editor, a signer or a background job. `commit.gpgsign=false` is the one that matters most: a signer that fails (a locked agent, no key on
 * this machine) stops a rebase at its first commit with no file in conflict, and one that prompts holds it until its bound. The commits a
 * sync replays are therefore **not signed** (the docs say so, and a refusal of origin for it names it).
 */
const SCRATCH_CONFIG = [
  'rebase.autoSquash=false',
  'rebase.autoStash=false',
  'rebase.updateRefs=false',
  'rerere.enabled=false',
  'core.editor=true',
  'advice.detachedHead=false',
  'init.defaultBranch=sf-line-sync',
  'commit.gpgsign=false',
  'tag.gpgsign=false',
  'gc.auto=0',
  'maintenance.auto=false',
  'core.fsmonitor=false'
]

/**
 * What a scratch git reads of the machine: not the system configuration, not the user's global one (a `commit.gpgsign=true`, a `rebase.*`,
 * an `includeIf` that names a signer), and no LFS download while a file is checked out. The identity of the commits is copied from the
 * checkout into `-c`, so it does not depend on the global file; `GIT_CONFIG_GLOBAL` is read by git 2.32 and later, and the `-c` entries above
 * carry what matters for the older ones.
 */
const SCRATCH_ENVIRONMENT: NodeJS.ProcessEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_LFS_SKIP_SMUDGE: '1' }

/**
 * Opens the scratch repository of one run. `ok: false` says why it cannot be opened (a shallow clone, no push URL, git too old to be read).
 * The caller closes it in a `finally`.
 */
export function openRewriteSession(options: OpenRewriteOptions): { ok: true; session: RewriteSession } | { ok: false; error: string } {
  const { projectRoot, policy } = options
  const baseEnv = options.env ?? process.env
  const primary = (args: string[], extra: { bounds?: typeof NETWORK_BOUNDS; extraEnv?: NodeJS.ProcessEnv } = {}) => runGit(projectRoot, args, { env: baseEnv, ...extra })

  const shallow = primary(['rev-parse', '--is-shallow-repository'])
  if (shallow.status !== 0) return { ok: false, error: `${projectRoot} is not a git repository` }
  if (shallow.stdout.trim() === 'true') return { ok: false, error: 'This clone is shallow, and a rewrite needs the whole history of the lines: run git fetch --unshallow first.' }
  // the common object store: a linked worktree has its own git directory, and its objects are the repository's
  const objects = primary(['rev-parse', '--path-format=absolute', '--git-path', 'objects'])
  const relative = objects.status === 0 ? objects : primary(['rev-parse', '--git-path', 'objects'])
  const found = relative.status === 0 ? relative.stdout.trim() : ''
  const objectsDir = found === '' ? '' : path.resolve(projectRoot, found)
  if (objectsDir === '' || !existsSync(objectsDir)) return { ok: false, error: 'The object store of this clone cannot be found.' }
  const pushUrl = readPushUrl(projectRoot, { env: baseEnv })
  if (pushUrl === null) return { ok: false, error: `This repository has no remote called ${LINES_REMOTE} to push to.` }
  if (pushUrl.startsWith('-')) return { ok: false, error: `The URL origin pushes to starts with "-": git would read it as an option, and a line sync never pushes there.` }

  // the identity of the commits a rebase makes is the one of the checkout: its own configuration, which the scratch repository does not read
  const identity = ['user.name', 'user.email'].flatMap((key) => {
    const value = primary(['config', '--get', key])
    return value.status === 0 && value.stdout.trim() !== '' ? [`${key}=${value.stdout.trim()}`] : []
  })

  const root = options.tempRoot ?? tmpdir()
  let dir: string
  try {
    mkdirSync(root, { recursive: true })
    dir = realpathSync(mkdtempSync(path.join(root, SCRATCH_PREFIX)))
  } catch (error) {
    return { ok: false, error: `The scratch directory of the rewrite could not be made: ${error instanceof Error ? error.message : String(error)}` }
  }
  const run = path.basename(dir).slice(SCRATCH_PREFIX.length)
  // the scratch directory holds the repository (`repo`) and the marker that says whose it is: the marker is written first, so that a run killed
  // at any later point leaves a directory the next run knows to be its own and removes
  const work = path.join(dir, 'repo')
  try {
    writeFileSync(path.join(dir, MARKER), JSON.stringify({ repository: repositoryOf(projectRoot, baseEnv), projectRoot, pid: process.pid, createdAt: Date.now() }))
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    return { ok: false, error: `The scratch repository of the rewrite could not be made: ${error instanceof Error ? error.message : String(error)}` }
  }
  const config = [NO_HOOKS, ...SCRATCH_CONFIG, ...identity]
  const scratchEnv: NodeJS.ProcessEnv = {
    ...withoutRepositoryVariables(baseEnv),
    ...SCRATCH_ENVIRONMENT,
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
    GIT_TERMINAL_PROMPT: '0'
  }
  const scratch = (args: string[], bounds = WORKTREE_BOUNDS) => runGit(work, [...config.flatMap((entry) => ['-c', entry]), ...args], { env: scratchEnv, bounds })
  const privateRefs = new Set<string>()
  let closed = false

  const close = (): void => {
    if (closed) return
    closed = true
    for (const ref of privateRefs) runGit(projectRoot, ['-c', NO_HOOKS, 'update-ref', '-d', ref], { env: baseEnv })
    privateRefs.clear()
    rmSync(dir, { recursive: true, force: true })
  }

  try {
    mkdirSync(work)
    const initialised = runGit(work, ['-c', 'init.defaultBranch=sf-line-sync', 'init', '--quiet', '--template='], { env: scratchEnv })
    if (initialised.status !== 0) throw new Error(refusalMessage(initialised.stderr) || spawnFailure(initialised) || 'git init failed')
    mkdirSync(path.join(work, '.git', 'objects', 'info'), { recursive: true })
    writeFileSync(path.join(work, '.git', 'objects', 'info', 'alternates'), `${objectsDir}\n`)
  } catch (error) {
    close()
    return { ok: false, error: `The scratch repository of the rewrite could not be made: ${error instanceof Error ? error.message : String(error)}` }
  }

  const tip = (branch: string): string | null => {
    const found = scratch(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], NETWORK_BOUNDS)
    const sha = found.status === 0 ? found.stdout.trim() : ''
    return OBJECT_NAME.test(sha) ? sha : null
  }

  const heads = (): Map<string, string> => {
    const listed = scratch(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'])
    const map = new Map<string, string>()
    for (const line of splitLines(listed.stdout)) {
      const [name, sha] = line.split(' ')
      if (name !== undefined && sha !== undefined) map.set(name, sha)
    }
    return map
  }

  const conflictOf = (commitRef: string): { files: string[]; commit: string | null; subject: string | null } => {
    const files = splitLines(scratch(['diff', '--name-only', '--diff-filter=U']).stdout)
    const found = scratch(['rev-parse', '--verify', '--quiet', commitRef])
    const commit = found.status === 0 && OBJECT_NAME.test(found.stdout.trim()) ? found.stdout.trim() : null
    const subject = commit === null ? null : (splitLines(scratch(['log', '-1', '--format=%s', commit]).stdout)[0] ?? null)
    return { files, commit, subject }
  }

  const failure = (result: { stderr: string; error?: Error }, fallback: string): string => redact(spawnFailure(result) || splitLines(result.stderr).slice(0, 3).join(' / ') || fallback)

  const session: RewriteSession = {
    dir,
    policy,

    seed(branch, sha) {
      try {
        assertRewritable(branch, policy)
        assertObject(`the commit of ${branch}`, sha)
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
      const exists = scratch(['cat-file', '-e', `${sha}^{commit}`], NETWORK_BOUNDS)
      if (exists.status !== 0) return { ok: false, message: `${branch}: this clone does not have the commit ${sha.slice(0, 7)}: fetch origin and run the command again.` }
      const made = scratch(['update-ref', `refs/heads/${branch}`, sha])
      return made.status === 0 ? { ok: true } : { ok: false, message: failure(made, `${branch} could not be made`) }
    },

    tip,

    rebase(request) {
      try {
        assertObject('the commit to rebase onto', request.onto)
        if (request.upstream !== undefined) assertObject('the commit the branch was built on', request.upstream)
      } catch (error) {
        return { kind: 'failed', message: error instanceof Error ? error.message : String(error) }
      }
      if (tip(request.branch) === null) return { kind: 'failed', message: `${request.branch} is not a branch of this run.` }
      // an empty repository has no HEAD to leave: start from the commit the branch goes onto
      if (scratch(['rev-parse', '--verify', '--quiet', 'HEAD']).status !== 0) {
        const started = scratch(['checkout', '--quiet', '--detach', request.onto])
        if (started.status !== 0) return { kind: 'failed', message: failure(started, `${request.onto.slice(0, 7)} could not be checked out`) }
      }
      const before = heads()
      const args = [
        'rebase',
        ...(request.updateRefs === false ? [] : ['--update-refs']),
        '--empty=drop',
        ...(request.upstream === undefined ? [request.onto] : ['--onto', request.onto, request.upstream]),
        request.branch
      ]
      const rebased = scratch(args)
      if (rebased.status !== 0) {
        const inProgress = existsSync(path.join(work, '.git', 'rebase-merge')) || existsSync(path.join(work, '.git', 'rebase-apply'))
        if (!inProgress) return { kind: 'failed', message: failure(rebased, 'git rebase failed') }
        const conflict = conflictOf('REBASE_HEAD')
        scratch(['rebase', '--abort'])
        // a stop with no file in conflict is not one: a signer, a hook or a filter refused, and git's own words say which
        if (conflict.files.length === 0) return { kind: 'failed', message: failure(rebased, 'git rebase stopped') }
        return { kind: 'conflict', ...conflict }
      }
      const after = heads()
      const moved: MovedRef[] = []
      for (const [branch, to] of after) {
        const from = before.get(branch)
        if (from !== undefined && from !== to) moved.push({ branch, from, to })
      }
      const done = tip(request.branch)
      return done === null ? { kind: 'failed', message: `${request.branch} is gone after the rebase.` } : { kind: 'ok', tip: done, moved }
    },

    merge(request) {
      try {
        assertObject('the commit to merge', request.from)
      } catch (error) {
        return { kind: 'failed', message: error instanceof Error ? error.message : String(error) }
      }
      const was = tip(request.branch)
      if (was === null) return { kind: 'failed', message: `${request.branch} is not a branch of this run.` }
      const switched = scratch(['checkout', '--quiet', request.branch])
      if (switched.status !== 0) return { kind: 'failed', message: failure(switched, `${request.branch} could not be checked out`) }
      const merged = scratch(['merge', '--no-ff', '--no-edit', '-m', request.message, request.from])
      if (merged.status !== 0) {
        if (!existsSync(path.join(work, '.git', 'MERGE_HEAD'))) return { kind: 'failed', message: failure(merged, 'git merge failed') }
        const conflict = conflictOf('MERGE_HEAD')
        scratch(['merge', '--abort'])
        if (conflict.files.length === 0) return { kind: 'failed', message: failure(merged, 'git merge stopped') }
        // `commit` is the commit being merged in (the tip of the line before): a merge conflicts as a whole, there is no one commit that does not apply
        return { kind: 'conflict', ...conflict }
      }
      const done = tip(request.branch)
      return done === null ? { kind: 'failed', message: `${request.branch} is gone after the merge.` } : { kind: 'ok', tip: done, changed: done !== was }
    },

    cherryPick(request) {
      try {
        assertObject('the commit to start from', request.onto)
        for (const commit of request.commits) assertObject('the commit to apply', commit)
      } catch (error) {
        return { kind: 'failed', message: error instanceof Error ? error.message : String(error) }
      }
      if (request.commits.length === 0) return { kind: 'failed', message: 'There is no commit to apply.' }
      const seeded = session.seed(request.branch, request.onto)
      if (!seeded.ok) return { kind: 'failed', message: seeded.message }
      const switched = scratch(['checkout', '--quiet', request.branch])
      if (switched.status !== 0) return { kind: 'failed', message: failure(switched, `${request.branch} could not be checked out`) }
      for (const commit of request.commits) {
        const picked = scratch(['cherry-pick', '-x', commit])
        if (picked.status === 0) continue
        if (!existsSync(path.join(work, '.git', 'CHERRY_PICK_HEAD'))) return { kind: 'failed', message: failure(picked, 'git cherry-pick failed') }
        const conflict = conflictOf('CHERRY_PICK_HEAD')
        scratch(['cherry-pick', '--abort'])
        // a stop with no file in conflict is not one: an empty pick (the change is there already), a signer, a hook or a filter refused
        if (conflict.files.length === 0) return { kind: 'failed', message: failure(picked, 'git cherry-pick stopped') }
        return { kind: 'conflict', ...conflict }
      }
      const done = tip(request.branch)
      return done === null ? { kind: 'failed', message: `${request.branch} is gone after the cherry-pick.` } : { kind: 'ok', tip: done }
    },

    pushNewBranch(ref) {
      return publish([ref], () => newBranchPushArgs(pushUrl, ref, policy))
    },

    pushLeases(refs) {
      return publish(refs, () => leasePushArgs(pushUrl, refs, policy))
    },

    pushFastForward(refs) {
      return publish(refs, () => fastForwardPushArgs(pushUrl, refs, policy))
    },

    close
  }

  /** Brings the commits of the scratch repository into the checkout under a private ref, then pushes them from there. */
  function publish(refs: Array<{ branch: string; sha: string }>, build: () => string[]): PushResult {
    let args: string[]
    try {
      args = build()
    } catch (error) {
      return { ok: false, kind: 'failed', message: error instanceof Error ? error.message : String(error) }
    }
    for (const ref of refs) {
      if (tip(ref.branch) !== ref.sha) return { ok: false, kind: 'failed', message: `${ref.branch} is not at ${ref.sha.slice(0, 7)} in this run: nothing was pushed.` }
    }
    // a FETCH into a private ref, which is forced so that a branch pushed twice in one run can move it: it is no push, and no branch of the checkout
    const refspecs = refs.map((ref) => {
      const target = `${PRIVATE_REF_ROOT}/${run}/${ref.branch}`
      privateRefs.add(target)
      return `+refs/heads/${ref.branch}:${target}`
    })
    const fetched = runGit(projectRoot, ['-c', NO_HOOKS, 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', work, ...refspecs], {
      env: { ...baseEnv, GIT_TERMINAL_PROMPT: '0' },
      bounds: NETWORK_BOUNDS
    })
    if (fetched.status !== 0) return { ok: false, kind: 'failed', message: `The rewritten commits could not be brought into this clone: ${failure(fetched, 'git fetch failed')}` }

    options.beforePush?.(refs.map((ref) => ref.branch))
    const pushed = runGit(projectRoot, ['-c', NO_HOOKS, ...args], { env: { ...baseEnv, GIT_TERMINAL_PROMPT: '0' }, bounds: NETWORK_BOUNDS })
    return pushResultOf(pushed)
  }

  return { ok: true, session }
}

/** What a push that ran came to: done, refused because origin moved under the lease, refused by a rule of origin, or not run at all. */
function pushResultOf(pushed: ReturnType<typeof runGit>): PushResult {
  if (pushed.status === 0) return { ok: true }
  const rejected = splitLines(pushed.stdout).filter((line) => line.startsWith('!'))
  const stale = rejected.some((line) => /stale info|fetch first|remote ref|lease/i.test(line))
  const message = spawnFailure(pushed) || refusalMessage(pushed.stderr)
  if (spawnFailure(pushed) !== '') return { ok: false, kind: 'failed', message }
  if (stale) return { ok: false, kind: 'lease', message: `origin moved since it was read (${message})` }
  // the commits a sync replays are new commits, and unsigned: a rule that wants every commit signed refuses them, and says so in its own words
  const unsigned = /signature|signed|verified/i.test(`${message} ${pushed.stdout} ${pushed.stderr}`)
  return {
    ok: false,
    kind: rejected.length > 0 ? 'rejected' : 'failed',
    message: unsigned ? `${message} (the commits a sync replays are not signed: a rule that requires signed commits refuses them)` : message
  }
}

export interface DeleteBranchOptions extends GitCallOptions {
  /** Called right before the push runs, with the branch it deletes: a spec uses it to move origin under the lease. */
  beforePush?: (branch: string) => void
}

/**
 * Deletes a line on origin (`line land`, #1440), from the checkout and with its configuration (credentials, SSH command, `url.*.insteadOf`), under the
 * lease of the commit that was found on the working branch. Nothing is rewritten, so there is no scratch repository: the push deletes a ref and names no
 * object. A line that moved since is refused by git (`kind: 'lease'`), and so is one a rule of origin protects from deletion (`kind: 'rejected'`).
 */
export function deleteBranchOnOrigin(projectRoot: string, ref: DeletePush, policy: RewritePolicy, options: DeleteBranchOptions = {}): PushResult {
  const env = options.env ?? process.env
  const url = readPushUrl(projectRoot, { env })
  if (url === null) return { ok: false, kind: 'failed', message: `This repository has no remote called ${LINES_REMOTE} to push to.` }
  let args: string[]
  try {
    args = deleteLeasePushArgs(url, ref, policy)
  } catch (error) {
    return { ok: false, kind: 'failed', message: error instanceof Error ? error.message : String(error) }
  }
  options.beforePush?.(ref.branch)
  return pushResultOf(runGit(projectRoot, ['-c', NO_HOOKS, ...args], { env: { ...env, GIT_TERMINAL_PROMPT: '0' }, bounds: NETWORK_BOUNDS }))
}

/** The prefix of the scratch directories, for a spec that asserts none is left behind, and for the refs a killed run leaves. */
export const SCRATCH_DIRECTORY_PREFIX = SCRATCH_PREFIX
export const PRIVATE_REF_NAMESPACE = PRIVATE_REF_ROOT
