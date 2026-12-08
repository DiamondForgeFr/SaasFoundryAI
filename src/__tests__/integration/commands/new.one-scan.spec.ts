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
import { harnessScanDeclaration } from '../../../security/scan-declaration'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock

const LOCK = JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' } } })
const AUDIT = 'name: Audit\non: [push]\njobs:\n  deps:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high\n'
const AUDIT_FILE = '.github/workflows/audit.yml'
const HARNESS_WORKFLOW = '.github/workflows/dependency-security.yml'

// #1387 — `sf new --profile harness` on a repository that already runs a dependency scan: the harness installs none beside it, asks once when the
// developer is there to answer, and records the answer.
describe('newCommand — one dependency scan per project (#1387)', () => {
  let tempDir: string
  let originalCwd: string
  let logSpy: jest.SpyInstance
  let warnSpy: jest.SpyInstance

  beforeEach(async () => {
    tempDir = join(tmpdir(), `sf-int-new-one-scan-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(join(tempDir, '.github/workflows'), { recursive: true })
    process.chdir(tempDir)
    jest.clearAllMocks()
    mockedPrompt.mockImplementation(((_questions: unknown, answers: Record<string, unknown>) => Promise.resolve(answers ?? {})) as never)
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    await writeFile('package-lock.json', LOCK)
    await writeFile(AUDIT_FILE, AUDIT)
  })

  afterEach(async () => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  })

  const output = () => logSpy.mock.calls.flat().join('\n')
  const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
  const asked = (name: string) => mockedPrompt.mock.calls.filter(([questions]) => questions[0]?.name === name).length
  // Every question of the configuration session is answered on the command line, so that the only one an interactive run still asks is the scan's
  const harnessOpts = {
    profile: 'harness' as const,
    projectName: 'acme',
    mainBranch: 'main' as const,
    agents: 'claude-code',
    language: 'en',
    advancedSkills: '',
    srsEnable: false,
    srsIngestEnable: false,
    pwa: true,
    workflow: false
  }
  /** What the developer answers to the question of #1387 (`answer`) and to each removal it then offers (`confirmed`). */
  const answering = (answer: 'keep' | 'replace' | 'later', confirmed = false) =>
    mockedPrompt.mockImplementation((async (questions: { name: string }[], answers: Record<string, unknown>) => {
      if (questions[0]?.name === 'answer') return { answer }
      if (questions[0]?.name === 'confirmed') return { confirmed }
      return answers ?? {}
    }) as never)

  it('installs no second scan on a scripted run, asks nothing, records nothing, and names the scan it found', async () => {
    await newCommand({ ...harnessOpts, nonInteractive: true })

    expect(existsSync(HARNESS_WORKFLOW)).toBe(false)
    expect(await readFile(AUDIT_FILE, 'utf8')).toBe(AUDIT)
    expect(asked('answer')).toBe(0)
    expect((await readJson('.saasfoundry.json')).security).toBeUndefined()
    expect(output()).toContain('This project already has a dependency scan (Audit / deps (.github/workflows/audit.yml, npm audit))')
    expect(output()).toContain('sf security scan keep')
    expect(output()).toContain('sf security scan replace')
  })

  it('asks once on an interactive run, and records keep with the scan of the project declared', async () => {
    answering('keep')

    await newCommand(harnessOpts)

    expect(asked('answer')).toBe(1)
    expect(existsSync(HARNESS_WORKFLOW)).toBe(false)
    expect(await readFile(AUDIT_FILE, 'utf8')).toBe(AUDIT)
    const manifest = await readJson('.saasfoundry.json')
    expect(manifest.security.choice).toEqual({ scan: 'project', decidedAt: expect.any(String) })
    expect(manifest.security.scan).toEqual({ checks: ['Audit / deps'] })
  })

  it('records replace, removes the workflow the developer confirmed, and installs the harness scan in its place', async () => {
    answering('replace', true)

    await newCommand(harnessOpts)

    expect(asked('answer')).toBe(1)
    expect(asked('confirmed')).toBe(1)
    expect(existsSync(AUDIT_FILE)).toBe(false)
    expect(existsSync(HARNESS_WORKFLOW)).toBe(true)
    const manifest = await readJson('.saasfoundry.json')
    expect(manifest.security).toEqual({ scan: harnessScanDeclaration(), choice: { scan: 'harness', decidedAt: expect.any(String) } })
  })

  it('removes nothing the developer did not confirm: the workflow stays, the harness scan waits, and the command that removes it is named', async () => {
    answering('replace', false)

    await newCommand(harnessOpts)

    expect(asked('answer')).toBe(1)
    expect(asked('confirmed')).toBe(1)
    expect((await readJson('.saasfoundry.json')).security.choice.scan).toBe('harness')
    expect(await readFile(AUDIT_FILE, 'utf8')).toBe(AUDIT)
    expect(existsSync(HARNESS_WORKFLOW)).toBe(false)
    expect(output()).toContain('sf security scan replace --remove .github/workflows/audit.yml')
  })

  it('records nothing on later, installs no scan, and leaves the question for the next `sf update`', async () => {
    answering('later')

    await newCommand(harnessOpts)

    expect(asked('answer')).toBe(1)
    expect(existsSync(HARNESS_WORKFLOW)).toBe(false)
    expect((await readJson('.saasfoundry.json')).security).toBeUndefined()
  })

  it('asks nothing in a repository that runs no other scan, and installs the harness scan as before', async () => {
    await rm(AUDIT_FILE)

    await newCommand(harnessOpts)

    expect(asked('answer')).toBe(0)
    expect(existsSync(HARNESS_WORKFLOW)).toBe(true)
    expect((await readJson('.saasfoundry.json')).security).toEqual({ scan: harnessScanDeclaration() })
  })
})
