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
 * the URL origin pushes to, so no remote-tracking ref is moved by it: the caller fetches the branch afterwards.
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
}

/** Arguments of a push that no caller may produce: they rewrite, delete or mirror without a lease on a commit that was read. */
const FORBIDDEN_PUSH_FLAGS = /^(--force|-f|--mirror|--delete|-d|--prune|--no-force-with-lease|--force-if-includes|--tags|--all)(=|$)|^-[a-zA-Z]*f[a-zA-Z]*$/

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

/** The arguments of a push that only ever moves a branch forward: git itself refuses anything else, with no lease and no force. */
export function fastForwardPushArgs(url: string, refs: FastForwardPush[], policy: RewritePolicy): string[] {
  if (refs.length === 0) throw new RewriteRefusal('invalid-name', '', 'A push of no ref.')
  const seen = new Set<string>()
  for (const ref of refs) {
    assertRewritable(ref.branch, policy)
    assertObject(`the new commit of ${ref.branch}`, ref.sha)
    if (seen.has(ref.branch)) throw new RewriteRefusal('invalid-name', ref.branch, `${ref.branch} is in the push twice.`)
    seen.add(ref.branch)
  }
  const args = ['push', '--no-verify', '--atomic', '--porcelain', url, ...refs.map((ref) => `${ref.sha}:refs/heads/${ref.branch}`)]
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

/** The worktrees of this clone, the primary one first, with the branch each has checked out. */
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

export type PushResult = { ok: true } | { ok: false; kind: 'lease' | 'rejected' | 'failed'; message: string }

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
 * What a killed run left: scratch repositories of this checkout whose process is gone (or that are a day old), and the temporary refs of
 * runs whose scratch repository does not exist any more. Never touches another checkout's, nor a run that is still going.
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
  const live = new Set<string>()
  for (const name of entries) {
    const dir = path.join(root, name)
    try {
      const marker = JSON.parse(readFileSync(path.join(dir, MARKER), 'utf8')) as { projectRoot?: unknown; pid?: unknown; createdAt?: unknown }
      if (marker.projectRoot !== projectRoot) continue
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

/** The configuration a scratch git runs with, so that nothing of the user's own changes what a rebase does to a line, and nothing waits for an editor. */
const SCRATCH_CONFIG = [
  'rebase.autoSquash=false',
  'rebase.autoStash=false',
  'rebase.updateRefs=false',
  'rerere.enabled=false',
  'core.editor=true',
  'advice.detachedHead=false',
  'init.defaultBranch=sf-line-sync'
]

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
  // the scratch directory holds the repository (`repo`) and the marker that says whose it is
  const work = path.join(dir, 'repo')
  const config = [NO_HOOKS, ...SCRATCH_CONFIG, ...identity]
  const scratchEnv: NodeJS.ProcessEnv = { ...withoutRepositoryVariables(baseEnv), GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' }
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
    writeFileSync(path.join(dir, MARKER), JSON.stringify({ projectRoot, pid: process.pid, createdAt: Date.now() }))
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
        if (conflict.files.length === 0 && conflict.commit === null) return { kind: 'failed', message: failure(rebased, 'git rebase stopped') }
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
        return { kind: 'conflict', ...conflict }
      }
      const done = tip(request.branch)
      return done === null ? { kind: 'failed', message: `${request.branch} is gone after the merge.` } : { kind: 'ok', tip: done, changed: done !== was }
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
    if (pushed.status === 0) return { ok: true }
    const rejected = splitLines(pushed.stdout).filter((line) => line.startsWith('!'))
    const stale = rejected.some((line) => /stale info|fetch first|remote ref|lease/i.test(line))
    const message = spawnFailure(pushed) || refusalMessage(pushed.stderr)
    if (spawnFailure(pushed) !== '') return { ok: false, kind: 'failed', message }
    if (stale) return { ok: false, kind: 'lease', message: `origin moved since it was read (${message})` }
    return { ok: false, kind: rejected.length > 0 ? 'rejected' : 'failed', message }
  }

  return { ok: true, session }
}

/** The prefix of the scratch directories, for a spec that asserts none is left behind, and for the refs a killed run leaves. */
export const SCRATCH_DIRECTORY_PREFIX = SCRATCH_PREFIX
export const PRIVATE_REF_NAMESPACE = PRIVATE_REF_ROOT
