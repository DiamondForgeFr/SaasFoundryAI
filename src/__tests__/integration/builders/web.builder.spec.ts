import { existsSync } from 'fs'
import { mkdir, readFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import shelljs from 'shelljs'
import childProcess from 'node:child_process'

import { createWebApp } from '../../../builders/web.builder'
import { webParams } from '../../helpers/fixtures'
import { expectFileExists, expectFileContains, expectNoTodoMarkers, expectTodoMarkersPresent, gitCommandsRun } from '../../helpers/assertions'

describe('createWebApp (integration)', () => {
  let tempDir: string
  let originalCwd: string
  let shellSpy: jest.SpyInstance
  let spawnSpy: jest.SpyInstance

  beforeEach(async () => {
    tempDir = join(tmpdir(), `sf-web-builder-test-${Date.now()}`)
    originalCwd = process.cwd()
    await mkdir(join(tempDir, 'apps'), { recursive: true })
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

  // ── Multirepo Tests ─────────────────────────────────────────

  describe('multirepo', () => {
    it('should create Web app in multirepo layout', async () => {
      const result = await createWebApp(webParams())

      expect(result).toBe(true)
      await expectFileExists(join(tempDir, 'apps/test-project-web/src/main.tsx'))
      await expectFileExists(join(tempDir, 'apps/test-project-web/.saasfoundry/validation.json'))
      await expectFileExists(join(tempDir, 'apps/test-project-web/scripts/saasfoundry/impact-classifier.mjs'))
      // #1384 — each repository of a multirepo gets the dependency security scan
      await expectFileExists(join(tempDir, 'apps/test-project-web/scripts/saasfoundry/dependency-scan.cjs'))
      await expectFileExists(join(tempDir, 'apps/test-project-web/.github/workflows/dependency-security.yml'))
      await expect(readFile(join(tempDir, 'apps/test-project-web/.husky/pre-commit'), 'utf8')).resolves.toContain('npm run test:staged')
    })

    it('should update package.json with project name', async () => {
      await createWebApp(webParams())

      const pkg = JSON.parse(await readFile(join(tempDir, 'apps/test-project-web/package.json'), 'utf8'))
      expect(pkg.name).toBe('test-project-web')
    })

    it('should call git init for multirepo', async () => {
      await createWebApp(webParams())

      expect(spawnSpy).toHaveBeenCalledWith('git', ['init'], expect.objectContaining({ shell: false }))
    })

    // #969 — the harness and the manifest are written after this builder, so a commit made here left them untracked
    it('should initialise the repository and leave the first commit to sf new', async () => {
      await createWebApp(webParams({ frontendRepoUrl: 'https://github.com/test/web.git', workflow: { tool: 'none', workingBranch: 'develop' } }))

      expect(gitCommandsRun(spawnSpy)).toEqual(['init', 'checkout -b', 'remote add'])
    })
  })

  // ── Monorepo Tests ──────────────────────────────────────────

  describe('monorepo', () => {
    // #425 — the monorepo root holds the only .claude/
    it('leaves no per-app .claude/ in a monorepo, one per repository in a multirepo', async () => {
      await createWebApp(webParams({ isMonorepo: true }))
      await createWebApp(webParams())
      expect(existsSync(join(tempDir, 'apps/web/.claude'))).toBe(false)
      expect(existsSync(join(tempDir, 'apps/test-project-web/.claude/settings.json'))).toBe(true)
    })

    it('should create Web app in monorepo layout (apps/web)', async () => {
      const result = await createWebApp(webParams({ isMonorepo: true }))

      expect(result).toBe(true)
      await expectFileExists(join(tempDir, 'apps/web/src/main.tsx'))
    })

    it('should NOT call git init for monorepo', async () => {
      await createWebApp(webParams({ isMonorepo: true }))

      const gitCalls = spawnSpy.mock.calls.filter((call: unknown[]) => call[0] === 'git' && Array.isArray(call[1]) && call[1][0] === 'init')
      expect(gitCalls).toHaveLength(0)
    })

    it('should NOT call npm install for monorepo', async () => {
      await createWebApp(webParams({ isMonorepo: true }))

      const npmCalls = shellSpy.mock.calls.filter((call: string[]) => typeof call[0] === 'string' && call[0].includes('npm install'))
      expect(npmCalls).toHaveLength(0)
    })
  })

  // ── Analytics Module Integration ────────────────────────────

  describe('analytics module', () => {
    it('should keep monitoring TODO markers when includeAnalytics is false', async () => {
      await createWebApp(webParams({ includeAnalytics: false }))

      await expectTodoMarkersPresent(join(tempDir, 'apps/test-project-web/src/main.tsx'), 'monitoring-active')
    })

    it('should activate analytics when includeAnalytics is true', async () => {
      await createWebApp(webParams({ includeAnalytics: true }))

      await expectNoTodoMarkers(join(tempDir, 'apps/test-project-web/src/main.tsx'), 'monitoring-active')
      await expectFileExists(join(tempDir, 'apps/test-project-web/src/lib/analytics'))
    })
  })

  // ── Storage flag ────────────────────────────────────────────

  describe('storage flag in .env', () => {
    it('should keep VITE_STORAGE_ENABLED="false" when s3Setup is manual', async () => {
      await createWebApp(webParams({ s3Setup: 'manual' }))

      await expectFileContains(join(tempDir, 'apps/test-project-web/.env'), 'VITE_STORAGE_ENABLED="false"')
    })

    it('should set VITE_STORAGE_ENABLED="true" when s3Setup is docker', async () => {
      await createWebApp(webParams({ s3Setup: 'docker' }))

      await expectFileContains(join(tempDir, 'apps/test-project-web/.env'), 'VITE_STORAGE_ENABLED="true"')
    })

    it('should set VITE_STORAGE_ENABLED="true" when s3Setup is credentials', async () => {
      await createWebApp(webParams({ s3Setup: 'credentials' }))

      await expectFileContains(join(tempDir, 'apps/test-project-web/.env'), 'VITE_STORAGE_ENABLED="true"')
    })
  })

  // ── Parameterized Matrix ────────────────────────────────────

  describe.each([
    { structure: 'multirepo' as const, isMonorepo: false },
    { structure: 'monorepo' as const, isMonorepo: true }
  ])('$structure × analytics variations', ({ isMonorepo }) => {
    describe.each([{ includeAnalytics: false }, { includeAnalytics: true }])('includeAnalytics=$includeAnalytics', ({ includeAnalytics }) => {
      it('should create Web app successfully', async () => {
        const result = await createWebApp(webParams({ isMonorepo, includeAnalytics }))

        expect(result).toBe(true)
      })
    })
  })
})
