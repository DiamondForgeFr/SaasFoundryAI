import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'

import { resolveInstructionFile } from '../harness/agent-instructions'
import { mutateProjectManifestSafe } from '../manifest-file'
import { skillsTemplatesPath, type SaaSFoundryManifest, type WorkflowConfig } from '../types'
import { hashFileContent, readManifest } from '../utils'
import { installToolSkill } from './tool-skill.installer'
import { hasWorkflowSection, injectWorkflowSection, installWorkflowSkill, isShippedStatusDoc, listFiles, retireStatusDocs, WORKFLOW_SKILL_DIR } from './workflow-skill.installer'

/**
 * The files of a project that follow its workflow tool, when `sf workflow use` moves it to Jira or away from it (#1577): the adapter at the root, and in each
 * app of a multirepo project, which is a checkout of its own, the adapter, the workflow skill and the workflow section of the instructions. The apps of a
 * monorepo hold a copy of the skill and of the adapter too. Its script runs only in the project root, but the skill is the one an agent reads when it works in
 * the app, with the tool and the statuses it names: it follows as well.
 *
 * A file is replaced only when it is known to be the CLI's: its bytes have the hash recorded in a manifest, or a status document ships as it is. Any other one
 * is kept, with the new version beside it under `.saasfoundry.new`.
 */
export interface ToolFilesResult {
  /** The files whose content changed, as paths from the project root. */
  written: string[]
  /** The files that are as the CLI writes them, changed by this run or not: their hash is the one to record. */
  ours: string[]
  /** Kept as they are, each with a proposal to merge. */
  kept: string[]
  /** Edited status documents the new preset has not: where each one is now. */
  setAside: string[]
  /** The apps that do not follow yet, and why. */
  unfinished: { path: string; why: string }[]
  /** Whether a step failed, rather than having nothing to work on. */
  failed: boolean
}

type AdapterTool = 'github-projects' | 'jira'
type Hashes = Record<string, string>

const SIDECAR = '.saasfoundry.new'
const bytesOf = (path: string): Promise<Buffer | undefined> =>
  readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })

/** The folder is there, and no link in its path leads a write elsewhere. */
export async function isRealFolder(root: string, folder: string): Promise<boolean> {
  const real = await realpath(join(root, folder)).catch(() => undefined)
  return real !== undefined && real === join(await realpath(root), folder)
}

/** Refuses a folder that a link takes elsewhere, before anything is made or removed in it. The part that does not exist yet is not looked at. */
async function assertInside(root: string, folder: string): Promise<void> {
  let there = folder
  while (there !== '.' && (await lstat(join(root, there)).catch(() => undefined)) === undefined) there = posix.dirname(there)
  if (there !== '.' && !(await isRealFolder(root, there))) throw new Error(`${there} is reached through a link`)
}

/** Copies each file that differs, unless it may hold someone's work. `folder` and the results are relative to the root, `files` to the folder. */
async function place(source: string, files: string[], root: string, folder: string, baselines: Hashes, result: ToolFilesResult): Promise<void> {
  for (const file of files) {
    const path = posix.join(folder, file)
    await assertInside(root, posix.dirname(path))
    // A merge under way, or a proposal of another version: it is the developer's to settle, never replaced
    const proposal = await lstat(join(root, `${path}${SIDECAR}`)).catch(() => undefined)
    const same = proposal?.isFile() && (await readFile(join(root, `${path}${SIDECAR}`))).equals(await readFile(join(source, file)))
    if (proposal && !same) throw new Error(`${path}${SIDECAR} is there already, with other content: merge it, then delete it`)
  }
  for (const file of files) {
    const path = posix.join(folder, file)
    const target = join(root, path)
    const found = await lstat(target).catch(() => undefined)
    if (found !== undefined && !found.isFile()) throw new Error(`${path} is not a regular file`)
    const [current, next] = [await bytesOf(target), await readFile(join(source, file))]
    if (current?.equals(next)) {
      result.ours.push(path)
      continue
    }
    const ours = current === undefined || baselines[path] === hashFileContent(current) || (await isStatusDocOfOurs(file, current))
    await mkdir(dirname(target), { recursive: true })
    if (!ours) {
      await writeFile(`${target}${SIDECAR}`, next)
      result.kept.push(path)
      continue
    }
    await copyFile(join(source, file), target)
    await chmod(target, (await stat(join(source, file))).mode)
    result.written.push(path)
    result.ours.push(path)
  }
}

