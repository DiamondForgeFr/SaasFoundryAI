import { constants, type Stats } from 'node:fs'
import { lstat, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { applyEdits, parseTree, type Edit, type Node } from 'jsonc-parser'

import { MOLTEN_PROJECT_FILE } from '../molten-pipeline'
import type { DependencyScanDeclaration } from './scan-declaration'

/**
 * `ci.security` of a repository's `.molten/project.json`: the declaration MoltenTerm reads to follow the project's dependency scan.
 * This module reads it and writes it in place, and only it: the rest of the file is the project's and stays byte for byte as it is.
 */

export type MoltenSecurityRead =
  /** No `.molten/project.json`: the project does not use MoltenTerm's pipeline, and this CLI never creates the file. */
  | { state: 'no-file' }
  /** The file declares no `ci.security`. */
  | { state: 'absent' }
  /** The file declares one: the raw value, which may not be a usable declaration. */
  | { state: 'present'; security: unknown }
  /** The file cannot be read as a pipeline, or is a link: it is never written. */
  | { state: 'error'; message: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

interface MoltenFile {
  path: string
  text: string
  /** What the file was when it was read: the write refuses a file that moved since. */
  identity: { dev: number; ino: number; size: number; mtimeMs: number; mode: number }
  project: Record<string, unknown>
}

type MoltenFileRead = { state: 'no-file' } | { state: 'error'; message: string } | { state: 'file'; file: MoltenFile }

const fileLabel = MOLTEN_PROJECT_FILE.replaceAll('\\', '/')

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Read the file without following a link: a link at `.molten` or at the file is refused, and so is a file linked elsewhere. */
async function readMoltenFile(repoDir: string): Promise<MoltenFileRead> {
  const directory = join(repoDir, dirname(MOLTEN_PROJECT_FILE))
  const path = join(repoDir, MOLTEN_PROJECT_FILE)
  try {
    const folder = await lstatOrUndefined(directory)
    if (!folder) return { state: 'no-file' }
    if (folder.isSymbolicLink() || !folder.isDirectory()) return { state: 'error', message: `${dirname(fileLabel)} must be a real directory, not a link` }
    const before = await lstatOrUndefined(path)
    if (!before) return { state: 'no-file' }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1) return { state: 'error', message: `${fileLabel} must be a regular, non-linked file` }
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    let text: string
    let opened
    try {
      opened = await handle.stat()
      text = await handle.readFile('utf8')
    } finally {
      await handle.close()
    }
    if (opened.ino !== before.ino || opened.dev !== before.dev) return { state: 'error', message: `${fileLabel} changed while it was being read` }
    let project: unknown
    try {
      project = JSON.parse(text)
    } catch (error) {
      return { state: 'error', message: `${fileLabel}: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (!isRecord(project)) return { state: 'error', message: `${fileLabel} must hold a JSON object` }
    if (project.ci !== undefined && !isRecord(project.ci)) return { state: 'error', message: `${fileLabel}: ci must be an object` }
    return { state: 'file', file: { path, text, identity: { dev: opened.dev, ino: opened.ino, size: opened.size, mtimeMs: opened.mtimeMs, mode: opened.mode & 0o777 }, project } }
  } catch (error) {
    return { state: 'error', message: `${fileLabel}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** The `ci.security` a repository's `.molten/project.json` declares. Never runs `molten`, never writes. */
export async function readMoltenSecurity(repoDir: string): Promise<MoltenSecurityRead> {
  const read = await readMoltenFile(repoDir)
  if (read.state !== 'file') return read
  const ci = read.file.project.ci
  const security = isRecord(ci) ? ci.security : undefined
  return security === undefined || security === null ? { state: 'absent' } : { state: 'present', security }
}

/** How the file lays its lines out, so an inserted block looks like the rest of it. */
interface Layout {
  /** One level of indentation: a tab, or the file's own width in spaces. */
  unit: string
  eol: string
}

function layoutOf(text: string): Layout {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const indented = /^([ \t]+)\S/m.exec(text)?.[1]
  if (!indented) return { unit: '  ', eol }
  if (indented.startsWith('\t')) return { unit: '\t', eol }
  // The indent of the first nested line is one level: the file's own width (JSON.stringify takes ten at most).
  return { unit: ' '.repeat(Math.min(indented.length, 10)), eol }
}

/** The whitespace that starts the line `offset` is on. */
function lineIndentAt(text: string, offset: number): string {
  const start = text.lastIndexOf('\n', offset - 1) + 1
  return /^[ \t]*/.exec(text.slice(start))?.[0] ?? ''
}

/** `value` as JSON laid out in the file's own style, its lines after the first indented by `indent`. */
function prettyPrint(value: unknown, indent: string, layout: Layout): string {
  return JSON.stringify(value, null, layout.unit).split('\n').join(`${layout.eol}${indent}`)
}

/** The property `key` of an object node, or nothing. A key written twice is refused: an edit could not tell which one the parser keeps. */
function findProperty(object: Node, key: string): Node | undefined {
  const found = (object.children ?? []).filter((property) => property.type === 'property' && property.children?.[0]?.value === key)
  if (found.length > 1) throw new Error(`${fileLabel} was not changed: it declares "${key}" more than once.`)
  return found[0]
}

/**
 * The edit that adds `key: value` to an object node and touches nothing else: the last property gets the comma it needs and the new
 * lines follow it. The formatter of the parser library is not used: it reformats the whole line an edit lands on, jobs included.
 */
function appendProperty(text: string, object: Node, key: string, value: unknown, layout: Layout): Edit {
  const properties = object.children ?? []
  const last = properties[properties.length - 1]
  if (!last) return { offset: object.offset, length: object.length, content: prettyPrint({ [key]: value }, lineIndentAt(text, object.offset), layout) }
  const end = last.offset + last.length
  // An object written on one line stays on it
  if (!text.slice(object.offset, last.offset).includes('\n')) return { offset: end, length: 0, content: `, ${JSON.stringify(key)}: ${JSON.stringify(value)}` }
  const indent = lineIndentAt(text, last.offset)
  return { offset: end, length: 0, content: `,${layout.eol}${indent}${JSON.stringify(key)}: ${prettyPrint(value, indent, layout)}` }
}

/** The text of the file once `ci.security` is `declaration`, and nothing else is different. */
function withSecurity(text: string, declaration: DependencyScanDeclaration): string {
  const root = parseTree(text)
  if (!root || root.type !== 'object') throw new Error(`${fileLabel} was not changed: the edit would not leave valid JSON.`)
  const layout = layoutOf(text)
  const ci = findProperty(root, 'ci')
  const ciValue = ci?.children?.[1]
  if (!ci || !ciValue) return applyEdits(text, [appendProperty(text, root, 'ci', { security: declaration }, layout)])
  if (ciValue.type !== 'object') throw new Error(`${fileLabel}: ci must be an object`)
  const security = findProperty(ciValue, 'security')
  const securityValue = security?.children?.[1]
  const edit: Edit = securityValue
    ? { offset: securityValue.offset, length: securityValue.length, content: prettyPrint(declaration, lineIndentAt(text, securityValue.offset), layout) }
    : appendProperty(text, ciValue, 'security', declaration, layout)
  return applyEdits(text, [edit])
}

export interface WriteMoltenSecurityResult {
  /** The file after the edit, which the write checked parses back to exactly the intended object. */
  text: string
}

/**
 * Put `declaration` in `ci.security` of the repository's `.molten/project.json`, replacing a `ci.security` the file already has and adding
 * `ci` when it has none. The file is edited in place, so what it holds besides `ci.security` is byte for byte what it was: indentation,
 * comments and the layout of the jobs. The result is parsed again and must be the file as it was with that one value changed; otherwise
 * nothing is written. The file is replaced through a temporary file beside it, and only if it is still the file that was read.
 *
 * It never creates the file. With `dryRun` it computes and checks the edit and writes nothing.
 */
export async function writeMoltenSecurity(repoDir: string, declaration: DependencyScanDeclaration, { dryRun = false }: { dryRun?: boolean } = {}): Promise<WriteMoltenSecurityResult> {
  const read = await readMoltenFile(repoDir)
  if (read.state === 'no-file') throw new Error(`${fileLabel} does not exist: the CLI never creates it.`)
  if (read.state === 'error') throw new Error(read.message)
  const { file } = read

  const text = withSecurity(file.text, declaration)
  const expected = JSON.parse(JSON.stringify(file.project)) as Record<string, unknown>
  expected.ci = { ...(isRecord(expected.ci) ? expected.ci : {}), security: declaration }
  let reparsed: unknown
  try {
    reparsed = JSON.parse(text)
  } catch {
    throw new Error(`${fileLabel} was not changed: the edit would not leave valid JSON.`)
  }
  if (!isDeepStrictEqual(reparsed, expected)) throw new Error(`${fileLabel} was not changed: the edit would change more than ci.security.`)
  if (dryRun) return { text }

  const before = await lstatOrUndefined(file.path)
  const { identity } = file
  if (!before || before.isSymbolicLink() || before.ino !== identity.ino || before.dev !== identity.dev || before.size !== identity.size || before.mtimeMs !== identity.mtimeMs) {
    throw new Error(`${fileLabel} changed while the edit was prepared: it was left as it is.`)
  }
  const temporary = join(dirname(file.path), `.project.json.${process.pid}.${Date.now()}.tmp`)
  try {
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, identity.mode)
    try {
      await handle.writeFile(text)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, file.path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return { text }
}
