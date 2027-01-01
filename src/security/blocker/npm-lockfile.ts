import { hasUnsafeCharacter } from './text'

/**
 * An npm lockfile (`package-lock.json`, `npm-shrinkwrap.json`, lockfile version 2 or 3) read to compare one package of it at two commits (#1522, AC-3).
 *
 * The question is "does this package appear only because of the lockfile the pull request changes?". The file rule answers "no" when the diff changes no
 * dependency file; when it changes the lockfile, the lockfile of the merge base is the other half of the answer. The package is the same if, at every place
 * of the head lockfile where it sits with the advisory's version, the merge base lockfile holds the same entry (same version, `resolved` and `integrity`, same
 * `dev`, `optional`, `devOptional`, `peer` and `inBundle` flags), and if the same workspaces reach it by production edges: the dependency scan decides
 * whether a finding blocks (the project's code ships it) or not (a development tool, or the documentation) by that reach, and a pull request that adds an
 * edge to a package the lockfile already held changes it with no change to the entry. The workspaces themselves (the root, and the directories the root
 * `workspaces` names) must be the same too.
 *
 * The file is untrusted, as every file of a pull request is. It is read with a bound on its size, its entries and the work of the reach, with a strict
 * shape; it is never executed and nothing in it is opened or followed (a `resolved` is compared as text). A lockfile that cannot be read this way, or whose
 * comparison would take more work than the bound, is not compared: the advisory stays the pull request's own, never shared.
 */

/** The most bytes of a lockfile this command reads (the largest lockfiles of real projects are a few MiB). */
export const LOCKFILE_MAX_BYTES = 8 * 1024 * 1024
/** The most entries of a lockfile. */
export const LOCKFILE_MAX_ENTRIES = 100_000
const MAX_WORKSPACES = 500
/** The most steps the reach of all the workspaces may take. */
const REACH_BUDGET = 20_000_000
const MAX_EDGES = 5000

/** One entry of `packages`, with the fields the comparison needs. */
interface LockEntry {
  /** The `name` field: the real name of a package installed under another name (an alias), or the name of a workspace. */
  name: string | null
  version: string | null
  resolved: string | null
  integrity: string | null
  /** `dev`, `optional`, `devOptional`, `peer` and `inBundle`, as a canonical text. */
  flags: string
  link: boolean
  /** The production edges: dependencies, optional dependencies and the peers npm installs. */
  edges: string[]
}

export interface NpmLockfile {
  entries: Map<string, LockEntry>
  /** The directories of the workspaces the root declares and the lockfile lists, sorted. */
  workspaces: string[]
}

export type LockfileRead = { ok: true; lockfile: NpmLockfile } | { ok: false; reason: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

class Unreadable extends Error {}

function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || value.length > max || hasUnsafeCharacter(value)) throw new Unreadable(`${field} is not a text`)
  return value
}

function flag(value: unknown, field: string): boolean {
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw new Unreadable(`${field} is not a boolean`)
  return value
}

function names(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!isRecord(value)) throw new Unreadable(`${field} is not an object`)
  const keys = Object.keys(value)
  if (keys.length > MAX_EDGES) throw new Unreadable(`${field} has too many entries`)
  return keys
}

function readEntry(key: string, value: unknown): LockEntry {
  const field = `packages[${JSON.stringify(key.slice(0, 80))}]`
  if (!isRecord(value)) throw new Unreadable(`${field} is not an object`)
  const edges = new Set([...names(value.dependencies, `${field}.dependencies`), ...names(value.optionalDependencies, `${field}.optionalDependencies`)])
  const meta = value.peerDependenciesMeta
  if (meta !== undefined && !isRecord(meta)) throw new Unreadable(`${field}.peerDependenciesMeta is not an object`)
  for (const peer of names(value.peerDependencies, `${field}.peerDependencies`)) {
    const optional = isRecord(meta) && Object.prototype.hasOwnProperty.call(meta, peer) && isRecord(meta[peer]) && (meta[peer] as Record<string, unknown>).optional === true
    if (!optional) edges.add(peer)
  }
  const flags = ['dev', 'optional', 'devOptional', 'peer', 'inBundle'].filter((name) => flag(value[name], `${field}.${name}`)).join(',')
  return {
    name: optionalText(value.name, `${field}.name`, 256),
    version: optionalText(value.version, `${field}.version`, 128),
    resolved: optionalText(value.resolved, `${field}.resolved`, 2048),
    integrity: optionalText(value.integrity, `${field}.integrity`, 512),
    flags,
    link: flag(value.link, `${field}.link`),
    edges: [...edges]
  }
}

