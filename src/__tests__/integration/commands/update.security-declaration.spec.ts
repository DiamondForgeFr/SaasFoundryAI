import { createHash } from 'crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import inquirer from 'inquirer'

import { defaultCiBlock } from '../../../ci/placement'
import { targetManifestVersion } from '../../../migrations/manifest/registry'
import { harnessScanDeclaration, type DependencyScanDeclaration } from '../../../security/scan-declaration'
import { MOLTEN_PROJECT_WITHOUT_SECURITY } from '../../helpers/molten-project-fixture'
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
const OTHER: DependencyScanDeclaration = { checks: ['Scan dependencies'], report: { artifact: 'scan-*', format: 'osv' } }

const digest = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

// #1386 — `sf update` declares the scan the harness installs where tools read it: security.scan in the manifest, and ci.security in a
// .molten/project.json the repository already has.
describe('updateCommand — the scan declaration (#1386)', () => {
  let projectDir: string
  let originalCwd: string
  let logSpy: jest.SpyInstance

  const manifestPath = () => join(projectDir, '.saasfoundry.json')
  const moltenPath = () => join(projectDir, '.molten', 'project.json')
  const readManifest = async () => JSON.parse(await readFile(manifestPath(), 'utf8'))
  const readMolten = async () => JSON.parse(await readFile(moltenPath(), 'utf8'))
  const output = () => logSpy.mock.calls.flat().join('\n')

  /** A harness project, as `sf new --profile harness` leaves it, with or without an npm lockfile for the scan to read. */
  const installProject = async ({ scan = true, manifest = {} }: { scan?: boolean; manifest?: Partial<SaaSFoundryManifest> } = {}) => {
    if (scan) await writeFile(join(projectDir, 'package-lock.json'), LOCK)
    const report = await installHarness({ targetPath: projectDir, projectName: 'acme', version: cliVersion })
    const record: SaaSFoundryManifest = {
      $schema: manifestSchemaUrl,
      manifestVersion: targetManifestVersion(),
      version: cliVersion,
      generatedAt: new Date().toISOString(),
      structure: 'cli',
      projectName: 'acme',
      mainBranch: 'main',
      language: { srs: 'en', tickets: 'en', codeComments: 'en' },
      modules: { harness: { version: harnessInstallerMeta.currentVersion, managed: true } },
      fileHashes: { ...(await computeHarnessFileHashes(projectDir)), ...report?.fileHashes },
      // a project as `sf new` leaves it: at the current manifest version, with the placement of the CI it records (#1415)
      ci: defaultCiBlock(),
      ...manifest
    }
    await writeFile(manifestPath(), JSON.stringify(record, null, 2))
  }
  const putMolten = async (project: unknown) => {
    await mkdir(join(projectDir, '.molten'), { recursive: true })
    await writeFile(moltenPath(), `${JSON.stringify(project, null, 2)}\n`)
  }
  const choosing = (choice: 'replace' | 'adopt' | 'leave') =>
    mockedPrompt.mockImplementation((async (questions: { name: string }[], answers: Record<string, unknown>) => (questions[0]?.name === 'choice' ? { choice } : { ...(answers ?? {}) })) as never)

  beforeEach(async () => {
    projectDir = join(tmpdir(), `sf-update-security-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    originalCwd = process.cwd()
    await mkdir(projectDir, { recursive: true })
    process.chdir(projectDir)
    jest.clearAllMocks()
    mockedPrompt.mockImplementation(((_q: unknown, answers: Record<string, unknown>) => Promise.resolve({ ...(answers ?? {}) })) as never)
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    // Machine mode routes the progress lines to stderr: keep stdout to the JSON document.
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    process.chdir(originalCwd)
    await rm(projectDir, { recursive: true, force: true }).catch(() => {})
  })

  it('records the scan in the manifest, and creates no .molten/project.json', async () => {
    await installProject()
    expect((await readManifest()).security).toBeUndefined()

    await updateCommand({ nonInteractive: true })

    expect((await readManifest()).security).toEqual({ scan: harnessScanDeclaration() })
    expect((await readdir(projectDir)).includes('.molten')).toBe(false)
  })

  it('declares nothing in a project that has nothing to scan', async () => {
    await installProject({ scan: false })

    await updateCommand({ nonInteractive: true })

    expect((await readManifest()).security).toBeUndefined()
  })

  it('adds ci.security to the .molten/project.json the repository has, and changes no other line of it (AC-3)', async () => {
    await installProject()
    await mkdir(join(projectDir, '.molten'))
    await writeFile(moltenPath(), MOLTEN_PROJECT_WITHOUT_SECURITY)
    const before = (await readFile(moltenPath(), 'utf8')).split('\n')

    await updateCommand({ nonInteractive: true })

    const afterText = await readFile(moltenPath(), 'utf8')
    expect(JSON.parse(afterText).ci.security).toEqual(harnessScanDeclaration())
    const after = afterText.split('\n')
    // Every line it had is still there, in order: as it was, or with the comma the new key needs
    let cursor = 0
    for (const line of before) {
      while (cursor < after.length && after[cursor] !== line && after[cursor] !== `${line},`) cursor++
      expect(cursor).toBeLessThan(after.length)
      cursor++
    }
    expect(JSON.parse(afterText).ci.jobs).toEqual(JSON.parse(before.join('\n')).ci.jobs)
    expect(output()).toContain('Declared the dependency scan in .molten/project.json')
  })

  it('does nothing the second time: both files stay byte for byte', async () => {
    await installProject()
    await putMolten({ name: 'demo' })
    await updateCommand({ nonInteractive: true })
    const [manifestBefore, moltenBefore] = [await digest(manifestPath()), await digest(moltenPath())]

    await updateCommand({ nonInteractive: true })

    expect([await digest(manifestPath()), await digest(moltenPath())]).toEqual([manifestBefore, moltenBefore])
  })

  describe('a ci.security that differs (AC-3)', () => {
    beforeEach(async () => {
      await installProject()
      await putMolten({ name: 'demo', ci: { security: OTHER } })
    })

    it('is never overwritten by a non-interactive update: both files stay byte for byte, and the notice shows both declarations and the command', async () => {
      const [manifestBefore, moltenBefore] = [await digest(manifestPath()), await digest(moltenPath())]

      await updateCommand({ nonInteractive: true })

      expect([await digest(manifestPath()), await digest(moltenPath())]).toEqual([manifestBefore, moltenBefore])
      const text = output()
      expect(text).toContain('differs from the project')
      expect(text).toContain('checks: Scan dependencies')
      expect(text).toContain('checks: Dependency security / Dependency security')
      expect(text).toContain('sf security declare --molten <replace|adopt|leave>')
    })

    it('asks an interactive update, and replaces only when the developer says replace', async () => {
      choosing('replace')
      await updateCommand({})
      expect((await readMolten()).ci.security).toEqual(harnessScanDeclaration())
      expect((await readMolten()).name).toBe('demo')
      expect((await readManifest()).security).toEqual({ scan: harnessScanDeclaration() })
    })

    it('adopts MoltenTerm`s declaration into the manifest when the developer says adopt, and leaves the file', async () => {
      const moltenBefore = await digest(moltenPath())
      choosing('adopt')
      await updateCommand({})
      expect((await readManifest()).security).toEqual({ scan: OTHER })
      expect(await digest(moltenPath())).toBe(moltenBefore)
    })

    it('leaves both when the developer says leave, and asks again at the next interactive update', async () => {
      const moltenBefore = await digest(moltenPath())
      choosing('leave')
      await updateCommand({})
      expect((await readManifest()).security).toEqual({ scan: harnessScanDeclaration() })
      expect(await digest(moltenPath())).toBe(moltenBefore)
      expect(mockedPrompt.mock.calls.filter(([questions]) => questions[0]?.name === 'choice')).toHaveLength(1)

      await updateCommand({})
      expect(mockedPrompt.mock.calls.filter(([questions]) => questions[0]?.name === 'choice')).toHaveLength(2)
      expect(await digest(moltenPath())).toBe(moltenBefore)
    })

    it('does not ask on a dry run, and lists no write for the file', async () => {
      let stdout = ''
      jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
        stdout += chunk
        return true
      }) as never)
      const moltenBefore = await digest(moltenPath())
      await updateCommand({ dryRun: true, json: true })
      expect(mockedPrompt.mock.calls.filter(([questions]) => questions[0]?.name === 'choice')).toHaveLength(0)
      const writes = (JSON.parse(stdout) as UpdateDryRunReport).manifestWrites ?? []
      expect(writes.find((write) => write.path === '.molten/project.json')).toBeUndefined()
      expect(writes.flatMap((write) => write.changes)).not.toContain('security')
      expect(await digest(moltenPath())).toBe(moltenBefore)
    })
  })

  it('never overwrites a security.scan the manifest holds, and writes it where MoltenTerm reads it', async () => {
    await installProject({ manifest: { security: { scan: OTHER } } })
    await putMolten({ name: 'demo' })

    await updateCommand({ nonInteractive: true })

    expect((await readManifest()).security).toEqual({ scan: OTHER })
    expect((await readMolten()).ci.security).toEqual(OTHER)
  })

  it('does not write a declaration MoltenTerm would reject, and says why', async () => {
    await installProject({ manifest: { security: { scan: { checks: [] } } } })
    await putMolten({ name: 'demo' })
    const before = await digest(moltenPath())

    await updateCommand({ nonInteractive: true })

    expect(await digest(moltenPath())).toBe(before)
    expect(output()).toContain('checks must name at least one check')
  })

  it('leaves a .molten/project.json it cannot read, and says so', async () => {
    await installProject()
    await mkdir(join(projectDir, '.molten'))
    await writeFile(moltenPath(), '{ nope')

    await updateCommand({ nonInteractive: true })

    expect(await readFile(moltenPath(), 'utf8')).toBe('{ nope')
    expect(output()).toContain('it was not touched')
    expect((await readManifest()).security).toEqual({ scan: harnessScanDeclaration() })
  })

  it('lists both writes on a dry run and writes nothing, then the real run writes exactly those', async () => {
    await installProject()
    await putMolten({ name: 'demo' })
    const [manifestBefore, moltenBefore] = [await digest(manifestPath()), await digest(moltenPath())]

    let stdout = ''
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      stdout += chunk
      return true
    }) as never)
    await updateCommand({ nonInteractive: true, dryRun: true, json: true })
    stdoutSpy.mockRestore()
    const report = JSON.parse(stdout) as UpdateDryRunReport

    expect(report.manifestWrites).toEqual(
      expect.arrayContaining([
        { path: '.saasfoundry.json', changes: ['security'] },
        { path: '.molten/project.json', changes: ['ci.security'] }
      ])
    )
    expect([await digest(manifestPath()), await digest(moltenPath())]).toEqual([manifestBefore, moltenBefore])

    await updateCommand({ nonInteractive: true })
    expect(await digest(manifestPath())).not.toBe(manifestBefore)
    expect(await digest(moltenPath())).not.toBe(moltenBefore)
  })
})
