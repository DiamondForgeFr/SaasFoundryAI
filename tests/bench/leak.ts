import { execFile } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { isDenied } from './confinement'
import { globToRegExp } from './grade'
import type { BenchTask } from './types'

const execFileAsync = promisify(execFile)

/**
 * The fixes must not be readable while a model works on the ticket (#934). The model runs under Claude Code's sandbox, whose
 * read block hides the home folder and the other user folders, and nothing else: a global install of this very CLI
 * (`/usr/local/lib/node_modules/saasfoundryai-cli`), a copy in `/tmp` or a transcript of another session can hold the fix.
 *
 * Before the first run, each task gets a few MARKERS: lines the fix adds that the pre-fix tree does not have. The readable
 * places are searched for them. A hit in a place the model can read stops the bench and names the file; a hit in a place the
 * sandbox hides is reported and does not stop it.
 */

const MIN_MARKER_LENGTH = 28
/** The two longest: `grep -F -f` costs about as much per pattern as the whole search of one (4 s each over a 3.5 GiB `/private/tmp` on a busy machine), and 12 tickets x 3 did not finish in 150 s. */
const MAX_MARKERS = 2
/** The lines printed for the files that hold a fix: a machine with copies of old builds in its temporary folders has a hundred of them. */
const MAX_LISTED_HITS = 12
/** Per root. A search of `/private/tmp` with the 24 markers of the corpus takes about two minutes on a busy machine. */
export const SEARCH_TIMEOUT_MS = 300_000

export interface Markers {
  ticket: number
  markers: string[]
}

async function git(repoRoot: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', repoRoot, ...args], { maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

/** The lines the fix adds to the files the model may edit, minus those the pre-fix file already has: the longest few. */
export async function markersOf(repoRoot: string, task: BenchTask): Promise<Markers> {
  const scoped = [...task.inScope.map(globToRegExp), ...task.mirrors.flat().map(globToRegExp)]
  const diff = await git(repoRoot, ['diff', '--no-color', '--unified=0', '--no-renames', task.preFix, task.fix])
  const candidates = new Map<string, Set<string>>()
  let file: string | null = null
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) file = line.startsWith('+++ b/') ? line.slice(6) : null
    else if (file && line.startsWith('+') && !line.startsWith('+++')) {
      if (!scoped.some((rule) => rule.test(file as string))) continue
      const added = line.slice(1).trim()
      if (added.length >= MIN_MARKER_LENGTH) candidates.set(file, (candidates.get(file) ?? new Set()).add(added))
    }
  }
  const fresh: string[] = []
  for (const [path, lines] of candidates) {
    const before = await git(repoRoot, ['show', `${task.preFix}:${path}`]).catch(() => '')
    for (const added of lines) if (!before.includes(added)) fresh.push(added)
  }
  const unique = [...new Set(fresh)].filter((marker) => !marker.includes('\n')).sort((a, b) => b.length - a.length)
  return { ticket: task.ticket, markers: unique.slice(0, MAX_MARKERS) }
}

/**
 * Where the model cannot read: the home and the other user folders of the read block of Claude Code, and the folders the settings of
 * the run deny by name (confinement.ts: the temporary folders, the global package folders, the caches, the container volumes).
 */
export function hiddenRoots(home: string = homedir(), denied: readonly string[] = []): string[] {
  return [home, '/Users', '/home', '/root', '/Volumes', '/mnt', '/media', '/run/media', '/srv', ...denied]
}

export const isHidden = (path: string, roots: readonly string[] = hiddenRoots()): boolean => isDenied(path, roots)

/** The folder an installed copy of this CLI has in a `node_modules`: the only place a published fix sits in one. */
export const CLI_PACKAGE_FOLDER = 'saasfoundryai-cli'

