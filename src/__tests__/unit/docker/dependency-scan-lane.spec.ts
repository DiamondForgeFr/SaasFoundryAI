import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

import type { AssertionResult } from '../../../../tests/docker/assertions'

interface ScanProcess {
  status: number | null
  stdout: string
  stderr: string
  error?: string
}

type ScanRunner = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => ScanProcess

const { installScanForValidation, removePinnedNpmPrefixes, runInstalledDependencyScan } = require('../../../../tests/docker/dependency-scan') as {
  removePinnedNpmPrefixes: () => void
  installScanForValidation: (root: string, templatesDirectory: string) => void
  runInstalledDependencyScan: (projectDir: string, options?: { runner?: ScanRunner; env?: NodeJS.ProcessEnv }) => AssertionResult[]
}

const TEMPLATES = resolve(__dirname, '../../../../scaffolds/shared/security')

interface Call {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
}

const report = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    status: 'pass',
    exitCode: 0,
    reasons: [],
    counts: { total: 3, blocking: 0, reviewed: 1, reported: 2 },
    coverage: [{ ecosystem: 'npm', location: '.', status: 'scanned' }],
    ...overrides
  })

describe('the dependency scan of the lifecycle lane (replaces its own npm audit)', () => {
  let project: string
  let calls: Call[]

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'sf-lane-scan-'))
    calls = []
  })

  afterEach(() => {
    rmSync(project, { recursive: true, force: true })
  })

  const installScan = (npmPin: string | undefined = '11.21.3') => {
    mkdirSync(join(project, 'scripts/saasfoundry'), { recursive: true })
    mkdirSync(join(project, 'security'), { recursive: true })
    writeFileSync(join(project, 'scripts/saasfoundry/dependency-scan.cjs'), '')
    writeFileSync(join(project, 'security/dependencies.json'), JSON.stringify({ version: 1, scanners: npmPin ? { npm: npmPin } : {} }))
  }

  /** A runner: npm answers `npm` as its version says, and the scan prints `scan`. */
  const runner =
    (scan: Partial<ScanProcess>, npmVersion = '11.21.3'): ScanRunner =>
    (command, args, options) => {
      calls.push({ command, args, env: options.env })
      if (command === 'npm' && args[0] === '--version') return { status: 0, stdout: `${npmVersion}\n`, stderr: '' }
      if (command === 'npm' && args[0] === 'install') return { status: 0, stdout: '', stderr: '' }
      return { status: 0, stdout: report(), stderr: '', ...scan }
    }

  it('runs the scan the project carries, from its root, and reports a pass', () => {
    installScan()

    const results = runInstalledDependencyScan(project, { runner: runner({}), env: { PATH: '/usr/bin' } })

    expect(results).toEqual([{ passed: true, message: 'OK: the installed dependency scan found no blocking finding (npm .; 2 reported, 1 reviewed)' }])
    expect(calls.map((call) => [call.command, call.args])).toEqual([
      ['npm', ['--version']],
      ['node', ['scripts/saasfoundry/dependency-scan.cjs', '--json']]
    ])
  })

  it('does not install an npm the lane already has', () => {
    installScan('11')
    runInstalledDependencyScan(project, { runner: runner({}, '11.6.2'), env: { PATH: '/usr/bin' } })
    expect(calls.some((call) => call.args[0] === 'install')).toBe(false)
  })

  it('puts the npm the policy pins first on the path when the lane has another one', () => {
    installScan('11.21.3')

    runInstalledDependencyScan(project, { runner: runner({}, '10.9.2'), env: { PATH: '/usr/bin' } })

    const install = calls.find((call) => call.args[0] === 'install')
    expect(install?.args.slice(0, 1)).toEqual(['install'])
    expect(install?.args).toContain('npm@11.21.3')
    const scan = calls[calls.length - 1]
    expect(scan.command).toBe('node')
    expect(scan.env.PATH?.split(delimiter)[0]).toMatch(/sf-lane-npm-.*node_modules[\\/]\.bin$/)
    expect(scan.env.PATH?.endsWith(`${delimiter}/usr/bin`)).toBe(true)
  })

  it('fails the lane with the reasons when a runtime dependency blocks', () => {
    installScan()
    const blocked = report({
      status: 'blocked',
      exitCode: 1,
      reasons: ['high GHSA-xxxx-xxxx-xxxx in left-pad@1.0.0 (.): a runtime dependency'],
      counts: { total: 1, blocking: 1, reviewed: 0, reported: 0 }
    })

    const results = runInstalledDependencyScan(project, { runner: runner({ status: 1, stdout: blocked }), env: { PATH: '/usr/bin' } })

    expect(results).toHaveLength(1)
    expect(results[0].passed).toBe(false)
    expect(results[0].message).toContain('the installed dependency scan blocks this project')
    expect(results[0].message).toContain('high GHSA-xxxx-xxxx-xxxx in left-pad@1.0.0 (.): a runtime dependency')
  })

  it('throws, as the lane did for an unreachable registry, when the scan could not run', () => {
    installScan()
    const failure = report({ status: 'scanner-input-failure', exitCode: 2, reasons: ['scanner-failed: npm audit did not finish (timeout) for .'] })

    expect(() => runInstalledDependencyScan(project, { runner: runner({ status: 2, stdout: failure }), env: { PATH: '/usr/bin' } })).toThrow(
      'The installed dependency scan could not run: scanner-failed: npm audit did not finish (timeout) for .'
    )
  })

  it('throws when the scan prints no report', () => {
    installScan()
    expect(() => runInstalledDependencyScan(project, { runner: runner({ status: 1, stdout: '', stderr: 'boom' }), env: { PATH: '/usr/bin' } })).toThrow('printed no report')
  })

  it('runs the scan of each repository of a multirepo, which carries its own, and names the repository', () => {
    for (const app of ['demo-api', 'demo-web']) {
      mkdirSync(join(project, 'apps', app, 'scripts/saasfoundry'), { recursive: true })
      mkdirSync(join(project, 'apps', app, 'security'), { recursive: true })
      writeFileSync(join(project, 'apps', app, 'scripts/saasfoundry/dependency-scan.cjs'), '')
      writeFileSync(join(project, 'apps', app, 'security/dependencies.json'), JSON.stringify({ version: 1, scanners: {} }))
    }
    const scanned: string[] = []
    const perRepository: ScanRunner = (command, args, options) => {
      if (command === 'node') scanned.push(options.cwd)
      return { status: 0, stdout: report(), stderr: '' }
    }

    const results = runInstalledDependencyScan(project, { runner: perRepository, env: { PATH: '/usr/bin' } })

    expect(scanned).toEqual([join(project, 'apps/demo-api'), join(project, 'apps/demo-web')])
    expect(results.map((result) => result.message.split(' the installed')[0])).toEqual(['OK: apps/demo-api:', 'OK: apps/demo-web:'])
    expect(results.every((result) => result.passed)).toBe(true)
  })

  it('fails for a repository of a multirepo that holds dependencies and has no scan, instead of scanning one repository fewer', () => {
    const carries = (app: string) => {
      mkdirSync(join(project, 'apps', app, 'scripts/saasfoundry'), { recursive: true })
      mkdirSync(join(project, 'apps', app, 'security'), { recursive: true })
      writeFileSync(join(project, 'apps', app, 'scripts/saasfoundry/dependency-scan.cjs'), '')
      writeFileSync(join(project, 'apps', app, 'security/dependencies.json'), JSON.stringify({ version: 1, scanners: {} }))
    }
    carries('demo-api')
    mkdirSync(join(project, 'apps/demo-web'), { recursive: true })
    writeFileSync(join(project, 'apps/demo-web/package-lock.json'), '{}')
    mkdirSync(join(project, 'apps/notes'), { recursive: true }) // a directory that holds no dependency is not a repository to scan

    const results = runInstalledDependencyScan(project, { runner: runner({}), env: { PATH: '/usr/bin' } })

    expect(results.map((result) => [result.passed, result.message.split(' (')[0]])).toEqual([
      [false, 'FAIL: apps/demo-web holds dependencies and has no dependency scan'],
      [true, 'OK: apps/demo-api: the installed dependency scan found no blocking finding']
    ])
  })

  it('does not look for a scan under apps/ of a monorepo, whose root carries it', () => {
    installScan()
    mkdirSync(join(project, 'apps/web'), { recursive: true })
    writeFileSync(join(project, 'apps/web/package.json'), '{}')

    const results = runInstalledDependencyScan(project, { runner: runner({}), env: { PATH: '/usr/bin' } })

    expect(results).toHaveLength(1)
    expect(results[0].passed).toBe(true)
  })

  it('removes the temporary directory of the pinned npm it installed', () => {
    installScan('11.21.3')
    runInstalledDependencyScan(project, { runner: runner({}, '10.9.2'), env: { PATH: '/usr/bin' } })
    const prefix = String(calls[calls.length - 1].env.PATH?.split(delimiter)[0]).replace(/[\\/]node_modules[\\/]\.bin$/, '')
    expect(existsSync(prefix)).toBe(true)

    removePinnedNpmPrefixes()

    expect(existsSync(prefix)).toBe(false)
  })

  it('names the repository of a multirepo whose scan could not run', () => {
    mkdirSync(join(project, 'apps/demo-api/scripts/saasfoundry'), { recursive: true })
    mkdirSync(join(project, 'apps/demo-api/security'), { recursive: true })
    writeFileSync(join(project, 'apps/demo-api/scripts/saasfoundry/dependency-scan.cjs'), '')
    writeFileSync(join(project, 'apps/demo-api/security/dependencies.json'), JSON.stringify({ version: 1, scanners: {} }))
    const failure = report({ status: 'scanner-input-failure', exitCode: 2, reasons: ['policy-invalid: nope'] })

    expect(() => runInstalledDependencyScan(project, { runner: runner({ status: 2, stdout: failure }), env: { PATH: '/usr/bin' } })).toThrow(
      'apps/demo-api: The installed dependency scan could not run: policy-invalid: nope'
    )
  })

  it('fails a project that has no scan', () => {
    const [result] = runInstalledDependencyScan(project, { runner: runner({}) })
    expect(result.passed).toBe(false)
    expect(result.message).toContain('has no dependency scan')
  })

  it('gives the source lockfiles the scan and the default policy of this CLI', () => {
    installScanForValidation(project, TEMPLATES)

    for (const path of ['scripts/saasfoundry/dependency-scan.cjs', 'scripts/saasfoundry/dependency-policy.cjs', 'security/dependencies.json']) expect(existsSync(join(project, path))).toBe(true)
    expect(JSON.parse(readFileSync(join(project, 'security/dependencies.json'), 'utf8'))).toMatchObject({ version: 1, failOn: 'high' })
  })
})
