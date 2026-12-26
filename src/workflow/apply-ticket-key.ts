import { randomUUID } from 'node:crypto'
import { access, chmod, constants, lstat, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { mutateProjectManifestSafe, readManifestFileSafe, replaceManifestFileSafe, type ManifestFileSnapshot } from '../manifest-file'
import { overlaysPath, type SaaSFoundryManifest } from '../types'
import { hashFileContent } from '../utils'
import {
  COMMIT_FORMAT_TEXTS,
  COMMITLINT_CONFIG_NAMES,
  SHIPPED_COMMITLINT_CONFIG,
  commitlintKeys,
  commitPatternInStyle,
  commitSentencesInStyle,
  holdsKeySentence,
  renderCommitlintConfig
} from './commitlint-config'
import { boardUrlOf, legacyJiraUrl, withoutJiraSite } from './jira-url'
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
  /** Whether the manifest wrote tickets another way before. False with something `written`: an interrupted switch was finished. */
  switched: boolean
  /** Every file written, relative to the project root, manifests included. Empty: nothing had to change. */
  written: string[]
  /** Generated files the project edited: left as they are, with what the CLI proposes in `<file>.saasfoundry.new`. */
  sidecars: string[]
  /** Files that are not in the style and that this command does not write (untracked, or reached through a link): to change by hand. */
  byHand: string[]
  /** The tool or the board URL an app had of its own and lost to follow the root. No `value` for the site of a Jira project, which is not repeated. */
  dropped: { path: string; field: 'tool' | 'projectUrl'; value?: string }[]
  /** `workflow.commitFormat.pattern`, when it holds no ticket this command recognises: left as it is. */
  patternLeft?: string
}

export interface ApplyTicketKeyOptions {
  /** Changes the caller makes in the same write of the manifest, before the style is checked against the tool (`sf workflow use`). */
  also?: (manifest: SaaSFoundryManifest) => void | Promise<void>
  /** Hands the manifest to the change, then writes it. `sf update` gives its own: it holds the lock already, and a dry run has the migrated manifest in memory only. */
  mutate?: (change: (manifest: SaaSFoundryManifest) => Promise<void>) => Promise<unknown>
  /** `workflow.projectUrl` of the root before a migration removed it: the `Project URL` line that holds it gives its place to the key. */
  formerUrl?: string
  /** Plans and checks the change, and writes nothing: `written` names what a run would write. */
  dryRun?: boolean
  /** Brings a multirepo app that is still on Jira to the tool of a root that is not (`sf workflow use`). Otherwise it keeps a tool of its own. */
  appsLeaveJira?: boolean
}

/** Ends the manifest mutation without a write. */
class NothingToWrite extends Error {}

const GUARD_NAME = '.husky/workflow-branch-guard.mjs'
const SHIPPED_GUARD = resolve(overlaysPath, 'monorepo/root', GUARD_NAME)
const UNTRACKED_COMMITLINT = /^(?:commitlint\.config\.[cm]?[jt]s|\.commitlintrc(?:\.(?:json|ya?ml|[cm]?[jt]s))?)$/
const SECTION = /## Workflow System[\s\S]*?(?=\n## |$)/
const SIDECAR = '.saasfoundry.new'

/** One file to write (or to remove, with no `after`), as it was when the change was planned. */
interface PlannedWrite {
  path: string
  before: string | undefined
  after: string | undefined
  /** What is there was not written by the CLI: refused before the first write. */
  foreign?: boolean
}

/** Everything a change does beside the manifest of the root, read and checked before the first write. */
interface Plan {
  root: string
  manifest: SaaSFoundryManifest
  next: TicketKeyStyle
  switched: boolean
  writes: PlannedWrite[]
  sidecars: string[]
  byHand: string[]
  dropped: TicketKeyChange['dropped']
  appsLeaveJira: boolean
  /** The `workflow.projectUrl` each folder had, the one of the root for all of them. */
  urls: { root: (string | undefined)[]; apps: Map<string, string | undefined> }
}

/** The bytes of the files about to be written, to put them back if a later step fails. */
class WriteJournal {
  private readonly before = new Map<string, Buffer | undefined>()