async function isStatusDocOfOurs(file: string, content: Buffer): Promise<boolean> {
  const prefix = `${WORKFLOW_SKILL_DIR}/statuses/`
  return file.startsWith(prefix) && isShippedStatusDoc(resolve(skillsTemplatesPath, 'workflow'), file.slice(prefix.length), content)
}

/** The adapter of the tool, at the root. A file that is missing is put back, whichever it is. */
async function placeAdapter(root: string, tool: AdapterTool, baselines: Hashes, result: ToolFilesResult): Promise<void> {
  const folder = `.claude/skills/sf-tool-${tool}`
  const source = join(skillsTemplatesPath, 'tools', tool)
  await place(source, await listFiles(source), root, folder, baselines, result)
}

/** One app: rendered in a folder of its own first, so that nothing of the app is replaced before it is compared. */
async function refreshApp(root: string, app: string, ownRepository: boolean, workflow: WorkflowConfig & { tool: AdapterTool }, baselines: Hashes, result: ToolFilesResult): Promise<void> {
  const folder = join(root, app)
  const own: Hashes = Object.fromEntries(
    Object.entries(baselines)
      .filter(([path]) => path.startsWith(`${app}/`))
      .map(([path, hash]) => [path.slice(app.length + 1), hash])
  )
  const staging = await mkdtemp(join(tmpdir(), 'sf-workflow-app-'))
  try {
    await installWorkflowSkill({ targetPath: staging, workflow, injectSection: false })
    await installToolSkill({ targetPath: staging, tool: workflow.tool })
    const files = await listFiles(staging)
    const skills = files.filter((file) => file.startsWith('.claude/'))
    const docs = new Set(files.filter((file) => file.startsWith(`${WORKFLOW_SKILL_DIR}/statuses/`)).map((file) => posix.basename(file)))
    await assertInside(root, `${app}/${WORKFLOW_SKILL_DIR}/statuses`)
    await place(staging, skills, root, app, baselines, result)
    // Only once the new documents are there: an app that stops above keeps those it had
    const retired = await retireStatusDocs(resolve(skillsTemplatesPath, 'workflow'), join(folder, WORKFLOW_SKILL_DIR, 'statuses'), docs, own)
    result.setAside.push(...retired.kept.map(({ keptAs }) => posix.join(app, keptAs)))
    // The review listener of GitHub belongs to the project once it is there. GitHub reads it at the top of a repository only
    for (const file of files.filter((name) => ownRepository && !skills.includes(name)))
      if ((await bytesOf(join(folder, file))) === undefined) await place(staging, [file], root, app, baselines, result)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }

  const instructions = await resolveInstructionFile(folder)
  if (instructions && (await hasWorkflowSection(folder))) {
    if (!(await lstat(join(folder, instructions))).isFile()) throw new Error(`${posix.join(app, instructions)} is a link`)
    const before = await readFile(join(folder, instructions))
    await injectWorkflowSection({ targetPath: folder, workflow, projectUrl: workflow.projectUrl })
    const path = posix.join(app, instructions)
    if (!before.equals(await readFile(join(folder, instructions)))) result.written.push(path)
    // Only the generated section changed. The file is recorded as ours again only when it was before
    if (baselines[path] === hashFileContent(before)) result.ours.push(path)
  }
}

