import { posix } from 'node:path'

import type { BlockingAdvisory, ClassifiedAdvisory } from './contract'
import type { ScanCoverage } from './report'
import { globMatcher } from './text'

/**
 * Whose is a blocking advisory: the pull request's own, or shared (#1522, AC-3 and AC-4).
 *
 * An advisory is the pull request's **own** when a dependency file the diff changes could bring its package or module: the lockfile or the manifest of
 * its directory, a workspace's manifest, the `go.mod` of its module, a file the project declares as a dependency file (`security.scan.dependencyfiles`).
 * It is **shared** only when the diff changes none of them. The test is on files, not on the package: a pull request that adds a dependency whose own
 * dependency is the vulnerable one changes a manifest and a lockfile and never names the vulnerable package, so a test on the package would call that
 * advisory shared. Files catch the transitive change, and a rename (both names of the file are looked at). The price is paid on the safe side: a pull
 * request that touches the lockfile of a directory is told it owns the advisories of that directory, also when one of them was published overnight and is in
 * the package it did not change. Such a block is fixed in the pull request, as every red check is today. It is never the other way round.
 *
 * A monorepo with several lockfiles is read lockfile by lockfile: a change to `web/package-lock.json` makes the advisories of `web` the pull request's own, and
 * leaves those of `api` shared.
 *
 * Only paths are compared, as text: nothing of the diff or of the report is opened, and no path is taken from them to read anything.
 */

/** The files of an npm directory that decide what its lockfile resolves. */
const NPM_FILES = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json'])
/** The files that decide what npm, or another package manager, resolves for every directory below them. */
const NPM_WIDE = new Set(['.npmrc', '.yarnrc', '.yarnrc.yml', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.pnpmfile.cjs', '.pnpmfile.mjs', 'bun.lock', 'bun.lockb'])
const GO_FILES = new Set(['go.mod', 'go.sum'])
/** A Go workspace decides the modules below it. */
const GO_WIDE = new Set(['go.work', 'go.work.sum'])

/** How many changed files an own advisory names. */
export const OWN_FILES_LIMIT = 5

export interface ChangedFile {
  path: string
  /** The name the file had before a rename. */
  previous: string | null
}

export interface OwnershipInput {
  advisories: BlockingAdvisory[]
  coverage: ScanCoverage[]
  changed: ChangedFile[]
  /** `security.scan.dependencyfiles` of the declaration: paths or globs. */
  dependencyFiles: string[]
}

const tidy = (path: string): string => path.replace(/^(\.\/)+/, '')
const isAncestorOrSelf = (directory: string, location: string): boolean => directory === '.' || directory === location || location.startsWith(`${directory}/`)

/** The path and every directory above it: a declared directory covers what it holds. */
function selfAndAncestors(path: string): string[] {
  const parts = path.split('/')
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'))
}

/** Does this changed file belong to the lockfile, the module or the workspace the advisory is in? */
function brings(path: string, advisory: BlockingAdvisory, workspaces: readonly string[]): boolean {
  const directory = posix.dirname(path)
  const name = posix.basename(path)
  if (advisory.ecosystem === 'npm') {
    if (NPM_FILES.has(name)) return directory === advisory.location || workspaces.includes(directory)
    return NPM_WIDE.has(name) && isAncestorOrSelf(directory, advisory.location)
  }
  // the root go.mod says which Go the standard library is judged against, so it reaches every module
  if (GO_FILES.has(name)) return directory === advisory.location || (name === 'go.mod' && directory === '.')
  if (GO_WIDE.has(name)) return isAncestorOrSelf(directory, advisory.location)
  return name === 'modules.txt' && posix.basename(directory) === 'vendor' && posix.dirname(directory) === advisory.location
}

/** Each blocking advisory with whose it is and, when it is the pull request's own, the files of the diff that bring it. */
export function classifyOwnership(input: OwnershipInput): ClassifiedAdvisory[] {
  const declared = input.dependencyFiles.map((pattern) => globMatcher(pattern.trim()))
  // every path the diff names, under the name it has now and the one it had
  const paths = [...new Set(input.changed.flatMap((file) => [tidy(file.path), ...(file.previous === null ? [] : [tidy(file.previous)])]))]
  const declaredPaths = paths.filter((path) => selfAndAncestors(path).some((candidate) => declared.some((matches) => matches(candidate))))

  return input.advisories.map((advisory) => {
    const entry = input.coverage.find((candidate) => candidate.ecosystem === advisory.ecosystem && candidate.location === advisory.location)
    const workspaces = entry?.workspaces ?? []
    const files = [...new Set([...declaredPaths, ...paths.filter((path) => brings(path, advisory, workspaces))])]
    return files.length > 0
      ? { ...advisory, reason: 'dependency-file-changed' as const, files: files.slice(0, OWN_FILES_LIMIT) }
      : { ...advisory, reason: 'no-dependency-file-changed' as const, files: [] }
  })
}
