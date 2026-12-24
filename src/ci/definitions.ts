import { existsSync } from 'node:fs'
import { lstat, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'

import { readValidationWorkflowTemplate, renderValidationWorkflow, type ImpactValidationProfile } from '../builders/impact-validation'
import { resolveLocalCiGate } from '../local-ci-gate'
import { mutateProjectManifestSafe } from '../manifest-file'
import { writeMigratedFile } from '../migrations/module/conflict'
import type { SaaSFoundryManifest } from '../types'
import { hashFileContent } from '../utils'
import { isObject } from './config-issue'
import type { PlacementContext } from './constraints'
import { MAX_WORKFLOW_FILES, readSmallFile, workflowFolders } from './declared-jobs'
import { CI_KIND_LABELS } from './kinds'
import { readCiPlacement, type CiPlacementReading } from './placement'
import { CiPlacementError, writeFailureCause } from './placement-record'
import { contextOf, localPlatformOf, readRepositoryFacts, type RepositoryFacts } from './repo-context'
import { printable } from './usage-core'
import { isGithubOnly, planCiWorkflow, placeText, WORKFLOW_KINDS, type CiWorkflowPlan, type WorkflowPlanResult, type WorkflowRefusal } from './workflow-plan'

/**
 * The CI definitions of a project, generated from its placement (#1419, FR-CIP-005). The definition this release generates is the GitHub
 * workflow of the harness (`.github/workflows/test.yml`): it carries only the validation that the placement puts on GitHub, so a job is in
 * exactly one place. `.molten/project.json` stays the developer's: generation reads it (the commit statuses the workflow waits for when the
 * pull-request-ready check is on this computer) and never writes it.
 *
 * Generation reads the placement the way every other reader does (`readCiPlacement`, what `sf ci placement --json` prints) and **refuses while
 * the placement does not hold** (`planCiWorkflow`). The files it writes go through the conflict-aware writer: a workflow the developer edited is
 * never overwritten, the change lands in a `.saasfoundry.new` sidecar beside it and is reported.
 */

/** Where a generated workflow lives in a project, and the profile it is rendered for. */
export interface WorkflowTarget {
  path: string
  profile: ImpactValidationProfile
}

/** The GitHub workflows `sf new` generates for a manifest: the root one of a monorepo, the one of each repository of a multirepo, none for a project with no stack. */
export function workflowTargets(manifest: unknown): WorkflowTarget[] {
  if (!isObject(manifest) || typeof manifest.projectName !== 'string') return []
  const file = '.github/workflows/test.yml'
  if (manifest.structure === 'monorepo') return [{ path: file, profile: 'monorepo' }]
  if (manifest.structure === 'multirepo')
    return [
      { path: `apps/${manifest.projectName}-api/${file}`, profile: 'api' },
      { path: `apps/${manifest.projectName}-web/${file}`, profile: 'web' }
    ]
  return []
}

/** The branches the workflow is rendered for, from the manifest (the same inputs the builders use). */
function branchesOf(manifest: Record<string, unknown>): { mainBranch: string; workingBranch?: string; workflow?: unknown } {
  const workflow = manifest.workflow
  const workingBranch = isObject(workflow) && typeof workflow.workingBranch === 'string' && workflow.workingBranch !== '' ? workflow.workingBranch : undefined
  return { mainBranch: typeof manifest.mainBranch === 'string' && manifest.mainBranch !== '' ? manifest.mainBranch : 'main', ...(workingBranch !== undefined ? { workingBranch } : {}), workflow }
}

/**
 * The branches whose required checks decide whether a pull request can be merged: the working branch (when the manifest names one) and the main branch.
 * The lines of a project (`rc-*`, `milestone/**`) are rulesets of their own, which a name cannot ask for.
 */
export function pullRequestBranches(manifest: unknown): string[] {
  const { mainBranch, workingBranch } = branchesOf(isObject(manifest) ? manifest : {})
  return [...new Set([...(workingBranch !== undefined ? [workingBranch] : []), mainBranch])]
}

export type DefinitionsPlanning = { ok: true; reading: CiPlacementReading; plan: CiWorkflowPlan; warnings: string[] } | { ok: false; refusals: WorkflowRefusal[] }

/**
 * The plan of the definitions for a manifest, or why there is none. `context` is what the constraints read (the visibility of the repository, the
 * platform of this computer); the local CI statuses the workflow waits for are the ones the gate resolves for the project at `root`.
 */
export function planDefinitions(manifest: unknown, root: string, context: PlacementContext): DefinitionsPlanning {
  const reading = readCiPlacement(manifest, { context })
  const result: WorkflowPlanResult = planCiWorkflow({ reading, context, localGate: resolveLocalCiGate(root, isObject(manifest) ? (manifest as unknown as SaaSFoundryManifest) : null) })
  return result.ok ? { ok: true, reading, plan: result.plan, warnings: result.warnings } : result
}

/**
 * `planDefinitions` for a caller that asks GitHub about the repository only when it must: the visibility is read when the plan puts work off GitHub-hosted
 * runners, and not for a project that chose nothing or chose GitHub, whose workflow is the legacy one whatever the visibility is. The plan is made once with a
 * private repository to see where the work goes (a question that needs no answer from GitHub); when work goes elsewhere, the facts are read and the plan is
 * made again against them, with the visibility asked (`contextOf`), so that what is planned here is what `sf ci generate` plans. `readFacts` absent: nothing
 * is asked, and a self-hosted runner is refused, its repository being of an unknown visibility.
 */
export async function planDefinitionsAsked(manifest: unknown, root: string, readFacts: (() => Promise<RepositoryFacts>) | undefined): Promise<DefinitionsPlanning> {
  if (readFacts === undefined) return planDefinitions(manifest, root, {})
  const localPlatform = localPlatformOf()
  const hypothetical = planDefinitions(manifest, root, { visibility: 'private', ...(localPlatform !== undefined ? { localPlatform } : {}) })
  if (!hypothetical.ok || isGithubOnly(hypothetical.plan)) return hypothetical
  return planDefinitions(manifest, root, contextOf(await readFacts()))
}

/** What `sf ci generate` did to one workflow file. `would-*` is what a dry run says it would do. */
export type TargetState = 'unchanged' | 'written' | 'sidecar' | 'would-write' | 'would-sidecar' | 'missing' | 'refused'

export interface TargetOutcome {
  path: string
  state: TargetState
  /** The sidecar the change is in, when it is. */
  sidecar?: string
  /** Why the file was left alone (`refused`, `missing`). */
  note?: string
}

/**
 * Generate the workflow of each target for a plan. A file that does not exist is left alone (`sf update` restores it); one that resolves outside
 * the project is refused; one that was edited by hand (or that the manifest never tracked) is never overwritten: the new version goes to a
 * sidecar. A file that is as the plan renders it is not touched. Written in place, its new hash becomes the baseline of `sf update`.
 */
export async function applyDefinitions(params: { root: string; manifest: unknown; plan: CiWorkflowPlan; dryRun?: boolean }): Promise<TargetOutcome[]> {
  const { root, manifest, plan, dryRun = false } = params
  if (!isObject(manifest)) return []
  const template = await readValidationWorkflowTemplate()
  const branches = branchesOf(manifest)
  const tracked = isObject(manifest.fileHashes) ? (manifest.fileHashes as Record<string, string>) : {}
  const rootReal = await realpath(root)
  const outcomes: TargetOutcome[] = []

  for (const target of workflowTargets(manifest)) {
    const full = join(root, target.path)
    if (!existsSync(full)) {
      outcomes.push({ path: target.path, state: 'missing', note: 'the file is not there: run sf update to restore it, then generate again' })
      continue
    }
    const real = await realpath(full)
    if (!real.startsWith(rootReal + sep)) {
      outcomes.push({ path: target.path, state: 'refused', note: 'the file resolves outside the project (a link)' })
      continue
    }
    const desired = renderValidationWorkflow(template, { profile: target.profile, ...branches, plan })
    const current = await readFile(full, 'utf8')
    if (current === desired) {
      outcomes.push({ path: target.path, state: 'unchanged' })
      continue
    }
    // Edited by hand, or never tracked by the manifest: nobody can say the file is the harness's to replace, so the change goes beside it.
    const edited = tracked[target.path] === undefined || hashFileContent(current) !== tracked[target.path]
    // The sidecar is written by name, and a write follows a link: one that is already there as a link could send the workflow anywhere, so it is never written through.
    if (edited && (await isLink(`${full}.saasfoundry.new`))) {
      outcomes.push({ path: target.path, state: 'refused', note: `${target.path}.saasfoundry.new is a link: remove it, then generate again` })
      continue
    }
    if (dryRun) {
      outcomes.push({ path: target.path, state: edited ? 'would-sidecar' : 'would-write', ...(edited ? { sidecar: `${target.path}.saasfoundry.new` } : {}) })
      continue
    }
    // the writer decides by the recorded hash: an untracked file is given one no content has, so that it falls to the sidecar like an edited one
    const hashes = { ...tracked, [target.path]: edited && tracked[target.path] === undefined ? 'untracked' : tracked[target.path] }
    const written = await writeMigratedFile(root, target.path, desired, { fileHashes: hashes } as unknown as SaaSFoundryManifest)
    if (written === 'sidecar') {
      outcomes.push({ path: target.path, state: 'sidecar', sidecar: `${target.path}.saasfoundry.new` })
      continue
    }
    await recordHash(root, target.path, hashFileContent(desired))
    outcomes.push({ path: target.path, state: 'written' })
  }
  return outcomes
}

/** Whether a path is a symbolic link (a link that points nowhere included), without following it. A path that is not there is not one. */
async function isLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink()
  } catch {
    return false
  }
}

