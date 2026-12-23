import { posix } from 'node:path'

import type { BlockingAdvisory, ClassifiedAdvisory } from './contract'
import { normalizeDirectory, type ScanCoverage } from './report'
import { globMatcher } from './text'

/**
 * Whose is a blocking advisory: the pull request's own, or shared (#1522, AC-3 and AC-4).
 *
 * An advisory is the pull request's **own** when a dependency file the diff changes could bring its package or module: the lockfile or the manifest of
 * its directory, a workspace's manifest, any file under the directory of its Go module and any file Go compiles or builds with anywhere in the repository (a
 * `replace` or a `use` can point a module at any directory), a file the project declares as a dependency file (`security.scan.dependencyfiles`).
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
/** The files that drive a Go build, wherever they are in the repository: a `replace` or a `use` can point a module at any directory. */
export const GO_FILES = new Set(['go.mod', 'go.sum', 'go.work', 'go.work.sum'])
/** The extensions of the files the Go toolchain compiles (Go, assembly, cgo and its C, C++, Objective-C and object files), compared in lower case. */
export const GO_EXTENSIONS = new Set(['.go', '.s', '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.m', '.syso'])
/** The lockfiles an npm advisory can be compared in. */
const NPM_LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json'])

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

/** An advisory the diff could bring, and, for an npm one whose lockfile can be compared, the lockfile to compare. */
export interface OwnedAdvisory extends ClassifiedAdvisory {
  /** The path of the npm lockfile to compare with the one of the merge base: set only when the file rule says own and every file that brings the advisory is that lockfile or a manifest. */
  lockfile: string | null
}

export const tidy = (path: string): string => path.replace(/^(\.\/)+/, '')
const isAncestorOrSelf = (directory: string, location: string): boolean => directory === '.' || directory === location || location.startsWith(`${directory}/`)
/** Is the path inside the directory (every path is inside `.`)? */
const isInside = (path: string, directory: string): boolean => directory === '.' || path === directory || path.startsWith(`${directory}/`)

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
  // A Go finding is blocking when the code calls the vulnerable function, so a pull request that only adds code calling it (in the module, or in a
  // directory under it, a generated file included) is what makes it blocking, with no dependency file changed. Any file under the module is the module's.
  if (isInside(path, advisory.location)) return true
  // A module also builds code that is not under it: a `replace ... => ../lib`, or a `use` of a go.work, points it at any directory of the repository, and the
  // diff does not say which. So a file Go compiles, or one that drives its build, changed anywhere is the module's too: broad when the repository holds several
  // independent modules, and safe. A rename counts under both names (`paths` holds both).
  return GO_EXTENSIONS.has(posix.extname(name).toLowerCase()) || GO_FILES.has(name.toLowerCase()) || (name.toLowerCase() === 'modules.txt' && posix.basename(directory).toLowerCase() === 'vendor')
}

/**
 * The lockfile to compare for an npm advisory, when the file rule is the only thing the comparison has to answer to: no declared dependency file changed, the
 * lockfile of the advisory's directory is in the diff under its own name, and nothing else brings the advisory but manifests of that lockfile. Otherwise
 * `null`, and the file rule stands.
 */
function lockfileToCompare(
  advisory: BlockingAdvisory,
  entry: ScanCoverage | undefined,
  workspaces: readonly string[],
  paths: readonly string[],
  bringing: readonly string[],
  renamed: ReadonlySet<string>,
  declaredPaths: readonly string[]
): string | null {
  if (advisory.ecosystem !== 'npm' || entry === undefined || declaredPaths.length > 0) return null
  const lockfile = tidy(entry.file)
  if (!NPM_LOCKFILES.has(posix.basename(lockfile)) || normalizeDirectory(posix.dirname(lockfile)) !== advisory.location || !paths.includes(lockfile)) return null
  if (bringing.some((path) => renamed.has(path))) return null
  const manifestOnly = bringing.every(
    (path) => path === lockfile || (posix.basename(path) === 'package.json' && (posix.dirname(path) === advisory.location || workspaces.includes(posix.dirname(path))))
  )
  return manifestOnly ? lockfile : null
}

/** Each blocking advisory with whose it is by the file rule and, when it is the pull request's own, the files of the diff that bring it. */
export function classifyOwnership(input: OwnershipInput): OwnedAdvisory[] {
  const declared = input.dependencyFiles.map((pattern) => globMatcher(pattern.trim()))
  // every path the diff names, under the name it has now and the one it had
  const paths = [...new Set(input.changed.flatMap((file) => [tidy(file.path), ...(file.previous === null ? [] : [tidy(file.previous)])]))]
  const renamed = new Set(input.changed.flatMap((file) => (file.previous === null ? [] : [tidy(file.path), tidy(file.previous)])))
  const declaredPaths = paths.filter((path) => selfAndAncestors(path).some((candidate) => declared.some((matches) => matches(candidate))))

  return input.advisories.map((advisory) => {
    const entry = input.coverage.find((candidate) => candidate.ecosystem === advisory.ecosystem && candidate.location === advisory.location)
    const workspaces = entry?.workspaces ?? []
    const bringing = paths.filter((path) => brings(path, advisory, workspaces))
    const files = [...new Set([...declaredPaths, ...bringing])]
    return files.length > 0
      ? {
          ...advisory,
          reason: 'dependency-file-changed' as const,
          files: files.slice(0, OWN_FILES_LIMIT),
          lockfile: lockfileToCompare(advisory, entry, workspaces, paths, bringing, renamed, declaredPaths)
        }
      : { ...advisory, reason: 'no-dependency-file-changed' as const, files: [], lockfile: null }
  })
}
