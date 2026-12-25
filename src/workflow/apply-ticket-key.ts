import { lstat, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { mutateProjectManifestSafe, readManifestFileSafe, replaceManifestFileSafe, type ManifestFileSnapshot } from '../manifest-file'
import { writeMigratedFile } from '../migrations/module/conflict'
import { overlaysPath, type SaaSFoundryManifest } from '../types'
import { hashFileContent } from '../utils'
import { COMMIT_FORMAT_TEXTS, COMMITLINT_CONFIG_NAMES, SHIPPED_COMMITLINT_CONFIG, commitPatternInStyle, commitSentencesInStyle, renderCommitlintConfig } from './commitlint-config'
import { readTicketKey, type TicketKeyStyle } from './ticket-key'

type ManifestWorkflow = NonNullable<SaaSFoundryManifest['workflow']>

/** Said no on purpose, before anything was written (exit 2). Any other error is a failure, after which everything is as it was (exit 1). */
export class TicketKeyRefusal extends Error {
  constructor(
    readonly issue: string,
    readonly remediation: string
  ) {
    super(`${issue}. ${remediation}`)
    this.name = 'TicketKeyRefusal'
  }
}

export interface TicketKeyChange {
  manifest: SaaSFoundryManifest
  key: TicketKeyStyle
  /** Whether tickets were written another way before. */
  switched: boolean
  /** Every file written, relative to the project root, manifests included. Empty: the project already was as asked. */
  written: string[]
  /** Generated files the project edited: left as they are, with what the CLI proposes in `<file>.saasfoundry.new`. */
  sidecars: string[]
  /** Files of the project the CLI does not track: never written, to change by hand. */
  byHand: string[]
  /** `workflow.commitFormat.pattern`, when it holds no ticket this command recognises: left as it is. */
  patternLeft?: string
}

export interface ApplyTicketKeyOptions {
  /** Changes the caller makes in the same write of the manifest, before the style is checked against the tool (`sf workflow use`). */
  also?: (manifest: SaaSFoundryManifest) => void | Promise<void>
}

/** Ends the manifest mutation without a write. */
class NothingToWrite extends Error {}

const GUARD_NAME = '.husky/workflow-branch-guard.mjs'
const SHIPPED_GUARD = resolve(overlaysPath, 'monorepo/root', GUARD_NAME)
const UNTRACKED_COMMITLINT = /^(?:commitlint\.config\.[cm]?[jt]s|\.commitlintrc(?:\.(?:json|ya?ml|[cm]?[jt]s))?)$/
const SECTION = /## Workflow System[\s\S]*?(?=\n## |$)/

/** The bytes of the files about to be written, to put them back if a later step fails. */
class WriteJournal {
  private readonly before = new Map<string, Buffer | undefined>()

  async remember(...paths: string[]): Promise<void> {
    for (const path of paths) if (!this.before.has(path)) this.before.set(path, await bytesOf(path))
  }

  /** Puts everything back; the paths it could not. */
  async undo(): Promise<string[]> {
    const lost: string[] = []
    for (const [path, bytes] of [...this.before].reverse()) {
      try {
        const now = await bytesOf(path)
        if (bytes === undefined) {
          if (now !== undefined) await rm(path)
        } else if (!now?.equals(bytes)) await writeFile(path, bytes)
      } catch {
        lost.push(path)
      }
    }
    return lost
  }
}

async function bytesOf(path: string): Promise<Buffer | undefined> {
  return readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
}

/**
 * Sets how the tickets of a project are written (#1575): `workflow.ticketKey`, `workflow.commitFormat.pattern`, and what the CLI generated from them, that
 * is commitlint, the branch guard and the sentences that show a commit. It writes everything or nothing: the manifest goes last, under its lock, and a
 * failure before that puts every other file back.
 *
 * A generated file is written only when `fileHashes` tracks it. An edited one is kept and gets a sidecar. A multirepo app has a manifest of its own, which its
 * hooks read first, so what changes in the root's workflow follows there.
 */
export async function applyTicketKey(projectRoot: string, next: TicketKeyStyle, { also }: ApplyTicketKeyOptions = {}): Promise<TicketKeyChange> {
  const root = resolve(projectRoot)
  const manifestPath = join(root, '.saasfoundry.json')
  const journal = new WriteJournal()
  const change: Omit<TicketKeyChange, 'manifest'> = { key: next, switched: false, written: [], sidecars: [], byHand: [] }
  let result: SaaSFoundryManifest | undefined

  try {
    await mutateProjectManifestSafe(root, async (manifest) => {
      const before = clone(manifest)
      const styleBefore = readTicketKey(before)
      await also?.(manifest)
      if (!manifest.workflow) throw new TicketKeyRefusal('No workflow is configured in .saasfoundry.json', 'Configure one with `sf workflow use <template>`, then set the ticket key.')
      refuseInApp(manifest, await rootAround(root))
      const altered = alteredKeys(before.workflow, manifest.workflow)
      setTicketKey(manifest, next)
      change.patternLeft = unreadPattern(manifest.workflow.commitFormat?.pattern, next)
      change.switched = !styleBefore.ok || !isDeepStrictEqual(styleBefore.key, next)

      // Everything is read and checked before the first write
      const apps = await planApps(root, before, manifest, altered, next)
      const directories = ['.', ...(await appDirectories(root))]
      if (change.switched) {
        await writeGeneratedFiles(root, manifest, next, journal, change)
        await writeSentences(root, directories, { before, manifest, next, journal, change })
      }
      change.byHand = await untrackedCommitlint(root, directories, manifest)
      for (const app of apps) {
        await journal.remember(app.snapshot.path)
        await replaceManifestFileSafe(app.snapshot, app.bytes)
        change.written.push(app.path)
      }

      result = manifest
      // Writing the same manifest again would still change its layout
      if (isDeepStrictEqual(manifest, before)) throw new NothingToWrite()
      change.written.push('.saasfoundry.json')
    })
  } catch (error) {
    if (!(error instanceof NothingToWrite)) {
      if (result !== undefined && (await holds(manifestPath, result))) {
        throw new Error(`The ticket key was set and every file was written, but the manifest could not be checked afterwards: ${messageOf(error)}`)
      }
      const lost = await journal.undo()
      if (lost.length > 0) throw new Error(`${messageOf(error)}\nThese files could not be put back as they were, restore them with git: ${lost.join(', ')}`)
      throw error
    }
  }
  return { ...change, manifest: result! }
}

/** A manifest is JSON: this copy compares equal to a parsed one. */
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Whether the manifest on disk is the one this run made: its write landed, so the other files must stay. */
async function holds(path: string, manifest: SaaSFoundryManifest): Promise<boolean> {
  const bytes = await bytesOf(path).catch(() => undefined)
  return bytes?.toString('utf8') === `${JSON.stringify(manifest, null, 2)}\n`
}

/** The style, the pattern and the check of both against the tool, in one manifest. */
function setTicketKey(manifest: SaaSFoundryManifest, next: TicketKeyStyle, where = ''): void {
  const workflow = manifest.workflow!
  if (next.style === 'key') workflow.ticketKey = { style: 'key', projectKey: next.projectKey }
  // Absent is number style: the field goes, unless the project wrote exactly that
  else if (!isDeepStrictEqual(workflow.ticketKey, { style: 'number' })) delete workflow.ticketKey
  if (typeof workflow.commitFormat?.pattern === 'string') workflow.commitFormat.pattern = commitPatternInStyle(workflow.commitFormat.pattern, next.style)
  const read = readTicketKey(manifest)
  if (!read.ok) throw new TicketKeyRefusal(`${where}${read.issue}`, read.remediation)
}

/** A pattern that still does not show the ticket in the style: with keys it holds a `#`, with numbers it holds no `(#`. */
function unreadPattern(pattern: string | undefined, next: TicketKeyStyle): string | undefined {
  if (pattern === undefined) return undefined
  const shown = next.style === 'key' ? !pattern.includes('#') : pattern.includes('(#')
  return shown ? undefined : pattern
}

/** The workflow fields the caller changed beside the ticket key. */
function alteredKeys(before: ManifestWorkflow | undefined, after: ManifestWorkflow): (keyof ManifestWorkflow)[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after)]) as Set<keyof ManifestWorkflow>
  return [...keys].filter((key) => !isDeepStrictEqual(before?.[key], after[key]))
}