/** Whether a workflow file that is there already sends work to a lent machine: where `sf ci generate` says so when it refuses to change it. */
export interface WorkflowReach {
  path: string
  /** The file names `self-hosted` or the label of a machine the manifest declares. */
  lentMachine: boolean
}

/**
 * What the workflow files that are in the project reach now, read without writing: a refusal changes nothing, so a file that was generated onto a lent
 * machine keeps running there, which the developer must be told. A file that is not there, or that resolves outside the project, is not read.
 */
export async function existingWorkflowReach(root: string, manifest: unknown): Promise<WorkflowReach[]> {
  if (!isObject(manifest)) return []
  const labels = readCiPlacement(manifest).resources.machines.map((machine) => machine.label)
  return (await workflowCode(root, manifest)).map(({ path, code }) => ({ path, lentMachine: namesWord(code, 'self-hosted') || labels.some((label) => namesWord(code, label)) }))
}

/**
 * The code of each generated workflow file that is there, read without writing: the lines that are not comments (a word in a comment sends nothing anywhere). A
 * file that is not there, or that resolves outside the project, is not read.
 */
async function workflowCode(root: string, manifest: Record<string, unknown>): Promise<Array<{ path: string; code: string }>> {
  const rootReal = await realpath(root)
  const files: Array<{ path: string; code: string }> = []
  for (const target of workflowTargets(manifest)) {
    const full = join(root, target.path)
    if (!existsSync(full)) continue
    const real = await realpath(full)
    if (!real.startsWith(rootReal + sep)) continue
    files.push({ path: target.path, code: withoutComments(await readFile(full, 'utf8')) })
  }
  return files
}

