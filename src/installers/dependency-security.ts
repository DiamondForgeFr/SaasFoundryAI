import { access, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import { lineBranchGlobs } from '../lines/ci-branches'
import { blueprintsPath } from '../types'

/**
 * The dependency security scan the harness installs in every project it manages: a script, its policy module, the schema of
 * its report, a policy file and a CI workflow. The files themselves are templates under `scaffolds/shared/security/`; this
 * module knows where they land, which project gets them, and renders the workflow.
 */
const SECURITY_SOURCE = resolve(blueprintsPath, '../shared/security')

/** Where the scan lands in a project, relative to its root. */
export const DEPENDENCY_SCAN_SCRIPT = 'scripts/saasfoundry/dependency-scan.cjs'
export const DEPENDENCY_POLICY_MODULE = 'scripts/saasfoundry/dependency-policy.cjs'
export const DEPENDENCY_REPORT_SCHEMA = 'scripts/saasfoundry/dependency-report.schema.json'
export const DEPENDENCY_POLICY_FILE = 'security/dependencies.json'
export const DEPENDENCY_WORKFLOW_FILE = '.github/workflows/dependency-security.yml'

/** The name of the workflow and of its job as a pull request shows them: `Dependency security / Dependency security`. */
export const DEPENDENCY_SECURITY_NAME = 'Dependency security'

/**
 * The report the workflow uploads, as a tool that reads the project's CI finds it: the artifact (its name holds the run number and
 * the attempt, so a glob), the file at its root, and its format, the one MoltenTerm's own scan writes and reads. The project declares
 * them for the tools that read it (`security.scan` in `.saasfoundry.json`, `ci.security` in `.molten/project.json`).
 */
export const DEPENDENCY_REPORT_ARTIFACT_GLOB = 'dependency-security-*'
export const DEPENDENCY_REPORT_FILE = 'report.json'
export const DEPENDENCY_REPORT_FORMAT = 'moltenterm'

/** The templates of the scan and the file each one becomes in a project. */
export const DEPENDENCY_SECURITY_TEMPLATES = {
  script: { source: 'dependency-scan.cjs', target: DEPENDENCY_SCAN_SCRIPT },
  policyModule: { source: 'dependency-policy.cjs', target: DEPENDENCY_POLICY_MODULE },
  reportSchema: { source: 'dependency-report.schema.json', target: DEPENDENCY_REPORT_SCHEMA },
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
  /**
   * The globs of the release, milestone and stream lines (`lineBranchGlobs`), which a ticket's pull request can target
   * (#1434). `resolveSecurityBranches` reads them from the manifest; absent, the default patterns of the lines.
   */
  lineBranches?: string[]
}

/**
 * The workflow of the scan for a project: it runs on pull requests into the working branch, the release branch and
 * every line, on pushes to the working branch and every week. The branch names come from the manifest, never from this
 * template. A pull request into a line must run it: the check it reports is required, and a pull request that never
 * gets it cannot merge.
 */
export async function renderDependencySecurityWorkflow({ mainBranch, workingBranch, lineBranches }: RenderDependencySecurityWorkflowParams): Promise<string> {
  const working = workingBranch || mainBranch
  const pullRequestBranches = [...new Set([working, mainBranch, ...(lineBranches ?? lineBranchGlobs(undefined))])]
  const template = await readFile(dependencySecurityTemplatePath('workflow'), 'utf8')
  return template.replaceAll('{{SECURITY_PR_BRANCHES_JSON}}', JSON.stringify(pullRequestBranches)).replaceAll('{{SECURITY_PUSH_BRANCHES_JSON}}', JSON.stringify([working]))
}

/** The branches a project's workflow names, as the manifest and the builders know them. */
export interface SecurityBranchSources {
  mainBranch?: string
  workflow?: { workingBranch?: string; releaseBranch?: string; branchNaming?: unknown }
}

/**
 * The branches the workflow runs on, resolved the one way for every deposit (a new project, a harness install, a module
 * migration), so each renders the same bytes: the release branch the workflow declares (`releaseBranch`), else the main
 * branch of the project, else `main`; the working branch the workflow declares; and the lines its branch patterns name.
 */
export function resolveSecurityBranches({ mainBranch, workflow }: SecurityBranchSources): RenderDependencySecurityWorkflowParams {
  return { mainBranch: workflow?.releaseBranch || mainBranch || 'main', workingBranch: workflow?.workingBranch || undefined, lineBranches: lineBranchGlobs(workflow) }
}

/** One file of the scan as a project receives it. */
export interface DependencySecurityFile {
  /** Project-relative path. */
  path: string
  content: string
  /**
   * The project owns it once deposited: it is written when absent and never refreshed. The policy file holds the project's
   * own reviewed findings; the script, its policy module, the schema of the report and the workflow follow the CLI like the other
   * harness deposits.
   */
  userOwned: boolean
}

/** The project-relative paths the harness tracks and refreshes (the policy file is the project's own). */
export const DEPENDENCY_SECURITY_TRACKED_PATHS: readonly string[] = [DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_POLICY_MODULE, DEPENDENCY_REPORT_SCHEMA, DEPENDENCY_WORKFLOW_FILE]

export interface DependencySecurityFilesParams extends RenderDependencySecurityWorkflowParams {
  /**
   * False for a project that holds the scan without its workflow (a refresh deposits what the project has): the workflow is left out.
   * A project that has nothing to scan gets none of the files, and the caller never renders them. Default true.
   */
  workflow?: boolean
}

/**
 * The files of the scan, rendered. Every deposit builds its files here, so `sf new`, a harness install and the module
 * migration write the same bytes.
 */
export async function renderDependencySecurityFiles({ mainBranch, workingBranch, lineBranches, workflow = true }: DependencySecurityFilesParams): Promise<DependencySecurityFile[]> {
  const read = (name: keyof typeof DEPENDENCY_SECURITY_TEMPLATES) => readFile(dependencySecurityTemplatePath(name), 'utf8')
  const files: DependencySecurityFile[] = [
    { path: DEPENDENCY_SCAN_SCRIPT, content: await read('script'), userOwned: false },
    { path: DEPENDENCY_POLICY_MODULE, content: await read('policyModule'), userOwned: false },
    { path: DEPENDENCY_REPORT_SCHEMA, content: await read('reportSchema'), userOwned: false }
  ]
  if (workflow) files.push({ path: DEPENDENCY_WORKFLOW_FILE, content: await renderDependencySecurityWorkflow({ mainBranch, workingBranch, lineBranches }), userOwned: false })
  files.push({ path: DEPENDENCY_POLICY_FILE, content: await read('policy'), userOwned: true })
  return files
}

export interface InstallDependencySecurityParams extends DependencySecurityFilesParams {
  targetPath: string
}

export interface InstalledDependencySecurityFiles {
  /** The project-relative paths written. */
  written: string[]
  /** The files the project already had under that name and that differ: left as they are, the CLI's version beside them in `<path>.saasfoundry.new`. */
  sidecars: string[]
}

/**
 * Write the scan into a project: the script, its policy module, the schema of its report, the workflow and the policy file, each only where the project has
 * no file of that name. A file already there that differs is the project's (a scan it had, an edit): it stays, and the CLI's version
 * goes to `<path>.saasfoundry.new`, as the migration does. The caller decides whether the project gets the scan.
 */
export async function installDependencySecurity({ targetPath, ...params }: InstallDependencySecurityParams): Promise<InstalledDependencySecurityFiles> {
  const result: InstalledDependencySecurityFiles = { written: [], sidecars: [] }
  for (const file of await renderDependencySecurityFiles(params)) {
    const destination = join(targetPath, file.path)
    if (await pathExists(destination)) {
      if (!file.userOwned && (await readFile(destination, 'utf8')) !== file.content) {
        await writeFile(`${destination}.saasfoundry.new`, file.content)
        result.sidecars.push(file.path)
      }
      continue
    }
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, file.content)
    result.written.push(file.path)
  }
  return result
}

