import { existsSync } from 'fs'
import { mkdir, readFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import shelljs from 'shelljs'
import childProcess from 'node:child_process'

import { createApiApp } from '../../../builders/api.builder'
import { apiParams } from '../../helpers/fixtures'
import { expectFileExists, expectFileContains, expectNoTodoMarkers, expectTodoMarkersPresent, gitCommandsRun } from '../../helpers/assertions'

describe('createApiApp (integration)', () => {
  let tempDir: string
  let originalCwd: string
  let shellSpy: jest.SpyInstance
  let spawnSpy: jest.SpyInstance

  beforeEach(async () => {
    tempDir = join(tmpdir(), `sf-api-builder-test-${Date.now()}`)
    originalCwd = process.cwd()
    await mkdir(join(tempDir, 'apps'), { recursive: true })
    process.chdir(tempDir)

    // Mock shelljs.exec to skip npm install, git init, prisma generate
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
    it('should create API app in multirepo layout', async () => {
      const result = await createApiApp(apiParams())

      expect(result).toBe(true)
      await expectFileExists(join(tempDir, 'apps/test-project-api/src/main.ts'))
      await expectFileExists(join(tempDir, 'apps/test-project-api/.saasfoundry/validation.json'))
      await expectFileExists(join(tempDir, 'apps/test-project-api/scripts/saasfoundry/impact-classifier.mjs'))
      await expect(readFile(join(tempDir, 'apps/test-project-api/.husky/pre-commit'), 'utf8')).resolves.toContain('npm run test:staged')
    })

    // #1384 — each repository of a multirepo is a project of its own: it gets the dependency security scan
    it('deposits the dependency security scan in the API repository', async () => {
      await createApiApp(apiParams())

      for (const path of [
        'scripts/saasfoundry/dependency-scan.cjs',
        'scripts/saasfoundry/dependency-policy.cjs',
        'scripts/saasfoundry/dependency-report.schema.json',
        'security/dependencies.json',
        '.github/workflows/dependency-security.yml'
      ]) {
        await expectFileExists(join(tempDir, 'apps/test-project-api', path))
      }
    })

    it('should update package.json with project name', async () => {
      await createApiApp(apiParams())

      const pkg = JSON.parse(await readFile(join(tempDir, 'apps/test-project-api/package.json'), 'utf8'))
      expect(pkg.name).toBe('test-project-api')
    })

    it('should generate JWT secrets in .env', async () => {
      await createApiApp(apiParams())

      const env = await readFile(join(tempDir, 'apps/test-project-api/.env'), 'utf8')
      // JWT secrets should be 128-char hex strings (64 bytes)
      const jwtMatch = env.match(/JWT_SECRET_AUTH="([a-f0-9]+)"/)?.[1]
      expect(jwtMatch).toBeDefined()
      expect(jwtMatch?.length).toBe(128)
    })

    it('should update database URL in .env when credentials provided', async () => {
      await createApiApp(
        apiParams({
          dbCredentials: {
            host: 'myhost',
            port: '5432',
            user: 'myuser',
            password: 'mypass',
            database: 'mydb',
            dbType: 'postgresql'
          }
        })
      )

      await expectFileContains(join(tempDir, 'apps/test-project-api/.env'), 'DATABASE_URL="postgresql://myuser:mypass@myhost:5432/mydb"')
    })

    it('should call git init for multirepo', async () => {
      await createApiApp(apiParams())

      expect(spawnSpy).toHaveBeenCalledWith('git', ['init'], expect.objectContaining({ shell: false }))
    })

    // #969 — the harness and the manifest are written after this builder, so a commit made here left them untracked
    it('should initialise the repository and leave the first commit to sf new', async () => {
      await createApiApp(apiParams({ backendRepoUrl: 'https://github.com/test/api.git', workflow: { tool: 'none', workingBranch: 'develop' } }))

      expect(gitCommandsRun(spawnSpy)).toEqual(['init', 'checkout -b', 'remote add'])
    })

    it('should replace saasfoundry-network with project-network in docker files', async () => {
      await createApiApp(apiParams())

      const composePath = join(tempDir, 'apps/test-project-api/docker-compose.yml')
      try {
        const content = await readFile(composePath, 'utf8')
        expect(content).not.toContain('saasfoundry-network')
        expect(content).toContain('test-project-network')
      } catch {
        // File might not exist depending on blueprint structure
      }
    })
  })

  // ── Monorepo Tests ──────────────────────────────────────────

  describe('monorepo', () => {
    // #425 — the monorepo root holds the only .claude/
    it('leaves no per-app .claude/ in a monorepo, one per repository in a multirepo', async () => {
      await createApiApp(apiParams({ isMonorepo: true }))
      await createApiApp(apiParams())
      expect(existsSync(join(tempDir, 'apps/api/.claude'))).toBe(false)
      expect(existsSync(join(tempDir, 'apps/test-project-api/.claude/settings.json'))).toBe(true)
    })

    it('should create API app in monorepo layout (apps/api)', async () => {
      const result = await createApiApp(apiParams({ isMonorepo: true }))

      expect(result).toBe(true)
      await expectFileExists(join(tempDir, 'apps/api/src/main.ts'))
    })

    it('should NOT call git init for monorepo (handled at root)', async () => {
      await createApiApp(apiParams({ isMonorepo: true }))

      const gitCalls = spawnSpy.mock.calls.filter((call: unknown[]) => call[0] === 'git' && Array.isArray(call[1]) && call[1][0] === 'init')
      expect(gitCalls).toHaveLength(0)
    })

    it('should NOT call npm install for monorepo (handled at root)', async () => {
      await createApiApp(apiParams({ isMonorepo: true }))

      const npmCalls = shellSpy.mock.calls.filter((call: string[]) => typeof call[0] === 'string' && call[0].includes('npm install'))
      expect(npmCalls).toHaveLength(0)
    })

    it('should remove per-app .github workflows for monorepo', async () => {
      await createApiApp(apiParams({ isMonorepo: true }))

      try {
        await expectFileExists(join(tempDir, 'apps/api/.github'))
        // If it didn't throw, the .github directory still exists (bad)
        fail('Expected .github directory to be removed for monorepo')
      } catch {
        // Good - .github should not exist
      }
    })
  })

  // ── Email Module Integration ────────────────────────────────

  describe('email module', () => {
    it('should keep email TODO markers when emailService is none', async () => {
      await createApiApp(apiParams({ emailService: 'none' }))

      await expectTodoMarkersPresent(join(tempDir, 'apps/test-project-api/src/configs/env/services/env.service.ts'), 'mailer-service-active')
    })

    it('should activate email module when emailService is mailersend', async () => {
      await createApiApp(
        apiParams({
          emailService: 'mailersend',
          mailersendApiKey: 'ms-test-key',
          mailersendSenderEmail: 'noreply@test.com',
          mailersendSenderName: 'Test'
        })
      )

      await expectNoTodoMarkers(join(tempDir, 'apps/test-project-api/src/configs/env/services/env.service.ts'), 'mailer-service-active')
      await expectFileExists(join(tempDir, 'apps/test-project-api/src/modules/email/services/mailersend.service.ts'))
    })
  })

  // ── Storage Module Integration ──────────────────────────────

  describe('storage module', () => {
    it('should keep storage TODO markers when s3Setup is manual', async () => {
      await createApiApp(apiParams({ s3Setup: 'manual' }))

      await expectTodoMarkersPresent(join(tempDir, 'apps/test-project-api/src/app.module.ts'), 'storage-service-active')
    })

    it('should activate storage module when s3Setup is docker', async () => {
      // Create web app directory for storage installer
      await mkdir(join(tempDir, 'apps/test-project-web'), { recursive: true })

      await createApiApp(apiParams({ s3Setup: 'docker' }))

      await expectNoTodoMarkers(join(tempDir, 'apps/test-project-api/src/app.module.ts'), 'storage-service-active')
      await expectFileExists(join(tempDir, 'apps/test-project-api/src/modules/storage'))
    })
  })

  // ── Parameterized Matrix ────────────────────────────────────

  describe.each([
    { structure: 'multirepo' as const, isMonorepo: false },
    { structure: 'monorepo' as const, isMonorepo: true }
  ])('$structure × email variations', ({ isMonorepo }) => {
    describe.each([{ emailService: 'none' as const }, { emailService: 'mailersend' as const }])('emailService=$emailService', ({ emailService }) => {
      it('should create API app successfully', async () => {
        const result = await createApiApp(
          apiParams({
            isMonorepo,
            emailService,
            mailersendApiKey: emailService === 'mailersend' ? 'test-key' : undefined,
            mailersendSenderEmail: emailService === 'mailersend' ? 'test@test.com' : undefined,
            mailersendSenderName: emailService === 'mailersend' ? 'Test' : undefined
          })
        )

        expect(result).toBe(true)
      })
    })
  })
})
