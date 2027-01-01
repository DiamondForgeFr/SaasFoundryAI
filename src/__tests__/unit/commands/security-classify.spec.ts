import { readFileSync, readdirSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Command } from 'commander'

import { registerSecurityCommands, securityClassifyCommand } from '../../../commands/security'
import { ForgeFailure } from '../../../security/blocker/forge'
import { harnessScanDeclaration } from '../../../security/scan-declaration'
import { blockedReport, finding, REPOSITORY, scenario } from '../../helpers/blocker-forge'

// #1522 — `sf security classify`: the command around the classification. It prints the versioned answer (JSON) or the same answer for a person, exits 0 for every
// verdict, and exits 1 only when it cannot be used.

describe('sf security classify, the command (#1522)', () => {
  let root: string
  let originalCwd: string
  let logSpy: jest.SpyInstance
  let errorSpy: jest.SpyInstance
  let stdoutSpy: jest.SpyInstance
  let stdout: string

  const manifest = (extra: object = {}) =>
    writeFile(join(root, '.saasfoundry.json'), `${JSON.stringify({ version: '1.5.0', projectName: 'acme', structure: 'cli', generatedAt: '2026-12-07T00:00:00Z', ...extra }, null, 2)}\n`)
  const output = () => logSpy.mock.calls.flat().join('\n')

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'sf-security-classify-')))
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
  })
  afterEach(async () => {
    process.exitCode = undefined
    logSpy.mockRestore()
    errorSpy.mockRestore()
    stdoutSpy.mockRestore()
    process.chdir(originalCwd)
    await rm(root, { recursive: true, force: true })
  })

  const run = async (options: Parameters<typeof securityClassifyCommand>[0], forge = scenario()) => {
    await securityClassifyCommand(options, { gh: forge.gh, repository: async () => REPOSITORY })
    return forge
  }

  it('prints the versioned answer as JSON, and exits 0', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    await run({ pr: '12', check: 'Dependency security / Dependency security', json: true })
    const answer = JSON.parse(stdout)
    expect(answer).toMatchObject({ securityClassifyVersion: 1, pullRequest: 12, verdict: 'shared', classified: true, counts: { blocking: 1, own: 0, shared: 1 } })
    expect(stdout.endsWith('\n')).toBe(true)
    expect(process.exitCode).toBeUndefined()
    expect(logSpy).not.toHaveBeenCalled()
  })

  it('exits 0 for a verdict that is not a classification too: an agent reads the verdict, not a failure of the command', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    await run({ pr: '12', check: 'Lint', json: true })
    expect(JSON.parse(stdout)).toMatchObject({ verdict: 'not-scan', reason: 'check-not-declared' })
    expect(process.exitCode).toBeUndefined()

    stdout = ''
    await run({ pr: '12', check: 'Dependency security / Dependency security', json: true }, scenario({ fail: { 'pulls/12': 'no-network' } }))
    expect(JSON.parse(stdout)).toMatchObject({ verdict: 'not-classified', reason: 'no-network', classified: false })
    expect(process.exitCode).toBeUndefined()
  })

  it('reads the declaration of the manifest only: a project with none gets not-scan, and GitHub is not asked', async () => {
    await manifest()
    const forge = await run({ pr: '12', check: 'Dependency security / Dependency security', json: true })
    expect(JSON.parse(stdout)).toMatchObject({ verdict: 'not-scan', reason: 'no-scan-declared' })
    expect(forge.calls).toEqual([])
  })

  it('prints the answer for a person, one line each, with the advisories and whose they are', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    const report = blockedReport([finding({ id: 'GHSA-web', location: 'web' }), finding({ id: 'GHSA-api', location: 'api' })])
    await run({ pr: '12', check: 'Dependency security / Dependency security' }, scenario({ report, files: ['web/package-lock.json'] }))
    expect(output()).toContain('pull request #12')
    expect(output()).toContain('own advisories and a shared blocker')
    expect(output()).toContain('Own (1)')
    expect(output()).toContain('GHSA-web')
    expect(output()).toContain('changed: web/package-lock.json')
    expect(output()).toContain('Shared (1)')
    expect(output()).toContain('GHSA-api')
    expect(output()).toContain('lodash@4.17.20')
    expect(output()).toContain('fixed in 4.17.21')
    expect(stdout).toBe('')
  })

  it('says, for a person, that a scan it cannot classify is an ordinary red check', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    await run({ pr: '12', check: 'Dependency security / Dependency security' }, scenario({ artifacts: [] }))
    expect(output()).toContain('the declared dependency scan, not classified (no-report)')
    expect(output()).toContain('ordinary red check')
  })

  it('prints no character a terminal acts on, whatever the check was called', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    await run({ pr: '12', check: 'Evil\u001b]0;x\u0007\u001b[2J\u202e' })
    expect(output()).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]/)
    expect(output()).toContain('Evil?')
  })

  it.each(['', 'abc', '0', '-1', '1.5', '12 13', '9999999999', '1e3', '0x10'])('refuses --pr %j: it is the number of a pull request, and nothing is asked of GitHub', async (pr) => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    const forge = await run({ pr, check: 'Dependency security / Dependency security', json: true })
    expect(JSON.parse(stdout).error).toContain('--pr takes the number of a pull request')
    expect(process.exitCode).toBe(1)
    expect(forge.calls).toEqual([])
  })

  it('says which version of the answer it belongs to when --json fails, so a reader of the stream needs no other way to know what it reads (review of #1541, 6)', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    await run({ pr: 'abc', check: 'Dependency security / Dependency security', json: true })
    expect(JSON.parse(stdout)).toEqual({ securityClassifyVersion: 1, error: expect.stringContaining('--pr takes the number of a pull request') })
    expect(Object.keys(JSON.parse(stdout))).toEqual(['securityClassifyVersion', 'error'])
    expect(process.exitCode).toBe(1)
    // an empty check, and no manifest: the same shape
    for (const options of [
      { pr: '12', check: '  ', json: true },
      { pr: '12', check: 'x'.repeat(501), json: true }
    ]) {
      stdout = ''
      await run(options)
      expect(JSON.parse(stdout)).toEqual({ securityClassifyVersion: 1, error: expect.stringContaining('--check takes the name of a check') })
    }
    // without --json the failure is a line on the error stream, and the answer stream stays empty
    stdout = ''
    errorSpy.mockClear()
    await run({ pr: 'abc', check: 'x' })
    expect(stdout).toBe('')
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('--pr takes the number of a pull request')
  })

  it('cleans the text of a failure like every other text of the output', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    await securityClassifyCommand(
      { pr: '12', check: 'x', json: true },
      {
        gh: scenario().gh,
        repository: async () => {
          throw new Error('broken\u001b[2J\u202e remote')
        }
      }
    )
    const failure = JSON.parse(stdout)
    expect(failure.securityClassifyVersion).toBe(1)
    expect(failure.error).toBe('broken?[2J? remote')
    expect(process.exitCode).toBe(1)
  })

  it('refuses a missing or an empty --check, and a --pr that is missing', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    await run({ pr: '12', check: '   ' })
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('--check takes the name of a check')
    expect(process.exitCode).toBe(1)
    process.exitCode = undefined
    await run({ check: 'x' })
    expect(process.exitCode).toBe(1)
  })

  it('exits 1 with a message, and prints no answer, when there is no manifest or it is not JSON', async () => {
    await run({ pr: '12', check: 'x', json: true })
    expect(JSON.parse(stdout).error).toContain('No .saasfoundry.json found')
    expect(JSON.parse(stdout).securityClassifyVersion).toBe(1)
    expect(process.exitCode).toBe(1)

    stdout = ''
    process.exitCode = undefined
    await writeFile(join(root, '.saasfoundry.json'), '{ not json')
    await run({ pr: '12', check: 'x', json: true })
    expect(JSON.parse(stdout)).toHaveProperty('error')
    expect(JSON.parse(stdout).securityClassifyVersion).toBe(1)
    expect(process.exitCode).toBe(1)
  })

  it('never writes: nothing of the project changes, and the manifest is read, not locked or rewritten', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    const before = readFileSync(join(root, '.saasfoundry.json'), 'utf8')
    await run({ pr: '12', check: 'Dependency security / Dependency security', json: true })
    expect(readFileSync(join(root, '.saasfoundry.json'), 'utf8')).toBe(before)
    expect(readdirSync(root)).toEqual(['.saasfoundry.json'])
  })

  it('answers not-classified, not an error, when the repository of origin is not a GitHub one', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    await securityClassifyCommand({ pr: '12', check: 'Dependency security / Dependency security', json: true }, { gh: scenario().gh, repository: async () => null })
    expect(JSON.parse(stdout)).toMatchObject({ verdict: 'not-classified', reason: 'unsupported-forge' })
    expect(process.exitCode).toBeUndefined()
  })

  it('is registered under sf security, with --pr and --check required', async () => {
    const security = new Command('security').exitOverride()
    registerSecurityCommands(security)
    const classify = security.commands.find((command) => command.name() === 'classify')
    expect(classify?.options.map((option) => [option.long, option.required, option.mandatory])).toEqual([
      ['--pr', true, true],
      ['--check', true, true],
      ['--json', false, false]
    ])
    errorSpy.mockRestore()
    const silent = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    await expect(security.parseAsync(['node', 'sf', 'classify', '--check', 'x'])).rejects.toMatchObject({ code: 'commander.missingMandatoryOptionValue', exitCode: 1 })
    silent.mockRestore()
  })

  it('a failure of the stand-in is the same answer as a failure of gh: nothing is thrown at the caller', async () => {
    await manifest({ security: { scan: harnessScanDeclaration() } })
    await securityClassifyCommand(
      { pr: '12', check: 'Dependency security / Dependency security', json: true },
      {
        gh: async () => {
          throw new ForgeFailure('gh-missing')
        },
        repository: async () => REPOSITORY
      }
    )
    expect(JSON.parse(stdout)).toMatchObject({ verdict: 'not-classified', reason: 'gh-missing' })
  })
})
