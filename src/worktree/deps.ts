import { chmod, lstat, mkdir, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { createHost, type DepsHost } from './host'
import { HIDDEN_LOCKFILE, LOCKFILE, installStaleness, nodeModulesDirectories, parseLockfile } from './lockfile'
import { addCounts, countTree, isBelow, lstatOrUndefined, removeInside, scanForClone, verifyClone, type TreeCount } from './tree'

/**
 * `sf worktree deps` (#1454): the dependencies of a new worktree, without extracting a whole `node_modules` for each one.
 *
 * Every ticket is built in a worktree of its own, and a worktree holds the tracked files only. Installing in each one put tens of
 * thousands of files on disk per agent, at the moment several agents start together. When the worktree's lockfile is the primary
 * checkout's, byte for byte, and the primary's `node_modules` was installed from it, the tree is cloned instead: copy-on-write,
 * so the two share disk blocks until one writes, and share nothing else. Any other case is `npm ci --prefer-offline`.
 *
 * Only npm is handled (`package-lock.json`). The worktree's `node_modules` is never a link to the primary's, the helper never
 * runs in the primary checkout, and it never removes anything that is not below the worktree it was given.
 */

export interface WorktreeDepsOptions {
  /** Any directory of the worktree: the root of the work tree it belongs to is used. */
  path: string
  /** Remove a `node_modules` the worktree already has, and fill it again. */
  force: boolean
  /** Clone from the primary checkout when it can. `false` always runs `npm ci`. */
  clone: boolean
}

export type DependencyPath = 'clone' | 'npm-ci'

/** Why the clone was not taken. */
export type FallbackReason =
  | 'clone-disabled'
  | 'no-primary-checkout'
  | 'lockfile-unreadable'
  | 'lockfile-differs'
  | 'primary-not-installed'
  | 'primary-install-stale'
  | 'clone-unsupported'
  | 'unsafe-symlink'
  | 'clone-failed'
  | 'clone-check-failed'

export const FALLBACK_TEXT: Record<FallbackReason, string> = {
  'clone-disabled': 'cloning was turned off (--no-clone)',
  'no-primary-checkout': 'there is no primary checkout to clone from',
  'lockfile-unreadable': 'the worktree lockfile is not a JSON object',
  'lockfile-differs': "the lockfile differs from the primary checkout's",
  'primary-not-installed': 'the primary checkout has no node_modules',
  'primary-install-stale': "the primary checkout's node_modules does not match its lockfile",
  'clone-unsupported': 'no copy-on-write clone is available here',
  'unsafe-symlink': "a link in the primary checkout's node_modules would not stay inside the worktree",
  'clone-failed': 'the clone command failed',
  'clone-check-failed': 'the clone did not pass its checks'
}

export interface WorktreeDepsResult {
  /** The root of the worktree that was filled. */
  worktree: string
  /** The primary checkout, when there is one to read. */
  primary: string | undefined
  path: DependencyPath
  /** Why the clone was not taken, when `path` is `npm-ci`. */
  reason?: FallbackReason
  /** What the reason rests on: the link, the package, the answer of the file system. */
  detail?: string
  /** The `node_modules` directories that were filled, relative to the worktree. */
  directories: string[]
  /** What those directories hold. */
  count: TreeCount
  /** The scripts of the root package that ran after a clone, as `npm ci` would have run them. */
  scripts: string[]
  /** From the first check to the last write, the counting of what was written excluded. */
  elapsedMs: number
}

export type WorktreeDepsErrorCode = 'not-a-worktree' | 'primary-checkout' | 'unsupported-package-manager' | 'node-modules-present' | 'install-failed' | 'script-failed'

export class WorktreeDepsError extends Error {
  constructor(
    readonly code: WorktreeDepsErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'WorktreeDepsError'
  }
}

/** The scripts `npm ci` runs for the root package after the install, in the order it runs them: a clone does not run them itself. */
export const POST_INSTALL_SCRIPTS = ['install', 'postinstall', 'prepare'] as const

const NPM_TIMEOUT_MS = 20 * 60 * 1000
const CLONE_TIMEOUT_MS = 10 * 60 * 1000
const SCRIPT_TIMEOUT_MS = 10 * 60 * 1000

type CloneArguments = (sources: string[], directory: string) => string[]

/** The arguments of `cp` that clone entries into an existing directory copy-on-write, links kept as links, where the platform has one. */
const CLONE_ARGUMENTS: Partial<Record<NodeJS.Platform, CloneArguments>> = {
  darwin: (sources, directory) => ['-c', '-R', '-P', ...sources, directory],
  linux: (sources, directory) => ['-R', '-P', '--reflink=always', ...sources, directory]
}

/**
 * How many top-level entries of a `node_modules` one `cp` clones. A `cp` of the whole directory walks the tree entry by entry, so the
 * entries are shared out. The packages are very unequal (a `node_modules` of twenty thousand entries has one of 2,400 and most of
 * under 50), so a chunk must be small for the `cp` to end together: a few entries each, and the process each costs is a few
 * milliseconds.
 */
export const CLONE_CHUNK = 4

const OTHER_LOCKFILES: Record<string, string> = { 'yarn.lock': 'Yarn', 'pnpm-lock.yaml': 'pnpm', 'bun.lock': 'Bun', 'bun.lockb': 'Bun' }

function tail(text: string, lines = 12): string {
  return text.trim().split('\n').slice(-lines).join('\n')
}

async function readIfPresent(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
    throw error
  }
}

