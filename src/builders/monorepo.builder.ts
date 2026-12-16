import { readFile, writeFile } from 'fs/promises'
import { join, resolve } from 'path'

import { installDependencySecurity, resolveSecurityBranches } from '../installers/dependency-security'
import { depositEmailDeployConfig, depositEmailSharedTypes } from '../installers/email.installer'
import { depositStorageSharedConfig } from '../installers/storage.installer'
import { installWorkflowArtifacts } from '../installers/harness.installer'
import { DEFAULT_PORTS } from '../ports'
import { CreateMonorepoRootParams, overlaysPath } from '../types'
import { applyProjectIdentity, fileExists, getNvmPrefix, replaceInFile, substitutePlaceholdersInFiles, validateProjectName } from '../utils'
import { apiDocsIdentity, applyApiClientIdentity } from '../utils/api-docs-identity'
import { copyOverlay } from '../utils/overlay-copy'
import { applyPackageIdentity } from '../utils/package-identity'
import { assertGitBranchName, runBestEffortArgv, runRequired, warn } from '../run'
import { impactValidationPlaceholders, installImpactValidation } from './impact-validation'

export async function createMonorepoRoot(params: CreateMonorepoRootParams) {
  const targetDir = params.targetDir ?? '.'
  const result = await renderMonorepoRoot({ ...params, targetDir })
  if (params.externalEffects !== false) await provisionMonorepoRoot({ ...params, targetDir })
  return result
}

/** Render the monorepo root without running package, Prisma or Git commands. */
export async function renderMonorepoRoot({
  targetDir,
  projectName,
  projectDescription,
  monorepoUrl,
  mainBranch,
  workflow,
  ports
}: CreateMonorepoRootParams & {
  targetDir: string
}) {
  validateProjectName(projectName)
  const at = (relativePath: string) => join(targetDir, relativePath)

  const { api: apiPort } = ports ?? DEFAULT_PORTS

  // Copy monorepo root overlay to project root (current directory)
  await copyOverlay(resolve(overlaysPath, 'monorepo/root'), targetDir)

  // Substitute {{PROJECT_NAME}} in shared-* + api-client + ui-primitives package files (scoped package names + docs)
  await substitutePlaceholdersInFiles(
    [
      'packages/shared-types/package.json',
      'packages/shared-types/README.md',
      'packages/shared-validation/package.json',
      'packages/shared-validation/README.md',
      'packages/shared-config/package.json',
      'packages/shared-config/README.md',
      'packages/api-client/package.json',
      'packages/api-client/README.md',
      'packages/api-client/src/index.ts',
      'packages/ui-primitives/package.json',
      'packages/ui-primitives/README.md',
      'packages/ui-primitives/src/index.ts',
      'packages/ui-primitives/src/theme.css'
    ].map(at),
    { PROJECT_NAME: projectName }
  )

  // Substitute {{PROJECT_NAME}} in root package.json BEFORE the JSON merge below so the
  // `codegen:api-client -w @<name>/api-client` script ends up with the project's npm scope.
  // README.md is substituted here rather than in the skills installer, where AGENTS.md is
  // handled: a README addresses a human and belongs to the project whatever profile was
  // chosen, while the AI harness may not be installed at all (#627).
  // The shipped lock names every workspace with the same placeholder (#1405): substituted, it
  // describes this project's packages, and the install keeps its tested dependency tree.
  await substitutePlaceholdersInFiles([at('package.json'), at('package-lock.json'), at('README.md')], { PROJECT_NAME: projectName })

  // The api-client headers name the API as its OpenAPI document does (#884)
  await applyApiClientIdentity(at('packages/api-client'), apiDocsIdentity(projectName, projectDescription))

  // Update root package.json
  const packageJsonPath = at('package.json')
  const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'))
  applyPackageIdentity(packageJson, {
    name: projectName,
    description: projectDescription,
    keywords: [projectName, 'saasfoundry', 'monorepo', 'turborepo'],
    repositoryUrl: monorepoUrl
  })
  // `packageManager` deliberately keeps the value pinned in the template. It used to be stamped
  // with the *generating machine's* npm version, which made generation non-deterministic: the
  // scaffold's package manager depended on whoever ran `sf new`. Docker (npm 10.9.x) therefore
  // baked a broken npm into every generated monorepo — the whole npm 10 line crashes on this
  // workspace peer graph with "Cannot read properties of null (reading 'edgesOut')" (arborist
  // #loadPeerSet). npm 11+ resolves it. Keep the pin in the template, not the host's version.
  await writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`)

  // Update deployment workflow references with project-specific names
  const deployApiPath = at('.github/workflows/deployment-api.yml')
  if (await fileExists(deployApiPath)) {
    let content = await readFile(deployApiPath, 'utf8')
    content = applyProjectIdentity(content, projectName)
    // Same port identity as the multirepo deployment workflow.
    content = content.replace(/env_line PORT "3500"/, `env_line PORT "${apiPort}"`)
    await writeFile(deployApiPath, content)
  }

  const deployWebPath = at('.github/workflows/deployment-web.yml')
  if (await fileExists(deployWebPath)) {
    let content = await readFile(deployWebPath, 'utf8')
    content = applyProjectIdentity(content, projectName)
    await writeFile(deployWebPath, content)
  }

  // The root AGENTS.md tells the agent where the API docs live.
  await replaceInFile(at('AGENTS.md'), [[/http:\/\/localhost:3500/g, `http://localhost:${apiPort}`]])

  await installImpactValidation(targetDir, 'monorepo')
  // A generated project is an npm project: it gets the dependency security scan whether or not its lockfile exists yet.
  await installDependencySecurity({ targetPath: targetDir, ...resolveSecurityBranches({ mainBranch, workflow }) })

  // Branch placeholders in CI workflows: PRs target the working branch + main, deploys push from main
  const ciPrBranchList = [...new Set([workflow?.workingBranch || mainBranch, mainBranch])]
  const ciPrBranches = ciPrBranchList.join(', ')
  await substitutePlaceholdersInFiles([at('.github/workflows/test.yml'), deployApiPath, deployWebPath], {
    MAIN_BRANCH: mainBranch,
    CI_PR_BRANCHES: ciPrBranches,
    ...impactValidationPlaceholders(mainBranch, workflow?.workingBranch, workflow)
  })

  // Replay shared-config / shared-types deposits for any module the API
  // installer activated before the workspace existed. `installStorageModule`
  // and `installEmailModule` run during `createApiApp` (i.e. before this
  // builder lays down `packages/shared-config/` and `packages/shared-types/`),
  // so their mono-only deposits are no-ops the first time. The deposit fns are
  // idempotent + gated on activation markers, so calling them here covers
  // `sf new`, `sf update`, and the docker harness uniformly.
  await depositStorageSharedConfig({ apiPath: at('apps/api'), projectName })
  await depositEmailSharedTypes({ apiPath: at('apps/api'), projectName })
  await depositEmailDeployConfig({ apiPath: at('apps/api') })

  // Install workflow artefacts (skill + tool skill) when a workflow is configured
  await installWorkflowArtifacts({ targetPath: targetDir, workflow })

  return true
}

