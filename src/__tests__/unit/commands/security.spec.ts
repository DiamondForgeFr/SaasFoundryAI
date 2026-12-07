import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import inquirer from 'inquirer'
import { Command } from 'commander'

jest.mock('inquirer')

import { registerSecurityCommands, securityDeclareCommand, securityStatusCommand } from '../../../commands/security'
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

  it('registers declare and status under sf security', () => {
    const security = new Command('security')
    registerSecurityCommands(security)
    expect(security.commands.map((command) => command.name())).toEqual(['declare', 'status'])
    const declare = security.commands[0]
    expect(declare.options.map((option) => option.long)).toEqual(['--molten', '--non-interactive', '--dry-run', '--json'])
  })
})