interface PlannedApp {
  path: string
  snapshot: ManifestFileSnapshot
  bytes: Buffer
}

/** The manifests of the multirepo apps, with what changed in the workflow of the root. Those that change nothing are left out. */
async function planApps(root: string, before: SaaSFoundryManifest, manifest: SaaSFoundryManifest, altered: (keyof ManifestWorkflow)[], next: TicketKeyStyle): Promise<PlannedApp[]> {
  if (manifest.structure !== 'multirepo') return []
  const planned: PlannedApp[] = []
  for (const app of ['api', 'web']) {
    const path = `apps/${manifest.projectName}-${app}/.saasfoundry.json`
    if (!(await isOwnFile(root, path))) continue
    const snapshot = await readManifestFileSafe(join(root, path))
    const text = snapshot.bytes.toString('utf8')
    const child = JSON.parse(text) as SaaSFoundryManifest
    if (!child.workflow) continue
    const childBefore = clone(child)
    // A key needs the tool that holds it: an app whose copy of the tool is behind follows the root
    const follow = new Set(next.style === 'key' && child.workflow.tool !== manifest.workflow!.tool ? [...altered, 'tool' as const, 'projectUrl' as const] : altered)
    for (const key of follow) {
      if (manifest.workflow![key] === undefined) delete child.workflow[key]
      else Object.assign(child.workflow, { [key]: clone(manifest.workflow![key]) })
    }
    // A manifest already in number style stays as it is: only a project that had keys, or has them now, is rewritten
    if (next.style === 'key' || child.workflow.ticketKey !== undefined || before.workflow?.ticketKey !== undefined) setTicketKey(child, next, `${path}: `)
    if (isDeepStrictEqual(child, childBefore)) continue
    planned.push({ path, snapshot, bytes: Buffer.from(`${JSON.stringify(child, null, 2)}${text.endsWith('\n') ? '\n' : ''}`) })
  }
  return planned
}

