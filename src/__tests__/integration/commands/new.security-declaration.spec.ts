import { existsSync } from 'fs'
import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import inquirer from 'inquirer'

jest.mock('inquirer')

jest.mock('../../../utils', () => ({
  ...jest.requireActual('../../../utils'),
  checkNodeVersion: jest.fn(),
  computeFileHashes: jest.fn().mockResolvedValue({})
}))

jest.mock('../../../renderers/technical-stack.renderer', () => ({ renderTechnicalStack: jest.fn() }))
jest.mock('../../../installers/harness-provisioning', () => ({
  ...jest.requireActual('../../../installers/harness-provisioning'),
  provisionWorkflowLabels: jest.fn(() => [{ ok: true, message: 'Created 7 workflow labels on acme/acme' }])
}))
jest.mock('../../../installers/skills.installer', () => ({ ...jest.requireActual('../../../installers/skills.installer'), installSkills: jest.fn() }))

jest.mock('../../../runners/database.runner', () => ({ initAndStartDb: jest.fn() }))
jest.mock('../../../runners/s3.runner', () => ({ initAndStartS3: jest.fn() }))
jest.mock('../../../runners/srs.runner', () => ({ bootstrapSrs: jest.fn() }))
jest.mock('../../../runners/server.runner', () => ({ startBackend: jest.fn(), startFrontend: jest.fn(), startMonorepoApps: jest.fn(), waitForServer: jest.fn() }))
jest.mock('../../../runners/terminal.runner', () => ({ openTerminal: jest.fn(), getHuskySetupCommand: jest.fn().mockReturnValue('') }))
jest.mock('ora', () => () => ({ start: () => ({ text: '', succeed: jest.fn(), fail: jest.fn() }) }))
jest.mock('terminal-link', () => ({ __esModule: true, default: (text: string) => text }))

import { newCommand } from '../../../commands/new'
import { installDependencySecurity } from '../../../installers/dependency-security'
import { renderTechnicalStack } from '../../../renderers/technical-stack.renderer'
import { harnessScanDeclaration } from '../../../security/scan-declaration'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock
const mockedRenderTechnicalStack = renderTechnicalStack as jest.MockedFunction<typeof renderTechnicalStack>

const LOCK = JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' } } })
const OTHER = { checks: ['Scan dependencies'], report: { artifact: 'scan-*', format: 'osv' } }

// #1386 — `sf new` declares the scan it deposited where tools read it, on both profiles.
describe('newCommand — the scan declaration (#1386, AC-2)', () => {
  let tempDir: string
  let originalCwd: string
  let logSpy: jest.SpyInstance
  let warnSpy: jest.SpyInstance

  beforeEach(async () => {
    tempDir = join(tmpdir(), `sf-int-new-security-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(tempDir, { recursive: true })
    process.chdir(tempDir)
    jest.clearAllMocks()
    // A scan one test made the builders deposit must not reach the next
    mockedRenderTechnicalStack.mockReset()
    mockedPrompt.mockImplementation(((_questions: unknown, answers: Record<string, unknown>) => Promise.resolve(answers ?? {})) as never)
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  })

  const output = () => logSpy.mock.calls.flat().join('\n')
  const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
  const harnessOpts = { nonInteractive: true, profile: 'harness' as const, projectName: 'acme', mainBranch: 'main' as const }
  const stackOpts = {
    nonInteractive: true,
    profile: 'stack' as const,
    projectName: 'acme',
    projectDescription: 'd',
    mainBranch: 'main' as const,
    setupRepo: 'local' as const,
    dbSetup: 'manual' as const,
    s3Setup: 'manual' as const,
    emailService: 'none' as const,
    analytics: false
  }

  describe('the harness profile', () => {
    it('declares the scan in the manifest when the repository has an npm lockfile to scan', async () => {
      await writeFile('package-lock.json', LOCK)
      await newCommand(harnessOpts)
      expect((await readJson('.saasfoundry.json')).security).toEqual({ scan: harnessScanDeclaration() })
    })

    it('declares nothing when the repository has nothing to scan, so it has no workflow either', async () => {
      await newCommand(harnessOpts)
      expect((await readJson('.saasfoundry.json')).security).toBeUndefined()
    })

    it('declares the scan in an existing .molten/project.json, and creates none where there is none', async () => {
      await writeFile('package-lock.json', LOCK)
      await mkdir('.molten')
      await writeFile('.molten/project.json', '{\n  "name": "demo"\n}\n')
      await newCommand(harnessOpts)
      expect((await readJson('.molten/project.json')).ci.security).toEqual(harnessScanDeclaration())
      expect((await readJson('.molten/project.json')).name).toBe('demo')
      expect(output()).toContain('Declared the dependency scan in .molten/project.json')
    })

    // #1387 — a ci.security that names another scan is a scan the project already has: the harness installs none beside it, so there is
    // nothing of its own to declare and nothing to overwrite
    it('never overwrites a ci.security that names another scan, never asks, and installs no second scan', async () => {
      await writeFile('package-lock.json', LOCK)
      await mkdir('.molten')
      const text = `${JSON.stringify({ name: 'demo', ci: { security: OTHER } }, null, 2)}\n`
      await writeFile('.molten/project.json', text)
      await newCommand(harnessOpts)
      expect(await readFile('.molten/project.json', 'utf8')).toBe(text)
      expect((await readJson('.saasfoundry.json')).security).toBeUndefined()
      expect(existsSync('.github/workflows/dependency-security.yml')).toBe(false)
      expect(output()).toContain('This project already has a dependency scan (Scan dependencies (.molten/project.json, declared in ci.security))')
      expect(output()).toContain('sf security scan keep')
      // the configuration steps run their prompts with the answers they were given: none of them is the question of #1387
      expect(mockedPrompt.mock.calls.filter(([questions]) => questions[0]?.name === 'answer')).toHaveLength(0)
    })
  })

  describe('the scaffolded profiles', () => {
    /** The builders deposit the scan where the structure puts it. */
    const depositScan = (dirs: string[]) =>
      mockedRenderTechnicalStack.mockImplementation((async () => {
        for (const dir of dirs) await installDependencySecurity({ targetPath: dir, mainBranch: 'main' })
      }) as never)

    it('declares the scan of a monorepo in its manifest, at the root where the builder put it', async () => {
      depositScan(['.'])
      await newCommand({ ...stackOpts, structure: 'monorepo' })
      expect((await readJson('.saasfoundry.json')).security).toEqual({ scan: harnessScanDeclaration() })
    })

    it('declares the scan of a multirepo in the root manifest and in the manifest of each repository', async () => {
      depositScan(['apps/acme-api', 'apps/acme-web'])
      await newCommand({ ...stackOpts, structure: 'multirepo' })
      expect((await readJson('.saasfoundry.json')).security).toEqual({ scan: harnessScanDeclaration() })
      for (const repo of ['apps/acme-api', 'apps/acme-web']) expect((await readJson(`${repo}/.saasfoundry.json`)).security).toEqual({ scan: harnessScanDeclaration() })
    })

    it('declares nothing of a stack that carries no scan', async () => {
      await newCommand({ ...stackOpts, structure: 'multirepo' })
      expect((await readJson('.saasfoundry.json')).security).toBeUndefined()
      expect((await readJson('apps/acme-api/.saasfoundry.json')).security).toBeUndefined()
    })
  })
})
