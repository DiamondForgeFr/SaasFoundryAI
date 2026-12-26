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
 * app of a multirepo project, which is a checkout of its own, the adapter, the workflow skill and the workflow section of the instructions.
 *
 * A file is replaced only when it is known to be the CLI's: its bytes have the hash recorded in a manifest, or a status document ships as it is. Any other one
 * is kept, with the new version beside it under `.saasfoundry.new`.
 */
export interface ToolFilesResult {
  /** Paths from the project root. */
  written: string[]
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
async function isRealFolder(root: string, folder: string): Promise<boolean> {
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
    if (current?.equals(next)) continue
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
async function refreshApp(root: string, app: string, workflow: WorkflowConfig & { tool: AdapterTool }, baselines: Hashes, result: ToolFilesResult): Promise<void> {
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
    const retired = await retireStatusDocs(resolve(skillsTemplatesPath, 'workflow'), join(folder, WORKFLOW_SKILL_DIR, 'statuses'), docs, own)
    result.setAside.push(...retired.kept.map(({ keptAs }) => posix.join(app, keptAs)))
    await place(staging, skills, root, app, baselines, result)
    // The review listener of GitHub belongs to the project once it is there
    for (const file of files.filter((name) => !skills.includes(name))) if ((await bytesOf(join(folder, file))) === undefined) await place(staging, [file], root, app, baselines, result)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }

  const instructions = await resolveInstructionFile(folder)
  if (instructions && (await hasWorkflowSection(folder))) {
    if (!(await lstat(join(folder, instructions))).isFile()) throw new Error(`${posix.join(app, instructions)} is a link`)
    const before = await readFile(join(folder, instructions))
    await injectWorkflowSection({ targetPath: folder, workflow, projectUrl: workflow.projectUrl })
    const path = posix.join(app, instructions)
    // Only the generated section changed. The file is recorded as ours again only when it was before
    if (baselines[path] === hashFileContent(before)) result.written.push(path)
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
  for (const written of result.written.filter((file) => file.startsWith(prefix))) {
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

/** Brings the tool files of the project to the workflow it was just given. `applied` is the manifest of the root as written. */
export async function refreshToolFiles(root: string, applied: SaaSFoundryManifest): Promise<ToolFilesResult> {
  const result: ToolFilesResult = { written: [], kept: [], setAside: [], unfinished: [], failed: false }
  const workflow = applied.workflow!
  const tool = workflow.tool
  if (tool !== 'jira' && tool !== 'github-projects') return result
  const baselines = (await manifestIn(root)).fileHashes ?? {}

  try {
    await placeAdapter(root, tool, baselines, result)
  } catch (error) {
    result.failed = true
    result.unfinished.push({ path: 'The project root', why: messageOf(error) })
  }

  for (const name of applied.structure === 'multirepo' ? ['api', 'web'] : []) {
    const app = `apps/${applied.projectName}-${name}`
    const stop = (why: string): void => void result.unfinished.push({ path: app, why })
    try {
      if ((await stat(join(root, app)).catch(() => undefined)) === undefined) {
        stop('it is not here')
        continue
      }
      if (!(await isRealFolder(root, app))) {
        stop('it is reached through a link')
        continue
      }
      if ((await bytesOf(join(root, app, '.saasfoundry.json'))) === undefined) {
        stop('it has no .saasfoundry.json')
        continue
      }
      const child = await manifestIn(join(root, app))
      if (child.workflow?.tool !== tool) {
        stop('its .saasfoundry.json does not follow the root')
        continue
      }
      if (!(await isRealFolder(root, `${app}/${WORKFLOW_SKILL_DIR}`))) {
        stop('it holds no workflow skill')
        continue
      }
      const ofApp = Object.fromEntries(Object.entries(child.fileHashes ?? {}).map(([path, hash]) => [`${app}/${path}`, hash]))
      const kept = result.kept.length
      // The files are rendered from the root: its template says which status documents go with its statuses
      await refreshApp(root, app, { ...child.workflow, template: workflow.template, tool }, { ...ofApp, ...baselines }, result)
      await record(root, app, result, child.fileHashes)
      if (result.kept.length > kept) stop('it holds edited files, which were kept')
    } catch (error) {
      result.failed = true
      stop(messageOf(error))
    }
  }
  await record(root, '.', result, (await manifestIn(root)).fileHashes)
  return result
}
