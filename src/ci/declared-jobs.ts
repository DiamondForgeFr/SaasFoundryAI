import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { readValidationWorkflowTemplate } from '../builders/impact-validation'
import { readWorkflow } from '../installers/dependency-scan-detection'
import { MOLTEN_PROJECT_FILE, declaredMoltenJobs } from '../molten-pipeline'
import { isObject } from './config-issue'
import type { DeclaredJobs } from './executor-journal'
import { printable } from './usage-core'

/**
 * The names of the jobs that a project declares (#1423): what `sf ci events` may print of the `job` of a line of the journal of an executor. A journal is
 * hostile data, and no filter of the shapes that an address can take is ever complete, so a job is shown only when its name **is** one the project itself
 * declares, and then in the spelling of the project, never in the journal's. Everything else is `a job this project does not declare`.
 *
 * The places that declare jobs, all read here and nowhere else written:
 *
 * - the workflow that `sf ci generate` writes (its template, in the package): `CI / Impact validation`, `CI / Commitment gate`...;
 * - the workflows of the project itself (`.github/workflows/*.yml`, and those of each repository of a multirepo), by the name of each job and as a pull request
 *   shows it (`<workflow> / <job>`), the reader being the one that detection of dependency scans already uses;
 * - the CI jobs of `.molten/project.json` (`ci.jobs`: the name, the title, and the commit status `local-<name>` that each publishes);
 * - the statuses of `workflow.localCi.requiredStatuses` of the manifest.
 *
 * A place that is not there declares nothing, which is no failure. A place that is there and cannot be read (a link, a file over a mebibyte, a folder that the
 * system refuses, JSON that does not parse) is said in `why`, never with the text it holds. When no place gave a name, no name is shown at all, and `why` says so.
 */

/** The longest name kept, the most names, the most workflow files of a folder, the longest file read: a project that is not what it says must not hold a command. */
const MAX_NAME_LENGTH = 200
const MAX_NAMES = 5000
const MAX_WORKFLOW_FILES = 100
const MAX_FILE_BYTES = 1024 * 1024
/** A name is shown cut at this length, and with no character a terminal would act on. */
const SHOWN_LENGTH = 80

export interface DeclaredJobsDeps {
  /** The template of the workflow that `sf ci generate` writes. Defaults to the one in the package. */
  template?: () => Promise<string>
}

/** The workflow folders of a project: the root's, and those of each repository of a multirepo. */
function workflowFolders(manifest: unknown): string[] {
  const folders = ['.github/workflows']
  if (isObject(manifest) && manifest.structure === 'multirepo' && typeof manifest.projectName === 'string' && /^[\w.-]+$/.test(manifest.projectName) && !manifest.projectName.includes('..')) {
    folders.push(`apps/${manifest.projectName}-api/.github/workflows`, `apps/${manifest.projectName}-web/.github/workflows`)
  }
  return folders
}

type FileRead = { read: 'text'; text: string } | { read: 'absent' } | { read: 'unread'; because: string }

/** A small regular file of the project, read as text: a link, a folder or a big file is not read, and says so (never what it holds). */
async function readSmallFile(path: string): Promise<FileRead> {
  try {
    const found = await lstat(path)
    if (!found.isFile()) return { read: 'unread', because: 'it is not a regular file' }
    if (found.size > MAX_FILE_BYTES) return { read: 'unread', because: 'it is larger than 1 MiB' }
    return { read: 'text', text: await readFile(path, 'utf8') }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? { read: 'absent' } : { read: 'unread', because: `the system refuses it (${printable(String(code ?? 'unknown error'), 20)})` }
  }
}

/** The jobs that the project declares, read from the places above. Never throws. */
export async function readDeclaredJobs(root: string, manifest: unknown, deps: DeclaredJobsDeps = {}): Promise<DeclaredJobs> {
  /** What the project declares, as the journal may write it, and the way the project spells it. */
  const names = new Map<string, string>()
  const unread: string[] = []
  const add = (name: unknown): void => {
    if (typeof name !== 'string') return
    const declared = name.trim()
    // an expression of a workflow (`${{ matrix.node }}`) reads as `*`: it names no job
    if (declared === '' || declared.length > MAX_NAME_LENGTH || declared.includes('*') || names.size >= MAX_NAMES || names.has(declared)) return
    names.set(declared, printable(declared, SHOWN_LENGTH))
  }
  const addWorkflow = (text: string, path: string): void => {
    const workflow = readWorkflow(text, path)
    for (const job of workflow.jobs) {
      const name = job.name ?? job.id
      add(name)
      // as a pull request shows it
      if (workflow.name !== path) add(`${workflow.name} / ${name}`)
    }
  }

  // the workflow that `sf ci generate` writes
  try {
    addWorkflow(await (deps.template ?? readValidationWorkflowTemplate)(), 'test.yml')
  } catch {
    unread.push('the workflow that sf ci generate writes')
  }

  // the workflows of the project
  for (const folder of workflowFolders(manifest)) {
    let entries: string[]
    try {
      entries = await readdir(join(root, folder))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') unread.push(`${folder} (${printable(String(code ?? 'unknown error'), 20)})`)
      continue
    }
    for (const entry of entries
      .filter((candidate) => /\.ya?ml$/i.test(candidate))
      .sort()
      .slice(0, MAX_WORKFLOW_FILES)) {
      const file = await readSmallFile(join(root, folder, entry))
      if (file.read === 'text') addWorkflow(file.text, `${folder}/${entry}`)
      else if (file.read === 'unread') unread.push(`${printable(`${folder}/${entry}`, 100)} (${file.because})`)
    }
  }

  // the CI jobs of the Molten pipeline: each publishes the commit status `local-<name>`
  const molten = await readSmallFile(join(root, MOLTEN_PROJECT_FILE))
  if (molten.read === 'unread') unread.push(`${MOLTEN_PROJECT_FILE} (${molten.because})`)
  else if (molten.read === 'text') {
    try {
      for (const job of declaredMoltenJobs(JSON.parse(molten.text))) {
        add(job.name)
        add(job.title)
        add(`local-${job.name}`)
      }
    } catch {
      unread.push(`${MOLTEN_PROJECT_FILE} (it is not valid JSON)`)
    }
  }

  // the commit statuses that the gate of the project requires
  const localCi = isObject(manifest) && isObject(manifest.workflow) ? manifest.workflow.localCi : undefined
  const required = isObject(localCi) ? localCi.requiredStatuses : undefined
  if (required !== undefined && required !== null) {
    if (Array.isArray(required) && required.every((status) => typeof status === 'string')) for (const status of required) add(status)
    else unread.push('workflow.localCi.requiredStatuses (it is not a list of names)')
  }

  let why: string | undefined
  if (names.size === 0) {
    why =
      unread.length > 0
        ? `no job name is shown: the places that declare the jobs of this project gave none, and ${unread.join(', ')} could not be read`
        : 'no job name is shown: this project declares none'
  } else if (unread.length > 0) {
    why = `${unread.join(', ')} could not be read, so a job that it declares may be shown as undeclared`
  }
  return { resolve: (name) => names.get(name.trim()), ...(why === undefined ? {} : { why }) }
}