/**
 * Whether a word stands in the code on its own: `mac-mini` is named by `["self-hosted","mac-mini"]`, and not by `mac-mini-2` or `old-mac-mini`. Without regard to
 * case: GitHub matches the labels of a runner that way, so `Mac-Mini` asks for the same runner.
 */
const namesWord = (code: string, word: string): boolean => new RegExp(`(?<![\\w-])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(code)

/** The lines of a workflow that are not comments: a word in a comment sends nothing anywhere. */
const withoutComments = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')

/** A trailing comment of a line is dropped: a `#` that follows a space (or starts the line) outside quotes. */
function withoutTrailingComment(line: string): string {
  let quote: string | undefined
  for (let index = 0; index < line.length; index++) {
    const char = line[index]
    if (quote !== undefined) {
      if (char === quote) quote = undefined
    } else if (char === '"' || char === "'") quote = char
    else if (char === '#' && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index)
  }
  return line
}

/** The value of every `key: ...` line whose key `wanted` accepts: what follows the colon, and the lines that belong to it (a block sequence or mapping under the key, a `- ` at its indent). */
function valuesOfKeys(lines: readonly string[], wanted: (key: string) => boolean): string[] {
  const found: string[] = []
  lines.forEach((line, index) => {
    const match = /^(\s*)(- +)?([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line)
    if (match === null || !wanted(match[3])) return
    const indent = match[1].length + (match[2]?.length ?? 0)
    const parts = [withoutTrailingComment(match[4])]
    for (let at = index + 1; at < lines.length; at++) {
      const next = lines[at]
      if (next.trim() === '') continue
      const lead = next.length - next.trimStart().length
      if (lead > indent || (lead === indent && next.trimStart().startsWith('- '))) parts.push(withoutTrailingComment(next))
      else break
    }
    found.push(parts.join(' '))
  })
  return found
}

/**
 * What a workflow chooses its runner with: the `runs-on` of a job (a label, a list, a group and its labels, or a key of the matrix it reads), and the `RUNS_ON_*` values the
 * workflow `sf ci generate` writes carries the labels in. A word that stands elsewhere (the name of a job or of a step, a command, an environment variable) sends nothing
 * to a runner. The reading is by line, as the rest of the search is: it is no parser of YAML, and an expression it cannot resolve (`${{ inputs.runner }}`) is not followed.
 */
function runnerValues(text: string): string[] {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''))
  const direct = valuesOfKeys(lines, (key) => key === 'runs-on' || /^RUNS_ON_[A-Z_]+$/.test(key))
  const matrixKeys = new Set(direct.flatMap((value) => [...value.matchAll(/\bmatrix\.([A-Za-z_][\w-]*)/g)].map((found) => found[1])))
  return [...direct, ...(matrixKeys.size === 0 ? [] : valuesOfKeys(lines, (key) => matrixKeys.has(key)))]
}