/** A path of the scan that is a link or not the kind of file it should be: a write there would land elsewhere. */
async function assertRealPath(path: string, kind: 'directory' | 'file'): Promise<void> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!stat) return
  const unsafe = stat.isSymbolicLink() || (kind === 'directory' ? !stat.isDirectory() : !stat.isFile() || stat.nlink > 1)
  if (unsafe) throw new Error(`Unsafe harness path: ${path} must be a real ${kind}.`)
}

/**
 * Refuse to write the scan through a link: `scripts/`, `scripts/saasfoundry/` and `security/` must be real directories and each of
 * its files a plain file. Checked where the scan is written, never for a harness install or refresh that leaves it alone.
 */
export async function assertDependencySecurityWritePathsSafe(targetPath: string): Promise<void> {
  const root = resolve(targetPath)
  for (const directory of ['scripts', join('scripts', 'saasfoundry'), 'security', '.github', join('.github', 'workflows')]) await assertRealPath(join(root, directory), 'directory')
  for (const path of [...DEPENDENCY_SECURITY_TRACKED_PATHS, DEPENDENCY_POLICY_FILE]) await assertRealPath(join(root, path), 'file')
}

/** Does the path belong to the scan the harness writes? */
export function isDependencySecurityPath(path: string): boolean {
  return DEPENDENCY_SECURITY_TRACKED_PATHS.includes(path) || path === DEPENDENCY_POLICY_FILE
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

/**
 * Whether the harness may write its scan in a repository (#1387): never beside a scan the project already has, nor against the developer's
 * choice to keep its own. The verdict is decided by `scanGate` (`dependency-security-choice.ts`); the plan only obeys it.
 */
export type ScanGateVerdict = { deposit: true } | { deposit: false; reason: string }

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
 * project with neither gets none of the scan's files (so no workflow either), and the reason says what was looked for and what
 * was found instead, so `sf update` can tell the developer why. A refusing `gate` (another scan, or the choice to keep one) comes first:
 * the reason is then the gate's, which names the scan found and the command that decides.
 */
export async function planDependencySecurity(projectDir: string, gate?: ScanGateVerdict): Promise<DependencySecurityPlan> {
  if (gate && !gate.deposit) return { install: false, reason: gate.reason }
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

/**
 * A harness project that had nothing to scan when the harness was installed (typically `sf new --profile harness` before the first
 * `npm install`) does not get the scan when a lockfile appears: the migration ran once. This says so, once per update, and names the
 * command that adds it: the notice, or undefined when the project holds the scan or its policy, still has nothing to scan, or already
 * has a scan of its own (`gate` refuses: the notice of that case says what to decide).
 */
export async function missingDependencySecurityNotice(projectDir: string, gate?: ScanGateVerdict): Promise<string | undefined> {
  if ((await installedDependencySecurity(projectDir)) || (await pathExists(join(projectDir, DEPENDENCY_POLICY_FILE)))) return undefined
  if (gate && !gate.deposit) return undefined
  const plan = await planDependencySecurity(projectDir)
  if (!plan.install) return undefined
  const found = [plan.npmRoots.length > 0 ? 'an npm lockfile' : '', plan.goModules.length > 0 ? 'a go.mod' : ''].filter(Boolean).join(' and ')
  return `This project now has ${found} to scan but carries no dependency security scan: it had nothing to scan when the harness was installed. Run \`sf security scan replace\` to add the harness's scan, or \`sf security scan keep\` when the project runs its own. See the Dependency security guide (guide/dependency-security in the documentation, \`sf docs\`).`
}
