import type { Stats } from 'node:fs'
import { lstat, readdir, readlink, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * The checks `sf worktree deps` makes on a `node_modules` tree (#1454): what is in it, whether a copy of it stays inside its
 * worktree, and whether the copy it made is a copy. Read-only, except `removeInside`, which only ever removes what lies below
 * the worktree it is given.
 */

export interface TreeCount {
  files: number
  symlinks: number
  directories: number
}

/** `path` is `root` or lies below it. */
export function isInside(root: string, path: string): boolean {
  const from = relative(root, path)
  return from === '' || (from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from))
}

/** `path` lies below `root`, and is not `root`. */
export function isBelow(root: string, path: string): boolean {
  return relative(root, path) !== '' && isInside(root, path)
}

/** What `lstat` says of `path`, or `undefined` when nothing is there. */
export async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

export interface ScanContext {
  /** The primary checkout, as many ways as it can be spelled (the real path, the one `git worktree list` printed). */
  primaryRoots: string[]
  worktree: string
}

export interface Scan {
  count: TreeCount
  /** The links that would not stay inside the worktree once cloned, at most `LIMIT` of them. */
  problems: string[]
}

const PROBLEM_LIMIT = 5

/**
 * Walks `source` (the primary checkout's tree) and counts what a clone to `destination` would hold, and finds the symbolic links
 * a copy cannot carry over. A clone copies a link as written, so:
 *
 * - an absolute link into the primary checkout would still point there, and the worktree's tree would read and write the
 *   primary's (`node_modules/.bin` and the workspace links are relative; a link made by hand is not);
 * - a relative link that, read from the clone's place, leaves the worktree would point somewhere else than it did (`file:../x`
 *   dependencies are such links).
 *
 * A link to an absolute path outside the primary checkout is left as it is: it ties the worktree to nothing of the primary's.
 */
export async function scanForClone(source: string, destination: string, context: ScanContext): Promise<Scan> {
  const count: TreeCount = { files: 0, symlinks: 0, directories: 1 }
  const problems: string[] = []
  const stack = [source]
  while (stack.length > 0) {
    const directory = stack.pop() as string
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        count.directories += 1
        stack.push(path)
      } else if (entry.isSymbolicLink()) {
        count.symlinks += 1
        const problem = problems.length < PROBLEM_LIMIT ? await linkProblem(path, source, destination, context) : undefined
        if (problem) problems.push(problem)
      } else count.files += 1
    }
  }
  return { count, problems }
}

async function linkProblem(link: string, source: string, destination: string, context: ScanContext): Promise<string | undefined> {
  const target = await readlink(link)
  const label = `${relative(source, link)} -> ${target}`
  if (isAbsolute(target)) {
    const intoPrimary = context.primaryRoots.some((root) => isInside(root, target)) && !isInside(context.worktree, target)
    return intoPrimary ? `${label} (into the primary checkout)` : undefined
  }
  const clonedLink = join(destination, relative(source, link))
  return isInside(context.worktree, resolve(dirname(clonedLink), target)) ? undefined : `${label} (leaves the worktree)`
}

/** The count of what lies under `root`, `root` included. */
export async function countTree(root: string): Promise<TreeCount> {
  const count: TreeCount = { files: 0, symlinks: 0, directories: 1 }
  const stack = [root]
  while (stack.length > 0) {
    const directory = stack.pop() as string
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        count.directories += 1
        stack.push(join(directory, entry.name))
      } else if (entry.isSymbolicLink()) count.symlinks += 1
      else count.files += 1
    }
  }
  return count
}

export function addCounts(counts: TreeCount[]): TreeCount {
  return counts.reduce((sum, count) => ({ files: sum.files + count.files, symlinks: sum.symlinks + count.symlinks, directories: sum.directories + count.directories }), {
    files: 0,
    symlinks: 0,
    directories: 0
  })
}

/**
 * What is wrong with the clones of `directories` (relative to `primary` and `worktree`), or `undefined` when nothing is: each is a
 * real directory and not a link, no file is the primary's own (a hard link would let one install change the other), and every
 * shim of `.bin` resolves from where it now stands.
 */
export async function verifyClone(primary: string, worktree: string, directories: string[]): Promise<string | undefined> {
  for (const directory of directories) {
    const cloned = await lstatOrUndefined(join(worktree, directory))
    if (!cloned?.isDirectory()) return `${directory} is not a directory in the worktree`
  }
  const marker = join('node_modules', '.package-lock.json')
  const original = await lstatOrUndefined(join(primary, marker))
  const copy = await lstatOrUndefined(join(worktree, marker))
  if (original && copy && original.dev === copy.dev && original.ino === copy.ino) return `${marker} is the primary checkout's own file, not a copy`
  for (const directory of directories) {
    const bin = join(worktree, directory, '.bin')
    const shims = await readdir(bin).catch(() => [] as string[])
    for (const shim of shims) {
      if (
        !(await stat(join(bin, shim)).then(
          () => true,
          () => false
        ))
      )
        return `${directory}/.bin/${shim} does not resolve`
    }
  }
  return undefined
}

/**
 * Removes `path`, which must lie below `root`: a link is unlinked and never followed, so the worktree's own `node_modules` goes
 * and nothing it points to does. Anything else is refused, so a lockfile with odd paths cannot reach outside the worktree.
 */
export async function removeInside(root: string, path: string): Promise<void> {
  if (!isBelow(root, path)) throw new Error(`Refusing to remove ${path}: it is not inside ${root}.`)
  await rm(path, { recursive: true, force: true })
}
