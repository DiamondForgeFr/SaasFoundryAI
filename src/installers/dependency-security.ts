import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import { blueprintsPath } from '../types'

/**
 * The dependency security scan the harness installs in every project it manages: a script, its policy module, a policy
 * file and a CI workflow. The files themselves are templates under `scaffolds/shared/security/`; this module knows where
 * they land, which project gets them, and renders the workflow.
 */
const SECURITY_SOURCE = resolve(blueprintsPath, '../shared/security')

/** Where the scan lands in a project, relative to its root. */
export const DEPENDENCY_SCAN_SCRIPT = 'scripts/saasfoundry/dependency-scan.cjs'
export const DEPENDENCY_POLICY_MODULE = 'scripts/saasfoundry/dependency-policy.cjs'
export const DEPENDENCY_POLICY_FILE = 'security/dependencies.json'
export const DEPENDENCY_WORKFLOW_FILE = '.github/workflows/dependency-security.yml'

/** The name of the workflow and of its job as a pull request shows them: `Dependency security / Dependency security`. */
export const DEPENDENCY_SECURITY_NAME = 'Dependency security'

/** The templates of the scan and the file each one becomes in a project. */
export const DEPENDENCY_SECURITY_TEMPLATES = {
  script: { source: 'dependency-scan.cjs', target: DEPENDENCY_SCAN_SCRIPT },
  policyModule: { source: 'dependency-policy.cjs', target: DEPENDENCY_POLICY_MODULE },
  policy: { source: 'dependencies.json', target: DEPENDENCY_POLICY_FILE },
  workflow: { source: 'dependency-security.workflow.yml', target: DEPENDENCY_WORKFLOW_FILE }
} as const

/** Absolute path of a template of the scan in this CLI. */
export function dependencySecurityTemplatePath(name: keyof typeof DEPENDENCY_SECURITY_TEMPLATES): string {
  return join(SECURITY_SOURCE, DEPENDENCY_SECURITY_TEMPLATES[name].source)
}

export interface RenderDependencySecurityWorkflowParams {
  /** The release branch (`.saasfoundry.json` → `workflow.releaseBranch`, or the main branch of the project). */
  mainBranch: string
  /** The branch pull requests target and the scan runs on after a push (`workflow.workingBranch`); the main branch when omitted. */
  workingBranch?: string
}

/**
 * The workflow of the scan for a project: it runs on pull requests into the working branch (and the release branch), on
 * pushes to the working branch and every week. The branch names come from the manifest, never from this template.
 */
export async function renderDependencySecurityWorkflow({ mainBranch, workingBranch }: RenderDependencySecurityWorkflowParams): Promise<string> {
  const working = workingBranch || mainBranch
  const pullRequestBranches = [...new Set([working, mainBranch])]
  const template = await readFile(dependencySecurityTemplatePath('workflow'), 'utf8')
  return template.replaceAll('{{SECURITY_PR_BRANCHES_JSON}}', JSON.stringify(pullRequestBranches)).replaceAll('{{SECURITY_PUSH_BRANCHES_JSON}}', JSON.stringify([working]))
}

/** The branches a project's workflow names, as the manifest and the builders know them. */
export interface SecurityBranchSources {
  mainBranch?: string
  workflow?: { workingBranch?: string; releaseBranch?: string }
}

/**
 * The branches the workflow runs on, resolved the one way for every deposit (a new project, a harness install, a module
 * migration), so each renders the same bytes: the release branch the workflow declares (`releaseBranch`), else the main
 * branch of the project, else `main`; and the working branch the workflow declares.
 */
export function resolveSecurityBranches({ mainBranch, workflow }: SecurityBranchSources): RenderDependencySecurityWorkflowParams {
  return { mainBranch: workflow?.releaseBranch || mainBranch || 'main', workingBranch: workflow?.workingBranch || undefined }
}

/** One file of the scan as a project receives it. */
export interface DependencySecurityFile {
  /** Project-relative path. */
  path: string
  content: string
  /**
   * The project owns it once deposited: it is written when absent and never refreshed. The policy file holds the project's
   * own reviewed findings; the script, its policy module and the workflow follow the CLI like the other harness deposits.
   */
  userOwned: boolean
}

/** The project-relative paths the harness tracks and refreshes (the policy file is the project's own). */
export const DEPENDENCY_SECURITY_TRACKED_PATHS: readonly string[] = [DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_WORKFLOW_FILE]

export interface DependencySecurityFilesParams extends RenderDependencySecurityWorkflowParams {
  /** False for a project that has nothing the scan can read: it gets no workflow (the scan files are still written). Default true. */
  workflow?: boolean
}