/** A workspace pattern of the root `package.json` as a test on a lockfile directory (the same reading the dependency scan makes). */
function workspacePatternTest(pattern: string): (directory: string) => boolean {
  const normalized = pattern.trim().replace(/^\.\//, '').replace(/\/+$/, '')
  const source = normalized
    .split('/')
    .map((segment) => (segment === '**' ? '.*' : segment.split('*').map(escapeRegExp).join('[^/]*')))
    .join('/')
  const test = new RegExp(`^${source}$`)
  return (directory) => test.test(directory)
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The workspaces of a lockfile, as the dependency scan reads them: the directories of `packages` that a pattern of the root `workspaces` names. */
function lockfileWorkspaces(entries: Map<string, unknown>): string[] {
  const root = entries.get('')
  const declared = isRecord(root) ? root.workspaces : undefined
  const list = Array.isArray(declared) ? declared : isRecord(declared) && Array.isArray(declared.packages) ? declared.packages : []
  const patterns = list.filter((pattern): pattern is string => typeof pattern === 'string' && pattern.trim() !== '')
  const included = patterns.filter((pattern) => !pattern.startsWith('!')).map(workspacePatternTest)
  const excluded = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => workspacePatternTest(pattern.slice(1)))
  if (included.length === 0) return []
  return [...entries.keys()]
    .filter((key) => key !== '' && !key.includes('node_modules/') && !key.startsWith('../') && !key.startsWith('/') && !/^[A-Za-z]:/.test(key))
    .filter((key) => included.some((test) => test(key)) && !excluded.some((test) => test(key)))
    .sort()
}

/** The lockfile in `bytes`, or why it cannot be compared. */
export function readNpmLockfile(bytes: Buffer): LockfileRead {
  if (bytes.length > LOCKFILE_MAX_BYTES) return { ok: false, reason: 'the lockfile is larger than the limit' }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!isRecord(parsed)) throw new Unreadable('the lockfile is not an object')
    if (parsed.lockfileVersion !== 2 && parsed.lockfileVersion !== 3) throw new Unreadable('the lockfile is not of version 2 or 3')
    const packages = parsed.packages
    if (!isRecord(packages)) throw new Unreadable('the lockfile has no packages map')
    const keys = Object.keys(packages)
    if (keys.length > LOCKFILE_MAX_ENTRIES) throw new Unreadable('the lockfile has too many entries')
    const raw = new Map<string, unknown>()
    const entries = new Map<string, LockEntry>()
    for (const key of keys) {
      if (key.length > 1000 || hasUnsafeCharacter(key)) throw new Unreadable('a lockfile path is not a path')
      raw.set(key, packages[key])
      entries.set(key, readEntry(key, packages[key]))
    }
    const workspaces = lockfileWorkspaces(raw)
    if (workspaces.length > MAX_WORKSPACES) throw new Unreadable('the lockfile has too many workspaces')
    return { ok: true, lockfile: { entries, workspaces } }
  } catch (error) {
    return { ok: false, reason: error instanceof Unreadable ? error.message : 'the lockfile is not JSON' }
  }
}

/** The real name of the package an entry installs: its `name` (an alias), else the last `node_modules` directory of its path. A path outside `node_modules` is no package. */
function packageName(key: string, entry: LockEntry): string | null {
  const at = key.lastIndexOf('node_modules/')
  if (at < 0) return null
  return entry.name ?? key.slice(at + 'node_modules/'.length)
}

/** Where `name` resolves from the package at `from`: the nearest `node_modules` directory up the tree, as Node and npm do. */
function resolveDependency(entries: Map<string, LockEntry>, from: string, name: string): string | undefined {
  let base = from
  for (;;) {
    const candidate = `${base === '' ? '' : `${base}/`}node_modules/${name}`
    if (entries.has(candidate)) return candidate
    if (base === '') return undefined
    const index = base.lastIndexOf('node_modules/')
    base = index <= 0 ? '' : base.slice(0, index - 1)
  }
}

/** Every path reachable from a workspace (the root is `''`) through production edges, or `null` when the work passes the budget. */
function reachableFrom(entries: Map<string, LockEntry>, start: string, budget: { left: number }): Set<string> | null {
  const seen = new Set<string>()
  const queue = [start]
  while (queue.length > 0) {
    const current = queue.pop() as string
    const entry = entries.get(current)
    if (entry === undefined) continue
    for (const name of entry.edges) {
      budget.left -= 1
      if (budget.left < 0) return null
      const found = resolveDependency(entries, current, name)
      if (found === undefined || seen.has(found)) continue
      seen.add(found)
      const target = entries.get(found)
      if (target?.link && target.resolved !== null) {
        queue.push(target.resolved)
        seen.add(target.resolved)
      } else queue.push(found)
    }
  }
  return seen
}

const sameEntry = (a: LockEntry, b: LockEntry): boolean =>
  a.name === b.name && a.version === b.version && a.resolved === b.resolved && a.integrity === b.integrity && a.flags === b.flags && a.link === b.link

export type Comparison = 'same' | 'changed' | 'cannot'

/** The paths of the lockfile where the package sits with the version (an alias installed under another name included). */
function placesOf(lockfile: NpmLockfile, name: string, version: string): string[] {
  return [...lockfile.entries].filter(([key, entry]) => !entry.link && entry.version === version && packageName(key, entry) === name).map(([key]) => key)
}

/**
 * Is the package at that version in the head lockfile exactly as it was in the lockfile of the merge base, and reached from the same workspaces?
 * `same` is the only answer that lets the advisory be shared: `changed` is a difference found, `cannot` a comparison that could not be made (the package is
 * not in the head lockfile, or the reach is more work than the bound). Both are the pull request's own.
 */
export function compareNpmPackage(base: NpmLockfile, head: NpmLockfile, name: string, version: string, steps = REACH_BUDGET): Comparison {
  if (base.workspaces.length !== head.workspaces.length || base.workspaces.some((workspace, index) => workspace !== head.workspaces[index])) return 'changed'
  const places = placesOf(head, name, version)
  if (places.length === 0) return 'cannot'
  for (const place of places) {
    const before = base.entries.get(place)
    const now = head.entries.get(place)
    if (before === undefined || now === undefined || !sameEntry(before, now)) return 'changed'
  }
  const budget = { left: steps }
  for (const owner of ['', ...head.workspaces]) {
    const before = reachableFrom(base.entries, owner, budget)
    const now = reachableFrom(head.entries, owner, budget)
    if (before === null || now === null) return 'cannot'
    for (const place of places) if (before.has(place) !== now.has(place)) return 'changed'
  }
  return 'same'
}
