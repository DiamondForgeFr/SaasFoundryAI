import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import path from 'node:path'

import { LINES_REMOTE } from './branches'
import { NETWORK_BOUNDS, NO_PROMPT_ENV, WORKTREE_BOUNDS, redact, refusalMessage, runGit, spawnFailure, splitLines, type GitCallOptions } from './git-call'
import type { ForkCheck, MoveGitReads, MoveMergedPullRequest, Pickable } from './move'
import { isAncestor, isPlainBranchName } from './rewrite'

/**
 * The git side of `sf workflow line move` (#1439, FR-LINES-008): what the planner asks of the clone, the detached worktree the new pull request is opened from, and the
 * worktree on the new branch the ticket is reopened from.
 *
 * Everything here reads the refs of origin as the command's own fetch left them (`refs/remotes/origin/<branch>`), never a local branch: a local branch
 * can be anywhere, and the work of a ticket is on origin. Nothing here writes to a branch, a ref or the working tree of the checkout, but the one local branch of
 * `withBranchWorktree`, which exists for the length of one call and is removed with its worktree. The cherry-pick itself runs
 * in the scratch repository of the rewrite engine (`rewrite.ts`, `RewriteSession.cherryPick`), so it never enters the checkout of the developer.
 */

const OBJECT_NAME = /^([0-9a-f]{40}|[0-9a-f]{64})$/

const originRef = (branch: string): string => `refs/remotes/${LINES_REMOTE}/${branch}`

function rev(cwd: string, ref: string, options: GitCallOptions): string | null {
  const run = runGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], options)
  const sha = run.status === 0 ? run.stdout.trim() : ''
  return OBJECT_NAME.test(sha) ? sha : null
}

/** `git patch-id --stable` of a stream of diffs: `[patch id, commit]` per commit, in the order git printed them. `null` when git cannot tell. */
export function patchIdsOf(cwd: string, diffs: string, options: GitCallOptions = {}): Array<[string, string]> | null {
  if (diffs.trim() === '') return []
  const run = spawnSync('git', ['patch-id', '--stable'], {
    cwd,
    env: { ...(options.env ?? process.env), ...NO_PROMPT_ENV },
    input: diffs,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
    timeout: WORKTREE_BOUNDS.timeout,
    killSignal: 'SIGKILL'
  })
  if (run.status !== 0) return null
  return splitLines(run.stdout).flatMap((line): Array<[string, string]> => {
    const [id, commit] = line.split(/\s+/)
    return id !== undefined && commit !== undefined ? [[id, commit]] : []
  })
}

/** The patch ids of the non-merge commits `args` lists (`git log -p --no-merges <args>`), commit by commit; `null` when git cannot tell. */
function logPatchIds(cwd: string, args: string[], options: GitCallOptions): Array<[string, string]> | null {
  const log = runGit(cwd, ['log', '--no-merges', '-p', '--format=commit %H', ...args], { ...options, bounds: WORKTREE_BOUNDS })
  if (log.status !== 0) return null
  return patchIdsOf(cwd, log.stdout, options)
}

/**
 * The answers of git the planner needs, read from origin's refs of this clone.
 *
 * - `forkCheck`: the commit a ticket branch was cut at (its merge base with the line it goes into now) and whether the line it would go into holds it: then a pull
 *   request from the branch into that line shows the commits of the ticket and nothing else. By ancestry, never by content: GitHub lists the commits of a pull request
 *   by ancestry, so a line that holds the same work under other ids would put those commits in the pull request.
 * - `pickable`: the commit of the line that carries a merged pull request as one commit. A squash merge puts the whole diff in one commit; the commit is found by the
 *   patch id of the whole diff of the pull request, among the commits the line took since the merge, so that a line that was rebased since (its commit ids are
 *   new) still gives the commit it holds now. A merge commit or a series of commits does not have the patch of the whole diff, and is refused.
 * - `holds`: whether a branch of origin carries, on top of a base, the patch of each of some commits: the branch a rerun finds is the one this command made.
 */
