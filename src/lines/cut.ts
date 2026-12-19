import { spawnSync } from 'node:child_process'

import { LOCAL_PROBE_BOUNDS } from '../utils/local-probe-bounds'
import { LINES_REMOTE } from './branches'
import { NETWORK_BOUNDS, NO_PROMPT_ENV, refusalMessage, type GitCallOptions } from './git-call'

export type { GitCallOptions }

/**
 * Cutting a line on origin (#1437, FR-LINES-006): the git side of `sf workflow line create`.
 *
 * A line is cut from what origin has, never from a local branch: commits that were never pushed must not leak into a line others
 * will read. So the commit is `origin/<base>` as of the fetch the command ran, the branch is created by a push of that commit, and
 * **no local branch is created and the checkout never changes branch**: the primary checkout stays on the working branch
 * (AGENTS.md, "Parallel implementation and Git worktrees").
 *
 * The creation is atomic. `--force-with-lease=<ref>:` with an empty expected value means "the ref must not exist", so a line
 * created by someone else meanwhile is refused by git itself, and the caller reports it as already there.
 */

function git(cwd: string, args: string[], options: GitCallOptions, bounds: { timeout: number; killSignal: 'SIGKILL' } = LOCAL_PROBE_BOUNDS) {
  return spawnSync('git', args, { cwd, env: { ...(options.env ?? process.env), ...NO_PROMPT_ENV }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...bounds })
}

/**
 * The URLs `origin` can be known by, the one git uses first: `git remote get-url` expands `url.<base>.insteadOf`, and the URL as
 * configured is what a project that rewrites its remote (a mirror, an SSH alias) wrote for the forge. The caller picks the first
 * that names a repository on the forge.
 */
export function originUrls(cwd: string, options: GitCallOptions = {}): string[] {
  const urls: string[] = []
  for (const args of [
    ['remote', 'get-url', LINES_REMOTE],
    ['config', '--get', `remote.${LINES_REMOTE}.url`]
  ]) {
    const run = git(cwd, args, options)
    const url = run.status === 0 ? run.stdout.trim() : ''
    if (url !== '' && !urls.includes(url)) urls.push(url)
  }
  return urls
}

export type OriginShaResult = { ok: true; sha: string } | { ok: false; error: string }

/** The commit `origin/<base>` points at, as of the last fetch: the commit a line is cut at. */
export function originSha(cwd: string, base: string, options: GitCallOptions = {}): OriginShaResult {
  const run = git(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/${LINES_REMOTE}/${base}^{commit}`], options)
  const sha = run.status === 0 ? run.stdout.trim() : ''
  return /^[0-9a-f]{40,64}$/.test(sha) ? { ok: true, sha } : { ok: false, error: `${LINES_REMOTE}/${base} is not a commit this clone knows: fetch ${LINES_REMOTE}, or publish the branch first` }
}

export type PushOutcome =
  /** The branch did not exist on origin and now points at the commit. */
  | { kind: 'created' }
  /** The branch exists on origin, created by someone else since it was read: nothing was pushed. */
  | { kind: 'exists' }
  | { kind: 'failed'; message: string }

/**
 * Creates `refs/heads/<branch>` on origin at `sha`, and only if it does not exist.
 *
 * `--no-verify`: the push adds no commit (`sha` is one origin already has), so no hook has anything to verify, and a project's
 * `pre-push` runs as a person pushing their own work (it asks questions on a terminal, and its branch guard only knows the ticket
 * and the long-lived names, not the line patterns). The push is the command's own act, named in its plan before it runs.
 */
export function pushNewBranch(cwd: string, sha: string, branch: string, options: GitCallOptions = {}): PushOutcome {
  const ref = `refs/heads/${branch}`
  const run = git(cwd, ['push', '--no-verify', LINES_REMOTE, `${sha}:${ref}`, `--force-with-lease=${ref}:`], options, NETWORK_BOUNDS)
  if (run.status === 0) return { kind: 'created' }
  // refused: the branch may have been created since it was read, and then it is already what the caller wanted
  const listed = git(cwd, ['ls-remote', '--exit-code', LINES_REMOTE, ref], options, NETWORK_BOUNDS)
  if (listed.status === 0) return { kind: 'exists' }
  const error = run.error === undefined ? '' : (run.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'git is not installed or not on the PATH' : run.error.message
  return { kind: 'failed', message: error !== '' ? error : refusalMessage(run.stderr) }
}

/** Brings `origin/<branch>` into this clone, so that `sf workflow line list` sees the new line at once. Nothing else is fetched. */
export function fetchBranch(cwd: string, branch: string, options: GitCallOptions = {}): { ok: true } | { ok: false; error: string } {
  return fetchBranches(cwd, [branch], options)
}

/** Brings `origin/<branch>` of each branch into this clone in one call, so that a run that pushed several branches pays for one round trip. Nothing else is fetched. */
export function fetchBranches(cwd: string, branches: string[], options: GitCallOptions = {}): { ok: true } | { ok: false; error: string } {
  if (branches.length === 0) return { ok: true }
  const run = git(cwd, ['fetch', LINES_REMOTE, ...branches.map((branch) => `+refs/heads/${branch}:refs/remotes/${LINES_REMOTE}/${branch}`)], options, NETWORK_BOUNDS)
  return run.status === 0 ? { ok: true } : { ok: false, error: refusalMessage(run.stderr) }
}
