import { execFile } from 'node:child_process'

import { LOCAL_PROBE_BOUNDS } from '../utils/local-probe-bounds'
import { LINES_REMOTE, type BranchPlace } from './branches'
import type { Line } from './resolve'

/**
 * How far a line is from the line before it, by content (#1442, FR-LINES-010 and FR-LINES-011).
 *
 * A rebase gives a commit a new id and a squash lands a ticket as one new commit, so comparing the ids of two lines reads rebased
 * work as missing. The count here is `git rev-list --left-right --count --cherry-pick --no-merges <before>...<line>`, the same
 * primitive as `content_missing_count` of the workflow CLI (`content-behind`): ancestry first, then patch identity, one git call
 * for the pair and both directions. `behind` is what the line before it has and the line lacks, `ahead` the reverse.
 *
 * It never fetches. A line is read as `origin` has it when it is there (what the others see, as of the last fetch, the way
 * `content-behind` reads it) and as this clone has it otherwise. What cannot be told is `null`, never a guess: a branch that
 * exists nowhere, an object this clone lacks, a git that does not answer in time, and a shallow clone, whose cut-off history
 * would make every count a lie.
 */

export interface LineDistance {
  ahead: number
  behind: number
}

/** The ref a line is read at, fully qualified so that no other ref can take its name; `null` for a branch that exists nowhere. */
export function lineRef(line: { branch: string; where: BranchPlace[] }): string | null {
  if (line.where.includes(LINES_REMOTE)) return `refs/remotes/${LINES_REMOTE}/${line.branch}`
  if (line.where.includes('local')) return `refs/heads/${line.branch}`
  return null
}

/**
 * The line a line is measured against: the one before it in the release order, and for a stream, which is outside that order,
 * the working branch it works from. `null` for the first line, and for a stream when there is no working line to name.
 */
export function lineBefore(lines: readonly Pick<Line, 'kind'>[], index: number): number | null {
  if (lines[index].kind === 'stream') {
    const working = lines.findIndex((line) => line.kind === 'working')
    return working === -1 ? null : working
  }
  return index > 0 ? index - 1 : null
}

type GitResult = { ok: true; stdout: string } | { ok: false }

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv | undefined): Promise<GitResult> {
  return new Promise((resolve) => {
    // no shell: the refs are branch names, which are whatever somebody pushed
    execFile('git', args, { cwd, env: env ?? process.env, encoding: 'utf8', maxBuffer: 1024 * 1024, ...LOCAL_PROBE_BOUNDS }, (error, stdout) => {
      resolve(error === null ? { ok: true, stdout: String(stdout) } : { ok: false })
    })
  })
}

async function isShallow(cwd: string, env: NodeJS.ProcessEnv | undefined): Promise<boolean> {
  const answer = await git(cwd, ['rev-parse', '--is-shallow-repository'], env)
  return answer.ok && answer.stdout.trim() === 'true'
}

/** What `<before>...<line>` holds by content, or `null` when git cannot tell. */
export async function readDistance(cwd: string, beforeRef: string, ref: string, env?: NodeJS.ProcessEnv): Promise<LineDistance | null> {
  const counted = await git(cwd, ['rev-list', '--left-right', '--count', '--cherry-pick', '--no-merges', `${beforeRef}...${ref}`], env)
  if (!counted.ok) return null
  const match = /^(\d+)\s+(\d+)$/.exec(counted.stdout.trim())
  return match === null ? null : { behind: Number(match[1]), ahead: Number(match[2]) }
}

/**
 * The lines with `ahead` and `behind` filled in: one git call for each line that has a line before it, in parallel. A line
 * whose distance cannot be told keeps `null`.
 */
export async function withDistances(cwd: string, lines: Line[], env?: NodeJS.ProcessEnv): Promise<Line[]> {
  const pairs = lines.map((line, index) => {
    const before = lineBefore(lines, index)
    const beforeRef = before === null ? null : lineRef(lines[before])
    const ref = lineRef(line)
    return beforeRef === null || ref === null ? null : { beforeRef, ref }
  })
  if (pairs.every((pair) => pair === null) || (await isShallow(cwd, env))) return lines
  const distances = await Promise.all(pairs.map((pair) => (pair === null ? null : readDistance(cwd, pair.beforeRef, pair.ref, env))))
  return lines.map((line, index) => {
    const distance = distances[index]
    return distance === null ? line : { ...line, ahead: distance.ahead, behind: distance.behind }
  })
}
