import inquirer from 'inquirer'
import { join } from 'node:path'

import { describeExistingScan, declaredScanOf, detectProjectScans, type DetectionManifest, type ExistingScan } from '../installers/dependency-scan-detection'
import {
  assertRemovable,
  clearScanChoice,
  depositChosenDependencySecurity,
  harnessScanFiles,
  readScanChoice,
  removableWorkflows,
  removeConfirmedFiles,
  scanGate,
  setScanChoice,
  type DepositedScan
} from '../installers/dependency-security-choice'
import type { SaaSFoundryManifest } from '../types'
import { declareProjectScan, type MoltenChoice, type MoltenChoicePrompt, type ProjectScanDeclaration } from './declare'
import { harnessScanDeclaration, harnessScanInstalled, isHarnessCheck, scanRepositories, type DependencyScanDeclaration, type ScanChoiceKind, type ScanChoiceRecord } from './scan-declaration'

/**
 * Applying the developer's choice of dependency scan (#1387): `keep` (the project's own scan stands, the harness installs none) or `replace`
 * (the harness's scan stands, installed once nothing else runs one). The command `sf security scan` and the question `sf update` and `sf new`
 * ask both call it, so the answer has one meaning wherever it is given.
 *
 * It changes the manifest it is given, in memory, and the files the developer confirmed; the caller writes the manifest. Nothing it removes
 * is a file the developer did not name or confirm: a workflow is removed whole or not at all (a job inside a workflow that does other
 * things is only named), and the harness's own files only while they are the files the harness wrote.
 */

export interface ScanChoicePlan {
  choice: ScanChoiceKind
  /** Every scan the project has besides the harness's, with the file it is in. */
  found: ExistingScan[]
  /**
   * The files the CLI may remove when the developer confirms, project-relative. `replace`: the workflows that hold scan jobs only.
   * `keep`: the harness's own scan files, while they are the files the harness wrote.
   */
  removable: string[]
  /** `keep`: the harness's own scan files that were edited since: they are kept and named, never removed. */
  editedHarnessFiles: string[]
}

/** What reading the project's scans needs of its manifest: where its repositories are, what it declares, and the baselines of the harness's own files. */
export type ScanPlanManifest = DetectionManifest & Pick<SaaSFoundryManifest, 'fileHashes'>

/** What applying a choice would do, from what is on the disk. Reads only. */
export async function planScanChoice(projectDir: string, manifest: ScanPlanManifest, choice: ScanChoiceKind): Promise<ScanChoicePlan> {
  const found = [...(await detectProjectScans(projectDir, manifest)).values()].flat()
  if (choice === 'harness') return { choice, found, removable: removableWorkflows(found).map((scan) => scan.path), editedHarnessFiles: [] }
  const files = await harnessScanFiles(projectDir, manifest)
  return { choice, found, removable: files.filter((file) => file.unedited).map((file) => file.path), editedHarnessFiles: files.filter((file) => !file.unedited).map((file) => file.path) }
}

export interface ApplyScanChoiceOptions {
  projectDir: string
  /** The project's manifest, which this changes in memory: `security.choice`, `security.scan`, the baselines of the files it wrote or removed. */
  manifest: SaaSFoundryManifest
  choice: ScanChoiceKind
  /** The files the developer named or confirmed for removal, project-relative. Each must be one `planScanChoice` lists as removable. */
  remove?: readonly string[]
  now?: Date
  /** What to do when `.molten/project.json` declares another scan than the one the choice puts in the manifest. */
  moltenChoice?: MoltenChoice
  interactive?: boolean
  prompt?: MoltenChoicePrompt
}

export interface ApplyScanChoiceResult {
  /** What the choice would do, read before it was applied: the files it could remove, and the harness files that were edited. */
  plan: ScanChoicePlan
  choice: ScanChoiceRecord
  /** False when the same choice was already recorded: its date is kept. */
  changed: boolean
  found: ExistingScan[]
  /** The files removed, project-relative. */
  removed: string[]
  /** `keep`: the harness's own scan files still in the project, named (edited, or not confirmed for removal). */
  keptHarnessFiles: string[]
  /** `replace`: the scans still running that hold the harness's scan back. The CLI never edits a workflow: the developer removes the job. */
  blocking: ExistingScan[]
  deposits: DepositedScan[]
  declaration: ProjectScanDeclaration
}

const uniqueChecks = (scans: readonly ExistingScan[]): string[] => [...new Set(scans.filter((scan) => scan.source === 'workflow').map((scan) => scan.check))]

