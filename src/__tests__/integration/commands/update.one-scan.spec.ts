import { existsSync } from 'fs'
import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'

import inquirer from 'inquirer'

import { defaultCiBlock } from '../../../ci/placement'
import { DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_WORKFLOW_FILE } from '../../../installers/dependency-security'
import { targetManifestVersion } from '../../../migrations/manifest/registry'
import { harnessScanDeclaration } from '../../../security/scan-declaration'
import { SaaSFoundryManifest, manifestSchemaUrl } from '../../../types'
import type { UpdateDryRunReport } from '../../../commands/update.options'

jest.mock('inquirer')

jest.mock('../../../utils', () => ({
  ...jest.requireActual('../../../utils'),
  checkNodeVersion: jest.fn()
}))

jest.mock('../../../prompts/update.prompts', () => ({
  ...jest.requireActual('../../../prompts/update.prompts'),
  getModuleSelections: jest.fn().mockResolvedValue([]),
  getEmailModuleCredentials: jest.fn(),
  getStorageModuleConfig: jest.fn(),
  getSkillCredentials: jest.fn()
}))

jest.mock('ora', () => () => {
  const spinner: Record<string, unknown> = { text: '', succeed: jest.fn(), fail: jest.fn(), stop: jest.fn() }
  spinner.start = jest.fn(() => spinner)
  return spinner
})

import { updateCommand } from '../../../commands/update'
import { computeHarnessFileHashes, harnessInstallerMeta, installHarness } from '../../../installers/harness.installer'
import { version as cliVersion } from '../../../../package.json'

const mockedPrompt = inquirer.prompt as unknown as jest.Mock

const LOCK = JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' } } })
const AUDIT = 'name: Audit\non: [push]\njobs:\n  deps:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high\n'
const MIXED = 'name: CI\non: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run build\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit\n'
const AUDIT_FILE = '.github/workflows/audit.yml'