export function moveGitReads(projectRoot: string, options: GitCallOptions = {}): MoveGitReads {
  return {
    forkCheck(head, source, target): ForkCheck {
      const headSha = rev(projectRoot, originRef(head), options)
      const sourceSha = rev(projectRoot, originRef(source), options)
      const targetSha = rev(projectRoot, originRef(target), options)
      if (headSha === null || sourceSha === null || targetSha === null) return { fork: null, head: headSha, onTarget: null }
      const base = runGit(projectRoot, ['merge-base', headSha, sourceSha], options)
      const fork = base.status === 0 && OBJECT_NAME.test(base.stdout.trim()) ? base.stdout.trim() : null
      if (fork === null) return { fork: null, head: headSha, onTarget: null }
      return { fork, head: headSha, onTarget: isAncestor(projectRoot, fork, targetSha, options) }
    },

    pickable(pullRequest: MoveMergedPullRequest, line: string): Pickable {
      if (pullRequest.patchId === null) return { ok: false, code: 'unknown', detail: `the diff of pull request #${pullRequest.number} could not be read, so its commit cannot be told` }
      const tip = rev(projectRoot, originRef(line), options)
      if (tip === null) return { ok: false, code: 'unknown', detail: `${LINES_REMOTE}/${line} is not a commit this clone knows` }
      // a day before the merge: the commit is dated when GitHub made it, a moment before the pull request says it was merged
      const merged = Date.parse(pullRequest.mergedAt)
      const since = Number.isNaN(merged) ? [] : [`--since=${new Date(merged - 24 * 60 * 60 * 1000).toISOString()}`]
      const found = logPatchIds(projectRoot, [...since, tip], options)
      if (found === null) return { ok: false, code: 'unknown', detail: `the commits of ${line} since pull request #${pullRequest.number} was merged could not be read` }
      const same = found.filter(([id]) => id === pullRequest.patchId)
      if (same.length === 0) return { ok: false, code: 'not-squashed', detail: `no commit of ${line} has the patch of the whole diff of #${pullRequest.number}` }
      // the oldest of the commits that have it: git prints the newest first
      return { ok: true, commit: same[same.length - 1][1] }
    },

    holds(branch, base, commits): boolean | null {
      const baseSha = rev(projectRoot, originRef(base), options)
      const branchSha = rev(projectRoot, originRef(branch), options)
      if (baseSha === null || branchSha === null) return null
      const wanted = logPatchIds(projectRoot, ['--no-walk', ...commits], options)
      const have = logPatchIds(projectRoot, [`${baseSha}..${branchSha}`], options)
      if (wanted === null || have === null || wanted.length !== commits.length) return null
      const present = new Set(have.map(([id]) => id))
      return wanted.every(([id]) => present.has(id))
    }
  }
}

export type WorktreeResult<T> = { ok: true; value: T } | { ok: false; error: string }

type WorktreeOptions = GitCallOptions & { tempRoot?: string }

/**
 * Adds a worktree in a fresh folder of the temporary directory (`add` gives what follows `git worktree add --quiet` for the folder `dir`), runs `use` in it, and
 * removes it. The worktree is never under `.claude/worktrees` or `.codex/worktrees` (where the workflow CLI refuses a command that belongs to the session), and it
 * shares the object store and the configuration of the clone: its remote, its credentials. It is removed in a `finally`, and `git worktree prune` forgets it if the
 * removal could not. `afterRemoval` runs once it is gone.
 */