/** The project root a multirepo app sits in, when this folder is such an app and the root is there. */
async function rootAround(root: string): Promise<SaaSFoundryManifest | undefined> {
  const bytes = await bytesOf(resolve(root, '../../.saasfoundry.json')).catch(() => undefined)
  try {
    return bytes === undefined ? undefined : (JSON.parse(bytes.toString('utf8')) as SaaSFoundryManifest)
  } catch {
    return undefined
  }
}

/** In a multirepo app beside its root, the key is the root's to set: it tracks commitlint and the other app follows it. */
function refuseInApp(manifest: SaaSFoundryManifest, around: SaaSFoundryManifest | undefined): void {
  if (manifest.projection?.kind !== 'multirepo-child' || around?.structure !== 'multirepo' || around.projectName !== manifest.projection.rootProjectName) return
  throw new TicketKeyRefusal('This folder is one app of a multirepo project, and the ticket key is set for the whole project', 'Run the command in the project root, two folders up.')
}

/** A regular file inside the project: no link in its path leads the write elsewhere. */
async function isOwnFile(root: string, path: string): Promise<boolean> {
  const full = resolve(root, path)
  if (!full.startsWith(`${root}${sep}`)) return false
  const stat = await lstat(full).catch(() => undefined)
  if (!stat?.isFile()) return false
  return join(await realpath(dirname(full)), full.slice(dirname(full).length + 1)) === join(await realpath(root), full.slice(root.length + 1))
}