async function otherPackageManager(worktree: string): Promise<string | undefined> {
  for (const [file, name] of Object.entries(OTHER_LOCKFILES)) {
    if (
      await stat(join(worktree, file)).then(
        () => true,
        () => false
      )
    )
      return name
  }
  return undefined
}

/** The primary checkout: the first entry of `git worktree list`, when it is a directory with a work tree (a bare repository has none). */
async function primaryCheckout(worktree: string, host: DepsHost): Promise<string | undefined> {
  const listed = await host.run('git', ['worktree', 'list', '--porcelain'], { cwd: worktree })
  if (listed.code !== 0) return undefined
  const first = listed.stdout.split(/\n\s*\n/)[0]
  const entry = first.split('\n').find((line) => line.startsWith('worktree '))
  if (!entry || /^bare$/m.test(first)) return undefined
  const primary = await realpath(entry.slice('worktree '.length)).catch(() => undefined)
  return primary &&
    (await stat(primary).then(
      (info) => info.isDirectory(),
      () => false
    ))
    ? primary
    : undefined
}

/** The work tree `start` is in, and the primary checkout of its clone. Refuses the primary checkout itself. */
async function locate(start: string, host: DepsHost): Promise<{ worktree: string; primary: string | undefined }> {
  const directory = resolve(start)
  const info = await stat(directory).catch(() => undefined)
  if (!info?.isDirectory()) throw new WorktreeDepsError('not-a-worktree', `${directory} is not a directory.`)

  const parsed = await host.run('git', ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'], { cwd: directory })
  const [toplevel, gitDir, commonDir] = parsed.stdout.trim().split('\n')
  if (parsed.code !== 0 || !toplevel || !gitDir || !commonDir) throw new WorktreeDepsError('not-a-worktree', `${directory} is not inside a Git work tree.`)

  const worktree = await realpath(toplevel)
  const primary = await primaryCheckout(worktree, host)
  // In the primary checkout the Git directory is the common one; in a linked worktree it is `<common>/worktrees/<name>`.
  if (primary === worktree || (await realpath(resolve(directory, gitDir))) === (await realpath(resolve(directory, commonDir)))) {
    throw new WorktreeDepsError(
      'primary-checkout',
      `${worktree} is the primary checkout of this clone. sf worktree deps fills a linked worktree (git worktree add) and never touches the primary checkout.`
    )
  }
  return { worktree, primary }
}

type Outcome = { ok: true; directories: string[]; count: TreeCount } | { ok: false; reason: FallbackReason; detail?: string }

interface Context {
  worktree: string
  primary: string | undefined
  options: WorktreeDepsOptions
  host: DepsHost
  log: (line: string) => void
  lock: Buffer
  directories: string[]
}

const skip = (reason: FallbackReason, detail?: string): Outcome => ({ ok: false, reason, detail })

/**
 * Clones the entries of `source` into a directory `destination` that it creates with the mode `source` has, a few `cp` at a time:
 * `cp -R` of the directory itself clones one entry after the other, about twenty thousand for a `node_modules`, where a handful of
 * `cp` working on `CLONE_CHUNK` entries each divide that time by about the number of cores. It stops starting `cp` after the first
 * failure, waits for the ones running, and says what failed (nothing when all went well).
 */
async function cloneTree(host: DepsHost, clone: CloneArguments, source: string, destination: string, cwd: string): Promise<string | undefined> {
  const mode = (await lstat(source)).mode & 0o7777
  await mkdir(destination, { recursive: true })
  await chmod(destination, mode)
  const entries = (await readdir(source)).sort().map((name) => join(source, name))
  const chunks: string[][] = []
  for (let index = 0; index < entries.length; index += CLONE_CHUNK) chunks.push(entries.slice(index, index + CLONE_CHUNK))

  let next = 0
  let failure: string | undefined
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < chunks.length) {
      const result = await host.run('cp', clone(chunks[next++], destination), { cwd, timeoutMs: CLONE_TIMEOUT_MS })
      if (result.code !== 0) failure ??= tail(result.stderr || result.stdout, 3) || `cp exited ${result.code}`
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(host.concurrency, chunks.length)) }, worker))
  return failure
}