/** Whether a workflow asks for a runner by the label: it stands in a value the job chooses its runner from, not in any line. */
const namesRunner = (text: string, label: string): boolean => runnerValues(withoutComments(text)).some((value) => namesWord(value, label))

/** What a search of the workflows of a project for a label found, and what it could not look at. */
export interface WorkflowNaming {
  /** The workflow files that name the label, as paths of the project. */
  paths: string[]
  /** Those of them that `sf ci generate` writes: it rewrites these, and no other. */
  generated: string[]
  /** What could not be read, and why: never what it holds. A file that was not read may name the label. */
  unread: Array<{ path: string; because: string }>
  /** The limits that were passed (a folder with more workflow files than are read): the list of paths may not be complete. */
  incomplete: string[]
}

/**
 * The workflow files of the project that still name a label (#1421): once a machine is removed, a job that asks for its label waits for ever for a runner that is
 * not there, until `sf ci generate` renders the placement again. **Every `.yml` and `.yaml` of the workflow folders is read** (the folder of the project, and those of
 * each repository of a multirepo: the folders `declared-jobs.ts` reads), not only the file `sf ci generate` writes, because a workflow of the developer's own sends work
 * to a runner as well. The reading is the one of `declared-jobs.ts`: bounded (a hundred files of a folder, a mebibyte a file), it never follows a link and never reads a
 * file that is not a regular one, and says what it could not read, never what is in it. **The label is looked for where a job chooses its runner** (the `runs-on` values, and
 * the `RUNS_ON_*` values the generated workflow carries), not in any line: the name of a job or of a step is no runner. Comment lines are not code, and the label is matched
 * without regard to case. Which of the files are the ones `sf ci generate` writes is said too: it rewrites those and no other. Read without writing; the paths are the project's own.
 */