/** Apply the choice: record it, remove what was confirmed, install the harness's scan or declare the kept one. */
export async function applyScanChoice(options: ApplyScanChoiceOptions): Promise<ApplyScanChoiceResult> {
  const { projectDir, manifest, choice, now, moltenChoice, interactive = false, prompt } = options
  const plan = await planScanChoice(projectDir, manifest, choice)
  // Refused before anything is recorded or removed: a typo never takes a file the developer did not mean
  const remove = assertRemovable(options.remove ?? [], plan.removable)

  const recorded = setScanChoice(manifest, choice, now)
  const removed = await removeConfirmedFiles(projectDir, remove)
  for (const path of removed) delete manifest.fileHashes?.[path]

  let deposits: DepositedScan[] = []
  let blocking: ExistingScan[] = []
  const proposals: Record<string, DependencyScanDeclaration> = {}
  let keptHarnessFiles: string[] = []

  if (choice === 'harness') {
    const deposited = await depositChosenDependencySecurity(projectDir, manifest)
    deposits = deposited.roots
    if (Object.keys(deposited.fileHashes).length > 0) manifest.fileHashes = { ...manifest.fileHashes, ...deposited.fileHashes }
    blocking = (await scanGate(projectDir, manifest)).roots.flatMap((root) => (root.reason === 'replace-pending' ? root.found : []))
    // The declaration follows the scan: where the harness's scan stands, it is what the project declares
    for (const repository of scanRepositories(manifest)) {
      if (await harnessScanInstalled(repository.dir === '.' ? projectDir : join(projectDir, repository.dir))) proposals[repository.dir] = harnessScanDeclaration()
    }
  } else {
    keptHarnessFiles = (await harnessScanFiles(projectDir, manifest)).map((file) => file.path)
    // The kept scan is what the project declares, unless it already declares one of its own that says more than the check names
    const after = await detectProjectScans(projectDir, manifest, { workflowsOnly: true })
    for (const [dir, scans] of after) {
      const checks = uniqueChecks(scans)
      if (checks.length === 0) continue
      const declared = await declaredScanOf(projectDir, manifest, dir)
      if (declared && !declared.checks.every(isHarnessCheck)) continue
      proposals[dir] = { checks }
    }
  }

  const declaration = await declareProjectScan({ projectRoot: projectDir, manifest, mode: 'apply', interactive, prompt, choice: moltenChoice, proposals })
  return { plan, choice: recorded.choice, changed: recorded.changed, found: plan.found, removed, keptHarnessFiles, blocking, deposits, declaration }
}

/** A scan as a line: its check, the file it is in and the scanner it runs. */
export const scanLine = (scan: ExistingScan): string => `${scan.check} (${scan.path}, ${scan.scanner})`

/** One line of what applying a choice says: `warn` when the developer has something to do. `--json` repeats the text as `notices`. */
export interface ChoiceLine {
  warn: boolean
  text: string
}

/**
 * What applying `keep` or `replace` did, as the lines `sf security scan` and `sf update` print: what was recorded, found, removed and installed,
 * and what is left for the developer (a harness scan still in the project, a job that still runs a scan, a file written beside the project's own).
 * `declarationNotices` are the notices of the declaration step, which the caller words the same way.
 */
export function describeChoiceResult(action: 'keep' | 'replace', result: ApplyScanChoiceResult, declarationNotices: readonly string[] = []): ChoiceLine[] {
  const { plan } = result
  const lines: ChoiceLine[] = []
  const info = (text: string) => lines.push({ warn: false, text })
  const warn = (text: string) => lines.push({ warn: true, text })
  info(
    result.changed
      ? `Recorded security.choice: ${result.choice.scan} in .saasfoundry.json.`
      : `security.choice: ${result.choice.scan} was already recorded in .saasfoundry.json (${result.choice.decidedAt}): its date is kept.`
  )
  if (result.found.length > 0) {
    info('The scans the project has besides the harness:')
    for (const scan of result.found) info(`  ${scanLine(scan)}`)
  }
  for (const path of result.removed) info(`Removed ${path}.`)
  if (action === 'keep') {
    if (result.keptHarnessFiles.length > 0) {
      const removable = plan.removable.filter((path) => result.keptHarnessFiles.includes(path))
      const edited = plan.editedHarnessFiles.filter((path) => result.keptHarnessFiles.includes(path))
      const remove = removable.length > 0 ? ` Remove them with sf security scan keep ${removable.map((path) => `--remove ${path}`).join(' ')}, or delete them yourself.` : ''
      const editedNote =
        edited.length > 0
          ? ` ${edited.join(', ')} ${edited.length === 1 ? 'was' : 'were'} edited since the harness wrote ${edited.length === 1 ? 'it' : 'them'}: the CLI never removes an edited file.`
          : ''
      warn(`The harness's own scan is still in the project (${result.keptHarnessFiles.join(', ')}) and raises the same advisories as the kept scan.${remove}${editedNote}`)
    } else if (result.found.length === 0) {
      warn(
        'No dependency scan was found in the workflows or the declarations: the harness installs none, since you said the project runs its own. Declare it in security.scan of .saasfoundry.json, or run sf security scan clear to undo the choice.'
      )
    } else {
      info("The harness installs no scan of its own: the project's scan is the only one.")
    }
  } else {
    for (const deposit of result.deposits) {
      const where = deposit.dir === '.' ? '' : `${deposit.label}: `
      if (deposit.written.length > 0) info(`${where}Installed the harness's dependency scan: ${deposit.written.join(', ')}.`)
      for (const path of deposit.sidecars) warn(`${where}Kept ${path}, which the harness did not write: the scan's version is in ${path}.saasfoundry.new.`)
      // A repository held back by a scan that still runs is explained below, once
      if (deposit.skipped && !result.blocking.some((scan) => scan.repository === deposit.dir)) warn(`${where}The harness's scan was not installed: ${deposit.skipped}.`)
    }
    const removable = new Set(plan.removable)
    for (const scan of result.blocking) {
      warn(
        removable.has(scan.path)
          ? `${scanLine(scan)} still runs a dependency scan. Remove the workflow with sf security scan replace --remove ${scan.path}, or delete it yourself, then run sf security scan replace again.`
          : `${scanLine(scan)} still runs a dependency scan. It is a job of a workflow that does other things, so the CLI does not edit it: remove the job, then run sf security scan replace again.`
      )
    }
  }
  for (const text of declarationNotices) warn(text)
  return lines
}

