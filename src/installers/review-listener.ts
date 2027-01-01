import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'

import { mutateProjectManifestSafe } from '../manifest-file'
import { isScaffoldManifest, skillsTemplatesPath, type SaaSFoundryManifest } from '../types'
import { hashFileContent, readManifest } from '../utils'
import { REVIEW_LISTENER_PATH, SHIPPED_TARGET_REVIEW_LISTENERS } from './harness.migrations'

/**
 * The job that moves a ticket when its pull request goes to review or is merged (#1582). Each ticket tool that has one ships its own template, deposited at
 * the same path. The file belongs to the project once it is there: only one we shipped, known by its exact bytes, is ever replaced or removed.
 */
export type ListenerTool = 'github-projects' | 'jira'

const TEMPLATES: Record<ListenerTool, string> = { 'github-projects': 'pr-review-sync.yml', jira: 'pr-review-sync.jira.yml' }
const SIDECAR = '.saasfoundry.new'
/** The secret an edited Jira listener cannot do without. A comment that names it says nothing. */
const SIGNS_IN_TO_JIRA = /^[^#\n]*secrets\.ATLASSIAN_API_TOKEN\b/m

export const shippedListener = (tool: ListenerTool): Promise<Buffer> => readFile(join(skillsTemplatesPath, 'workflow', 'github', TEMPLATES[tool]))

/** What a repository holds at the path of the listener. `unsafe`: a link is in the way, so nothing is read or written there. */
export type ListenerState = { kind: 'absent' | 'unsafe' } | { kind: 'shipped' | 'edited'; tool: ListenerTool }

/** `folder` is the repository, from the root of the project: '' for the root itself. */
export const listenerPath = (folder: string): string => posix.join(folder, REVIEW_LISTENER_PATH)

export async function listenerState(root: string, folder: string): Promise<ListenerState> {
  const file = listenerPath(folder)
  for (const path of [posix.join(folder, '.github'), posix.join(folder, '.github/workflows'), file]) {
    const found = await lstat(join(root, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
      throw error
    })
    if (found === undefined) return { kind: 'absent' }
    if (path === file ? !found.isFile() || found.nlink > 1 : !found.isDirectory()) return { kind: 'unsafe' }
  }
  const content = await readFile(join(root, file))
  for (const tool of ['github-projects', 'jira'] as const) if (content.equals(await shippedListener(tool))) return { kind: 'shipped', tool }
  if (SHIPPED_TARGET_REVIEW_LISTENERS.includes(hashFileContent(content))) return { kind: 'shipped', tool: 'github-projects' }
  return { kind: 'edited', tool: SIGNS_IN_TO_JIRA.test(content.toString('utf8')) ? 'jira' : 'github-projects' }
}

/** `proposed`: the file is kept, with the version of the tool beside it. `not-proposed`: another proposal is there already, and is kept too. */
export type ListenerChange = 'added' | 'replaced' | 'proposed' | 'not-proposed' | 'unchanged' | 'unsafe'

/** Brings the listener of `tool` to a repository. What to do when there is none is the caller's: a project may have deleted it. */
export async function placeListener(root: string, folder: string, tool: ListenerTool): Promise<ListenerChange> {
  const state = await listenerState(root, folder)
  if (state.kind === 'unsafe') return 'unsafe'
  if ('tool' in state && state.tool === tool) return 'unchanged'
  const path = listenerPath(folder)
  const next = await shippedListener(tool)
  if (state.kind === 'edited') {
    const there = await lstat(join(root, `${path}${SIDECAR}`)).catch(() => undefined)
    if (there && !(there.isFile() && (await readFile(join(root, `${path}${SIDECAR}`))).equals(next))) return 'not-proposed'
    if (!there) await writeFile(join(root, `${path}${SIDECAR}`), next, { flag: 'wx' })
    return 'proposed'
  }
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), next, { flag: state.kind === 'absent' ? 'wx' : 'w' })
  await followBaseline(root, folder, tool === 'github-projects' ? hashFileContent(next) : undefined)
  return state.kind === 'absent' ? 'added' : 'replaced'
}

/** Removes a listener we shipped, and nothing else. False when it is not one. */
export async function removeShippedListener(root: string, folder: string): Promise<boolean> {
  if ((await listenerState(root, folder)).kind !== 'shipped') return false
  await rm(join(root, listenerPath(folder)))
  await followBaseline(root, folder, undefined)
  return true
}

/**
 * The baseline a generated project keeps of the GitHub listener, in the manifest of the root and in the one of the app. The template of a Jira project holds
 * no listener: with a baseline, `sf update` would take the Jira one for a file the template dropped, and remove it.
 */
async function followBaseline(root: string, folder: string, hash: string | undefined): Promise<void> {
  const places = [{ manifest: root, path: listenerPath(folder) }, ...(folder === '' ? [] : [{ manifest: join(root, folder), path: REVIEW_LISTENER_PATH }])]
  for (const { manifest: at, path } of places) {
    const manifest: SaaSFoundryManifest | null = await readManifest(at)
    const known = manifest?.fileHashes?.[path]
    const wanted = hash !== undefined && (known !== undefined || (manifest !== null && isScaffoldManifest(manifest))) ? hash : undefined
    if (!manifest?.fileHashes || known === wanted) continue
    await mutateProjectManifestSafe(at, (current) => {
      const others = Object.fromEntries(Object.entries(current.fileHashes ?? {}).filter(([file]) => file !== path))
      current.fileHashes = wanted === undefined ? others : { ...others, [path]: wanted }
    })
  }
}
