import { lstat, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import type { ScanChoiceKind, ScanChoiceRecord } from '../security/scan-declaration'
import { scanRepositories } from '../security/scan-declaration'
import { isScaffoldManifest, type SaaSFoundryManifest } from '../types'
import { hashFileContent } from '../utils'
import { describeExistingScan, detectProjectScans, inRepository, type DetectionManifest, type ExistingScan } from './dependency-scan-detection'
import {
  DEPENDENCY_POLICY_FILE,
  DEPENDENCY_SECURITY_TRACKED_PATHS,
  assertDependencySecurityWritePathsSafe,
  installDependencySecurity,
  installedDependencySecurity,
  planDependencySecurity,
  resolveSecurityBranches,
  type ScanGateVerdict
} from './dependency-security'

/**
 * One scan per project (#1387). The harness writes its own dependency scan only where the project has none: a second scan raises every
 * advisory twice. What the project already has is `detectExistingScans`; what the developer decided is `security.choice` of the manifest,
 * recorded through `sf security scan keep|replace` (or the question `sf update` and `sf new` ask once), and never asked again.
 *
 * Every path that would write the scan goes through `scanGate`, which holds the one rule:
 *
 * - `project` (the developer keeps their scan): the harness writes nothing;
 * - `harness` (the developer replaces it): the harness writes its scan once no other workflow runs one. A declaration that names the
 *   replaced scan does not hold it back: replacing is what makes the harness's declaration follow;
 * - nothing recorded: the harness writes its scan only when no other scan is found, in a workflow or in a declaration. Otherwise it writes
 *   nothing and says which scan it found and the command that decides.
 */

export const SCAN_CHOICES: readonly ScanChoiceKind[] = ['harness', 'project']

/** The command the developer runs to decide, as every notice words it. */
export const SCAN_CHOICE_COMMANDS = "sf security scan keep (keep the project's scan) or sf security scan replace (use the harness's scan instead)"

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The scan choice a manifest records, or undefined when it holds none or one of a shape it does not know. */
export function readScanChoice(manifest: Pick<SaaSFoundryManifest, 'security'>): ScanChoiceRecord | undefined {
  const choice: unknown = manifest.security?.choice
  if (!isRecord(choice)) return undefined
  if (choice.scan !== 'harness' && choice.scan !== 'project') return undefined
  return { scan: choice.scan, decidedAt: typeof choice.decidedAt === 'string' ? choice.decidedAt : '' }
}

/**
 * Put the choice in the manifest, in memory (the caller writes it). Recording the answer already recorded keeps its `decidedAt` and changes
 * nothing: the developer is never asked again, and a repeat of the command leaves no trace.
 */
export function setScanChoice(manifest: SaaSFoundryManifest, scan: ScanChoiceKind, now: Date = new Date()): { choice: ScanChoiceRecord; changed: boolean } {
  const recorded = readScanChoice(manifest)
  if (recorded?.scan === scan) return { choice: recorded, changed: false }
  const choice: ScanChoiceRecord = { scan, decidedAt: now.toISOString() }
  manifest.security = { ...manifest.security, choice }
  return { choice, changed: true }
}

/** Take the choice out of the manifest, in memory: the developer is asked again. False when there was none. */
export function clearScanChoice(manifest: SaaSFoundryManifest): boolean {
  if (!manifest.security || !('choice' in manifest.security)) return false
  delete manifest.security.choice
  if (Object.keys(manifest.security).length === 0) delete manifest.security
  return true
}

/**
 * Does the project have, or get, the harness's scan, so that a scan it already runs is a choice to make? A harness project does, and so does a
 * generated one (the builders write the scan). A project with neither runs its own scans without the harness having a say.
 */
export const scanChoiceApplies = (manifest: SaaSFoundryManifest): boolean => Boolean(manifest.modules?.harness) || isScaffoldManifest(manifest)

/** Why the gate refuses a repository. */
export type ScanGateReason = 'kept' | 'not-asked' | 'replace-pending'

export interface ScanGateRoot {
  /** The repository, relative to the project root: `.`, or `apps/<name>-api`. */
  dir: string
  label: string
  verdict: ScanGateVerdict
  reason?: ScanGateReason
  /** The scans found in this repository: every one under `not-asked`, the workflows under `harness`, and none under `project`. */
  found: ExistingScan[]
}

export interface ScanGate {
  choice?: ScanChoiceRecord
  roots: ScanGateRoot[]
}

const checksOf = (scans: readonly ExistingScan[]): string => [...new Set(scans.map((scan) => describeExistingScan(scan)))].join('; ')

function verdictFor(choice: ScanChoiceRecord | undefined, found: ExistingScan[], where: string): { verdict: ScanGateVerdict; reason?: ScanGateReason } {
  if (choice?.scan === 'project') {
    return { verdict: { deposit: false, reason: `${where}the developer chose to keep the project's own dependency scan (sf security scan clear takes the choice back)` }, reason: 'kept' }
  }
  if (found.length === 0) return { verdict: { deposit: true } }
  if (choice?.scan === 'harness') {
    return {
      verdict: {
        deposit: false,
        reason: `${where}the harness's scan replaces the project's, but ${checksOf(found)} still runs one. Remove it, then run sf security scan replace again (a workflow is never edited by the CLI)`
      },
      reason: 'replace-pending'
    }
  }
  return {
    verdict: { deposit: false, reason: `${where}the project already has a dependency scan (${checksOf(found)}), so a second one is not added. Ask the developer, then run ${SCAN_CHOICE_COMMANDS}` },
    reason: 'not-asked'
  }
}

/** Whether the project's repositories may receive the harness's scan, and why not. Reads the disk: workflows, declarations and the manifest. */
export async function scanGate(projectDir: string, manifest: DetectionManifest): Promise<ScanGate> {
  const choice = readScanChoice(manifest)
  // A project that replaces its scan with the harness's has said its declaration is not a scan to keep: only the workflows hold the harness back
  const scans = choice?.scan === 'project' ? new Map<string, ExistingScan[]>() : await detectProjectScans(projectDir, manifest, { workflowsOnly: choice?.scan === 'harness' })
  const repositories = scanRepositories(manifest)
  const multirepo = repositories.some((repository) => repository.dir !== '.')
  return {
    ...(choice ? { choice } : {}),
    roots: repositories.map((repository) => {
      const found = scans.get(repository.dir) ?? []
      return { dir: repository.dir, label: repository.label, found, ...verdictFor(choice, found, multirepo ? `${repository.label}: ` : '') }
    })
  }
}

/** The gate's verdict for the project root of a single repository (`sf new --profile harness`, `installHarness`, the harness migration). */
export async function rootScanGate(projectDir: string, manifest: DetectionManifest): Promise<ScanGateRoot> {
  const gate = await scanGate(projectDir, { ...manifest, structure: 'cli', projection: undefined })
  return gate.roots[0]
}

/**
 * The scans the developer is asked about, once (#1387): the project has, or gets, the harness's scan, has another scan, and nobody said whose
 * it is. Empty when there is nothing to ask: a choice is recorded, no other scan is found, or a repository has neither the harness's scan nor
 * anything the harness would scan (no lockfile, no go.mod), where the harness has no say.
 */
export async function pendingScanQuestion(projectDir: string, manifest: DetectionManifest): Promise<ExistingScan[]> {
  if (readScanChoice(manifest)) return []
  const found: ExistingScan[] = []
  for (const root of (await scanGate(projectDir, manifest)).roots) {
    if (root.found.length === 0) continue
    const repoDir = root.dir === '.' ? projectDir : join(projectDir, root.dir)
    if (!(await installedDependencySecurity(repoDir)) && !(await planDependencySecurity(repoDir)).install) continue
    found.push(...root.found)
  }
  return found
}

/** The repositories the gate refuses, relative to the project root. */
export const refusedRoots = (gate: ScanGate): string[] => gate.roots.filter((root) => !root.verdict.deposit).map((root) => root.dir)

/** The scans every repository of a project has, flattened. */
export const foundScans = (gate: ScanGate): ExistingScan[] => gate.roots.flatMap((root) => root.found)

/** The paths of the scan the harness writes in a repository, project-relative: the four it tracks and the policy file the project owns. */
export function scanPaths(dir: string): string[] {
  return [...DEPENDENCY_SECURITY_TRACKED_PATHS, DEPENDENCY_POLICY_FILE].map((path) => inRepository(dir, path))
}

/** Does the path belong to the harness's scan, in any repository the gate refused? A template refresh must not bring it back. */
export function isPathOfRefusedScan(path: string, roots: readonly string[]): boolean {
  const normalized = path.replaceAll('\\', '/')
  return roots.some((dir) => scanPaths(dir).includes(normalized))
}

/** The notice of a project that has a scan and no recorded choice: what was found, and the commands that decide. Undefined when there is none. */
export function foundScanNotice(gate: ScanGate): string | undefined {
  if (gate.choice) return undefined
  const lines = gate.roots.filter((root) => root.reason === 'not-asked').map((root) => `${root.dir === '.' ? '' : `${root.label}: `}${checksOf(root.found)}`)
  if (lines.length === 0) return undefined
  return `This project already has a dependency scan (${lines.join(' | ')}): the harness did not add its own, so no advisory is raised twice. Ask the developer, then run ${SCAN_CHOICE_COMMANDS}.`
}

export interface DepositedScan {
  dir: string
  label: string
  /** The project-relative paths written. */
  written: string[]
  /** The project-relative paths the project already held under that name: left as they are, the harness's version beside them. */
  sidecars: string[]
  /** Why nothing was written here, when the repository was left alone. */
  skipped?: string
}

export interface DepositChosenResult {
  roots: DepositedScan[]
  /** The baselines of the files written, project-relative, for `fileHashes`: the harness follows them like its other deposits. */
  fileHashes: Record<string, string>
}

/**
 * Write the harness's scan where the developer chose it (`replace`) and nothing else stands in the way. A repository that already holds
 * the scan is left as it is, so this runs on every update without writing twice. A project with nothing to scan gets nothing, and the
 * reason says why.
 */
export async function depositChosenDependencySecurity(
  projectDir: string,
  manifest: Pick<SaaSFoundryManifest, 'structure' | 'projectName' | 'projection' | 'security' | 'mainBranch' | 'workflow'>
): Promise<DepositChosenResult> {
  const result: DepositChosenResult = { roots: [], fileHashes: {} }
  const gate = await scanGate(projectDir, manifest)
  if (gate.choice?.scan !== 'harness') return result
  for (const root of gate.roots) {
    const repoDir = root.dir === '.' ? projectDir : join(projectDir, root.dir)
    const entry: DepositedScan = { dir: root.dir, label: root.label, written: [], sidecars: [] }
    if (!root.verdict.deposit) {
      result.roots.push({ ...entry, skipped: root.verdict.reason })
      continue
    }
    if (await installedDependencySecurity(repoDir)) continue
    const plan = await planDependencySecurity(repoDir)
    if (!plan.install) {
      result.roots.push({ ...entry, skipped: plan.reason })
      continue
    }
    try {
      await assertDependencySecurityWritePathsSafe(repoDir)
    } catch (error) {
      result.roots.push({ ...entry, skipped: error instanceof Error ? error.message : String(error) })
      continue
    }
    const { written, sidecars } = await installDependencySecurity({ targetPath: repoDir, ...resolveSecurityBranches({ mainBranch: manifest.mainBranch, workflow: manifest.workflow }) })
    entry.written = written.map((path) => inRepository(root.dir, path))
    entry.sidecars = sidecars.map((path) => inRepository(root.dir, path))
    for (const path of written.filter((candidate) => DEPENDENCY_SECURITY_TRACKED_PATHS.includes(candidate))) {
      result.fileHashes[inRepository(root.dir, path)] = hashFileContent(await readFile(join(repoDir, path)))
    }
    result.roots.push(entry)
  }
  return result
}

/** The whole-file scan workflows the CLI may remove when the developer confirms, once each, project-relative. */
export function removableWorkflows(found: readonly ExistingScan[]): ExistingScan[] {
  const seen = new Set<string>()
  return found.filter((scan) => {
    if (scan.source !== 'workflow' || !scan.wholeFile || seen.has(scan.path)) return false
    seen.add(scan.path)
    return true
  })
}

/** A file of the harness's own scan in a repository, and whether it is still the file the harness wrote. */
export interface HarnessScanFile {
  path: string
  /** True when the file matches the baseline the harness recorded: it was not edited, and removing it removes nothing the project wrote. */
  unedited: boolean
}

/** The files of the harness's scan the project holds, project-relative. The policy file is the project's own and is never listed. */
export async function harnessScanFiles(projectDir: string, manifest: Pick<SaaSFoundryManifest, 'structure' | 'projectName' | 'projection' | 'fileHashes'>): Promise<HarnessScanFile[]> {
  const files: HarnessScanFile[] = []
  for (const repository of scanRepositories(manifest)) {
    for (const path of DEPENDENCY_SECURITY_TRACKED_PATHS) {
      const projectPath = inRepository(repository.dir, path)
      const content = await readFile(join(projectDir, projectPath)).catch(() => undefined)
      if (content === undefined) continue
      const baseline = manifest.fileHashes?.[projectPath]
      files.push({ path: projectPath, unedited: baseline !== undefined && hashFileContent(content) === baseline })
    }
  }
  return files
}

/**
 * Refuse a removal the developer asked for that is not one the CLI may make: a path that is not among those detected as removable. Nothing
 * is removed by a command that names one, so a typo never takes a file the developer did not mean.
 */
export function assertRemovable(requested: readonly string[], allowed: readonly string[]): string[] {
  const normalize = (path: string): string => path.replaceAll('\\', '/').replace(/^\.\//, '')
  const permitted = new Set(allowed.map(normalize))
  const refused = requested.map(normalize).filter((path) => !permitted.has(path))
  if (refused.length > 0) {
    throw new Error(
      `Cannot remove ${refused.join(', ')}: ${permitted.size === 0 ? 'there is no file the CLI may remove here' : `the files it may remove here are ${[...permitted].join(', ')}`}. A job inside a workflow that does other things is never edited by the CLI.`
    )
  }
  return [...new Set(requested.map(normalize))]
}

/** Remove the files the developer confirmed; a path that is already gone is skipped. Returns what was removed. */
export async function removeConfirmedFiles(projectDir: string, paths: readonly string[]): Promise<string[]> {
  const removed: string[] = []
  for (const path of paths) {
    const full = join(projectDir, path)
    if ((await lstat(full).catch(() => undefined)) === undefined) continue
    await rm(full, { force: true })
    removed.push(path)
  }
  return removed
}