  async remember(path: string): Promise<void> {
    if (!this.before.has(path)) this.before.set(path, await bytesOf(path))
  }

  /** Puts everything back; the paths it could not. */
  async undo(): Promise<string[]> {
    const lost: string[] = []
    for (const [path, bytes] of [...this.before].reverse()) {
      try {
        const now = await bytesOf(path)
        if (bytes === undefined) {
          if (now !== undefined) await rm(path)
        } else if (!now?.equals(bytes)) await replaceFile(path, bytes)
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

/** How the temporary files of this command are named, after the file they replace, so that what a killed run leaves is recognised. */
const TEMPORARY = /^(.+)\.sf-ticket-key-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/

/** Writes a file whole or not at all, a run cut short included: a temporary file beside it, then a rename. The mode stays. */
async function replaceFile(path: string, content: string | Buffer): Promise<void> {
  const mode = await stat(path).then(
    (found) => found.mode & 0o777,
    () => undefined
  )
  const temporary = `${path}.sf-ticket-key-${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, { flag: 'wx' })
    if (mode !== undefined) await chmod(temporary, mode)
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

/**
 * Sets how the tickets of a project are written (#1575): `workflow.ticketKey`, `workflow.commitFormat.pattern`, and what the CLI generated from them, that
 * is commitlint, the branch guard and the sentences that show a commit. It writes everything or nothing: the manifest goes last, under its lock, and a
 * failure before that puts every other file back.
 *
 * The files are compared with the style even when the manifest already has it, so a switch that was killed midway, or a field set by hand, is finished by
 * asking for either style. With numbers, only a file that holds what the key style writes is touched: a project that never switched sees no change.
 *
 * A generated file is written only when `fileHashes` tracks it. An edited one is kept and gets a sidecar. A multirepo app has a manifest of its own, which its
 * hooks read first, so what changes in the root's workflow follows there.
 */
export async function applyTicketKey(projectRoot: string, next: TicketKeyStyle, options: ApplyTicketKeyOptions = {}): Promise<TicketKeyChange> {
  const root = resolve(projectRoot)
  const { also, appsLeaveJira = false, dryRun = false, formerUrl, mutate = (step) => mutateProjectManifestSafe(root, step) } = options
  const manifestPath = join(root, '.saasfoundry.json')
  const journal = new WriteJournal()
  const change: Omit<TicketKeyChange, 'manifest'> = { key: next, switched: false, written: [], sidecars: [], byHand: [], dropped: [] }
  let result: SaaSFoundryManifest | undefined

  try {
    await mutate(async (manifest) => {
      const before = clone(manifest)
      const styleBefore = readTicketKey(before)
      await also?.(manifest)
      if (!manifest.workflow) throw new TicketKeyRefusal('No workflow is configured in .saasfoundry.json', 'Configure one with `sf workflow use <template>`, then set the ticket key.')
      refuseMalformed(manifest.workflow, '.saasfoundry.json')
      refuseInApp(manifest, await rootAround(root))
      const altered = alteredKeys(before.workflow, manifest.workflow)
      const hadNumbers = styleBefore.ok && styleBefore.key.style === 'number'
      setTicketKey(manifest, next, hadNumbers)
      change.switched = !styleBefore.ok || !isDeepStrictEqual(styleBefore.key, next)
      if (change.switched || next.style === 'key') change.patternLeft = unreadPattern(manifest.workflow.commitFormat?.pattern, next)

      // Everything is read and checked before the first write
      const urls = { root: [formerUrl, before.workflow?.projectUrl], apps: new Map() }
      const plan: Plan = { root, manifest, next, switched: change.switched, writes: [], sidecars: change.sidecars, byHand: change.byHand, dropped: change.dropped, urls, appsLeaveJira }
      const directories = ['.', ...(await appDirectories(root))]
      const apps = await planApps(plan, altered, hadNumbers, before.workflow)
      const generated = await planGeneratedFiles(plan)
      const sentences = await planSentences(plan, directories, before, change.switched || generated.keyed || apps.keyed)
      await planUntrackedCommitlint(plan, directories)
      // Back to numbers, commitlint goes last: it is what tells a switch that was cut short
      plan.writes = next.style === 'key' ? [...generated.writes, ...sentences] : [...sentences, ...generated.writes]
      await checkWrites(plan)
      if (dryRun) {
        const files = plan.writes.map((write) => write.path).filter((path) => !path.endsWith(SIDECAR))
        change.written.push(...files, ...apps.writes.map((app) => app.path), ...(isDeepStrictEqual(manifest, before) ? [] : ['.saasfoundry.json']))
        result = manifest
        throw new NothingToWrite()
      }
      await removeLeftovers(plan, directories)

      for (const write of plan.writes) {
        const full = join(root, write.path)
        await journal.remember(full)
        if ((await bytesOf(full))?.toString('utf8') !== write.before) throw new Error(`${write.path} changed during the update; retry the command`)
        if (write.after === undefined) await rm(full)
        else await replaceFile(full, write.after)
        if (!write.path.endsWith(SIDECAR)) change.written.push(write.path)
      }
      for (const app of apps.writes) {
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
      if (['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw new Error(`${messageOf(error)}\nNothing was changed: make that folder writable, then run the command again.`)
      throw error
    }
  }
  change.byHand = [...new Set(change.byHand)].sort()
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

/** A workflow whose shape this command cannot change: refused, instead of an error of the language. */
function refuseMalformed(workflow: unknown, where: string): void {
  if (typeof workflow !== 'object' || workflow === null || Array.isArray(workflow)) {
    throw new TicketKeyRefusal(`workflow is not an object in ${where}`, 'Fix it, or configure one with `sf workflow use <template>`.')
  }
  const format = (workflow as { commitFormat?: { pattern?: unknown } | null }).commitFormat
  if (format?.pattern !== undefined && typeof format.pattern !== 'string') {
    throw new TicketKeyRefusal(`workflow.commitFormat.pattern is not a text in ${where}`, 'Write a pattern such as "type(#N): description", or remove the field.')
  }
}

/** The style, the pattern and the check of both against the tool, in one manifest. Numbers on a project that has them change nothing. */
function setTicketKey(manifest: SaaSFoundryManifest, next: TicketKeyStyle, hadNumbers: boolean, where = ''): void {
  const workflow = manifest.workflow!
  if (next.style === 'key') workflow.ticketKey = { style: 'key', projectKey: next.projectKey }
  else if (!hadNumbers) delete workflow.ticketKey
  if (typeof workflow.commitFormat?.pattern === 'string' && (next.style === 'key' || !hadNumbers)) {
    workflow.commitFormat.pattern = commitPatternInStyle(workflow.commitFormat.pattern, next.style)
  }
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

interface PlannedApps {
  writes: { path: string; snapshot: ManifestFileSnapshot; bytes: Buffer }[]
  /** Whether an app does not write its tickets as numbers. */
  keyed: boolean
}

/** The manifests of the multirepo apps, with what changed in the workflow of the root. Those that change nothing are left out. */
async function planApps(
  { root, manifest, next, byHand, dropped, urls, appsLeaveJira }: Plan,
  altered: (keyof ManifestWorkflow)[],
  rootHadNumbers: boolean,
  rootBefore?: ManifestWorkflow
): Promise<PlannedApps> {
  const planned: PlannedApps = { writes: [], keyed: false }
  if (manifest.structure !== 'multirepo') return planned
  const shared = withoutJiraSite(manifest.workflow!)
  for (const app of ['api', 'web']) {
    const path = `apps/${manifest.projectName}-${app}/.saasfoundry.json`
    const own = await isOwnFile(root, path)
    const text = (await bytesOf(join(root, path)))?.toString('utf8')
    if (text === undefined) continue
    const child = parseManifest(text)
    if (!child) throw new TicketKeyRefusal(`${path} is not valid JSON`, 'Fix it first: the hooks of that app read it.')
    if (child.workflow === undefined || child.workflow === null) continue
    refuseMalformed(child.workflow, path)
    urls.apps.set(dirname(path), child.workflow.projectUrl)
    const childStyle = readTicketKey(child)
    const childHadNumbers = childStyle.ok && childStyle.key.style === 'number'
    if (!own) {
      if (!childStyle.ok || !isDeepStrictEqual(childStyle.key, next)) byHand.push(path)
      continue
    }
    if (!childHadNumbers) planned.keyed = true
    const snapshot = await readManifestFileSafe(join(root, path))
    const childBefore = clone(child)
    // A key needs a tool that can hold it: an app whose own tool refuses keys follows the root, and so does every app of a root on Jira
    const refusesKeys = !readTicketKey({ workflow: { ...child.workflow, ticketKey: next } }).ok
    const followsTool = next.style === 'key' && child.workflow.tool !== shared.tool && (refusesKeys || shared.tool === 'jira')
    // An app that is behind a root on Jira gets the whole mapping, and the names it maps, not only what changed in the root (#1577). One still on Jira when
    // the root has left it, maybe on an earlier run, comes back the same way: the root has no mapping, so it loses its own
    const returns = appsLeaveJira && child.workflow.tool === 'jira' && shared.tool !== 'jira'
    const mapped = returns || (shared.tool === 'jira' && shared.jira !== undefined) ? (['jira', 'statuses', 'issueTypes', 'template'] as const) : []
    for (const key of new Set([...altered, ...mapped, ...(followsTool || returns ? (['tool', 'projectUrl'] as const) : [])])) {
      if (shared[key] === undefined) delete child.workflow[key]
      else Object.assign(child.workflow, { [key]: clone(shared[key]) })
    }
    setTicketKey(child, next, rootHadNumbers && childHadNumbers, `${path}: `)
    // The URL an older manifest holds has nothing left to say once its key is the one of the project (#1577): no loss either
    const spent = next.style === 'key' && legacyJiraUrl(child).action === 'remove'
    if (spent) delete child.workflow.projectUrl
    if (isDeepStrictEqual(child, childBefore)) continue
    for (const field of spent ? (['tool'] as const) : (['tool', 'projectUrl'] as const)) {
      const value = childBefore.workflow![field]
      // What the app only had from the root is no loss. The site of a Jira project is not repeated
      if (value && value !== child.workflow[field] && value !== rootBefore?.[field]) dropped.push({ path, field, value: field === 'tool' ? value : boardUrlOf(childBefore.workflow) })
    }
    planned.writes.push({ path, snapshot, bytes: Buffer.from(`${JSON.stringify(child, null, 2)}${text.endsWith('\n') ? '\n' : ''}`) })
  }
  return planned
}

function parseManifest(text: string): SaaSFoundryManifest | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? (parsed as SaaSFoundryManifest) : undefined
  } catch {
    return undefined
  }
}

/** The project root a multirepo app sits in, when this folder is such an app and the root is there. */
async function rootAround(root: string): Promise<SaaSFoundryManifest | undefined> {
  const bytes = await bytesOf(resolve(root, '../../.saasfoundry.json')).catch(() => undefined)
  return bytes === undefined ? undefined : parseManifest(bytes.toString('utf8'))
}

const isAppOf = (manifest: SaaSFoundryManifest, around: SaaSFoundryManifest | undefined): boolean =>
  manifest.projection?.kind === 'multirepo-child' && around?.structure === 'multirepo' && around.projectName === manifest.projection.rootProjectName

/** Whether a folder is an app of a multirepo project whose root is there, two folders up. */
export async function isAppBesideRoot(projectRoot: string, manifest: SaaSFoundryManifest): Promise<boolean> {
  return isAppOf(manifest, await rootAround(resolve(projectRoot)))
}

/** In a multirepo app beside its root, the key is the root's to set: it tracks commitlint and the other app follows it. */
function refuseInApp(manifest: SaaSFoundryManifest, around: SaaSFoundryManifest | undefined): void {
  if (!isAppOf(manifest, around)) return
  throw new TicketKeyRefusal('This folder is one app of a multirepo project, and the ticket key is set for the whole project', 'Run the command in the project root, two folders up.')
}

/** A regular file inside the project: no link in its path leads the write elsewhere. */
async function isOwnFile(root: string, path: string): Promise<boolean> {
  const full = resolve(root, path)
  if (!full.startsWith(`${root}${sep}`)) return false
  const found = await lstat(full).catch(() => undefined)
  if (!found?.isFile()) return false
  return join(await realpath(dirname(full)), full.slice(dirname(full).length + 1)) === join(await realpath(root), full.slice(root.length + 1))
}

/** The text of a file, through a link too, or undefined when there is none to read. */
async function textOf(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch(() => undefined)
}

/**
 * Whether a commitlint configuration reads the tickets of the style. In a project that has numbers, only one that holds both key forms the CLI renders does
 * not: a single one is the project's own rule. On a switch back, it has to show a number, since a project can make it read its keys in a way of its own.
 */
function commitlintReads(text: string, next: TicketKeyStyle, switched: boolean): boolean {
  const keys = commitlintKeys(text)
  if (next.style === 'key') return keys.length === 2 && keys.every((key) => key === next.projectKey)
  return switched ? keys.length === 0 && text.includes('\\(#(\\d') : keys.length < 2
}

/** Whether a text is, to the byte, a configuration this CLI renders: nobody edited it, whatever the baseline says. */
function isRendered(text: string, shipped: string): boolean {
  const [projectKey] = commitlintKeys(text)
  return text === (projectKey === undefined ? shipped : renderCommitlintConfig(shipped, { style: 'key', projectKey }))
}

/** commitlint, and with keys the branch guard: a guard of an earlier CLI reads numbers only and would refuse every ticket branch. */
async function planGeneratedFiles({ root, manifest, next, switched, sidecars, byHand }: Plan): Promise<{ writes: PlannedWrite[]; keyed: boolean }> {
  const shipped = await readFile(SHIPPED_COMMITLINT_CONFIG, 'utf8')
  const guard = await readFile(SHIPPED_GUARD, 'utf8')
  const commitlint = renderCommitlintConfig(shipped, next)
  const writes: PlannedWrite[] = []
  let keyed = false
  for (const path of Object.keys(manifest.fileHashes ?? {}).sort()) {
    const posix = path.replaceAll('\\', '/')
    const isCommitlint = (COMMITLINT_CONFIG_NAMES as readonly string[]).includes(posix.split('/').pop()!)
    if (!isCommitlint && !(next.style === 'key' && `/${posix}`.endsWith(`/${GUARD_NAME}`))) continue
    const text = await textOf(join(root, path))
    // A file the project deleted stays deleted
    if (text === undefined) continue
    const target = isCommitlint ? commitlint : guard
    const reads = isCommitlint ? commitlintReads(text, next, switched) : text.includes('ticketKey')
    if (isCommitlint && commitlintKeys(text).length === 2) keyed = true
    if (!(await isOwnFile(root, path))) {
      if (!reads) byHand.push(path)
      continue
    }

    const sidecar = `${path}${SIDECAR}`
    const proposed = await textOf(join(root, sidecar))
    if (reads) {
      // A project that never switched keeps its baselines: this file may be the template of another release
      if (text === target && (switched || next.style === 'key')) manifest.fileHashes![path] = hashFileContent(target)
      // What an earlier switch proposed, in the style the project leaves
      if (isCommitlint && proposed !== undefined && !commitlintReads(proposed, next, switched) && isRendered(proposed, shipped)) {
        if (commitlintKeys(proposed).length > 0) keyed = true
        writes.push({ path: sidecar, before: proposed, after: undefined })
      }
      continue
    }

    const baseline = manifest.fileHashes![path]
    if (hashFileContent(text) === baseline || (isCommitlint && isRendered(text, shipped))) {
      writes.push({ path, before: text, after: target })
      manifest.fileHashes![path] = hashFileContent(target)
    } else if (hashFileContent(target) === baseline) {
      // The proposal would be what the project already edited from: it says nothing, and an earlier one of ours says the style the project leaves
      const ours = proposed !== undefined && (proposed === target || (isCommitlint && isRendered(proposed, shipped)))
      if (ours && next.style === 'key') {
        // The file still has to be merged with it: it stays, in the key asked for
        sidecars.push(path)
        if (proposed !== target) writes.push({ path: sidecar, before: proposed, after: target })
      } else {
        byHand.push(path)
        if (ours) writes.push({ path: sidecar, before: proposed, after: undefined })
      }
    } else {
      sidecars.push(path)
      const foreign = proposed !== undefined && !(isCommitlint && isRendered(proposed, shipped))
      if (proposed !== target) writes.push({ path: sidecar, before: proposed, after: target, foreign })
    }
  }
  return { writes, keyed }
}

/**
 * The sentences the CLI wrote, wherever they still stand; the rest of the file is the project's. A baseline follows only an unedited file. With numbers, a
 * sentence in key form is the project's own words unless something says a switch was cut short (`keyed`, or the file itself).
 */
async function planSentences({ root, manifest, next, byHand, urls }: Plan, directories: string[], before: SaaSFoundryManifest, keyed: boolean): Promise<PlannedWrite[]> {
  const pattern = manifest.workflow?.commitFormat?.pattern
  const other = next.style === 'key' ? 'number' : 'key'
  const earlier = pattern === undefined ? [] : [before.workflow?.commitFormat?.pattern, commitPatternInStyle(pattern, other)].filter((each) => each !== undefined && each !== pattern)
  const inPattern = (text: string): string =>
    text.replace(SECTION, (section) => earlier.reduce<string>((result, each) => result.split(`Pattern: \`${each}\``).join(`Pattern: \`${pattern}\``), section))
  const withKeyLine = (text: string, key: TicketKeyStyle): string => text.replace(SECTION, (section) => projectKeyLine(section, key))
  const styleBefore = readTicketKey(before)

  const writes: PlannedWrite[] = []
  for (const path of directories.flatMap((directory) => [...COMMIT_FORMAT_TEXTS, 'CLAUDE.md'].map((name) => (directory === '.' ? name : `${directory}/${name}`)))) {
    const text = await textOf(join(root, path))
    if (text === undefined) continue
    const baseline = manifest.fileHashes?.[path]
    const numbered = commitSentencesInStyle(text, 'number')
    const ours = next.style === 'key' || keyed || holdsKeySentence(text) || baseline === hashFileContent(numbered)
    const inWords = inPattern(ours ? commitSentencesInStyle(text, next.style) : text)
    const named = next.style === 'key' ? withProjectKeyLine(inWords, next.projectKey, [...urls.root, urls.apps.get(dirname(path))]) : withKeyLine(inWords, next)
    // With numbers, a project key line is the project's own too, unless a switch wrote it: the file without it is then the one the baseline records
    const written = next.style === 'key' || keyed || holdsKeySentence(text) || baseline === hashFileContent(named) ? named : inWords
    if (written !== text) {
      if (await isOwnFile(root, path)) writes.push({ path, before: text, after: written })
      // CLAUDE.md is often a link to the AGENTS.md beside it, which is written
      else if (!(await linksToSibling(root, path))) byHand.push(path)
    }
    // An unedited file, or one a switch that was cut short left in this style with the baseline of the other
    const left = commitSentencesInStyle(written, other)
    const leftWithPattern = earlier.map((each) => left.replace(SECTION, (section) => section.split(`Pattern: \`${pattern}\``).join(`Pattern: \`${each}\``)))
    const unedited = [text, left, ...leftWithPattern].flatMap((each) => [
      each,
      ...(styleBefore.ok ? [withKeyLine(each, styleBefore.key)] : []),
      // The manifest can have the key already while the baseline is of the file without its line (#1577)
      ...(next.style === 'key' ? [withKeyLine(each, { style: 'number' })] : [])
    ])
    if (baseline !== undefined && unedited.some((each) => hashFileContent(each) === baseline)) manifest.fileHashes![path] = hashFileContent(written)
  }
  return writes
}

/**
 * The line of the workflow section that names a Jira project by its key (#1577), under the tool, where the installer writes it: it comes, changes and goes with
 * the key. It takes the place of the `Project URL` line an earlier installer wrote there, which holds one of `urls`, those of the manifest, and nothing else.
 */
function projectKeyLine(section: string, key: TicketKeyStyle, urls: (string | undefined)[] = []): string {
  const without = section.replace(/^(- \*\*Tool\*\*: jira\r?\n)- \*\*Project Key\*\*: [A-Z][A-Z0-9_]+\r?\n/m, '$1')
  if (key.style === 'number') return without
  return without
    .replace(/^(- \*\*Tool\*\*: jira\r?\n)- \*\*Project URL\*\*: (https?:\/\/.*?)\r?\n/im, (line, tool: string, url: string) => (urls.some((each) => each?.trim() === url.trim()) ? tool : line))
    .replace(/^(- \*\*Tool\*\*: jira(\r?\n))/m, `$1- **Project Key**: ${key.projectKey}$2`)
}

/** The instructions with the project key in their workflow section, as a switch to that key writes them. */
export function withProjectKeyLine(text: string, projectKey: string, urls: (string | undefined)[]): string {
  return text.replace(SECTION, (section) => projectKeyLine(section, { style: 'key', projectKey }, urls))
}

/** A link to one of the files this command writes in the same folder. */
async function linksToSibling(root: string, path: string): Promise<boolean> {
  const target = await realpath(join(root, path)).catch(() => undefined)
  for (const name of COMMIT_FORMAT_TEXTS) {
    const sibling = join(dirname(path), name)
    if ((await isOwnFile(root, sibling)) && target === (await realpath(join(root, sibling)))) return true
  }
  return false
}

/** The folders under `apps/`, each a workspace or a repository of the project. A linked one is read, and never written. */
export async function appDirectories(root: string): Promise<string[]> {
  const names = await readdir(join(root, 'apps')).catch(() => [])
  const found: string[] = []
  for (const name of names.sort()) {
    if ((await stat(join(root, 'apps', name)).catch(() => undefined))?.isDirectory()) found.push(`apps/${name}`)
  }
  return found
}

async function planUntrackedCommitlint({ root, manifest, next, switched, byHand }: Plan, directories: string[]): Promise<void> {
  for (const directory of directories) {
    const names = await readdir(join(root, directory)).catch(() => [])
    for (const name of names.filter((candidate) => UNTRACKED_COMMITLINT.test(candidate))) {
      const path = directory === '.' ? name : `${directory}/${name}`
      if (manifest.fileHashes?.[path] !== undefined) continue
      const text = (await textOf(join(root, path))) ?? ''
      // Written by the project, it can read a key in its own way; with numbers, only a switch makes an unknown one worth a look
      const reads = next.style === 'key' ? text.includes(`${next.projectKey}-`) : !switched && commitlintReads(text, next, switched)
      if (!reads) byHand.push(path)
    }
  }
}

/** Refused before the first write: a sidecar that is a link, which would lead the write elsewhere, or that holds someone's work. A file that cannot be written fails here too. */
async function checkWrites({ root, writes }: Plan): Promise<void> {
  for (const { path, foreign } of writes) {
    const full = join(root, path)
    const found = await lstat(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (found && !found.isFile()) throw new TicketKeyRefusal(`${path} is not a regular file`, 'Remove it, then run the command again.')
    if (foreign) throw new TicketKeyRefusal(`${path} holds a text this command did not write`, 'Merge it or move it away, then run the command again.')
    if (found) await access(full, constants.W_OK)
  }
}

/** Removes the temporary files a killed run of this command left beside the files it can write. The lock of the manifest is held: no other run owns them. */
async function removeLeftovers({ root, manifest }: Plan, directories: string[]): Promise<void> {
  const tracked = Object.keys(manifest.fileHashes ?? {})
    .map((path) => path.replaceAll('\\', '/'))
    .filter((path) => `/${path}`.endsWith(`/${GUARD_NAME}`) || (COMMITLINT_CONFIG_NAMES as readonly string[]).includes(path.split('/').pop()!))
  const texts = directories.flatMap((directory) => [...COMMIT_FORMAT_TEXTS, 'CLAUDE.md'].map((name) => join(directory, name)))
  const files = new Set([...tracked.flatMap((path) => [path, `${path}${SIDECAR}`]), ...texts].map((path) => join(root, path)))
  for (const directory of new Set([...files].map((path) => dirname(path)))) {
    for (const name of await readdir(directory).catch(() => [])) {
      const replaced = TEMPORARY.exec(name)?.[1]
      if (replaced === undefined || !files.has(join(directory, replaced))) continue
      const leftover = join(directory, name)
      // One that cannot be removed harms nothing
      if (await isOwnFile(root, leftover)) await rm(leftover).catch(() => undefined)
    }
  }
}