// #1387 — one scan per project: `sf update` finds the scan a project already runs before the harness installs its own, asks the developer once,
// and never installs a second scan, asks, or removes anything on a scripted run.
describe('updateCommand — one dependency scan per project (#1387)', () => {
  let projectDir: string
  let originalCwd: string
  let logSpy: jest.SpyInstance

  const path = (relative: string) => join(projectDir, relative)
  const exists = (relative: string) => existsSync(path(relative))
  const read = (relative: string) => readFile(path(relative), 'utf8')
  const readManifest = async () => JSON.parse(await read('.saasfoundry.json'))
  const output = () => logSpy.mock.calls.flat().join('\n')
  const put = async (relative: string, content: string) => {
    await mkdir(dirname(path(relative)), { recursive: true })
    await writeFile(path(relative), content)
  }
  const asked = (name: string) => mockedPrompt.mock.calls.filter(([questions]) => questions[0]?.name === name).length

  /**
   * A harness project, as `sf new --profile harness` leaves it: with an npm lockfile, the workflows it already had, and the harness at the given version.
   * `installHarness` writes no scan beside one it finds, so a project that runs its own has none of the harness's.
   */
  const installProject = async ({
    workflows = {},
    version = harnessInstallerMeta.currentVersion,
    manifest = {}
  }: { workflows?: Record<string, string>; version?: number; manifest?: Partial<SaaSFoundryManifest> } = {}) => {
    await put('package-lock.json', LOCK)
    for (const [file, content] of Object.entries(workflows)) await put(file, content)
    const report = await installHarness({ targetPath: projectDir, projectName: 'acme', version: cliVersion, security: manifest.security })
    const record: SaaSFoundryManifest = {
      $schema: manifestSchemaUrl,
      manifestVersion: targetManifestVersion(),
      version: cliVersion,
      generatedAt: new Date().toISOString(),
      structure: 'cli',
      projectName: 'acme',
      mainBranch: 'main',
      language: { srs: 'en', tickets: 'en', codeComments: 'en' },
      modules: { harness: { version, managed: true } },
      fileHashes: { ...(await computeHarnessFileHashes(projectDir)), ...report?.fileHashes },
      // a project as `sf new` leaves it: at the current manifest version, with the placement of the CI it records (#1415)
      ci: defaultCiBlock(),
      ...manifest
    }
    await writeFile(path('.saasfoundry.json'), JSON.stringify(record, null, 2))
  }

  /** What the developer answers: the question of #1387 (`answer`), and each confirmation to remove a file (`confirmed`). */
  const answering = (answer: 'keep' | 'replace' | 'later', confirmed = false) =>
    mockedPrompt.mockImplementation((async (questions: { name: string }[], answers: Record<string, unknown>) => {
      if (questions[0]?.name === 'answer') return { answer }
      if (questions[0]?.name === 'confirmed') return { confirmed }
      return { ...(answers ?? {}) }
    }) as never)

  beforeEach(async () => {
    projectDir = join(tmpdir(), `sf-update-one-scan-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(projectDir, { recursive: true })
    process.chdir(projectDir)
    jest.clearAllMocks()
    mockedPrompt.mockImplementation(((_q: unknown, answers: Record<string, unknown>) => Promise.resolve({ ...(answers ?? {}) })) as never)
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    process.chdir(originalCwd)
    await rm(projectDir, { recursive: true, force: true }).catch(() => {})
  })

  describe('a scripted run', () => {
    it('installs no second scan beside the one the project runs, names it, and asks and removes nothing', async () => {
      await installProject({ workflows: { [AUDIT_FILE]: AUDIT } })
      const manifestBefore = await read('.saasfoundry.json')

      await updateCommand({ nonInteractive: true })

      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
      expect(exists(DEPENDENCY_SCAN_SCRIPT)).toBe(false)
      expect(await read(AUDIT_FILE)).toBe(AUDIT)
      expect(mockedPrompt).not.toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ name: 'answer' })]), expect.anything())
      expect(asked('answer')).toBe(0)
      expect(asked('confirmed')).toBe(0)
      expect(output()).toContain('This project already has a dependency scan (Audit / deps (.github/workflows/audit.yml, npm audit))')
      expect(output()).toContain('sf security scan keep')
      expect(output()).toContain('sf security scan replace')
      // nothing was recorded for the developer: no choice, and the project's scan is not declared on its behalf
      expect((await readManifest()).security).toBeUndefined()
      expect(await read('.saasfoundry.json')).toBe(manifestBefore)
    })

    it('says the same on every run, and still records nothing', async () => {
      await installProject({ workflows: { [AUDIT_FILE]: AUDIT } })
      await updateCommand({ nonInteractive: true })
      logSpy.mockClear()
      await updateCommand({ nonInteractive: true })
      expect(output()).toContain('This project already has a dependency scan')
      expect((await readManifest()).security).toBeUndefined()
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
    })

    it('takes a harness at version 5 to version 6 without the scan, since the project has one: the migration is told', async () => {
      await installProject({ workflows: { [AUDIT_FILE]: AUDIT }, version: 5 })

      await updateCommand({ nonInteractive: true })

      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
      expect(exists(DEPENDENCY_SCAN_SCRIPT)).toBe(false)
      expect(output()).toContain('Dependency security scan not installed: the project already has a dependency scan (Audit / deps')
      expect((await readManifest()).modules.harness.version).toBe(harnessInstallerMeta.currentVersion)
    })

    it('still installs the scan in a project that runs none: a lockfile is all it needs', async () => {
      await installProject({ version: 5 })
      await updateCommand({ nonInteractive: true })
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
      expect((await readManifest()).security).toEqual({ scan: harnessScanDeclaration() })
      expect(output()).not.toContain('This project already has a dependency scan')
    })

    it('honours the choice already recorded: keep means no scan of the harness, whatever the files say', async () => {
      await installProject({ manifest: { security: { choice: { scan: 'project', decidedAt: '2026-12-08T09:00:00.000Z' } } } })
      await updateCommand({ nonInteractive: true })
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
      expect((await readManifest()).security.choice).toEqual({ scan: 'project', decidedAt: '2026-12-08T09:00:00.000Z' })
    })

    it('installs the scan once the developer chose the harness one and no workflow runs another (the choice was recorded before)', async () => {
      await installProject({ version: 5, manifest: { security: { choice: { scan: 'harness', decidedAt: '2026-12-08T09:00:00.000Z' } } } })
      await updateCommand({ nonInteractive: true })
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
    })
  })

  describe('an interactive run, asked once', () => {
    it('keeps the project scan on keep: records it, installs nothing, declares the scan, and never asks again', async () => {
      await installProject({ workflows: { [AUDIT_FILE]: AUDIT } })
      answering('keep')

      await updateCommand({})

      expect(asked('answer')).toBe(1)
      const saved = await readManifest()
      expect(saved.security.choice).toEqual({ scan: 'project', decidedAt: expect.any(String) })
      expect(saved.security.scan).toEqual({ checks: ['Audit / deps'] })
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
      expect(await read(AUDIT_FILE)).toBe(AUDIT)

      const decidedAt = saved.security.choice.decidedAt
      await updateCommand({})
      expect(asked('answer')).toBe(1)
      expect((await readManifest()).security.choice.decidedAt).toBe(decidedAt)
    })

    it('replaces the scan on replace and a confirmed removal: the workflow goes, the harness scan is installed and declared, once', async () => {
      await installProject({ workflows: { [AUDIT_FILE]: AUDIT } })
      answering('replace', true)

      await updateCommand({})

      expect(asked('answer')).toBe(1)
      expect(asked('confirmed')).toBe(1)
      expect(exists(AUDIT_FILE)).toBe(false)
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
      const saved = await readManifest()
      expect(saved.security).toEqual({ scan: harnessScanDeclaration(), choice: { scan: 'harness', decidedAt: expect.any(String) } })
      expect(Object.keys(saved.fileHashes)).toEqual(expect.arrayContaining([DEPENDENCY_WORKFLOW_FILE, DEPENDENCY_SCAN_SCRIPT]))

      await updateCommand({})
      expect(asked('answer')).toBe(1)
      expect(asked('confirmed')).toBe(1)
    })

    it('removes nothing the developer did not confirm: the workflow stays, the scan waits, the choice is recorded', async () => {
      await installProject({ workflows: { [AUDIT_FILE]: AUDIT } })
      answering('replace', false)

      await updateCommand({})

      expect(await read(AUDIT_FILE)).toBe(AUDIT)
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
      expect((await readManifest()).security.choice.scan).toBe('harness')
      expect(output()).toContain('still runs a dependency scan')
      expect(output()).toContain('sf security scan replace --remove .github/workflows/audit.yml')
    })

    it('never edits a workflow that does other things: the job is named, the file is byte for byte what it was, and nothing is offered for removal', async () => {
      await installProject({ workflows: { '.github/workflows/ci.yml': MIXED } })
      answering('replace', true)

      await updateCommand({})

      expect(await read('.github/workflows/ci.yml')).toBe(MIXED)
      expect(asked('confirmed')).toBe(0)
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
      expect(output()).toContain('CI / audit (.github/workflows/ci.yml, npm audit) still runs a dependency scan. It is a job of a workflow that does other things')
    })

    it('records nothing on later, and asks again at the next interactive update, with no second scan installed meanwhile', async () => {
      await installProject({ workflows: { [AUDIT_FILE]: AUDIT } })
      answering('later')

      await updateCommand({})
      await updateCommand({})

      expect(asked('answer')).toBe(2)
      expect((await readManifest()).security).toBeUndefined()
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
    })

    it('asks nothing of a project that runs no other scan, and nothing of one with no lockfile to scan', async () => {
      await installProject()
      await updateCommand({})
      expect(asked('answer')).toBe(0)
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)

      await rm(path('package-lock.json'))
      await rm(path(DEPENDENCY_WORKFLOW_FILE))
      await rm(path(DEPENDENCY_SCAN_SCRIPT))
      await put(AUDIT_FILE, AUDIT)
      await updateCommand({})
      expect(asked('answer')).toBe(0)
    })

    it('offers to remove the harness scan, and only that, when the project keeps its own and both are installed', async () => {
      await installProject()
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
      await put(AUDIT_FILE, AUDIT)
      answering('keep', true)

      await updateCommand({})

      expect(asked('answer')).toBe(1)
      expect(asked('confirmed')).toBe(1)
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
      expect(exists(DEPENDENCY_SCAN_SCRIPT)).toBe(false)
      expect(await read(AUDIT_FILE)).toBe(AUDIT)
      expect((await readManifest()).security.choice.scan).toBe('project')
    })

    it("keeps the harness's own scan on a no, names it, and asks no more", async () => {
      await installProject()
      await put(AUDIT_FILE, AUDIT)
      answering('keep', false)
      await updateCommand({})
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
      expect(output()).toContain("The harness's own scan is still in the project")
      expect(asked('answer')).toBe(1)
    })
  })

  describe('a dry run', () => {
    it('writes and asks nothing, and reports what it found and whether the real run would ask', async () => {
      await installProject({ workflows: { [AUDIT_FILE]: AUDIT } })
      const before = await read('.saasfoundry.json')
      let stdout = ''
      jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
        stdout += chunk
        return true
      }) as never)

      await updateCommand({ dryRun: true, json: true })

      expect(asked('answer')).toBe(0)
      expect(await read('.saasfoundry.json')).toBe(before)
      expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
      expect((JSON.parse(stdout) as UpdateDryRunReport).dependencyScan).toEqual({
        found: [{ repository: '.', source: 'workflow', path: AUDIT_FILE, check: 'Audit / deps', scanner: 'npm audit' }],
        wouldAsk: true,
        harnessMayInstall: false
      })
    })

    it('reports the choice once it is recorded, and that nothing would be asked', async () => {
      await installProject({ workflows: { [AUDIT_FILE]: AUDIT }, manifest: { security: { choice: { scan: 'project', decidedAt: '2026-12-08T09:00:00.000Z' } } } })
      let stdout = ''
      jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
        stdout += chunk
        return true
      }) as never)

      await updateCommand({ dryRun: true, json: true })

      const report = (JSON.parse(stdout) as UpdateDryRunReport).dependencyScan
      expect(report).toMatchObject({ choice: 'project', wouldAsk: false, harnessMayInstall: false })
    })

    it('reports nothing about a project that runs no other scan', async () => {
      await installProject()
      let stdout = ''
      jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
        stdout += chunk
        return true
      }) as never)
      await updateCommand({ dryRun: true, json: true })
      expect((JSON.parse(stdout) as UpdateDryRunReport).dependencyScan).toBeUndefined()
    })
  })

  describe('a multirepo project', () => {
    it('keeps the scan of the repository that runs one and installs the harness scan in the other, with one choice for the project', async () => {
      await installProject({ manifest: { structure: 'multirepo' } })
      await rm(path(DEPENDENCY_WORKFLOW_FILE), { force: true })
      await rm(path(DEPENDENCY_SCAN_SCRIPT), { force: true })
      await put('apps/acme-api/package-lock.json', LOCK)
      await put('apps/acme-web/package-lock.json', LOCK)
      await put(`apps/acme-api/${AUDIT_FILE}`, AUDIT)
      answering('replace', false)

      await updateCommand({})

      expect(asked('answer')).toBe(1)
      expect((await readManifest()).security.choice.scan).toBe('harness')
      expect(existsSync(path(`apps/acme-api/${DEPENDENCY_WORKFLOW_FILE}`))).toBe(false)
      expect(await read(`apps/acme-api/${AUDIT_FILE}`)).toBe(AUDIT)
      expect(existsSync(path(`apps/acme-web/${DEPENDENCY_WORKFLOW_FILE}`))).toBe(true)
    })
  })
})
