import { isAbsolute, join } from 'node:path'

/**
 * What `sf worktree deps` reads of an npm lockfile (#1454): which directories hold an install, and whether an install matches
 * the lockfile it claims to come from. Lockfile versions 2 and 3 (npm 7 and later) carry a `packages` map; version 1 does not,
 * and a lockfile without one is never cloned from.
 */

export const LOCKFILE = 'package-lock.json'
/** The copy of the lockfile npm leaves inside `node_modules`: what the tree really holds. */
export const HIDDEN_LOCKFILE = join('node_modules', '.package-lock.json')

export interface LockEntry {
  version?: string
  resolved?: string
  integrity?: string
  link?: boolean
  optional?: boolean
  devOptional?: boolean
}

export interface Lockfile {
  lockfileVersion?: number
  packages?: Record<string, LockEntry>
}

/** The lockfile as an object, or `undefined` when the bytes are not a JSON object. */
export function parseLockfile(bytes: Buffer | string | undefined): Lockfile | undefined {
  if (bytes === undefined) return undefined
  try {
    const value: unknown = JSON.parse(bytes.toString())
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Lockfile) : undefined
  } catch {
    return undefined
  }
}

/**
 * The directories an install of this lockfile fills, relative to the project root, the root one first. A workspace package can
 * keep a `node_modules` of its own (`apps/api/node_modules`) for what could not be hoisted: the lockfile names it by the path
 * of the packages inside it. A path that leaves the project (`../x`) or is absolute is not one of them.
 */
export function nodeModulesDirectories(lock: Lockfile | undefined): string[] {
  const directories = new Set(['node_modules'])
  for (const key of Object.keys(lock?.packages ?? {})) {
    if (key === '' || key.startsWith('node_modules/') || isAbsolute(key) || key.split('/').includes('..')) continue
    const at = key.indexOf('/node_modules/')
    if (at > 0) directories.add(`${key.slice(0, at)}/node_modules`)
  }
  return [...directories]
}

/** A key of `packages` that lives in a `node_modules`: the workspace sources and the project itself are not installed there. */
function isInstalledKey(key: string): boolean {
  return key.startsWith('node_modules/') || key.includes('/node_modules/')
}

const COMPARED_FIELDS = ['version', 'resolved', 'integrity', 'link'] as const

/**
 * Why the install that npm recorded in `node_modules/.package-lock.json` is not the one `lock` asks for, or `undefined` when it is.
 *
 * A primary checkout is a clone's source only if its `node_modules` was installed from the lockfile it holds now: one that was
 * pulled forward and never reinstalled would hand its stale tree to every worktree. Every installed package must be locked at
 * the same version and source; every locked package must be installed, except the optional ones (another platform's binaries).
 */
export function installStaleness(lock: Lockfile, installed: Lockfile | undefined): string | undefined {
  const wanted = lock.packages
  if (!wanted) return 'the lockfile has no "packages" map (lockfileVersion 1)'
  if (!installed?.packages) return 'node_modules/.package-lock.json is missing or unreadable, so the install cannot be verified'

  for (const [key, entry] of Object.entries(installed.packages)) {
    const locked = wanted[key]
    if (!locked) return `${key} is installed but not in the lockfile`
    for (const field of COMPARED_FIELDS) {
      if (entry[field] !== undefined && entry[field] !== locked[field]) return `${key} is installed with another ${field} than the lockfile's`
    }
  }
  for (const [key, locked] of Object.entries(wanted)) {
    if (key === '' || !isInstalledKey(key) || key in installed.packages) continue
    if (locked.optional || locked.devOptional) continue
    return `${key} is in the lockfile but not installed`
  }
  return undefined
}