async function inTemporaryWorktree<T>(
  projectRoot: string,
  add: (dir: string) => string[],
  use: (dir: string) => Promise<T>,
  options: WorktreeOptions,
  afterRemoval: () => void = () => undefined
): Promise<WorktreeResult<T>> {
  const holder = mkdtempSync(path.join(options.tempRoot ?? tmpdir(), 'sf-line-move-'))
  const dir = path.join(holder, 'work')
  try {
    const added = runGit(projectRoot, ['-c', `core.hooksPath=${devNull}`, 'worktree', 'add', '--quiet', ...add(dir)], { ...options, bounds: WORKTREE_BOUNDS })
    if (added.status !== 0) return { ok: false, error: redact(spawnFailure(added) || refusalMessage(added.stderr)) }
    try {
      return { ok: true, value: await use(dir) }
    } finally {
      runGit(projectRoot, ['worktree', 'remove', '--force', dir], { ...options, bounds: WORKTREE_BOUNDS })
      afterRemoval()
    }
  } finally {
    runGit(projectRoot, ['worktree', 'prune'], options)
    rmSync(holder, { recursive: true, force: true })
  }
}

/**
 * Runs `use` in a detached worktree of the checkout at `sha`, then removes it. The new pull request is opened from a checkout whose HEAD is the commit
 * that was pushed (`workflow-cli.sh create-pr --head` checks that origin holds the branch at the HEAD it runs in), and the primary checkout stays on its
 * branch with its files as they were.
 */
export async function withDetachedWorktree<T>(projectRoot: string, sha: string, use: (dir: string) => Promise<T>, options: WorktreeOptions = {}): Promise<WorktreeResult<T>> {
  if (!OBJECT_NAME.test(sha)) return { ok: false, error: `${JSON.stringify(sha)} is not a full commit name` }
  return inTemporaryWorktree(projectRoot, (dir) => ['--detach', dir, sha], use, options)
}

/**
 * Runs `use` in a worktree that has the local branch `branch` checked out at `sha`, then removes the worktree, and the branch when this call made it. The status
 * guards of the workflow CLI (`update-status <ticket> "AI Testing"`) look at the branch they run on: from the primary checkout they find several branches of the ticket
 * (the merged head next to the new one) or none that is theirs, from another ticket's branch they refuse, and from a detached checkout they refuse outright; on a branch of
 * the ticket they check that one against origin. The branch is the one this command pushed: its name is the ticket's own and its commit is the one origin holds.
 *
 * A branch of that name that this clone has already is used as it is when it is at `sha`, and never moved. At any other commit, or when another checkout has it, the
 * call is refused and the caller says what to run by hand.
 */
export async function withBranchWorktree<T>(projectRoot: string, branch: string, sha: string, use: (dir: string) => Promise<T>, options: WorktreeOptions = {}): Promise<WorktreeResult<T>> {
  if (!OBJECT_NAME.test(sha)) return { ok: false, error: `${JSON.stringify(sha)} is not a full commit name` }
  if (!isPlainBranchName(branch)) return { ok: false, error: `${JSON.stringify(branch)} is not a branch name this command checks out` }
  const local = rev(projectRoot, `refs/heads/${branch}`, options)
  if (local !== null && local !== sha) return { ok: false, error: `${branch} of this clone is at ${local.slice(0, 7)}, not at ${sha.slice(0, 7)} where origin has it: it is left as it is` }
  const made = local === null
  return inTemporaryWorktree(
    projectRoot,
    (dir) => (made ? ['-b', branch, dir, sha] : [dir, branch]),
    use,
    options,
    // only the branch this call made, and only while it is still at the commit it was made at
    () => {
      if (made) runGit(projectRoot, ['update-ref', '-d', `refs/heads/${branch}`, sha], options)
    }
  )
}

/** Brings the `origin/<branch>` ref of a branch this run pushed into the clone, so that the commit is known to it (the worktree starts at it). */
export function fetchPushed(projectRoot: string, branch: string, options: GitCallOptions = {}): { ok: true } | { ok: false; error: string } {
  const run = runGit(projectRoot, ['fetch', '--quiet', '--no-tags', LINES_REMOTE, `+refs/heads/${branch}:${originRef(branch)}`], { ...options, bounds: NETWORK_BOUNDS })
  return run.status === 0 ? { ok: true } : { ok: false, error: redact(spawnFailure(run) || refusalMessage(run.stderr)) }
}
