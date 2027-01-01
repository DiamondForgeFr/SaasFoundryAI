import chalk from 'chalk'
import { lstat, readFile, readdir, writeFile } from 'fs/promises'
import { join, resolve, sep } from 'path'

import { installClaudeDocs } from './claude-docs.installer'
import { installCoreSkills } from './core-skills.installer'
import { DEPENDENCY_SECURITY_TRACKED_PATHS, assertDependencySecurityWritePathsSafe, installDependencySecurity, planDependencySecurity, resolveSecurityBranches } from './dependency-security'
import { rootScanGate } from './dependency-security-choice'
import { harnessMigrations } from './harness.migrations'
import { installOptionalSkills } from './optional-skills.installer'
import { installToolSkill } from './tool-skill.installer'
import { injectWorkflowSection, installWorkflowSkill } from './workflow-skill.installer'
import { AgentInstructionsReport, HarnessAgent, installAgentInstructions } from '../harness/agent-instructions'
import { needsSharedInstructions, resolveHarnessAgents } from '../harness/agent-registry'
import { mergeHarnessSettings } from '../harness/harness-settings'
import { parseManifestText } from '../manifest-text'
import type { ModuleInstaller } from '../migrations/module/types'
import type { SecurityConfig } from '../security/scan-declaration'
import { SaaSFoundryManifest, WorkflowConfig, skillsTemplatesPath } from '../types'
import { computeFileHashes, fileExists, hashFileContent } from '../utils'

export const harnessInstallerMeta: ModuleInstaller = {
  name: 'harness',
  currentVersion: 7,
  migrations: harnessMigrations
}

/**
 * Scope of the harness hash tracking that drives the conflict-aware refresh
 * in `sf update`:
 * - `.claude/docs/**` — entirely deposit-owned
 * - `.claude/skills/sf-*` — the `sf-` prefix is reserved for SaaSFoundryAI
 *   deposits; user-authored skills outside that prefix are never tracked,
 *   never touched
 * AGENTS.md (or a pre-#937 CLAUDE.md) and .claude/settings.json are deliberately NOT
 * tracked: both are user-owned and managed through targeted merges (section re-injection /
 * hook merging), never through the file sweep.
 */
export const HARNESS_SKILL_PREFIX = 'sf-'

async function inspectHarnessTree(path: string): Promise<void> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!stat) return
  if (stat.isSymbolicLink()) throw new Error(`Unsafe harness path: ${path} is a symbolic link.`)
  if (stat.isFile()) {
    if (stat.nlink > 1) throw new Error(`Unsafe harness path: ${path} is a hard-linked file.`)
    return
  }
  if (!stat.isDirectory()) throw new Error(`Unsafe harness path: ${path} is not a regular file or directory.`)
  for (const entry of await readdir(path)) await inspectHarnessTree(join(path, entry))
}