/**
 * The files of the scan, rendered. Every deposit builds its files here, so `sf new`, a harness install and the module
 * migration write the same bytes.
 */
export async function renderDependencySecurityFiles({ mainBranch, workingBranch, workflow = true }: DependencySecurityFilesParams): Promise<DependencySecurityFile[]> {
  const read = (name: keyof typeof DEPENDENCY_SECURITY_TEMPLATES) => readFile(dependencySecurityTemplatePath(name), 'utf8')
  const files: DependencySecurityFile[] = [
    { path: DEPENDENCY_SCAN_SCRIPT, content: await read('script'), userOwned: false },
    { path: DEPENDENCY_POLICY_MODULE, content: await read('policyModule'), userOwned: false }
  ]
  if (workflow) files.push({ path: DEPENDENCY_WORKFLOW_FILE, content: await renderDependencySecurityWorkflow({ mainBranch, workingBranch }), userOwned: false })
  files.push({ path: DEPENDENCY_POLICY_FILE, content: await read('policy'), userOwned: true })
  return files
}

export interface InstallDependencySecurityParams extends DependencySecurityFilesParams {
  targetPath: string
}

/**
 * Write the scan into a project: the script, its policy module and the workflow (replaced), the policy file only when the
 * project has none. Returns the project-relative paths it wrote. The caller decides whether the project gets the scan.
 */
export async function installDependencySecurity({ targetPath, ...params }: InstallDependencySecurityParams): Promise<string[]> {
  const written: string[] = []
  for (const file of await renderDependencySecurityFiles(params)) {
    const destination = join(targetPath, file.path)
    if (file.userOwned && (await pathExists(destination))) continue
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, file.content)
    written.push(file.path)
  }
  return written
}

/**
 * What the project already holds of the scan: nothing, or the scan with or without its workflow. A refresh deposits what the
 * project has and nothing else, so it never adds a workflow the project went without, nor the scan to a project that has none.
 */
export async function installedDependencySecurity(projectDir: string): Promise<false | { workflow: boolean }> {
  if (!(await pathExists(join(projectDir, DEPENDENCY_SCAN_SCRIPT)))) return false
  return { workflow: await pathExists(join(projectDir, DEPENDENCY_WORKFLOW_FILE)) }
}

async function pathExists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false
  )
}

interface PolicyModule {
  validatePolicy(raw: unknown): { exclude: string[]; documentation: string[] }
}

interface ScanModule {
  discover(
    root: string,
    policy: { exclude: string[]; documentation: string[] }
  ): { npmRoots: string[]; goModules: string[]; manifests: string[]; foreignLocks: Map<string, string[]>; unreadable: string[] }
}

export type DependencySecurityPlan = { install: true; npmRoots: string[]; goModules: string[] } | { install: false; reason: string }

/** The exclusions of the project's own policy, when it has a valid one: the scan never reads them, so they must not decide whether it is installed. */
async function projectExclusions(projectDir: string, policyModule: PolicyModule): Promise<string[]> {
  try {
    return policyModule.validatePolicy(JSON.parse(await readFile(join(projectDir, DEPENDENCY_POLICY_FILE), 'utf8'))).exclude
  } catch {
    return []
  }
}

/**
 * Does the project have something the scan can read: an npm lockfile or a go.mod (the same discovery the scan runs)? A
 * project with neither gets no workflow, and the reason says what was looked for and what was found instead, so `sf update`
 * can tell the developer why.
 */
export async function planDependencySecurity(projectDir: string): Promise<DependencySecurityPlan> {
  const policyModule = require(join(SECURITY_SOURCE, 'dependency-policy.cjs')) as PolicyModule
  const scanModule = require(join(SECURITY_SOURCE, 'dependency-scan.cjs')) as ScanModule
  const exclude = await projectExclusions(projectDir, policyModule)
  const found = scanModule.discover(resolve(projectDir), { exclude, documentation: [] })
  if (found.npmRoots.length > 0 || found.goModules.length > 0) return { install: true, npmRoots: found.npmRoots, goModules: found.goModules }

  const foreign = [...new Set([...found.foreignLocks.values()].flat())].sort()
  const hints: string[] = []
  if (foreign.length > 0) hints.push(`it found ${foreign.join(' and ')}, which the scan does not read (it reads npm lockfiles only)`)
  else if (found.manifests.length > 0) hints.push('it found a package.json without a package-lock.json: run npm install to create one')
  return {
    install: false,
    reason: `the project has no package-lock.json and no go.mod, so there is nothing for the scan to read${hints.length > 0 ? `; ${hints.join('; ')}` : ''}`
  }
}