export async function workflowsNaming(root: string, manifest: unknown, label: string): Promise<WorkflowNaming> {
  const found: WorkflowNaming = { paths: [], generated: [], unread: [], incomplete: [] }
  if (!isObject(manifest)) return found
  const written = new Set(workflowTargets(manifest).map((target) => target.path))
  let rootReal: string
  try {
    rootReal = await realpath(root)
  } catch {
    return { ...found, unread: [{ path: '.', because: 'the project folder cannot be read' }] }
  }
  for (const folder of workflowFolders(manifest)) {
    let entries: string[]
    try {
      const real = await realpath(join(root, folder))
      if (real !== rootReal && !real.startsWith(rootReal + sep)) {
        found.unread.push({ path: printable(folder, 100), because: 'it resolves outside the project (a link)' })
        continue
      }
      entries = await readdir(join(root, folder))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') found.unread.push({ path: printable(folder, 100), because: `the system refuses it (${printable(String(code ?? 'unknown error'), 20)})` })
      continue
    }
    const workflows = entries.filter((candidate) => /\.ya?ml$/i.test(candidate)).sort()
    if (workflows.length > MAX_WORKFLOW_FILES) found.incomplete.push(`more than ${MAX_WORKFLOW_FILES} workflow files in ${printable(folder, 100)}`)
    for (const entry of workflows.slice(0, MAX_WORKFLOW_FILES)) {
      const path = printable(`${folder}/${entry}`, 200)
      const file = await readSmallFile(join(root, folder, entry))
      if (file.read === 'unread') found.unread.push({ path, because: file.because })
      else if (file.read === 'text' && namesRunner(file.text, label)) {
        found.paths.push(path)
        if (written.has(path)) found.generated.push(path)
      }
    }
  }
  return found
}

/** What the files that are there reach, as the lines `sf ci generate` adds to a refusal. */
export function reachLines(reach: readonly WorkflowReach[]): string[] {
  return reach.map((file) =>
    file.lentMachine
      ? `${file.path} still sends work to a lent machine (a self-hosted runner): nothing was changed, so it keeps doing so until the placement is fixed and the definitions are generated again.`
      : `${file.path} sends no work to a lent machine.`
  )
}

/** The hash a file of the manifest is tracked under, set to what was just written, so that `sf update` sees no edit where there is none. */
async function recordHash(root: string, path: string, hash: string): Promise<void> {
  try {
    await mutateProjectManifestSafe(root, (manifest) => ({ ...manifest, fileHashes: { ...manifest.fileHashes, [path]: hash } }))
  } catch (error) {
    throw new CiPlacementError(
      `${path} was written, but .saasfoundry.json could not record its hash (${writeFailureCause(error)}).`,
      1,
      'Run sf update to see the file as a template update, or restore the manifest and run sf ci generate again.'
    )
  }
}

/** The places of a plan, one line per kind the workflow serves. */
export function planLines(plan: CiWorkflowPlan): string[] {
  const width = Math.max(...WORKFLOW_KINDS.map((kind) => CI_KIND_LABELS[kind].length))
  return WORKFLOW_KINDS.map((kind) => `  ${CI_KIND_LABELS[kind].padEnd(width)}  ${placeText(plan.places[kind])}`)
}

const STATE_TEXT: Record<TargetState, string> = {
  unchanged: 'already as the placement renders it',
  written: 'written',
  sidecar: 'edited by hand: not overwritten',
  'would-write': 'would be written',
  'would-sidecar': 'edited by hand: would not be overwritten',
  missing: 'not generated',
  refused: 'left alone'
}