/** commitlint, and with keys the branch guard: a guard of an earlier CLI reads numbers only and would refuse every ticket branch. */
async function writeGeneratedFiles(root: string, manifest: SaaSFoundryManifest, next: TicketKeyStyle, journal: WriteJournal, change: Omit<TicketKeyChange, 'manifest'>): Promise<void> {
  const commitlint = renderCommitlintConfig(await readFile(SHIPPED_COMMITLINT_CONFIG, 'utf8'), next)
  const guard = next.style === 'key' ? await readFile(SHIPPED_GUARD, 'utf8') : undefined
  for (const path of Object.keys(manifest.fileHashes ?? {}).sort()) {
    const posix = path.replaceAll('\\', '/')
    const content = (COMMITLINT_CONFIG_NAMES as readonly string[]).includes(posix.split('/').pop()!) ? commitlint : `/${posix}`.endsWith(`/${GUARD_NAME}`) ? guard : undefined
    // A file the project deleted stays deleted
    if (content === undefined || !(await isOwnFile(root, path))) continue
    const full = join(root, path)
    if ((await readFile(full, 'utf8')) !== content) {
      await journal.remember(full, `${full}.saasfoundry.new`)
      if ((await writeMigratedFile(root, path, content, manifest)) === 'sidecar') {
        change.sidecars.push(path)
        continue
      }
      change.written.push(path)
    }
    manifest.fileHashes![path] = hashFileContent(content)
  }
}

interface SentenceContext {
  before: SaaSFoundryManifest
  manifest: SaaSFoundryManifest
  next: TicketKeyStyle
  journal: WriteJournal
  change: Omit<TicketKeyChange, 'manifest'>
}

/** The sentences the CLI wrote, wherever they still stand; the rest of the file is the project's. A baseline follows only an unedited file. */
async function writeSentences(root: string, directories: string[], { before, manifest, next, journal, change }: SentenceContext): Promise<void> {
  const [patternBefore, patternAfter] = [before.workflow?.commitFormat?.pattern, manifest.workflow?.commitFormat?.pattern]
  for (const path of directories.flatMap((directory) => [...COMMIT_FORMAT_TEXTS, 'CLAUDE.md'].map((name) => (directory === '.' ? name : `${directory}/${name}`)))) {
    if (!(await isOwnFile(root, path))) continue
    const full = join(root, path)
    const text = await readFile(full, 'utf8')
    let written = commitSentencesInStyle(text, next.style)
    if (patternBefore !== undefined && patternAfter !== undefined) {
      written = written.replace(SECTION, (section) => section.split(`Pattern: \`${patternBefore}\``).join(`Pattern: \`${patternAfter}\``))
    }
    if (written === text) continue
    await journal.remember(full)
    await writeFile(full, written)
    change.written.push(path)
    if (manifest.fileHashes?.[path] === hashFileContent(text)) manifest.fileHashes[path] = hashFileContent(written)
  }
}

/** The folders under `apps/`, each a workspace or a repository of the project. */
async function appDirectories(root: string): Promise<string[]> {
  const entries = await readdir(join(root, 'apps'), { withFileTypes: true }).catch(() => [])
  return entries.flatMap((entry) => (entry.isDirectory() ? [`apps/${entry.name}`] : [])).sort()
}

async function untrackedCommitlint(root: string, directories: string[], manifest: SaaSFoundryManifest): Promise<string[]> {
  const found: string[] = []
  for (const directory of directories) {
    const names = await readdir(join(root, directory)).catch(() => [])
    for (const name of names.filter((candidate) => UNTRACKED_COMMITLINT.test(candidate)).sort()) {
      const path = directory === '.' ? name : `${directory}/${name}`
      if (manifest.fileHashes?.[path] === undefined) found.push(path)
    }
  }
  return found
}
