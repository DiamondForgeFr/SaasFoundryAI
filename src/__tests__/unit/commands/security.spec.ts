import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import inquirer from 'inquirer'
import { Command } from 'commander'

jest.mock('inquirer')

import { registerSecurityCommands, securityDeclareCommand, securityScanChoiceCommand, securityScanClearCommand, securityScanStatusCommand, securityStatusCommand } from '../../../commands/security'
import { DEPENDENCY_SCAN_SCRIPT, DEPENDENCY_WORKFLOW_FILE, renderDependencySecurityWorkflow } from '../../../installers/dependency-security'
import { harnessScanDeclaration } from '../../../security/scan-declaration'

const OTHER = { checks: ['Scan dependencies'], report: { artifact: 'scan-*', format: 'osv' } }

describe('sf security (#1386)', () => {
  let root: string
  let originalCwd: string
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance
  let stdoutSpy: jest.SpyInstance
  let stdout: string

  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  const manifest = (extra: object = {}) =>
    put('.saasfoundry.json', `${JSON.stringify({ version: '1.4.0', projectName: 'acme', structure: 'cli', generatedAt: '2026-12-07T00:00:00Z', ...extra }, null, 2)}\n`)
  const installScan = async () => {
    await put(DEPENDENCY_SCAN_SCRIPT, '// the scan\n')
    await put(DEPENDENCY_WORKFLOW_FILE, await renderDependencySecurityWorkflow({ mainBranch: 'master' }))
  }
  const readManifest = async () => JSON.parse(await readFile(join(root, '.saasfoundry.json'), 'utf8'))
  const readMolten = async () => JSON.parse(await readFile(join(root, '.molten', 'project.json'), 'utf8'))
  const output = () => logSpy.mock.calls.flat().join('\n')

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'sf-security-command-')))
    originalCwd = process.cwd()
    process.chdir(root)
    process.exitCode = undefined
    stdout = ''
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      stdout += chunk
      return true
    }) as never)
    ;(inquirer.prompt as unknown as jest.Mock).mockReset()
  })
  afterEach(async () => {
    process.exitCode = undefined
    logSpy.mockRestore()
    errorSpy.mockRestore()
    stdoutSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(root, { recursive: true, force: true })
  })

  describe('declare', () => {
    it('records the scan in the manifest and says what it declared', async () => {
      await installScan()
      await manifest()
      await securityDeclareCommand({})
      expect((await readManifest()).security).toEqual({ scan: harnessScanDeclaration() })
      expect(output()).toContain('checks: Dependency security / Dependency security')
      expect(output()).toContain('Recorded security.scan in .saasfoundry.json.')
      expect(process.exitCode).toBeUndefined()
    })

    it('adds ci.security to a .molten/project.json that has none, and creates none otherwise', async () => {
      await installScan()
      await manifest()
      await put('.molten/project.json', '{ "name": "demo" }\n')
      await securityDeclareCommand({})
      expect((await readMolten()).ci.security).toEqual(harnessScanDeclaration())
      expect(output()).toContain('Declared the dependency scan in .molten/project.json')
    })

    it('says there is nothing to declare when the harness scan is not installed', async () => {
      await manifest()
      await securityDeclareCommand({})
      expect((await readManifest()).security).toBeUndefined()
      expect(output()).toContain('No dependency scan to declare')
    })

    it('writes nothing on a dry run, and says what it would write', async () => {
      await installScan()
      await manifest()
      await put('.molten/project.json', '{ "name": "demo" }\n')
      const before = [await readFile(join(root, '.saasfoundry.json'), 'utf8'), await readFile(join(root, '.molten', 'project.json'), 'utf8')]
      await securityDeclareCommand({ dryRun: true })
      expect([await readFile(join(root, '.saasfoundry.json'), 'utf8'), await readFile(join(root, '.molten', 'project.json'), 'utf8')]).toEqual(before)
      expect(output()).toContain('Would declare the dependency scan in .molten/project.json')
      expect(output()).toContain('Would record security.scan in .saasfoundry.json.')
    })

    describe('when .molten/project.json declares another scan', () => {
      beforeEach(async () => {
        await installScan()
        await manifest()
        await put('.molten/project.json', `${JSON.stringify({ name: 'demo', ci: { security: OTHER } }, null, 2)}\n`)
      })

      it.each([
        ['replace', async () => expect((await readMolten()).ci.security).toEqual(harnessScanDeclaration())],
        ['adopt', async () => expect((await readManifest()).security).toEqual({ scan: OTHER })],
        ['leave', async () => expect((await readManifest()).security).toEqual({ scan: harnessScanDeclaration() })]
      ])('resolves it with --molten %s, without a question', async (choice, check) => {
        await securityDeclareCommand({ molten: choice })
        await check()
        expect(inquirer.prompt).not.toHaveBeenCalled()
      })

      it('reports both declarations and writes nothing without a choice, with --non-interactive', async () => {
        const before = [await readFile(join(root, '.saasfoundry.json'), 'utf8'), await readFile(join(root, '.molten', 'project.json'), 'utf8')]
        await securityDeclareCommand({ nonInteractive: true })
        expect([await readFile(join(root, '.saasfoundry.json'), 'utf8'), await readFile(join(root, '.molten', 'project.json'), 'utf8')]).toEqual(before)
        expect(output()).toContain('checks: Scan dependencies')
        expect(output()).toContain('sf security declare --molten <replace|adopt|leave>')
        expect(inquirer.prompt).not.toHaveBeenCalled()
      })

      it('asks the developer when it can', async () => {
        ;(inquirer.prompt as unknown as jest.Mock).mockResolvedValue({ choice: 'replace' })
        await securityDeclareCommand({})
        expect(inquirer.prompt).toHaveBeenCalledTimes(1)
        expect((await readMolten()).ci.security).toEqual(harnessScanDeclaration())
      })

      it('refuses an unknown choice and writes nothing', async () => {
        await securityDeclareCommand({ molten: 'overwrite' })
        expect(process.exitCode).toBe(1)
        expect(errorSpy.mock.calls.flat().join('\n')).toContain('--molten must be one of replace, adopt, leave')
        expect((await readManifest()).security).toBeUndefined()
      })
    })

    it('reports a .molten/project.json it cannot read, leaves it, and exits non-zero', async () => {
      await installScan()
      await manifest()
      await put('.molten/project.json', '{ nope')
      await securityDeclareCommand({})
      expect(await readFile(join(root, '.molten', 'project.json'), 'utf8')).toBe('{ nope')
      expect(process.exitCode).toBe(1)
      expect(output()).toContain('it was not touched')
    })

    it('fails clearly outside a project', async () => {
      await securityDeclareCommand({})
      expect(process.exitCode).toBe(1)
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('No .saasfoundry.json found')
    })

    it('prints one JSON document with --json, and never asks', async () => {
      await installScan()
      await manifest()
      await put('.molten/project.json', '{ "name": "demo" }\n')
      await securityDeclareCommand({ json: true })
      const result = JSON.parse(stdout)
      expect(result).toMatchObject({
        securityDeclareVersion: 1,
        dryRun: false,
        declared: harnessScanDeclaration(),
        manifestChanged: true,
        repositories: [{ repository: '.', installed: true, molten: 'added', moltenWritten: true }]
      })
      expect(inquirer.prompt).not.toHaveBeenCalled()
    })

    it('is idempotent: a second run reports the file as the same and writes nothing', async () => {
      await installScan()
      await manifest()
      await put('.molten/project.json', '{ "name": "demo" }\n')
      await securityDeclareCommand({})
      const before = [await readFile(join(root, '.saasfoundry.json'), 'utf8'), await readFile(join(root, '.molten', 'project.json'), 'utf8')]
      stdout = ''
      await securityDeclareCommand({ json: true })
      expect(JSON.parse(stdout)).toMatchObject({ manifestChanged: false, repositories: [{ molten: 'same', moltenWritten: false }] })
      expect([await readFile(join(root, '.saasfoundry.json'), 'utf8'), await readFile(join(root, '.molten', 'project.json'), 'utf8')]).toEqual(before)
    })
  })

  describe('status', () => {
    it('prints the declared scan and where .molten/project.json stands', async () => {
      await installScan()
      await manifest({ security: { scan: harnessScanDeclaration() } })
      await put('.molten/project.json', `${JSON.stringify({ ci: { security: harnessScanDeclaration() } })}\n`)
      await securityStatusCommand({})
      expect(output()).toContain('dependency-scan: Dependency security / Dependency security (report dependency-security-*/report.json, moltenterm; .molten/project.json: same)')
      expect(output()).toContain('checks: Dependency security / Dependency security')
    })

    it('prints the state as JSON with --json', async () => {
      await installScan()
      await manifest()
      await securityStatusCommand({ json: true })
      expect(JSON.parse(stdout)).toEqual({ securityStatusVersion: 1, dependencyScan: { installed: true, molten: [{ repository: '.', file: '.molten/project.json', state: 'no-file' }] } })
    })

    it('says none declared when there is nothing, and fails clearly outside a project', async () => {
      await manifest()
      await securityStatusCommand({})
      expect(output()).toContain('dependency-scan: none declared')
      await rm(join(root, '.saasfoundry.json'))
      await securityStatusCommand({})
      expect(process.exitCode).toBe(1)
    })
  })

  // #1387 — one scan per project: whose dependency scan the project runs is the developer's choice, recorded once and never asked again
  describe('scan', () => {
    const AUDIT = 'name: Audit\non: [push]\njobs:\n  deps:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit --audit-level=high\n'
    const MIXED =
      'name: CI\non: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run build\n  audit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm audit\n'
    const LOCK = JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { '': { name: 'app' } } })
    const harness = (extra: object = {}) => manifest({ mainBranch: 'master', modules: { harness: { version: 6, managed: true } }, fileHashes: {}, ...extra })
    const choiceOf = (scan: 'harness' | 'project') => ({ security: { choice: { scan, decidedAt: '2026-12-08T09:00:00.000Z' } } })
    const exists = (path: string) => existsSync(join(root, path))
    const bytes = (path: string) => readFile(join(root, path), 'utf8')
    const confirm = (...answers: boolean[]) => {
      for (const confirmed of answers) (inquirer.prompt as unknown as jest.Mock).mockResolvedValueOnce({ confirmed })
    }

    describe('keep', () => {
      it("records the choice, installs nothing and declares the project's scan", async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await put('.github/workflows/audit.yml', AUDIT)
        await securityScanChoiceCommand('keep', { nonInteractive: true })
        const saved = await readManifest()
        expect(saved.security.choice).toEqual({ scan: 'project', decidedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) })
        expect(saved.security.scan).toEqual({ checks: ['Audit / deps'] })
        expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
        expect(exists('.github/workflows/audit.yml')).toBe(true)
        expect(output()).toContain('Recorded security.choice: project in .saasfoundry.json.')
        expect(output()).toContain('Audit / deps (.github/workflows/audit.yml, npm audit)')
        expect(output()).toContain("The harness installs no scan of its own: the project's scan is the only one.")
        expect(process.exitCode).toBeUndefined()
      })

      it('is never asked twice: a second run changes no byte of the manifest and keeps the date', async () => {
        await harness()
        await put('.github/workflows/audit.yml', AUDIT)
        await securityScanChoiceCommand('keep', { nonInteractive: true })
        const first = await bytes('.saasfoundry.json')
        logSpy.mockClear()
        await securityScanChoiceCommand('keep', { nonInteractive: true })
        expect(await bytes('.saasfoundry.json')).toBe(first)
        expect(output()).toContain('was already recorded in .saasfoundry.json')
        expect(inquirer.prompt).not.toHaveBeenCalled()
      })

      it('declares the kept scan in a .molten/project.json the repository has, and creates none otherwise', async () => {
        await harness()
        await put('.github/workflows/audit.yml', AUDIT)
        await securityScanChoiceCommand('keep', { nonInteractive: true })
        expect(exists('.molten/project.json')).toBe(false)
        await put('.molten/project.json', '{ "name": "demo" }\n')
        await securityScanChoiceCommand('keep', { nonInteractive: true })
        expect((await readMolten()).ci.security).toEqual({ checks: ['Audit / deps'] })
      })

      it('says so when no scan is found anywhere, and that clear takes the choice back', async () => {
        await harness()
        await securityScanChoiceCommand('keep', { nonInteractive: true })
        expect((await readManifest()).security.choice.scan).toBe('project')
        expect(output()).toContain('No dependency scan was found in the workflows or the declarations')
        expect(output()).toContain('sf security scan clear')
      })

      describe("when the harness's own scan is installed too", () => {
        beforeEach(async () => {
          await harness()
          await put('package-lock.json', LOCK)
          await securityScanChoiceCommand('replace', { nonInteractive: true })
          await put('.github/workflows/audit.yml', AUDIT)
          expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
          logSpy.mockClear()
        })

        it('names its files and removes none without being told to', async () => {
          await securityScanChoiceCommand('keep', { nonInteractive: true })
          expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
          expect(output()).toContain("The harness's own scan is still in the project")
          expect(output()).toContain(`--remove ${DEPENDENCY_WORKFLOW_FILE}`)
          expect(inquirer.prompt).not.toHaveBeenCalled()
        })

        it('removes the files the developer names, drops their baselines, and keeps the policy file', async () => {
          await securityScanChoiceCommand('keep', {
            nonInteractive: true,
            remove: [DEPENDENCY_WORKFLOW_FILE, DEPENDENCY_SCAN_SCRIPT, 'scripts/saasfoundry/dependency-policy.cjs', 'scripts/saasfoundry/dependency-report.schema.json']
          })
          expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
          expect(exists(DEPENDENCY_SCAN_SCRIPT)).toBe(false)
          expect(exists('security/dependencies.json')).toBe(true)
          const saved = await readManifest()
          expect(Object.keys(saved.fileHashes).filter((path: string) => path.includes('dependency'))).toEqual([])
          expect(saved.security.choice.scan).toBe('project')
          expect(output()).toContain(`Removed ${DEPENDENCY_WORKFLOW_FILE}.`)
        })

        it("asks once for the harness's own files, when it can, and removes them on a yes", async () => {
          confirm(true)
          await securityScanChoiceCommand('keep', {})
          expect(inquirer.prompt).toHaveBeenCalledTimes(1)
          expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
          expect(exists('.github/workflows/audit.yml')).toBe(true)
        })

        it('removes nothing on a no', async () => {
          confirm(false)
          await securityScanChoiceCommand('keep', {})
          expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
          expect((await readManifest()).security.choice.scan).toBe('project')
        })

        it('never removes a file the developer edited, and names it', async () => {
          await writeFile(join(root, DEPENDENCY_WORKFLOW_FILE), `${await bytes(DEPENDENCY_WORKFLOW_FILE)}# mine\n`)
          await expect(securityScanChoiceCommand('keep', { nonInteractive: true, remove: [DEPENDENCY_WORKFLOW_FILE] })).resolves.toBeUndefined()
          expect(process.exitCode).toBe(1)
          expect(errorSpy.mock.calls.flat().join('\n')).toContain(`Cannot remove ${DEPENDENCY_WORKFLOW_FILE}`)
          expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
        })

        it('names an edited file, without offering to remove it, when the rest goes', async () => {
          await writeFile(join(root, DEPENDENCY_WORKFLOW_FILE), `${await bytes(DEPENDENCY_WORKFLOW_FILE)}# mine\n`)
          await securityScanChoiceCommand('keep', { nonInteractive: true, remove: [DEPENDENCY_SCAN_SCRIPT] })
          expect(exists(DEPENDENCY_SCAN_SCRIPT)).toBe(false)
          expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
          expect(output()).toContain(`${DEPENDENCY_WORKFLOW_FILE} was edited since the harness wrote it: the CLI never removes an edited file.`)
        })
      })

      it('refuses a path that is not a scan file of the harness, records nothing and removes nothing', async () => {
        await harness()
        await put('src/index.ts', 'export {}\n')
        await securityScanChoiceCommand('keep', { nonInteractive: true, remove: ['src/index.ts'] })
        expect(process.exitCode).toBe(1)
        expect(errorSpy.mock.calls.flat().join('\n')).toContain('Cannot remove src/index.ts')
        expect(exists('src/index.ts')).toBe(true)
        expect((await readManifest()).security).toBeUndefined()
      })
    })

    describe('replace', () => {
      it("installs the harness's scan, records the choice and declares the harness's scan, where no other scan runs", async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await securityScanChoiceCommand('replace', { nonInteractive: true })
        const saved = await readManifest()
        expect(saved.security.choice.scan).toBe('harness')
        expect(saved.security.scan).toEqual(harnessScanDeclaration())
        expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
        expect(Object.keys(saved.fileHashes)).toEqual(expect.arrayContaining([DEPENDENCY_WORKFLOW_FILE, DEPENDENCY_SCAN_SCRIPT]))
        expect(output()).toContain("Installed the harness's dependency scan")
      })

      it('removes the whole-file workflow the developer names, then installs the scan', async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await put('.github/workflows/audit.yml', AUDIT)
        await securityScanChoiceCommand('replace', { nonInteractive: true, remove: ['.github/workflows/audit.yml'] })
        expect(exists('.github/workflows/audit.yml')).toBe(false)
        expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
        expect((await readManifest()).security.choice.scan).toBe('harness')
        expect(output()).toContain('Removed .github/workflows/audit.yml.')
      })

      it('removes nothing unnamed on a scripted run: the scan stays, the harness waits, and the command to run is named', async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await put('.github/workflows/audit.yml', AUDIT)
        await securityScanChoiceCommand('replace', { nonInteractive: true })
        expect(exists('.github/workflows/audit.yml')).toBe(true)
        expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
        expect((await readManifest()).security.choice.scan).toBe('harness')
        expect(output()).toContain('Remove the workflow with sf security scan replace --remove .github/workflows/audit.yml')
        expect(inquirer.prompt).not.toHaveBeenCalled()
      })

      it('asks before removing a workflow, and removes it on a yes', async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await put('.github/workflows/audit.yml', AUDIT)
        confirm(true)
        await securityScanChoiceCommand('replace', {})
        expect(inquirer.prompt).toHaveBeenCalledTimes(1)
        expect(exists('.github/workflows/audit.yml')).toBe(false)
        expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
      })

      it('keeps the workflow on a no, and still records the choice', async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await put('.github/workflows/audit.yml', AUDIT)
        confirm(false)
        await securityScanChoiceCommand('replace', {})
        expect(exists('.github/workflows/audit.yml')).toBe(true)
        expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
        expect((await readManifest()).security.choice.scan).toBe('harness')
      })

      it('names a scan job of a mixed workflow and never edits that workflow, not even when asked to remove it', async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await put('.github/workflows/ci.yml', MIXED)
        await securityScanChoiceCommand('replace', { nonInteractive: true })
        expect(await bytes('.github/workflows/ci.yml')).toBe(MIXED)
        expect(output()).toContain('CI / audit (.github/workflows/ci.yml, npm audit) still runs a dependency scan. It is a job of a workflow that does other things')
        expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
        process.exitCode = undefined
        await securityScanChoiceCommand('replace', { nonInteractive: true, remove: ['.github/workflows/ci.yml'] })
        expect(process.exitCode).toBe(1)
        expect(errorSpy.mock.calls.flat().join('\n')).toContain('A job inside a workflow that does other things is never edited by the CLI')
        expect(await bytes('.github/workflows/ci.yml')).toBe(MIXED)
      })

      it('installs the scan on the run that follows, once the job is gone', async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await put('.github/workflows/ci.yml', MIXED)
        await securityScanChoiceCommand('replace', { nonInteractive: true })
        await put('.github/workflows/ci.yml', MIXED.replace(/  audit:[\s\S]*$/, ''))
        await securityScanChoiceCommand('replace', { nonInteractive: true })
        expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(true)
        expect((await readManifest()).security.scan).toEqual(harnessScanDeclaration())
      })

      it('replaces the declaration of the replaced scan with the harness one', async () => {
        await harness({ security: { scan: { checks: ['Scan dependencies'] } } })
        await put('package-lock.json', LOCK)
        await securityScanChoiceCommand('replace', { nonInteractive: true })
        expect((await readManifest()).security.scan).toEqual(harnessScanDeclaration())
      })

      it('never replaces a file of the harness workflow name that the harness did not write: its version goes beside it', async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await put(DEPENDENCY_WORKFLOW_FILE, 'name: Mine\non: [push]\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n')
        await securityScanChoiceCommand('replace', { nonInteractive: true })
        expect(await bytes(DEPENDENCY_WORKFLOW_FILE)).toContain('name: Mine')
        expect(exists(`${DEPENDENCY_WORKFLOW_FILE}.saasfoundry.new`)).toBe(true)
        expect(output()).toContain(`Kept ${DEPENDENCY_WORKFLOW_FILE}, which the harness did not write`)
      })

      it('holds back the repository that runs a scan, in a multirepo, and installs where it does not', async () => {
        await harness({ structure: 'multirepo' })
        await put('apps/acme-api/package-lock.json', LOCK)
        await put('apps/acme-web/package-lock.json', LOCK)
        await put('apps/acme-api/.github/workflows/audit.yml', AUDIT)
        await securityScanChoiceCommand('replace', { nonInteractive: true })
        expect(exists(`apps/acme-web/${DEPENDENCY_WORKFLOW_FILE}`)).toBe(true)
        expect(exists(`apps/acme-api/${DEPENDENCY_WORKFLOW_FILE}`)).toBe(false)
        expect(output()).toContain('Installed the harness')
        expect(output()).toContain('apps/acme-api/.github/workflows/audit.yml')
      })
    })

    describe('a dry run', () => {
      it('writes and removes nothing, and says what it would record and remove', async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await put('.github/workflows/audit.yml', AUDIT)
        const before = await bytes('.saasfoundry.json')
        await securityScanChoiceCommand('replace', { dryRun: true, remove: ['.github/workflows/audit.yml'] })
        expect(await bytes('.saasfoundry.json')).toBe(before)
        expect(exists('.github/workflows/audit.yml')).toBe(true)
        expect(exists(DEPENDENCY_WORKFLOW_FILE)).toBe(false)
        expect(output()).toContain('sf security scan replace (dry run)')
        expect(output()).toContain('would record security.choice: harness')
        expect(output()).toContain('would remove: .github/workflows/audit.yml')
        expect(inquirer.prompt).not.toHaveBeenCalled()
      })

      it('still refuses a removal it could not make', async () => {
        await harness()
        await securityScanChoiceCommand('replace', { dryRun: true, remove: ['src/index.ts'] })
        expect(process.exitCode).toBe(1)
      })
    })

    describe('--json', () => {
      it('prints one document, never asks, and says what it did', async () => {
        await harness()
        await put('package-lock.json', LOCK)
        await put('.github/workflows/audit.yml', AUDIT)
        await securityScanChoiceCommand('replace', { json: true, remove: ['.github/workflows/audit.yml'] })
        expect(JSON.parse(stdout)).toMatchObject({
          securityScanVersion: 1,
          action: 'replace',
          dryRun: false,
          choice: { scan: 'harness' },
          changed: true,
          manifestWritten: true,
          removed: ['.github/workflows/audit.yml'],
          found: [{ repository: '.', source: 'workflow', path: '.github/workflows/audit.yml', check: 'Audit / deps', scanner: 'npm audit', wholeFile: true }],
          blocking: [],
          declared: harnessScanDeclaration()
        })
        expect(inquirer.prompt).not.toHaveBeenCalled()
      })

      it('prints the dry run as JSON too', async () => {
        await harness()
        await put('.github/workflows/audit.yml', AUDIT)
        await securityScanChoiceCommand('keep', { json: true, dryRun: true })
        expect(JSON.parse(stdout)).toMatchObject({ securityScanVersion: 1, action: 'keep', dryRun: true, choice: 'project', alreadyRecorded: false, wouldRemove: [] })
      })
    })

    describe('--molten', () => {
      it('refuses an unknown answer before changing anything', async () => {
        await harness()
        await securityScanChoiceCommand('keep', { molten: 'overwrite', nonInteractive: true })
        expect(process.exitCode).toBe(1)
        expect(errorSpy.mock.calls.flat().join('\n')).toContain('--molten must be one of replace, adopt, leave')
        expect((await readManifest()).security).toBeUndefined()
      })

      it("answers a difference with .molten/project.json the way declare does: replace puts the project's scan there", async () => {
        await harness()
        await put('.github/workflows/audit.yml', AUDIT)
        await put('.molten/project.json', `${JSON.stringify({ name: 'demo', ci: { security: OTHER } }, null, 2)}\n`)
        await securityScanChoiceCommand('keep', { molten: 'replace', nonInteractive: true })
        expect((await readMolten()).ci.security).toEqual({ checks: ['Audit / deps'] })
        expect(inquirer.prompt).not.toHaveBeenCalled()
      })

      it('reports the difference and writes nothing there without an answer, on a scripted run', async () => {
        await harness()
        await put('.github/workflows/audit.yml', AUDIT)
        await put('.molten/project.json', `${JSON.stringify({ name: 'demo', ci: { security: OTHER } }, null, 2)}\n`)
        await securityScanChoiceCommand('keep', { nonInteractive: true })
        expect((await readMolten()).ci.security).toEqual(OTHER)
        expect(output()).toContain('sf security declare --molten <replace|adopt|leave>')
      })
    })

    describe('status', () => {
      it('says not asked, and lists what was found and whether the harness may install its own', async () => {
        await harness()
        await put('.github/workflows/audit.yml', AUDIT)
        await securityScanStatusCommand({})
        expect(output()).toContain('scan choice: not asked')
        expect(output()).toContain('found: Audit / deps (.github/workflows/audit.yml, npm audit)')
        expect(output()).toContain('harness scan not installed; the harness installs none: the project already has a dependency scan')
      })

      it('says what was chosen and when', async () => {
        await harness()
        await securityScanChoiceCommand('keep', { nonInteractive: true })
        logSpy.mockClear()
        await securityScanStatusCommand({})
        expect(output()).toMatch(/scan choice: project \(recorded \d{4}-/)
        expect(output()).toContain('the developer chose to keep')
      })

      it('prints one JSON document per repository', async () => {
        await harness({ structure: 'multirepo' })
        await put('apps/acme-api/.github/workflows/audit.yml', AUDIT)
        await securityScanStatusCommand({ json: true })
        const status = JSON.parse(stdout)
        expect(status.securityScanStatusVersion).toBe(1)
        expect(status.choice).toBeNull()
        expect(status.repositories).toMatchObject([
          { repository: 'apps/acme-api', harnessScanInstalled: false, harnessMayInstall: false, found: [{ check: 'Audit / deps', path: 'apps/acme-api/.github/workflows/audit.yml' }] },
          { repository: 'apps/acme-web', harnessScanInstalled: false, harnessMayInstall: true, found: [] }
        ])
      })

      it('writes nothing, and fails clearly outside a project', async () => {
        await securityScanStatusCommand({})
        expect(process.exitCode).toBe(1)
        expect(errorSpy.mock.calls.flat().join('\n')).toContain('No .saasfoundry.json found')
      })
    })

    describe('clear', () => {
      it('takes the choice back and nothing else, so the developer is asked again', async () => {
        await harness()
        await put('.github/workflows/audit.yml', AUDIT)
        await securityScanChoiceCommand('keep', { nonInteractive: true })
        await securityScanClearCommand({})
        const saved = await readManifest()
        expect(saved.security.choice).toBeUndefined()
        expect(saved.security.scan).toEqual({ checks: ['Audit / deps'] })
        expect(exists('.github/workflows/audit.yml')).toBe(true)
        expect(output()).toContain('Cleared security.choice (project)')
      })

      it('says there was none, and changes nothing', async () => {
        await harness()
        const before = await bytes('.saasfoundry.json')
        await securityScanClearCommand({})
        expect(await bytes('.saasfoundry.json')).toBe(before)
        expect(output()).toContain('No scan choice was recorded')
      })

      it('prints JSON', async () => {
        await harness(choiceOf('harness'))
        await securityScanClearCommand({ json: true })
        expect(JSON.parse(stdout)).toEqual({ securityScanVersion: 1, action: 'clear', cleared: true, was: { scan: 'harness', decidedAt: '2026-12-08T09:00:00.000Z' } })
      })
    })

    it('fails clearly outside a project', async () => {
      await securityScanChoiceCommand('keep', { nonInteractive: true })
      expect(process.exitCode).toBe(1)
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('No .saasfoundry.json found')
    })
  })

  it('registers declare, status, scan, classify (#1522), ticket (#1523) and unblock (#1525) under sf security', () => {
    const security = new Command('security')
    registerSecurityCommands(security)
    expect(security.commands.map((command) => command.name())).toEqual(['declare', 'status', 'scan', 'classify', 'ticket', 'unblock'])
    expect(security.commands[5].commands.map((command) => command.name())).toEqual(['list', 'verify'])
    const ticket = security.commands[4]
    expect(ticket.options.map((option) => option.long)).toEqual(['--pr', '--check', '--dry-run', '--json'])
    expect(ticket.options.filter((option) => option.mandatory).map((option) => option.long)).toEqual(['--pr', '--check'])
    const declare = security.commands[0]
    expect(declare.options.map((option) => option.long)).toEqual(['--molten', '--non-interactive', '--dry-run', '--json'])
    const scan = security.commands[2]
    expect(scan.commands.map((command) => command.name())).toEqual(['keep', 'replace', 'status', 'clear'])
    expect(scan.commands[0].options.map((option) => option.long)).toEqual(['--remove', '--molten', '--non-interactive', '--dry-run', '--json'])
    expect(scan.commands[1].options.map((option) => option.long)).toEqual(['--remove', '--molten', '--non-interactive', '--dry-run', '--json'])
  })
})