/** What happened to each file, one line per file, and the instruction a sidecar needs. */
export function outcomeLines(outcomes: readonly TargetOutcome[]): string[] {
  const lines: string[] = []
  for (const outcome of outcomes) {
    lines.push(`${outcome.path}: ${STATE_TEXT[outcome.state]}${outcome.note ? ` (${outcome.note})` : ''}`)
    if (outcome.sidecar !== undefined) lines.push(`  The version the placement renders is in ${outcome.sidecar}: compare it with ${outcome.path}, carry over what you need, then delete the sidecar.`)
  }
  return lines
}

/** Whether the definitions need the developer to do something: a file would change or was set aside, or the plan cannot be made. */
export function needsGeneration(outcomes: readonly TargetOutcome[]): boolean {
  return outcomes.some((outcome) => outcome.state === 'would-write' || outcome.state === 'would-sidecar' || outcome.state === 'sidecar')
}

/**
 * What the developer should read before `sf update` asks to apply the workflow files: why the placement was not rendered, or the warnings of
 * the plan that was.
 */
export interface PlacedWorkflowsReport {
  /** The placed workflow was written into the regenerated project (the plan is not the legacy one). */
  rendered: boolean
  /** The workflow files this report is about. */
  paths: string[]
  /** What to tell the developer, one line each. Empty when the project is as before the placement existed. */
  lines: string[]
}

/**
 * The workflow of each target rendered into a project that is being regenerated (`sf update` renders the harness into a temporary folder, then
 * compares it with the project). With no plan it leaves the legacy render the builders wrote; a plan that cannot be made falls back to that
 * render too: a refusal never turns the validation off and never points it at a lent machine.
 *
 * The plan is the one `sf ci generate` makes (`planDefinitionsAsked`): the visibility of the repository is asked of GitHub when the plan puts work
 * off GitHub-hosted runners, and asked the same way (`visibilityAsked`), so that `sf update` never renders a plan `sf ci generate` would refuse: a
 * self-hosted runner on a public repository, or on one whose visibility could not be read, is the legacy render and a line that says why.
 */
export async function renderPlacedWorkflows(params: {
  projectRoot: string
  manifest: unknown
  liveRoot: string
  /** What is read about the repository and this computer. Default: GitHub through `gh`, the platform through Node. */
  readFacts?: () => Promise<RepositoryFacts>
}): Promise<PlacedWorkflowsReport> {
  const { projectRoot, manifest, liveRoot } = params
  const targets = workflowTargets(manifest)
  const paths = targets.map((target) => target.path)
  if (targets.length === 0) return { rendered: false, paths, lines: [] }
  const readFacts = params.readFacts ?? (() => readRepositoryFacts({ cwd: liveRoot }))
  const planning = await planDefinitionsAsked(manifest, liveRoot, readFacts)
  // a plan that cannot be made: the builders' render stays, which runs everything on GitHub-hosted runners, and the developer is told why
  if (!planning.ok)
    return {
      rendered: false,
      paths,
      lines: [
        `Warning: the CI placement is not rendered into ${paths.join(', ')}: ${planning.refusals[0].issue} The workflow as it was before the placement (every check on GitHub-hosted runners) is offered instead. Run sf ci generate to see everything that stops the placement.`
      ]
    }
  // nothing placed off GitHub-hosted runners: the builders' render stays
  if (isGithubOnly(planning.plan)) return { rendered: false, paths, lines: [] }
  const template = await readValidationWorkflowTemplate()
  const branches = branchesOf(manifest as Record<string, unknown>)
  for (const target of targets) {
    const full = join(projectRoot, target.path)
    if (!existsSync(full)) continue
    await writeFile(full, renderValidationWorkflow(template, { profile: target.profile, ...branches, plan: planning.plan }))
  }
  return { rendered: true, paths, lines: planning.warnings.map((warning) => `Warning: ${warning}`) }
}