/** Reject linked/special destinations before a legacy harness install writes. */
export async function assertHarnessWritePathsSafe(targetPath: string): Promise<void> {
  const root = resolve(targetPath)
  const rootStat = await lstat(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Harness installation requires a real project directory.')

  const claudeRoot = join(root, '.claude')
  const claudeStat = await lstat(claudeRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (claudeStat?.isSymbolicLink() || (claudeStat && !claudeStat.isDirectory())) throw new Error(`Unsafe harness path: ${claudeRoot} must be a real directory.`)

  await inspectHarnessTree(join(root, 'AGENTS.md'))
  await inspectHarnessTree(join(root, 'CLAUDE.md'))
  await inspectHarnessTree(join(root, '.claude', 'rules'))
  await inspectHarnessTree(join(root, '.claude', 'settings.json'))
  await inspectHarnessTree(join(root, '.claude', 'docs'))

  const skillsRoot = join(root, '.claude', 'skills')
  const skillsStat = await lstat(skillsRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (skillsStat?.isSymbolicLink() || (skillsStat && !skillsStat.isDirectory())) throw new Error(`Unsafe harness path: ${skillsRoot} must be a real directory.`)
  if (skillsStat) {
    for (const entry of await readdir(skillsRoot)) {
      if (entry.startsWith(HARNESS_SKILL_PREFIX)) await inspectHarnessTree(join(skillsRoot, entry))
    }
  }

  // A GitHub-backed workflow also deposits the PR synchronization action.
  // Inspect both ancestors explicitly so an intermediate `.github` symlink
  // cannot redirect an otherwise regular-looking leaf outside the project.
  const githubRoot = join(root, '.github')
  const githubStat = await lstat(githubRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (githubStat?.isSymbolicLink() || (githubStat && !githubStat.isDirectory())) throw new Error(`Unsafe harness path: ${githubRoot} must be a real directory.`)
  await inspectHarnessTree(join(githubRoot, 'workflows'))
  // The paths of the dependency security scan are checked where it is written (assertDependencySecurityWritePathsSafe), not here: a
  // project whose `scripts/` or `security/` is a link must still be able to have the rest of its harness installed and refreshed.
}

/**
 * Is this project-root-relative path inside the harness-tracked scope? The dependency security scan (its script, its policy
 * module and its workflow) is; its policy file is the project's own and is not.
 */
export function isHarnessTrackedPath(relPath: string): boolean {
  if (relPath.startsWith('.claude/docs/')) return true
  if (DEPENDENCY_SECURITY_TRACKED_PATHS.includes(relPath)) return true
  return relPath.startsWith(`.claude/skills/${HARNESS_SKILL_PREFIX}`)
}

/**
 * Hash every file of the harness deposits, keyed by project-root-relative
 * path — the entries `installHarness` and the `sf update` refresh store in
 * `manifest.fileHashes` so user edits are detected (same mechanism as the
 * scaffold template tracking and `writeMigratedFile`).
 */
export async function computeHarnessFileHashes(targetPath: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {}
  for (const dir of ['.claude/skills', '.claude/docs']) {
    const dirPath = join(targetPath, dir)
    if (!(await fileExists(dirPath))) continue
    const dirHashes = await computeFileHashes(dirPath)
    for (const [relPath, hash] of Object.entries(dirHashes)) {
      // Normalize to forward slashes so baselines committed from Windows
      // still match on POSIX (and vice versa).
      const projectRelPath = `${dir}/${relPath.split(sep).join('/')}`
      if (isHarnessTrackedPath(projectRelPath)) hashes[projectRelPath] = hash
    }
  }
  for (const path of DEPENDENCY_SECURITY_TRACKED_PATHS) {
    if (await fileExists(join(targetPath, path))) hashes[path] = hashFileContent(await readFile(join(targetPath, path)))
  }
  return hashes
}

export interface InstallWorkflowArtifactsParams {
  targetPath: string
  workflow?: WorkflowConfig
  /** False for a monorepo app: the root AGENTS.md carries the workflow section. */
  injectSection?: boolean
}

/**
 * Workflow-related deposits shared by every install path: the sf-workflow
 * skill (with the AGENTS.md section injection) and the tool-specific skill.
 * Builders (full profile) and the standalone harness install both delegate
 * here, so the deposited files stay identical across profiles.
 */
export async function installWorkflowArtifacts({ targetPath, workflow, injectSection }: InstallWorkflowArtifactsParams): Promise<void> {
  if (!workflow || workflow.tool === 'none') return

  await installWorkflowSkill({
    targetPath,
    workflow,
    projectUrl: workflow.projectUrl,
    injectSection
  })

  await installToolSkill({
    targetPath,
    tool: workflow.tool as 'github-projects' | 'jira' | 'notion' | 'linear'
  })
}

export interface InstallHarnessParams {
  targetPath: string
  projectName: string
  version: string
  mainBranch?: string
  workflow?: WorkflowConfig
  advancedSkills?: string[]
  /** Declared coding-agent adapters. Omission keeps the legacy Claude declaration. */
  agents?: HarnessAgent[]
  /**
   * The project carries a generated technical stack (`hasTechnicalStack`), so
   * the stack skills are deposited. Read from the manifest, never from
   * `targetPath`: `sf update` deposits into an empty temp directory.
   */
  stackPresent?: boolean
  /**
   * Whether the dependency security scan is deposited, and with its workflow or not. Omitted, the project at `targetPath`
   * decides: a project with an npm lockfile or a go.mod gets the scan, one with neither gets nothing and is told why.
   * `sf update` deposits into an empty temp directory and says what the live project holds instead.
   */
  dependencySecurity?: false | { workflow: boolean }
  /**
   * What the project says about its dependency scan (`security` of its manifest, #1387): the developer's choice, and the declaration of a scan
   * it already runs. With none, a scan the repository already has (a workflow that runs a scanner, a declaration) keeps the harness from
   * writing a second one. Read when `dependencySecurity` is omitted.
   */
  security?: SecurityConfig
}

// The hooks and permission rules live in one module, shared with the migration, `sf update` and the
// scaffold templates (#935). Re-exported: the installer is where callers have always imported them from.
export { HARNESS_ALLOWED_COMMANDS, HARNESS_ASK_COMMANDS, HARNESS_HOOKS, HARNESS_REVOKED_COMMANDS, HARNESS_SUPERSEDED_HOOKS } from '../harness/harness-settings'

export interface MergeHarnessUserFilesParams {
  targetPath: string
  projectName: string
  version: string
  mainBranch?: string
  workflow?: WorkflowConfig
}

/** Neither AGENTS.md nor a pre-#937 CLAUDE.md: the project has no instructions of its own yet. */
async function hasNoInstructions(targetPath: string): Promise<boolean> {
  return !(await fileExists(join(targetPath, 'AGENTS.md'))) && !(await fileExists(join(targetPath, 'CLAUDE.md')))
}

/** Deposit the harness AGENTS.md template with its placeholders resolved. */
async function depositAgentsMd(targetPath: string, projectName: string, version: string, mainBranch: string): Promise<void> {
  const content = (await readFile(resolve(skillsTemplatesPath, 'harness', 'AGENTS.md'), 'utf8'))
    .replace(/\{\{PROJECT_NAME\}\}/g, projectName)
    .replace(/\{\{VERSION\}\}/g, version)
    .replace(/\{\{MAIN_BRANCH\}\}/g, mainBranch)
  await assertHarnessWritePathsSafe(targetPath)
  await writeFile(join(targetPath, 'AGENTS.md'), content)
}

/**
 * The merge-managed (non-swept) side of a harness install: AGENTS.md
 * (template deposited only when the project has no instructions, workflow
 * section re-injected idempotently) and the Claude Code hooks. Used by the
 * conflict-safe install path of `sf update` after the three-way deposit
 * merge, which by design never touches these user-owned files. Returns the
 * instruction report when it deposited AGENTS.md, so its baselines are recorded.
 */
export async function mergeHarnessUserFiles({ targetPath, projectName, version, mainBranch = 'main', workflow }: MergeHarnessUserFilesParams): Promise<AgentInstructionsReport | undefined> {
  await assertHarnessWritePathsSafe(targetPath)
  const depositedAgentsMd = await hasNoInstructions(targetPath)
  if (depositedAgentsMd) await depositAgentsMd(targetPath, projectName, version, mainBranch)

  if (workflow && workflow.tool !== 'none') {
    await assertHarnessWritePathsSafe(targetPath)
    await injectWorkflowSection({ targetPath, workflow, projectUrl: workflow.projectUrl })
  }

  await assertHarnessWritePathsSafe(targetPath)
  await mergeHarnessSettings(targetPath, workflow?.tool)
  return depositedAgentsMd ? addAgentInstructions(targetPath, resolveHarnessAgents()) : undefined
}

/**
 * Install the AI harness onto an EXISTING repository (harness profile):
 * core skills, shared docs, optional tool skills, workflow artefacts,
 * Claude Code hooks and a minimal AGENTS.md when the repo has no instructions.
 *
 * The user's files are respected: existing instructions (AGENTS.md, or a
 * CLAUDE.md that predates #937) are only appended to (workflow section
 * injection), and .claude/settings.json is merged, never overwritten.
 */
export async function installHarness({
  targetPath,
  projectName,
  version,
  mainBranch = 'main',
  workflow,
  advancedSkills = [],
  agents,
  stackPresent = false,
  dependencySecurity,
  security
}: InstallHarnessParams): Promise<AgentInstructionsReport | undefined> {
  await assertHarnessWritePathsSafe(targetPath)
  const declaredAgents = resolveHarnessAgents(agents)

  // Adding discovery must not reinstall the user's customized legacy skills.
  // Refreshing those files belongs to the conflict-aware update flow.
  if (needsSharedInstructions(declaredAgents) && (await fileExists(join(targetPath, '.claude', 'skills')))) {
    if (await hasNoInstructions(targetPath)) {
      throw new Error(
        'Existing Claude skills have no AGENTS.md or CLAUDE.md instruction source. Reconcile this partial harness before adding shared agent instructions; existing files were left unchanged.'
      )
    }
    return addAgentInstructions(targetPath, declaredAgents)
  }
  if (await hasNoInstructions(targetPath)) await depositAgentsMd(targetPath, projectName, version, mainBranch)

  await assertHarnessWritePathsSafe(targetPath)
  await installCoreSkills({ targetPath, includeStackSkills: stackPresent })
  await assertHarnessWritePathsSafe(targetPath)
  await installClaudeDocs({ targetPath })

  if (advancedSkills.length > 0) {
    await assertHarnessWritePathsSafe(targetPath)
    await installOptionalSkills({ targetPath, selectedSkills: advancedSkills })
  }

  await assertHarnessWritePathsSafe(targetPath)
  await installWorkflowArtifacts({ targetPath, workflow })

  const securityDeposit = dependencySecurity ?? (await decideDependencySecurity(targetPath, projectName, security))
  if (securityDeposit) {
    await assertHarnessWritePathsSafe(targetPath)
    await assertDependencySecurityWritePathsSafe(targetPath)
    const { sidecars } = await installDependencySecurity({ targetPath, ...resolveSecurityBranches({ mainBranch, workflow }), workflow: securityDeposit.workflow })
    for (const path of sidecars) console.warn(chalk.yellow(`  Kept ${path}, which the harness did not write: the scan's version is in ${path}.saasfoundry.new — merge it, or keep your own scan.`))
  }

  await assertHarnessWritePathsSafe(targetPath)
  await mergeHarnessSettings(targetPath, workflow?.tool)

  // Fills the generated region of AGENTS.md and the declared hosts' additions.
  // Omission retains the legacy Claude-only declaration.
  return addAgentInstructions(targetPath, declaredAgents)
}

/**
 * The scan goes to a project that has something to scan and no scan of its own (#1387); one that has not is told why, and gets no workflow.
 * A repository that already runs a dependency scan, or whose developer chose to keep it, gets none: a second scan raises every advisory twice.
 */
async function decideDependencySecurity(targetPath: string, projectName: string, security: SecurityConfig | undefined): Promise<{ workflow: boolean } | false> {
  const root = await rootScanGate(targetPath, { structure: 'cli', projectName, security })
  const plan = await planDependencySecurity(targetPath, root.verdict)
  if (plan.install) return { workflow: true }
  // stderr, like the other notices of this installer: a script that calls it reads its result on stdout
  console.warn(chalk.yellow(`  Dependency security scan not installed: ${plan.reason}.`))
  return false
}

async function addAgentInstructions(targetPath: string, agents: HarnessAgent[]): Promise<AgentInstructionsReport> {
  const manifestPath = join(targetPath, '.saasfoundry.json')
  const manifest: SaaSFoundryManifest | undefined = (await fileExists(manifestPath)) ? parseManifestText(await readFile(manifestPath, 'utf8')) : undefined
  const report = await installAgentInstructions({ targetPath, agents, manifest })
  for (const warning of report.warnings) console.warn(warning)
  for (const conflict of report.conflicts) console.warn(`Agent instructions need reconciliation: ${conflict}`)
  return report
}