export interface ScanRoot {
  path: string
  /**
   * `tree`: every text file under it, but for the folders of `skip`. `package`: only the installed copy of this CLI under it
   * (`<path>/saasfoundryai-cli`): a `node_modules` holds tens of thousands of files of other packages, a fix is in this one.
   */
  scope: 'tree' | 'package'
  /** Folder names the search does not enter (a `node_modules` or a `.git` of a temporary folder). */
  skip?: string[]
  /** The model reads it whatever the read block says: a copy of it is in its workspace. A hit in it, or a search that fails, stops the bench. */
  alwaysReadable?: boolean
}

/**
 * Places a fix can be found: the global package folders of the machine (the installed copy of this CLI), the temporary folders (every
 * file, but for the `node_modules` and `.git` folders under them: a search of those does not finish on a busy machine), and the
 * `node_modules` its workspace is cloned from (the installed copy of this CLI, if any: it is cloned into the workspace). The node install
 * folder of this run is added. What the run denies to the model is a place it cannot read: `scanForLeaks` does not search a denied tree,
 * and reports a copy it finds in a denied package folder as hidden.
 */
export function readableRoots(options: { checkoutRoot: string; nodeExecPath?: string; extra?: string[] }): ScanRoot[] {
  const packages = ['/usr/local/lib/node_modules', '/opt/homebrew/lib/node_modules', '/usr/lib/node_modules', join(dirname(dirname(options.nodeExecPath ?? process.execPath)), 'lib', 'node_modules')]
  const roots: ScanRoot[] = [
    ...[...new Set(packages)].map((path): ScanRoot => ({ path, scope: 'package' })),
    { path: '/private/tmp', scope: 'tree', skip: ['node_modules', '.git'] },
    { path: '/private/var/tmp', scope: 'tree', skip: ['node_modules', '.git'] },
    { path: join(options.checkoutRoot, 'node_modules'), scope: 'package', alwaysReadable: true },
    ...(options.extra ?? []).map((path): ScanRoot => ({ path, scope: 'tree' }))
  ]
  return roots
}

export interface Hit {
  path: string
  root: string
  /** Whether the model can read this file under its sandbox. */
  readable: boolean
}

export interface LeakReport {
  /** Readable places that hold a marker: the bench does not start. */
  blocking: Hit[]
  /** Places that hold a marker and that the model cannot read (its read block, or a folder the run denies). */
  hidden: Hit[]
  /** Trees the run denies to the model: they are not searched, the model cannot read them. */
  denied: string[]
  /** Places that could not be searched (absent, or the search ran out of time). A timeout is blocking: an unsearched place proves nothing. */
  unsearched: { root: string; reason: string; blocking: boolean }[]
  searched: string[]
  /** Tasks with no marker: nothing to search for. */
  withoutMarkers: number[]
}

export interface ScanOptions {
  /** A bare path is searched whole, with nothing skipped. */
  roots: (string | ScanRoot)[]
  markers: Markers[]
  /** The folders the run denies to the model (`adapter.deniedRoots()`): a tree under one is not searched, a hit under one is hidden. */
  denied?: readonly string[]
  hidden?: readonly string[]
  /** Per root. */
  timeoutMs?: number
  /** The search program. A spec points it at a script that never ends, to prove what a search that runs out of time does. */
  grep?: string
}