/** Clones the primary checkout's install into the worktree when every condition holds; otherwise says which one did not, and writes nothing. */
async function tryClone(context: Context): Promise<Outcome> {
  const { worktree, primary, options, host } = context
  if (!options.clone) return skip('clone-disabled')
  if (!primary) return skip('no-primary-checkout')
  const lock = parseLockfile(context.lock)
  if (!lock) return skip('lockfile-unreadable')

  const primaryLock = await readIfPresent(join(primary, LOCKFILE))
  if (!primaryLock?.equals(context.lock)) return skip('lockfile-differs', primaryLock ? undefined : 'the primary checkout has no package-lock.json')

  const modules = await lstatOrUndefined(join(primary, 'node_modules'))
  if (!modules?.isDirectory()) return skip('primary-not-installed', modules?.isSymbolicLink() ? 'its node_modules is a symbolic link' : undefined)
  const stale = installStaleness(lock, parseLockfile(await readIfPresent(join(primary, HIDDEN_LOCKFILE))))
  if (stale) return skip('primary-install-stale', stale)

  const clone = CLONE_ARGUMENTS[host.platform]
  if (!clone) return skip('clone-unsupported', `copy-on-write cloning is not handled on ${host.platform}`)
  const probe = await host.canClone(join(primary, HIDDEN_LOCKFILE), worktree)
  if (!probe.ok) return skip('clone-unsupported', probe.reason)

  const present: string[] = []
  for (const directory of context.directories) {
    if ((await lstatOrUndefined(join(primary, directory)))?.isDirectory()) present.push(directory)
  }
  const roots = [primary, ...(resolve(primary) === primary ? [] : [resolve(primary)])]
  const scans = []
  for (const directory of present) scans.push(await scanForClone(join(primary, directory), join(worktree, directory), { primaryRoots: roots, worktree }))
  const problems = scans.flatMap((scan) => scan.problems)
  if (problems.length > 0) return skip('unsafe-symlink', problems.slice(0, 3).join('; '))

  context.log(`Cloning ${present.join(', ')} from the primary checkout (copy-on-write)...`)
  const rollback = async () => {
    for (const directory of present) await removeInside(worktree, join(worktree, directory))
  }
  for (const directory of present) {
    let failure: string | undefined
    try {
      failure = await cloneTree(host, clone, join(primary, directory), join(worktree, directory), worktree)
    } catch (error) {
      failure = (error as Error).message
    }
    if (failure !== undefined) {
      await rollback()
      return skip('clone-failed', failure)
    }
  }
  const unsound = await verifyClone(primary, worktree, present)
  if (unsound) {
    await rollback()
    return skip('clone-check-failed', unsound)
  }
  return { ok: true, directories: present, count: addCounts(scans.map((scan) => scan.count)) }
}

