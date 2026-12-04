import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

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