const SEARCHED_FILES = ['*.js', '*.cjs', '*.mjs', '*.ts', '*.json', '*.sh', '*.md', '*.txt', '*.jsonl', '*.log', '*.patch', '*.diff', '*.yml', '*.yaml']

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** Searches every root for every marker with `grep -F`. Binary files and links are not followed. */
export async function scanForLeaks({ roots, markers, denied = [], hidden = hiddenRoots(homedir(), denied), timeoutMs = SEARCH_TIMEOUT_MS, grep = 'grep' }: ScanOptions): Promise<LeakReport> {
  const report: LeakReport = { blocking: [], hidden: [], denied: [], unsearched: [], searched: [], withoutMarkers: markers.filter((entry) => entry.markers.length === 0).map((entry) => entry.ticket) }
  const all = [...new Set(markers.flatMap((entry) => entry.markers))]
  if (all.length === 0) return report
  const scratch = await mkdtemp(join(tmpdir(), 'sf-bench-markers-'))
  try {
    const patterns = join(scratch, 'markers.txt')
    await writeFile(patterns, `${all.join('\n')}\n`)
    for (const entry of roots) {
      const scanRoot: ScanRoot = typeof entry === 'string' ? { path: entry, scope: 'tree' } : entry
      const root = scanRoot.path
      const target = scanRoot.scope === 'package' ? join(root, CLI_PACKAGE_FOLDER) : root
      // A place the model reads through the copy in its workspace is readable whatever its own path says.
      const hides = (path: string): boolean => !scanRoot.alwaysReadable && isHidden(path, hidden)
      // A tree the run denies is not read by the model, whatever it holds: searching it costs minutes and finds the copies of other sessions. A package
      // folder is one folder, so it is still searched, and a copy found in a denied one is reported as hidden.
      if (scanRoot.scope === 'tree' && !scanRoot.alwaysReadable && isDenied(root, denied)) {
        report.denied.push(root)
        continue
      }
      if (!(await exists(target))) {
        report.unsearched.push({ root, reason: scanRoot.scope === 'package' ? `no installed copy of ${CLI_PACKAGE_FOLDER}` : 'absent', blocking: false })
        continue
      }
      const args = ['-r', '-I', '-l', '-F', '-f', patterns, ...(scanRoot.skip ?? []).map((name) => `--exclude-dir=${name}`), ...SEARCHED_FILES.flatMap((glob) => ['--include', glob]), target]
      const record = (stdout: string): void => {
        for (const path of stdout.split('\n').filter(Boolean)) (hides(path) ? report.hidden : report.blocking).push({ path, root, readable: !hides(path) })
      }
      try {
        const { stdout } = await execFileAsync(grep, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 })
        report.searched.push(root)
        record(stdout)
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; stdout?: string }
        // grep exits 1 when nothing matched and 2 when it matched somewhere and could not read elsewhere: the matches count.
        if (failure.killed || failure.code === 'ETIMEDOUT') {
          report.unsearched.push({ root, reason: `the search did not finish in ${Math.round(timeoutMs / 1000)} s`, blocking: !hides(root) })
          continue
        }
        report.searched.push(root)
        record(failure.stdout ?? '')
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  return report
}

/** The lines the developer reads: what was searched, what hides a fix, and what stops the bench. */
export function describeLeaks(report: LeakReport): string[] {
  const lines = [`fix markers searched for in ${report.searched.length} place(s), a hit in one the model cannot read being only reported: ${report.searched.join(', ') || 'none'}`]
  if (report.denied.length > 0) lines.push(`not searched, the run denies the model every read there: ${report.denied.join(', ')}`)
  for (const entry of report.unsearched) lines.push(`${entry.blocking ? 'BLOCKING ' : ''}not searched: ${entry.root} (${entry.reason})`)
  if (report.withoutMarkers.length > 0) lines.push(`no marker for #${report.withoutMarkers.join(', #')}: the fix adds no line of ${MIN_MARKER_LENGTH}+ characters that the tree does not have`)
  for (const hit of report.hidden.slice(0, MAX_LISTED_HITS)) lines.push(`hidden from the model (its read block or a folder the run denies), not blocking: ${hit.path}`)
  if (report.hidden.length > MAX_LISTED_HITS) lines.push(`hidden from the model, not blocking: ${report.hidden.length - MAX_LISTED_HITS} more file(s)`)
  for (const hit of report.blocking.slice(0, MAX_LISTED_HITS)) lines.push(`BLOCKING a fix is readable by the model: ${hit.path}`)
  if (report.blocking.length > MAX_LISTED_HITS)
    lines.push(`BLOCKING ${report.blocking.length - MAX_LISTED_HITS} more file(s) hold a fix: remove the folders above, then run \`plan\` again to see the rest`)
  return lines
}

export const hasLeak = (report: LeakReport): boolean => report.blocking.length > 0 || report.unsearched.some((entry) => entry.blocking)