/** Records the hash of what was written in the manifest that tracks it: the root's or the app's. A manifest with nothing to change is not written. */
async function record(root: string, folder: string, result: ToolFilesResult, previous: Hashes | undefined): Promise<void> {
  const prefix = folder === '.' ? '' : `${folder}/`
  const areaOf = (path: string): string => /^apps\/[^/]+\//.exec(path)?.[0] ?? ''
  const areas = new Set(
    Object.keys(previous ?? {})
      .filter((path) => path.slice(areaOf(path).length).startsWith('.claude/skills/'))
      .map(areaOf)
  )
  const hashes: Hashes = { ...previous }
  for (const written of result.ours.filter((file) => file.startsWith(prefix))) {
    const path = written.slice(prefix.length)
    if (areas.has(areaOf(path)) || path in hashes) hashes[path] = hashFileContent(await readFile(join(root, written)))
  }
  // A status document the new preset has not, and that was removed
  for (const path of Object.keys(hashes)) {
    const doc = path.includes(`${WORKFLOW_SKILL_DIR}/statuses/`) && (folder !== '.' || path.startsWith('apps/'))
    if (doc && (await bytesOf(join(root, folder, path))) === undefined && (await isRealFolder(root, dirname(posix.join(folder, path))))) delete hashes[path]
  }
  if (Object.keys(hashes).length === Object.keys(previous ?? {}).length && Object.entries(hashes).every(([path, hash]) => previous?.[path] === hash)) return
  await mutateProjectManifestSafe(join(root, folder), (manifest) => {
    manifest.fileHashes = hashes
  })
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

async function manifestIn(folder: string): Promise<SaaSFoundryManifest> {
  const manifest = await readManifest(folder)
  if (manifest === null) throw new Error('its .saasfoundry.json could not be read')
  return manifest
}

const appsOf = (manifest: SaaSFoundryManifest): string[] => ['api', 'web'].map((name) => (manifest.structure === 'multirepo' ? `apps/${manifest.projectName}-${name}` : `apps/${name}`))

/**
 * What still shows that the project was on Jira, once its root has left it (#1577): the manifest of a multirepo app, or an adapter, which nothing removes. An
 * unfinished return is finished on the next run thanks to it, and a project that never was on Jira has none.
 */
export async function tracesOfJira(root: string, manifest: SaaSFoundryManifest): Promise<{ manifests: boolean; files: boolean }> {
  const apps = appsOf(manifest)
  const children = manifest.structure === 'multirepo' ? await Promise.all(apps.map((app) => readManifest(join(root, app)))) : []
  const adapters = await Promise.all(['.', ...apps].map((folder) => stat(join(root, folder, '.claude/skills/sf-tool-jira')).catch(() => undefined)))
  return { manifests: children.some((child) => child?.workflow?.tool === 'jira'), files: adapters.some((found) => found !== undefined) }
}

/** Brings the tool files of the project to the workflow it was just given. `applied` is the manifest of the root as written. */
export async function refreshToolFiles(root: string, applied: SaaSFoundryManifest): Promise<ToolFilesResult> {
  const result: ToolFilesResult = { written: [], ours: [], kept: [], setAside: [], unfinished: [], failed: false }
  const workflow = applied.workflow!
  // No tool has no file, but an app still has to follow
  const tool = workflow.tool === 'jira' || workflow.tool === 'github-projects' ? workflow.tool : undefined
  const ownRepository = applied.structure === 'multirepo'
  const baselines = (await manifestIn(root)).fileHashes ?? {}

  try {
    if (tool) await placeAdapter(root, tool, baselines, result)
  } catch (error) {
    result.failed = true
    result.unfinished.push({ path: 'The project root', why: messageOf(error) })
  }

  for (const app of appsOf(applied)) {
    const stop = (why: string): void => void result.unfinished.push({ path: app, why })
    const kept = result.kept.length
    try {
      if (ownRepository) {
        const why = await whyNotFollowing(root, app, workflow.tool)
        if (why !== undefined) {
          stop(why)
          continue
        }
        if (!tool) continue
        const child = await manifestIn(join(root, app))
        const ofApp = Object.fromEntries(Object.entries(child.fileHashes ?? {}).map(([path, hash]) => [`${app}/${path}`, hash]))
        // From the manifest of the app, which its statuses and its template come from: a new preset of the root on GitHub leaves both as they are
        await refreshApp(root, app, ownRepository, { ...child.workflow, template: child.workflow?.template ?? workflow.template, tool }, { ...ofApp, ...baselines }, result)
        await record(root, app, result, child.fileHashes)
      } else {
        // An app of a monorepo is a folder of the project: with no copy of the skill, it has nothing to follow
        if (!tool || (await lstat(join(root, app, WORKFLOW_SKILL_DIR)).catch(() => undefined)) === undefined) continue
        await refreshApp(root, app, ownRepository, { ...workflow, tool }, baselines, result)
      }
      if (result.kept.length > kept) stop('it holds edited files, which were kept')
    } catch (error) {
      result.failed = true
      stop(messageOf(error))
    }
  }
  await record(root, '.', result, (await manifestIn(root)).fileHashes)
  return result
}

/** Why nothing can be done in an app of a multirepo project, or `undefined`. None of these is a failure: the app is not a part of this checkout, or not ready. */
async function whyNotFollowing(root: string, app: string, tool: string): Promise<string | undefined> {
  if ((await stat(join(root, app)).catch(() => undefined)) === undefined) return 'it is not here'
  if (!(await isRealFolder(root, app))) return 'it is reached through a link'
  if ((await bytesOf(join(root, app, '.saasfoundry.json'))) === undefined) return 'it has no .saasfoundry.json'
  if ((await manifestIn(join(root, app))).workflow?.tool !== tool) return 'its .saasfoundry.json does not follow the root'
  if (tool !== 'none' && !(await isRealFolder(root, `${app}/${WORKFLOW_SKILL_DIR}`))) return 'it holds no workflow skill'
  return undefined
}