/**
 * Apply the external effects required to make a rendered monorepo ready to use.
 *
 * The repository is initialised on its main branch with its remote, and left without a commit: the
 * harness, the agent instructions and the manifest are written after this, so the first commit is made
 * once they are on disk (`commitBootstrap`, #969).
 */
export async function provisionMonorepoRoot({ targetDir = '.', monorepoUrl, mainBranch, workflow }: CreateMonorepoRootParams): Promise<void> {
  const nvm = getNvmPrefix(targetDir)
  // A locked install (#1405): the root carries the shipped package-lock.json, resolved with every
  // dependency-adding module on, so npm keeps each locked version and only prunes what this
  // project's modules do not use. `npm ci` would refuse that pruning; nothing is resolved afresh.
  runRequired('npm install (monorepo root)', `${nvm}npm install`, { cwd: targetDir })
  runRequired('prisma generate (api)', `${nvm}npx prisma generate`, { cwd: join(targetDir, 'apps/api') })

  assertGitBranchName(mainBranch)
  if (workflow?.workingBranch) assertGitBranchName(workflow.workingBranch)
  runBestEffortArgv('git init', 'git', ['init'], { cwd: targetDir, onSkipped: warn })
  runBestEffortArgv('git checkout', 'git', ['checkout', '-b', mainBranch], { cwd: targetDir, onSkipped: warn })
  if (monorepoUrl) runBestEffortArgv('git remote add', 'git', ['remote', 'add', 'origin', monorepoUrl], { cwd: targetDir, onSkipped: warn })
}