/** The scripts of the root package that `npm ci` would have run after the install. */
async function postInstallScripts(worktree: string): Promise<string[]> {
  try {
    const manifest = JSON.parse(await readFile(join(worktree, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }
    return POST_INSTALL_SCRIPTS.filter((name) => typeof manifest.scripts?.[name] === 'string')
  } catch {
    return []
  }
}

export async function prepareWorktreeDependencies(options: WorktreeDepsOptions, host: DepsHost = createHost(), log: (line: string) => void = () => undefined): Promise<WorktreeDepsResult> {
  const started = host.now()
  const { worktree, primary } = await locate(options.path, host)

  const lock = await readIfPresent(join(worktree, LOCKFILE))
  if (!lock) {
    const found = await otherPackageManager(worktree)
    throw new WorktreeDepsError(
      'unsupported-package-manager',
      `${worktree} has no ${LOCKFILE}${found ? ` (it has a ${found} lockfile)` : ''}. This version of sf worktree deps handles npm projects only; install the dependencies with the project's own package manager.`
    )
  }

  const directories = nodeModulesDirectories(parseLockfile(lock)).filter((directory) => isBelow(worktree, join(worktree, directory)))
  const existing: string[] = []
  for (const directory of directories) if (await lstatOrUndefined(join(worktree, directory))) existing.push(directory)
  if (existing.length > 0) {
    if (!options.force) {
      throw new WorktreeDepsError(
        'node-modules-present',
        `${existing.join(', ')} already in ${worktree}. Run again with --force to remove ${existing.length > 1 ? 'them' : 'it'} first: only the worktree's own is removed.`
      )
    }
    // A link is unlinked, never followed: what a `node_modules` linked to is not touched.
    for (const directory of existing) await removeInside(worktree, join(worktree, directory))
  }

  const outcome = await tryClone({ worktree, primary, options, host, log, lock, directories })
  if (outcome.ok) {
    const scripts = await postInstallScripts(worktree)
    for (const name of scripts) {
      log(`Running npm run ${name}...`)
      const ran = await host.run('npm', ['run', name], { cwd: worktree, timeoutMs: SCRIPT_TIMEOUT_MS })
      if (ran.code !== 0) {
        throw new WorktreeDepsError('script-failed', `The dependencies are cloned, but npm run ${name} failed (exit ${ran.code}):\n${tail(ran.stderr || ran.stdout)}`)
      }
    }
    return { worktree, primary, path: 'clone', directories: outcome.directories, count: outcome.count, scripts, elapsedMs: host.now() - started }
  }

  log('Running npm ci --prefer-offline (this can take a few minutes)...')
  const installed = await host.run('npm', ['ci', '--prefer-offline'], { cwd: worktree, timeoutMs: NPM_TIMEOUT_MS })
  if (installed.code !== 0) throw new WorktreeDepsError('install-failed', `npm ci --prefer-offline failed (exit ${installed.code}):\n${tail(installed.stderr || installed.stdout)}`)
  const elapsedMs = host.now() - started

  const filled: string[] = []
  for (const directory of directories) if ((await lstatOrUndefined(join(worktree, directory)))?.isDirectory()) filled.push(directory)
  const count = addCounts(await Promise.all(filled.map((directory) => countTree(join(worktree, directory)))))
  return { worktree, primary, path: 'npm-ci', reason: outcome.reason, detail: outcome.detail, directories: filled, count, scripts: [], elapsedMs }
}

/** The lines `sf worktree deps` prints: which path was taken, why, what it wrote and how long it took. */
export function renderDepsResult(result: WorktreeDepsResult): string {
  const number = (value: number) => value.toLocaleString('en-US')
  const { count } = result
  const lines = [`Dependencies of ${result.worktree}`]
  if (result.path === 'clone') {
    lines.push(`  path:        clone, copy-on-write from the primary checkout (nothing is linked: the worktree has its own node_modules)`)
  } else {
    const why = result.reason ? `${FALLBACK_TEXT[result.reason]}${result.detail ? `: ${result.detail}` : ''}` : 'no reason recorded'
    lines.push(`  path:        npm ci --prefer-offline (${why})`)
  }
  lines.push(`  directories: ${result.directories.join(', ') || 'none'}`)
  lines.push(`  entries:     ${number(count.files + count.symlinks + count.directories)} (${number(count.files)} files, ${number(count.symlinks)} links, ${number(count.directories)} directories)`)
  if (result.scripts.length > 0) lines.push(`  then ran:    ${result.scripts.map((name) => `npm run ${name}`).join(', ')}`)
  lines.push(`  elapsed:     ${(result.elapsedMs / 1000).toFixed(1)} s`)
  return lines.join('\n')
}
