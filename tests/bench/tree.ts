import { chmod, lstat, mkdir, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'

/**
 * What the model changed, read from the files and never from its git (#934). The workspace's `.git` is the model's: its
 * `info/exclude`, its hooks, its config and its index can hide a file from `git status` or make `git diff` say what the model
 * wants. So the model's folder is compared, byte for byte, with a fresh export of the same commit that the model never touched.
 * Symlinks are never followed, and a changed one is rejected.
 */

export type EntryType = 'file' | 'symlink' | 'other'

interface Entry {
  type: EntryType
  size: number
  executable: boolean
  /** Link target, for a symlink. */
  target?: string
}

export interface TreeChange {
  path: string
  kind: 'modified' | 'added' | 'deleted'
  /** What the MODEL's path is now (for a deletion, what it was). */
  type: EntryType
  executable: boolean
  /** Whether the baseline's file was executable, for a path that exists in both. A mode is the repository's to give, not the model's to lose. */
  wasExecutable?: boolean
}

export interface TreeComparison {
  changes: TreeChange[]
  /** Folders that were not compared: `.git` and `node_modules`, at any depth. Their content is never carried over. */
  skipped: string[]
}

const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules'])

async function walk(root: string, skipped: string[]): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>()
  const visit = async (relative: string): Promise<void> => {
    const directory = relative === '' ? root : join(root, relative)
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = relative === '' ? item.name : `${relative}/${item.name}`
      if (item.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(item.name)) skipped.push(path)
        else await visit(path)
        continue
      }
      const stats = await lstat(join(root, path))
      if (item.isSymbolicLink()) entries.set(path, { type: 'symlink', size: 0, executable: false, target: await readlink(join(root, path)) })
      else if (stats.isFile()) entries.set(path, { type: 'file', size: stats.size, executable: (stats.mode & 0o111) !== 0 })
      else entries.set(path, { type: 'other', size: 0, executable: false })
    }
  }
  await visit('')
  return entries
}

/** Every difference between the model's folder and the fresh export of its baseline, sorted by path. */
export async function compareTrees(baselineDir: string, modelDir: string): Promise<TreeComparison> {
  const skipped: string[] = []
  const baseline = await walk(baselineDir, [])
  const model = await walk(modelDir, skipped)
  const changes: TreeChange[] = []
  for (const [path, now] of model) {
    const before = baseline.get(path)
    if (!before) {
      changes.push({ path, kind: 'added', type: now.type, executable: now.executable })
      continue
    }
    let same = before.type === now.type
    if (same && now.type === 'symlink') same = before.target === now.target
    if (same && now.type === 'file') same = before.size === now.size && before.executable === now.executable && (await readFile(join(baselineDir, path))).equals(await readFile(join(modelDir, path)))
    if (!same) changes.push({ path, kind: 'modified', type: now.type, executable: now.executable, wasExecutable: before.type === 'file' ? before.executable : undefined })
  }
  for (const [path, before] of baseline) if (!model.has(path)) changes.push({ path, kind: 'deleted', type: before.type, executable: before.executable })
  changes.sort((a, b) => a.path.localeCompare(b.path))
  return { changes, skipped: skipped.sort() }
}

/** A file to carry into the grading folder: its bytes, read from the model's folder, or null for a deletion. */
export interface CarriedFile {
  path: string
  content: Buffer | null
  executable: boolean
}

export const MAX_CARRIED_BYTES = 5 * 1024 * 1024

/** Reads the model's version of a changed path: a regular file only, small, never through a link. Returns why not, otherwise the file. */
export async function readCarried(modelDir: string, change: TreeChange): Promise<CarriedFile | { rejected: string }> {
  if (change.kind === 'deleted') return { path: change.path, content: null, executable: false }
  if (change.type !== 'file') return { rejected: `${change.path} is a ${change.type}, not a regular file` }
  const absolute = join(modelDir, change.path)
  const stats = await lstat(absolute)
  if (!stats.isFile()) return { rejected: `${change.path} is not a regular file` }
  if (stats.size > MAX_CARRIED_BYTES) return { rejected: `${change.path} is ${stats.size} bytes, more than the ${MAX_CARRIED_BYTES} a carried file may be` }
  return { path: change.path, content: await readFile(absolute), executable: change.executable }
}

async function assertNoLink(root: string, path: string): Promise<void> {
  const parts = path.split('/')
  let current = root
  for (const part of parts) {
    current = join(current, part)
    try {
      const stats = await lstat(current)
      if (stats.isSymbolicLink()) throw new Error(`${path} goes through a symbolic link in the grading folder`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  }
}

/** Writes the carried files into the grading folder. The folder is a fresh export: no path may leave it or go through a link. */
export async function applyCarried(root: string, files: readonly CarriedFile[]): Promise<void> {
  for (const file of files) {
    if (file.path.startsWith('/') || file.path.split('/').some((part) => part === '..' || part === '') || file.path.includes(sep + sep)) throw new Error(`Not a repository path: ${file.path}`)
    await assertNoLink(root, file.path)
    const target = join(root, file.path)
    if (file.content === null) await rm(target, { force: true })
    else {
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, file.content)
      await chmod(target, file.executable ? 0o755 : 0o644)
    }
  }
}
