import { spawnSync } from 'node:child_process'

import { LOCAL_PROBE_BOUNDS } from '../utils/local-probe-bounds'
import { NO_PROMPT_ENV } from './git-call'

/**
 * The branches the lines are read from (#1433, FR-LINES-002): the local branches and the ones of `origin`, as git has them.
 *
 * The lines themselves are never stored (`src/lines/settings.ts`): a release, a milestone or a stream is a branch. So this
 * reads the refs and nothing more, and **never fetches** unless asked: a command that lists lines must not reach the
 * network, and a ref that was not fetched is exactly what `--fetch` is there to bring.
 */

/** The remote the lines are read from. A project that names its remote otherwise has no remote lines. */
export const LINES_REMOTE = 'origin'

/** Where a branch is: in this clone, or on `origin` (as of the last fetch). */
export const BRANCH_PLACES = ['local', LINES_REMOTE] as const
export type BranchPlace = (typeof BRANCH_PLACES)[number]

export interface BranchRef {
  name: string
  /** `local` first, then `origin`; never empty. */
  where: BranchPlace[]
}

export interface BranchesRead {
  /** `origin` when the repository has that remote, `null` when it has none (only the local branches are read). */
  remote: typeof LINES_REMOTE | null
  /** Sorted by name. */
  refs: BranchRef[]
  /** Set when `fetch` was asked and failed: the refs are what the clone already had. */
  fetchError?: string
}

export type BranchesResult = { ok: true; read: BranchesRead } | { ok: false; error: string }

export interface ReadBranchesOptions {
  /** Run `git fetch --prune origin` first: it is the only thing here that reaches the network. */
  fetch?: boolean
  /** The environment of the git commands; the process's own by default. A spec gives its sandbox's. */
  env?: NodeJS.ProcessEnv
}

/** A fetch reaches the network: it gets more time than the local probes, and still a bound. */
const FETCH_BOUNDS = { timeout: 120_000, killSignal: 'SIGKILL' } as const

const firstLine = (text: string): string => text.trim().split('\n')[0] ?? ''

/** The branches of the repository `cwd` is in, or why they cannot be read. */
export function readBranches(cwd: string, options: ReadBranchesOptions = {}): BranchesResult {
  const run = (args: string[], bounds: { timeout: number; killSignal: 'SIGKILL' } = LOCAL_PROBE_BOUNDS) =>
    spawnSync('git', args, { cwd, env: { ...(options.env ?? process.env), ...NO_PROMPT_ENV }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...bounds })

  const inside = run(['rev-parse', '--is-inside-work-tree'])
  if (inside.error !== undefined && (inside.error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, error: 'git is not installed or not on the PATH' }
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') return { ok: false, error: `${cwd} is not inside a git working tree` }

  const remotes = run(['remote'])
  const remote = remotes.status === 0 && remotes.stdout.split('\n').includes(LINES_REMOTE) ? LINES_REMOTE : null

  let fetchError: string | undefined
  if (options.fetch === true && remote !== null) {
    const fetched = run(['fetch', '--prune', LINES_REMOTE], FETCH_BOUNDS)
    if (fetched.status !== 0) fetchError = firstLine(fetched.stderr) || `git fetch exited with ${fetched.status ?? 'a signal'}`
  }

  const refspecs = ['refs/heads', ...(remote === null ? [] : [`refs/remotes/${LINES_REMOTE}`])]
  const listed = run(['for-each-ref', '--format=%(refname)', ...refspecs])
  if (listed.status !== 0) return { ok: false, error: `git for-each-ref failed: ${firstLine(listed.stderr)}` }

  const places = new Map<string, Set<BranchPlace>>()
  const add = (name: string, place: BranchPlace) => places.set(name, (places.get(name) ?? new Set()).add(place))
  const remotePrefix = `refs/remotes/${LINES_REMOTE}/`
  for (const ref of listed.stdout.split('\n').filter(Boolean)) {
    if (ref.startsWith('refs/heads/')) add(ref.slice('refs/heads/'.length), 'local')
    else if (ref.startsWith(remotePrefix) && ref !== `${remotePrefix}HEAD`) add(ref.slice(remotePrefix.length), LINES_REMOTE)
  }

  const refs = [...places.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, set]): BranchRef => ({ name, where: BRANCH_PLACES.filter((place) => set.has(place)) }))
  return { ok: true, read: { remote, refs, ...(fetchError === undefined ? {} : { fetchError }) } }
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