/** Take the recorded choice back: the developer is asked again, and nothing else changes. False when none was recorded. */
export function clearChoice(manifest: SaaSFoundryManifest): { cleared: boolean; was?: ScanChoiceRecord } {
  const was = readScanChoice(manifest)
  return { cleared: clearScanChoice(manifest), ...(was ? { was } : {}) }
}

/** What each repository said to the developer: the scans the choice leaves, as sentences for the command's output. */
export function describeScans(scans: readonly ExistingScan[]): string[] {
  return scans.map((scan) => describeExistingScan(scan))
}

export type ScanQuestionAnswer = 'keep' | 'replace' | 'later'

/** The question `sf update` and `sf new` put to the developer, once, when the project already has a scan and nothing is recorded. */
export async function promptScanChoice(found: readonly ExistingScan[]): Promise<ScanQuestionAnswer> {
  console.log('\n  This project already has a dependency scan:')
  for (const line of describeScans(found)) console.log(`    ${line}`)
  console.log('  The harness installs its own scan only where there is none, so that no advisory is raised twice.')
  const { answer } = await inquirer.prompt<{ answer: ScanQuestionAnswer }>([
    {
      type: 'list',
      name: 'answer',
      message: 'Which dependency scan does this project run?',
      default: 'keep',
      choices: [
        { name: "Keep the project's own scan (the harness installs none)", value: 'keep' },
        { name: "Replace it with the harness's scan (nothing is removed without your confirmation)", value: 'replace' },
        { name: 'Decide later (asked again on the next update; nothing is installed meanwhile)', value: 'later' }
      ]
    }
  ])
  return answer
}

export interface ScanQuestionResult {
  choice: ScanChoiceKind
  /** The files the developer confirmed for removal. */
  remove: string[]
}

/**
 * The whole question: which scan the project runs and, for the files the choice makes redundant, whether to remove them (each defaults to no).
 * Undefined when the developer decides later: nothing is recorded, and the question comes again on the next update.
 * `offerRemoval` is false where removing a file would surprise (`sf new` on a repository it has only just met).
 */
export async function askScanQuestion(
  projectDir: string,
  manifest: ScanPlanManifest,
  found: readonly ExistingScan[],
  { offerRemoval = true }: { offerRemoval?: boolean } = {}
): Promise<ScanQuestionResult | undefined> {
  const answer = await promptScanChoice(found)
  // Only an explicit answer is one: anything else (a closed prompt, an unknown value) records nothing, and the question comes again
  if (answer !== 'keep' && answer !== 'replace') return undefined
  const choice: ScanChoiceKind = answer === 'keep' ? 'project' : 'harness'
  if (!offerRemoval) return { choice, remove: [] }
  const plan = await planScanChoice(projectDir, manifest, choice)
  if (choice === 'harness') return { choice, remove: await confirmRemovals(plan.removable, (path) => `Remove ${path}, the workflow the harness's scan replaces?`) }
  const removeOwn = plan.removable.length > 0 && (await askConfirm(`Remove the harness's own scan, now redundant (${plan.removable.join(', ')})?`))
  return { choice, remove: removeOwn ? plan.removable : [] }
}

/** A yes/no question whose default is no: nothing is removed unless the developer says so. */
export async function askConfirm(message: string): Promise<boolean> {
  const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([{ type: 'confirm', name: 'confirmed', message, default: false }])
  return confirmed
}

/** Ask, for each file the CLI may remove, whether to remove it. Returns the paths confirmed. */
export async function confirmRemovals(paths: readonly string[], describe: (path: string) => string): Promise<string[]> {
  const confirmed: string[] = []
  for (const path of paths) if (await askConfirm(describe(path))) confirmed.push(path)
  return confirmed
}
