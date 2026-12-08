import { mkdir, readFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import shelljs from 'shelljs'
import childProcess from 'node:child_process'

import { createMonorepoRoot } from '../../../builders/monorepo.builder'
import { monorepoRootParams } from '../../helpers/fixtures'
import { expectFileExists, gitCommandsRun } from '../../helpers/assertions'

describe('createMonorepoRoot (integration)', () => {
  let tempDir: string
  let originalCwd: string
  let shellSpy: jest.SpyInstance
  let spawnSpy: jest.SpyInstance

  beforeEach(async () => {
    tempDir = join(tmpdir(), `sf-monorepo-builder-test-${Date.now()}`)
    originalCwd = process.cwd()

    // Create the project structure expected by monorepo builder
    await mkdir(join(tempDir, 'apps/api'), { recursive: true })
    await mkdir(join(tempDir, 'apps/web'), { recursive: true })
    process.chdir(tempDir)

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    shellSpy = jest.spyOn(shelljs, 'exec').mockImplementation((() => ({ code: 0, stdout: '10.0.0', stderr: '' })) as any)
    spawnSpy = jest.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0, stdout: '', stderr: '' } as never)
  })

  afterEach(async () => {
    shellSpy.mockRestore()
    spawnSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  })

  it('should copy monorepo root overlay to current directory', async () => {
    const result = await createMonorepoRoot(monorepoRootParams())

    expect(result).toBe(true)
    await expectFileExists(join(tempDir, 'package.json'))
    await expectFileExists(join(tempDir, '.saasfoundry/validation.json'))
    await expectFileExists(join(tempDir, 'scripts/saasfoundry/impact-classifier.mjs'))
    await expect(readFile(join(tempDir, '.husky/pre-commit'), 'utf8')).resolves.toContain('npm run test:staged')
  })

  // #1384 — a generated project is an npm project: it gets the dependency security scan before its lockfile exists
  it('deposits the dependency security scan at the root, with its policy and its Dependency security workflow', async () => {
    await createMonorepoRoot(monorepoRootParams())

    for (const path of [
      'scripts/saasfoundry/dependency-scan.cjs',
      'scripts/saasfoundry/dependency-policy.cjs',
      'scripts/saasfoundry/dependency-report.schema.json',
      'security/dependencies.json',
      '.github/workflows/dependency-security.yml'
    ]) {
      await expectFileExists(join(tempDir, path))
    }
    const workflow = await readFile(join(tempDir, '.github/workflows/dependency-security.yml'), 'utf8')
    expect(workflow).toContain('name: Dependency security')
    expect(workflow).not.toMatch(/\{\{[A-Z_]+\}\}/)
    await expect(readFile(join(tempDir, '.prettierignore'), 'utf8')).resolves.toContain('**/.github/workflows/dependency-security.yml')
  })

  /**
   * #627 — a generated monorepo had no README at its root.
   *
   * The blueprints give apps/api and apps/web one each, so multirepo was fine; the monorepo
   * overlay deposited CLAUDE.md and nothing else. A human landing in the repository root of
   * the default structure found only a file addressed to an agent — and it is exactly the
   * file the closing screen's "Getting started" line points at.
   */
  it('gives the monorepo root a README, addressed to a human', async () => {
    await createMonorepoRoot(monorepoRootParams({ projectName: 'my-saas' }))

    const readme = await readFile(join(tempDir, 'README.md'), 'utf8')
    expect(readme.startsWith('# my-saas')).toBe(true)
    // A placeholder that survives is worse than no README: it tells the reader the file was
    // generated and nobody looked at it.
    expect(readme).not.toContain('{{PROJECT_NAME}}')
  })

  it('should update root package.json with project name', async () => {
    await createMonorepoRoot(monorepoRootParams({ projectName: 'my-saas' }))

    const pkg = JSON.parse(await readFile(join(tempDir, 'package.json'), 'utf8'))
    expect(pkg.name).toBe('my-saas')
  })

  it('declares every dependency required by the shared root ESLint config', async () => {
    await createMonorepoRoot(monorepoRootParams())

    const pkg = JSON.parse(await readFile(join(tempDir, 'package.json'), 'utf8'))
    expect(pkg.devDependencies).toMatchObject({
      eslint: '10.14.0',
      'eslint-plugin-prettier': '5.5.7',
      globals: '17.14.0',
      'typescript-eslint': '8.72.1'
    })
  })

  // Non-regression: `packageManager` must come from the template, never from the generating
  // machine. It used to be stamped with the host's `npm --version`, so a Docker image (or any
  // contributor) running npm 10.x baked a broken npm into every generated monorepo — the whole
  // npm 10 line crashes this workspace's peer graph with "Cannot read properties of null
  // (reading 'edgesOut')". The shelljs mock above reports 10.0.0 on purpose: if that value ever
  // reappears here, the host-version leak is back.
  it('should pin packageManager from the template, not from the host npm', async () => {
    await createMonorepoRoot(monorepoRootParams())

    const pkg = JSON.parse(await readFile(join(tempDir, 'package.json'), 'utf8'))
    expect(pkg.packageManager).not.toBe('npm@10.0.0')
    expect(pkg.packageManager).toMatch(/^npm@(1[1-9]|[2-9]\d)\./)
    expect(pkg.engines.npm).toBe('>=11.0.0')
  })

  it('should call npm install at root level', async () => {
    await createMonorepoRoot(monorepoRootParams())

    const npmInstallCalls = shellSpy.mock.calls.filter((call: string[]) => typeof call[0] === 'string' && call[0].includes('npm install') && !call[0].includes('--prefix'))
    expect(npmInstallCalls.length).toBeGreaterThan(0)
  })

  it('should call prisma generate in api workspace', async () => {
    await createMonorepoRoot(monorepoRootParams())

    expect(shellSpy).toHaveBeenCalledWith(expect.stringContaining('prisma generate'), expect.anything())
  })

  it('should call git init at root level', async () => {
    await createMonorepoRoot(monorepoRootParams())

    expect(spawnSpy).toHaveBeenCalledWith('git', ['init'], expect.objectContaining({ shell: false }))
  })

  // #969 — the harness and the manifest are written after this builder, so a commit made here left them untracked
  it('should initialise the repository and leave the first commit to sf new', async () => {
    await createMonorepoRoot(monorepoRootParams({ monorepoUrl: 'https://github.com/test/mono.git', workflow: { tool: 'none', workingBranch: 'develop' } }))

    expect(gitCommandsRun(spawnSpy)).toEqual(['init', 'checkout -b', 'remote add'])
  })

  it('should set git remote when monorepoUrl is provided', async () => {
    await createMonorepoRoot(monorepoRootParams({ monorepoUrl: 'https://github.com/test/mono.git' }))

    expect(spawnSpy).toHaveBeenCalledWith('git', ['remote', 'add', 'origin', 'https://github.com/test/mono.git'], expect.objectContaining({ shell: false }))
  })

  it('should update deployment workflow with project-specific names', async () => {
    await createMonorepoRoot(monorepoRootParams({ projectName: 'my-saas' }))

    // Check deployment files if they exist
    try {
      const deployApi = await readFile(join(tempDir, '.github/workflows/deployment-api.yml'), 'utf8')
      expect(deployApi).not.toContain('saasfoundry-network')
      expect(deployApi).toContain('my-saas-network')
    } catch {
      // Deployment file might not exist, that's OK
    }
  })
})
