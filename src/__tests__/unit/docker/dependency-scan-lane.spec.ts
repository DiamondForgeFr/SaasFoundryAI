import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'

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
const SCHEMA = 'scripts/saasfoundry/dependency-report.schema.json'

interface Call {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
}

/** What the fake scan leaves in its output directory, and the exit code of its process. */
interface Outcome {
  /** The content of report.json: an object (written as JSON), a text, or null for no report at all. */
  report?: Record<string, unknown> | string | null
  /** False when report.md is not written. */
  markdown?: boolean
  /** More files the scan wrote under its output directory. */
  files?: string[]
  /** The exit code of the process, when it is not the one the report states. */
  status?: number | null
  stderr?: string
}

/** A report the schema accepts: nothing found, one npm lockfile scanned. */
const report = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 1,
  status: 'reported-only',
  exitCode: 0,
  generatedAt: '2026-12-04T10:00:00.000Z',
  coverage: [{ ecosystem: 'npm', scanner: 'npm-audit', location: '.', file: 'package-lock.json', status: 'scanned' }],
  counts: { total: 3, blocking: 0, reviewed: 1, reported: 2 },
  findings: [],
  reasons: [],
  ...overrides
})

/** What a scan does with `--out`: it writes its files there, and exits with the code of its report. */
function scanAnswer(args: string[], outcome: Outcome): ScanProcess {
  const out = args[args.indexOf('--out') + 1]
  const content = 'report' in outcome ? outcome.report : report()
  if (content !== null && content !== undefined) writeFileSync(join(out, 'report.json'), typeof content === 'string' ? content : JSON.stringify(content))
  if (outcome.markdown !== false) writeFileSync(join(out, 'report.md'), '# Dependency security\n')
  for (const file of outcome.files ?? []) {
    mkdirSync(dirname(join(out, file)), { recursive: true })
    writeFileSync(join(out, file), '{}')
  }
  const exitCode = content !== null && typeof content === 'object' ? (content.exitCode as number) : 0
  return { status: 'status' in outcome ? (outcome.status as number | null) : exitCode, stdout: '', stderr: outcome.stderr ?? '' }
}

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

  /** A directory that carries the scan the way a generated project does, the schema of its report included. */
  const carryScan = (directory: string, npmPin: string | undefined = '11.21.3', schema = true) => {
    mkdirSync(join(directory, 'scripts/saasfoundry'), { recursive: true })
    mkdirSync(join(directory, 'security'), { recursive: true })
    writeFileSync(join(directory, 'scripts/saasfoundry/dependency-scan.cjs'), '')
    if (schema) copyFileSync(join(TEMPLATES, 'dependency-report.schema.json'), join(directory, SCHEMA))
    writeFileSync(join(directory, 'security/dependencies.json'), JSON.stringify({ version: 1, scanners: npmPin ? { npm: npmPin } : {} }))
  }
  const installScan = (npmPin: string | undefined = '11.21.3', schema = true) => carryScan(project, npmPin, schema)

  /** A runner: npm answers as its version says, and the scan writes `outcome` to the directory it is given. */
  const runner =
    (outcome: Outcome = {}, npmVersion = '11.21.3'): ScanRunner =>
    (command, args, options) => {
      calls.push({ command, args, env: options.env })
      if (command === 'npm' && args[0] === '--version') return { status: 0, stdout: `${npmVersion}\n`, stderr: '' }
      if (command === 'npm' && args[0] === 'install') return { status: 0, stdout: '', stderr: '' }
      return scanAnswer(args, outcome)
    }

  const run = (outcome: Outcome = {}, npmVersion?: string) => runInstalledDependencyScan(project, { runner: runner(outcome, npmVersion), env: { PATH: '/usr/bin' } })

  it('runs the scan the project carries, from its root, with an output directory, and reports a pass', () => {
    installScan()

    const results = run()

    expect(results).toEqual([
      { passed: true, message: 'OK: the installed dependency scan found no blocking finding (npm .; 2 reported, 1 reviewed; report.json valid against its schema, report.md written)' }
    ])
    expect(calls.map((call) => [call.command, call.args.slice(0, 2)])).toEqual([
      ['npm', ['--version']],
      ['node', ['scripts/saasfoundry/dependency-scan.cjs', '--out']]
    ])
    // an output directory of its own, outside the project, so the scan never reads what it writes
    const out = calls[1].args[2]
    expect(out.startsWith(project)).toBe(false)
  })

  it('removes the output directory of the scan when it is done', () => {
    installScan()
    run()
    expect(existsSync(calls[1].args[2])).toBe(false)
  })

  it('does not install an npm the lane already has', () => {
    installScan('11')
    run({}, '11.6.2')
    expect(calls.some((call) => call.args[0] === 'install')).toBe(false)
  })

  it('puts the npm the policy pins first on the path when the lane has another one', () => {
    installScan('11.21.3')

    run({}, '10.9.2')

    const install = calls.find((call) => call.args[0] === 'install')
    expect(install?.args.slice(0, 1)).toEqual(['install'])
    expect(install?.args).toContain('npm@11.21.3')
    const scan = calls[calls.length - 1]
    expect(scan.command).toBe('node')
    expect(scan.env.PATH?.split(delimiter)[0]).toMatch(/sf-lane-npm-.*node_modules[\\/]\.bin$/)
    expect(scan.env.PATH?.endsWith(`${delimiter}/usr/bin`)).toBe(true)
  })

  describe('the verdict', () => {
    it('fails the lane with the reasons when a runtime dependency blocks', () => {
      installScan()
      const blocked = report({
        status: 'blocked-policy',
        exitCode: 1,
        reasons: ['high GHSA-xxxx-xxxx-xxxx in left-pad@1.0.0 (.): a runtime dependency'],
        counts: { total: 1, blocking: 1, reviewed: 0, reported: 0 }
      })

      const results = run({ report: blocked })

      expect(results).toHaveLength(1)
      expect(results[0].passed).toBe(false)
      expect(results[0].message).toContain('the installed dependency scan blocks this project')
      expect(results[0].message).toContain('high GHSA-xxxx-xxxx-xxxx in left-pad@1.0.0 (.): a runtime dependency')
    })

    it('decides on the exit code of the report, and fails on any code that is not 0: a status name never turns a block into a pass', () => {
      installScan()
      // the status of the first version of the report: the schema refuses it, and the lane errors instead of passing
      expect(() => run({ report: report({ status: 'blocked', exitCode: 1, reasons: ['x'] }), status: 1 })).toThrow('does not validate against scripts/saasfoundry/dependency-report.schema.json')
      expect(() => run({ report: report({ status: 'pass', exitCode: 0 }) })).toThrow('does not validate')
      // a status that says reported-only next to an exit code that blocks is no report
      expect(() => run({ report: report({ status: 'reported-only', exitCode: 1 }), status: 1 })).toThrow('does not validate')
    })

    it('throws, as the lane did for an unreachable registry, when the scan could not run', () => {
      installScan()
      const failure = report({ status: 'scanner-input-failure', exitCode: 2, coverage: [], reasons: ['scanner-failed: npm audit did not finish (timeout) for .'] })

      expect(() => run({ report: failure })).toThrow('The installed dependency scan could not run: scanner-failed: npm audit did not finish (timeout) for .')
    })

    it('throws when the exit code of the process is not the one of its report', () => {
      installScan()
      expect(() => run({ status: 0, report: report({ status: 'blocked-policy', exitCode: 1, reasons: ['x'] }) })).toThrow('exited 0 and its report says 1')
    })
  })

  describe('the files the scan leaves', () => {
    it('throws when the scan writes no report.json, with what it printed', () => {
      installScan()
      expect(() => run({ report: null, status: 1, stderr: 'boom' })).toThrow('wrote no report.json (exit 1): boom')
    })

    it('throws when report.json is not JSON', () => {
      installScan()
      expect(() => run({ report: '{ not json', status: 2 })).toThrow('wrote a report.json that is not JSON')
    })

    it('throws when report.json does not hold the schema, naming where', () => {
      installScan()
      expect(() => run({ report: report({ coverage: [{ ecosystem: 'npm', scanner: 'npm-audit', location: '/home/runner/work/app', file: 'package-lock.json', status: 'scanned' }] }) })).toThrow(
        /does not validate against .*: \/coverage\/0\/location/
      )
      expect(() => run({ report: report({ unexpected: true }) })).toThrow('does not validate')
    })

    it('throws when report.md is not written', () => {
      installScan()
      expect(() => run({ markdown: false })).toThrow('wrote no report.md')
    })

    it('throws when the report lists a raw output the scan did not write, and accepts one it did', () => {
      installScan()
      const withRaw = report({ raw: [{ scanner: 'npm-audit', location: '.', file: 'raw/npm-audit-root.json' }] })

      expect(() => run({ report: withRaw })).toThrow('lists raw/npm-audit-root.json in its report and wrote no such file')
      expect(run({ report: withRaw, files: ['raw/npm-audit-root.json'] })[0].passed).toBe(true)
    })

    it('fails a project that carries the scan without the schema of its report, instead of passing without checking it', () => {
      installScan('11.21.3', false)

      const [result] = run()

      expect(result.passed).toBe(false)
      expect(result.message).toBe(`FAIL: the generated project carries no ${SCHEMA}, which checks the report of its dependency scan`)
      expect(calls.some((call) => call.command === 'node')).toBe(false)
    })
  })

  it('runs the scan of each repository of a multirepo, which carries its own, and names the repository', () => {
    for (const app of ['demo-api', 'demo-web']) carryScan(join(project, 'apps', app), undefined)
    const scanned: string[] = []
    const perRepository: ScanRunner = (command, args, options) => {
      if (command === 'node') {
        scanned.push(options.cwd)
        return scanAnswer(args, {})
      }
      return { status: 0, stdout: '', stderr: '' }
    }

    const results = runInstalledDependencyScan(project, { runner: perRepository, env: { PATH: '/usr/bin' } })

    expect(scanned).toEqual([join(project, 'apps/demo-api'), join(project, 'apps/demo-web')])
    expect(results.map((result) => result.message.split(' the installed')[0])).toEqual(['OK: apps/demo-api:', 'OK: apps/demo-web:'])
    expect(results.every((result) => result.passed)).toBe(true)
  })

  it('fails for a repository of a multirepo that holds dependencies and has no scan, instead of scanning one repository fewer', () => {
    carryScan(join(project, 'apps/demo-api'), undefined)
    mkdirSync(join(project, 'apps/demo-web'), { recursive: true })
    writeFileSync(join(project, 'apps/demo-web/package-lock.json'), '{}')
    mkdirSync(join(project, 'apps/notes'), { recursive: true }) // a directory that holds no dependency is not a repository to scan

    const results = run()

    expect(results.map((result) => [result.passed, result.message.split(' (')[0]])).toEqual([
      [false, 'FAIL: apps/demo-web holds dependencies and has no dependency scan'],
      [true, 'OK: apps/demo-api: the installed dependency scan found no blocking finding']
    ])
  })

  it('does not look for a scan under apps/ of a monorepo, whose root carries it', () => {
    installScan()
    mkdirSync(join(project, 'apps/web'), { recursive: true })
    writeFileSync(join(project, 'apps/web/package.json'), '{}')

    const results = run()

    expect(results).toHaveLength(1)
    expect(results[0].passed).toBe(true)
  })

  it('removes the temporary directory of the pinned npm it installed', () => {
    installScan('11.21.3')
    run({}, '10.9.2')
    const prefix = String(calls[calls.length - 1].env.PATH?.split(delimiter)[0]).replace(/[\\/]node_modules[\\/]\.bin$/, '')
    expect(existsSync(prefix)).toBe(true)

    removePinnedNpmPrefixes()

    expect(existsSync(prefix)).toBe(false)
  })

  it('names the repository of a multirepo whose scan could not run', () => {
    carryScan(join(project, 'apps/demo-api'), undefined)
    const failure = report({ status: 'scanner-input-failure', exitCode: 2, coverage: [], reasons: ['policy-invalid: nope'] })

    expect(() => run({ report: failure })).toThrow('apps/demo-api: The installed dependency scan could not run: policy-invalid: nope')
  })

  it('fails a project that has no scan', () => {
    const [result] = run()
    expect(result.passed).toBe(false)
    expect(result.message).toContain('has no dependency scan')
  })

  it('gives the source lockfiles the scan, the schema of its report and the default policy of this CLI', () => {
    installScanForValidation(project, TEMPLATES)

    for (const path of ['scripts/saasfoundry/dependency-scan.cjs', 'scripts/saasfoundry/dependency-policy.cjs', SCHEMA, 'security/dependencies.json'])
      expect(existsSync(join(project, path))).toBe(true)
    expect(JSON.parse(readFileSync(join(project, 'security/dependencies.json'), 'utf8'))).toMatchObject({ version: 1, failOn: 'high' })
    expect(readFileSync(join(project, SCHEMA), 'utf8')).toBe(readFileSync(join(TEMPLATES, 'dependency-report.schema.json'), 'utf8'))
  })
})
