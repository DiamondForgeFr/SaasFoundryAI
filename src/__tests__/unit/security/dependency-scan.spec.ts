import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'

import { spawnSync } from '../../helpers/bounded-child'
import {
  LODASH_HIGH,
  LODASH_MODERATE,
  MARKED_HIGH,
  MINIMIST_CRITICAL,
  Policy,
  RawOutput,
  Report,
  ReportFinding,
  Runner,
  RunnerResult,
  SECURITY_DIR,
  TEXT_OSV,
  auditReport,
  auditVulnerability,
  calledFinding,
  defaultPolicy,
  govulncheckStream,
  importedFinding,
  importedOsv,
  monorepoLock,
  policyModule,
  scanModule
} from './dependency-scan.fixtures'

const { discover, formatMarkdown, formatSummary, main, parseArguments, prepareOutDirectory, runScan, writeReportFiles } = scanModule

/** Every file under a directory, as a path relative to it. */
function filesUnder(directory: string, prefix = ''): string[] {
  return readdirSync(join(directory, prefix), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(directory, `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]))
}

const NOW = new Date('2026-12-04T10:00:00Z')
const SCRIPT = resolve(SECURITY_DIR, 'dependency-scan.cjs')

interface Call {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string | undefined>
}

const ok = (stdout: string, extra: Partial<RunnerResult> = {}): RunnerResult => ({ code: 0, signal: null, stdout, stderr: '', ...extra })

const simpleLock = {
  name: 'app',
  lockfileVersion: 3,
  packages: {
    '': { name: 'app', dependencies: { lodash: '4.17.20' }, devDependencies: { minimist: '0.0.8' } },
    'node_modules/lodash': { version: '4.17.20' },
    'node_modules/minimist': { version: '0.0.8', dev: true }
  }
}

describe('dependency scan', () => {
  let project: string
  let outDirectory: string
  let calls: Call[]

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'sf-dependency-scan-'))
    outDirectory = `${project}-out`
    calls = []
  })

  afterEach(() => {
    rmSync(project, { recursive: true, force: true })
    rmSync(outDirectory, { recursive: true, force: true })
  })

  function write(path: string, content: unknown): void {
    const file = join(project, path)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`)
  }

  function writePolicy(overrides: Partial<Policy> = {}): void {
    write('security/dependencies.json', defaultPolicy(overrides))
  }

  /** Does the lockfile of this directory declare workspaces at its root, as npm reads them? */
  function declaresWorkspaces(directory: string): boolean {
    try {
      const declared = JSON.parse(readFileSync(join(project, directory, 'package-lock.json'), 'utf8')).packages?.['']?.workspaces
      return (Array.isArray(declared) ? declared : (declared?.packages ?? [])).length > 0
    } catch {
      return false
    }
  }

  /** A fake runner: the answers a healthy scan gets, unless `override` answers the call first. */
  function fakeRunner(override: (call: Call) => Partial<RunnerResult> | undefined = () => undefined): Runner {
    return async (command, args, options) => {
      const call: Call = { command: basename(command), args, cwd: relative(project, options.cwd ?? project) || '.', env: options.env ?? {} }
      calls.push(call)
      // npm itself: `--workspaces` in a project whose root declares none is an error, whatever the lockfile lists
      if (call.command === 'npm' && args[0] === 'audit' && args.includes('--workspaces') && !declaresWorkspaces(call.cwd)) {
        return ok(JSON.stringify({ error: { summary: 'No workspaces found!', detail: '' } }), { code: 1 })
      }
      const custom = override(call)
      if (custom) return { code: 0, signal: null, stdout: '', stderr: '', ...custom }
      if (call.command === 'npm' && args[0] === '--version') return ok('11.21.3\n')
      if (call.command === 'npm' && args[0] === 'audit') return ok(auditReport())
      if (call.command === 'go' && args[0] === 'env') return ok('go1.27.1\n')
      if (call.command === 'go' && args[0] === 'install') return ok('')
      if (call.command === 'govulncheck') return ok(govulncheckStream())
      throw new Error(`unexpected command ${call.command} ${args.join(' ')}`)
    }
  }

  const scan = (runner: Runner = fakeRunner(), extra: { env?: Record<string, string | undefined>; now?: Date } = {}) =>
    runScan({ root: project, now: NOW, env: { PATH: '/usr/bin' }, runner, ...extra })

  const codes = (report: Report) => report.reasons.map((reason) => reason.split(':')[0])

  describe('what blocks', () => {
    it('passes, exit 0, when nothing blocks, after running the pinned scanners', async () => {
      writePolicy()
      write('package.json', { name: 'app', dependencies: { lodash: '4.17.20' } })
      write('package-lock.json', simpleLock)

      const { report } = await scan()

      expect(report).toMatchObject({ schema: 1, status: 'reported-only', exitCode: 0, reasons: [], counts: { total: 0, blocking: 0 } })
      expect(report.tools.npm).toBe('11.21.3')
      expect(report.coverage).toEqual([{ ecosystem: 'npm', scanner: 'npm-audit', location: '.', file: 'package-lock.json', workspaces: [], status: 'scanned' }])
      expect(calls.map((call) => [call.command, call.args[0], call.cwd])).toEqual([
        ['npm', '--version', '.'],
        ['npm', 'audit', '.']
      ])
      expect(calls[1].args).toEqual(['audit', '--json', '--include=dev', '--include=optional', '--include=peer'])
    })

    it('exits 1 on a high runtime finding, and names it', async () => {
      writePolicy()
      write('package.json', { name: 'app', dependencies: { lodash: '4.17.20' } })
      write('package-lock.json', simpleLock)

      const { report } = await scan(
        fakeRunner((call) => (call.args[0] === 'audit' ? ok(auditReport({ lodash: auditVulnerability('lodash', [LODASH_HIGH, LODASH_MODERATE], ['node_modules/lodash']) }), { code: 1 }) : undefined))
      )

      expect(report).toMatchObject({ status: 'blocked-policy', exitCode: 1, counts: { total: 2, blocking: 1, reported: 1 } })
      expect(report.reasons).toEqual(['high GHSA-35jh-r3h4-6jhm in lodash@4.17.20 (.): a runtime dependency'])
      expect(report.findings[0]).toMatchObject({
        id: 'GHSA-35jh-r3h4-6jhm',
        disposition: 'blocking',
        scope: 'runtime',
        verdict: 'blocked',
        surface: 'shipped-runtime',
        fixedVersion: '4.17.21',
        title: 'Command Injection in lodash'
      })
    })

    it('reports without failing what is development-only, documentation-only or below the threshold', async () => {
      writePolicy({ documentation: ['docs'] })
      write('package.json', monorepoLock.packages[''])
      write('package-lock.json', monorepoLock)
      write('apps/web/package.json', monorepoLock.packages['apps/web'])
      write('docs/package.json', monorepoLock.packages.docs)

      const audit = auditReport({
        minimist: auditVulnerability('minimist', [MINIMIST_CRITICAL], ['node_modules/minimist']),
        marked: auditVulnerability('marked', [MARKED_HIGH], ['node_modules/marked']),
        lodash: auditVulnerability('lodash', [LODASH_MODERATE], ['node_modules/lodash'])
      })
      const { report } = await scan(fakeRunner((call) => (call.args[0] === 'audit' ? ok(audit, { code: 1 }) : undefined)))

      expect(report).toMatchObject({ status: 'reported-only', exitCode: 0, counts: { total: 3, blocking: 0, reported: 3 } })
      expect(Object.fromEntries(report.findings.map((entry) => [entry.package, entry.why]))).toEqual({ minimist: 'development-only', marked: 'documentation-only', lodash: 'below-threshold' })
      expect(report.coverage[0].workspaces).toEqual(['apps/web', 'docs'])
      expect(calls[1].args).toEqual(['audit', '--json', '--include=dev', '--include=optional', '--include=peer', '--workspaces', '--include-workspace-root'])
    })

    it('blocks from the severity the policy names', async () => {
      writePolicy({ failOn: 'moderate' })
      write('package.json', { name: 'app', dependencies: { lodash: '4.17.20' } })
      write('package-lock.json', simpleLock)

      const { report } = await scan(
        fakeRunner((call) => (call.args[0] === 'audit' ? ok(auditReport({ lodash: auditVulnerability('lodash', [LODASH_MODERATE], ['node_modules/lodash']) }), { code: 1 }) : undefined))
      )

      expect(report).toMatchObject({ status: 'blocked-policy', exitCode: 1 })
    })
  })

  describe('a reviewed finding', () => {
    const blockedAudit = (call: Call) => (call.args[0] === 'audit' ? ok(auditReport({ lodash: auditVulnerability('lodash', [LODASH_HIGH], ['node_modules/lodash']) }), { code: 1 }) : undefined)

    beforeEach(() => {
      write('package.json', { name: 'app', dependencies: { lodash: '4.17.20' } })
      write('package-lock.json', simpleLock)
    })

    it('is reported without failing until its expiry date', async () => {
      writePolicy({ reviewed: [{ advisory: 'GHSA-35jh-r3h4-6jhm', reason: 'the template function is never called', expires: '2026-12-04' }] })

      const { report } = await scan(fakeRunner(blockedAudit))

      expect(report).toMatchObject({ status: 'reported-only', exitCode: 0, counts: { blocking: 0, reviewed: 1 } })
      expect(report.findings[0]).toMatchObject({ disposition: 'reviewed', review: { reason: 'the template function is never called', expires: '2026-12-04' } })
    })

    it('blocks again once its expiry date is past', async () => {
      writePolicy({ reviewed: [{ advisory: 'GHSA-35jh-r3h4-6jhm', reason: 'the template function is never called', expires: '2026-12-03' }] })

      const { report } = await scan(fakeRunner(blockedAudit))

      expect(report).toMatchObject({ status: 'blocked-policy', exitCode: 1, counts: { blocking: 1, reviewed: 0 } })
      expect(report.reasons[0]).toContain('the review of GHSA-35jh-r3h4-6jhm expired on 2026-12-03')
    })
  })

  describe('Go modules', () => {
    const goOutput = (findings: Array<Record<string, unknown>>) => govulncheckStream({ osvs: [TEXT_OSV, importedOsv], findings })

    beforeEach(() => {
      writePolicy()
      write('go.mod', 'module example.com/app\n\ngo 1.21\n')
    })

    it('installs the pinned govulncheck beside the scan and runs it on each module', async () => {
      write('services/api/go.mod', 'module example.com/api\n\ngo 1.21\n')

      const { report } = await scan()

      expect(report).toMatchObject({ status: 'reported-only', exitCode: 0, tools: { go: 'go1.27.1', govulncheck: 'v1.10.0' } })
      expect(report.coverage.map((entry) => [entry.ecosystem, entry.location, entry.status])).toEqual([
        ['go', '.', 'scanned'],
        ['go', 'services/api', 'scanned']
      ])
      const install = calls.find((call) => call.args[0] === 'install')
      expect(install?.args).toEqual(['install', 'golang.org/x/vuln/cmd/govulncheck@v1.10.0'])
      expect(install?.env.GOFLAGS).toBe('')
      const scans = calls.filter((call) => call.command === 'govulncheck')
      expect(scans.map((call) => [call.cwd, call.args])).toEqual([
        ['.', ['-json', './...']],
        ['services/api', ['-json', './...']]
      ])
      expect(existsSync(install?.env.GOBIN ?? project)).toBe(false)
    })

    it('blocks on a vulnerability the code calls', async () => {
      const { report } = await scan(fakeRunner((call) => (call.command === 'govulncheck' ? ok(goOutput([calledFinding])) : undefined)))

      expect(report).toMatchObject({ status: 'blocked-policy', exitCode: 1 })
      expect(report.reasons).toEqual(['unknown GO-2021-0113 in golang.org/x/text@0.3.5 (.): called from the project code'])
    })

    it('only reports a vulnerability in a package the code imports without calling it', async () => {
      const { report } = await scan(fakeRunner((call) => (call.command === 'govulncheck' ? ok(goOutput([importedFinding])) : undefined)))

      expect(report).toMatchObject({ status: 'reported-only', exitCode: 0, counts: { reported: 1 } })
      expect(report.findings[0]).toMatchObject({ why: 'not-called', reachability: 'imported' })
    })

    it('does not accept another govulncheck than the pinned one', async () => {
      const { report } = await scan(fakeRunner((call) => (call.command === 'govulncheck' ? ok(govulncheckStream({ version: 'v1.9.0' })) : undefined)))

      expect(report).toMatchObject({ status: 'scanner-input-failure', exitCode: 2 })
      expect(report.reasons[0]).toBe('scanner-version: govulncheck v1.10.0 is required, but v1.9.0 ran')
    })
  })

  describe('a scan that cannot run exits 2 with scanner-input-failure, never 0', () => {
    const expectFailure = (report: Report, code: string) => {
      expect(report).toMatchObject({ status: 'scanner-input-failure', exitCode: 2 })
      expect(codes(report)).toContain(code)
    }

    it('without a policy file', async () => {
      write('package-lock.json', simpleLock)
      const { report } = await scan()
      expectFailure(report, 'policy-missing')
      expect(calls).toEqual([])
    })

    it('with a policy that is not JSON', async () => {
      write('security/dependencies.json', '{ not json')
      write('package-lock.json', simpleLock)
      const { report } = await scan()
      expectFailure(report, 'policy-invalid')
      expect(calls).toEqual([])
    })

    it('with a policy that is not valid', async () => {
      write('security/dependencies.json', { version: 1, failOn: 'medium' })
      write('package-lock.json', simpleLock)
      const { report } = await scan()
      expectFailure(report, 'policy-invalid')
      expect(report.reasons[0]).toContain('"failOn" must be one of')
    })

    it('with nothing to scan', async () => {
      writePolicy()
      write('package.json', { name: 'app' })
      const { report } = await scan()
      expectFailure(report, 'no-ecosystem')
      expect(report.coverage).toEqual([])
    })

    it('with a package.json that has dependencies and no lockfile', async () => {
      writePolicy()
      write('package.json', { name: 'root', workspaces: ['apps/*'] })
      write('package-lock.json', { name: 'root', lockfileVersion: 3, packages: { '': { name: 'root' } } })
      write('services/worker/package.json', { name: 'worker', dependencies: { lodash: '4.17.20' } })
      write('services/worker/yarn.lock', '# yarn lockfile v1\n')

      const { report } = await scan()

      expectFailure(report, 'missing-lockfile')
      expect(report.reasons[0]).toContain('services/worker/package.json declares dependencies but there is no package-lock.json (yarn.lock found: this scan reads npm lockfiles only)')
      expect(report.coverage.find((entry) => entry.location === 'services/worker')).toMatchObject({ status: 'failed', code: 'missing-lockfile' })
    })

    it('but not for a package.json that has no dependency, is a workspace of a lockfile, or sits in an excluded directory', async () => {
      writePolicy({ exclude: ['tests/fixtures'] })
      write('package.json', { name: 'root', workspaces: ['apps/*'] })
      write('package-lock.json', { name: 'root', lockfileVersion: 3, packages: { '': { name: 'root', workspaces: ['apps/*'] }, 'apps/web': { name: 'web', dependencies: { lodash: '4.17.20' } } } })
      write('apps/web/package.json', { name: 'web', dependencies: { lodash: '4.17.20' } })
      write('tools/package.json', { name: 'tools', scripts: { build: 'x' } })
      write('tests/fixtures/app/package.json', { name: 'fixture', dependencies: { lodash: '4.17.20' } })

      const { report } = await scan()

      expect(report).toMatchObject({ status: 'reported-only', exitCode: 0 })
    })

    it('with another npm than the pinned one, without running the audit', async () => {
      writePolicy()
      write('package-lock.json', simpleLock)

      const { report } = await scan(fakeRunner((call) => (call.args[0] === '--version' ? ok('10.9.2\n') : undefined)))

      expectFailure(report, 'scanner-version')
      expect(report.reasons[0]).toBe('scanner-version: npm 11.21.3 is required, found 10.9.2: install the pinned npm before the scan')
      expect(calls.some((call) => call.args[0] === 'audit')).toBe(false)
      expect(report.coverage[0]).toMatchObject({ status: 'failed', code: 'scanner-not-run' })
    })

    it('accepts a pin of a major for any minor and patch of it', async () => {
      writePolicy({ scanners: { npm: '11' } })
      write('package-lock.json', simpleLock)
      const { report } = await scan(fakeRunner((call) => (call.args[0] === '--version' ? ok('11.2.0\n') : undefined)))
      expect(report.status).toBe('reported-only')
    })

    it('when the registry refuses the audit', async () => {
      writePolicy()
      write('package-lock.json', simpleLock)
      const refused = JSON.stringify({
        message: 'request to https://registry.npmjs.org/-/npm/v1/security/audits/quick failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org',
        error: { summary: '', detail: '' }
      })

      const { report } = await scan(fakeRunner((call) => (call.args[0] === 'audit' ? ok(refused, { code: 1 }) : undefined)))

      expectFailure(report, 'scanner-failed')
      expect(report.reasons[0]).toContain('npm audit failed: request to https://registry.npmjs.org/-/npm/v1/security/audits/quick failed')
      expect(report.coverage[0]).toMatchObject({ status: 'failed', code: 'scanner-failed' })
    })

    it.each([
      ['an audit that prints no JSON', ok('npm ERR! boom', { code: 1 }), 'scanner-output'],
      ['an audit that exits 1 without a vulnerability or an error', ok(auditReport(), { code: 1 }), 'scanner-output'],
      ['an audit that exits with another code', ok(auditReport(), { code: 2 }), 'scanner-failed'],
      ['an audit that times out', ok('', { code: null, error: 'timeout' }), 'scanner-failed'],
      ['an audit stopped by a signal', ok('', { code: null, signal: 'SIGKILL' }), 'scanner-failed']
    ])('with %s', async (_name, result, code) => {
      writePolicy()
      write('package-lock.json', simpleLock)
      const { report } = await scan(fakeRunner((call) => (call.args[0] === 'audit' ? result : undefined)))
      expectFailure(report, code)
    })

    describe('an audit the registry did not answer', () => {
      const stalled = ok('', { code: null, error: 'timeout' })
      const reset = ok(JSON.stringify({ message: 'request to https://registry.npmjs.org/-/npm/v1/security/audits/quick failed, reason: read ECONNRESET', error: { summary: '', detail: '' } }), {
        code: 1
      })
      const audits = () => calls.filter((call) => call.args[0] === 'audit')

      beforeEach(() => {
        writePolicy()
        write('package-lock.json', simpleLock)
      })

      it.each([
        ['stalled', stalled],
        ['was reset', reset]
      ])('is tried once more when it %s, and the second answer counts', async (_name, first) => {
        let attempts = 0
        const { report } = await scan(fakeRunner((call) => (call.args[0] === 'audit' && (attempts += 1) === 1 ? first : undefined)))

        expect(report).toMatchObject({ status: 'reported-only', exitCode: 0 })
        expect(audits()).toHaveLength(2)
      })

      it('is a failure when the second try fails too', async () => {
        const { report } = await scan(fakeRunner((call) => (call.args[0] === 'audit' ? stalled : undefined)))

        expectFailure(report, 'scanner-failed')
        expect(audits()).toHaveLength(2)
      })

      it('is not tried again for a failure that is not the network', async () => {
        const { report } = await scan(fakeRunner((call) => (call.args[0] === 'audit' ? ok('npm ERR! boom', { code: 1 }) : undefined)))

        expectFailure(report, 'scanner-output')
        expect(audits()).toHaveLength(1)
      })
    })

    it('when npm cannot start', async () => {
      writePolicy()
      write('package-lock.json', simpleLock)
      const { report } = await scan(fakeRunner((call) => (call.command === 'npm' ? ok('', { code: null, error: 'ENOENT' }) : undefined)))
      expectFailure(report, 'scanner-failed')
      expect(report.reasons[0]).toBe('scanner-failed: npm could not run: npm did not finish (ENOENT)')
    })

    it('with a lockfile this scan cannot read', async () => {
      writePolicy()
      write('package-lock.json', { lockfileVersion: 1, dependencies: {} })
      write('tools/package-lock.json', '{ broken')
      write('docs/package-lock.json', simpleLock)
      const { report } = await scan()
      expect(codes(report)).toEqual(expect.arrayContaining(['lockfile-unsupported', 'lockfile-invalid']))
      expect(report.exitCode).toBe(2)
      expect(report.coverage.map((entry) => [entry.location, entry.status])).toEqual([
        ['.', 'failed'],
        ['docs', 'scanned'],
        ['tools', 'failed']
      ])
    })

    it('with a go.mod and no govulncheck pin', async () => {
      writePolicy({ scanners: { npm: '11.21.3' } })
      write('go.mod', 'module example.com/app\n')
      const { report } = await scan()
      expectFailure(report, 'policy-invalid')
      expect(report.reasons[0]).toContain('must pin "scanners.govulncheck"')
    })

    it('with a package-lock.json and no npm pin', async () => {
      writePolicy({ scanners: {} })
      write('package-lock.json', simpleLock)
      const { report } = await scan()
      expectFailure(report, 'policy-invalid')
      expect(report.reasons[0]).toContain('must pin "scanners.npm"')
    })

    it('when Go is not installed, or govulncheck cannot be installed', async () => {
      writePolicy()
      write('go.mod', 'module example.com/app\n')
      const noGo = await scan(fakeRunner((call) => (call.command === 'go' ? ok('', { code: null, error: 'ENOENT' }) : undefined)))
      expectFailure(noGo.report, 'scanner-failed')
      expect(noGo.report.reasons[0]).toBe('scanner-failed: go could not run: go did not finish (ENOENT)')

      const noInstall = await scan(
        fakeRunner((call) => (call.args[0] === 'install' ? ok('', { code: 1, stderr: 'go: golang.org/x/vuln@v1.10.0: dial tcp: lookup proxy.golang.org: no such host' }) : undefined))
      )
      expectFailure(noInstall.report, 'scanner-failed')
      expect(noInstall.report.reasons[0]).toContain('govulncheck v1.10.0 could not be installed')
      expect(noInstall.report.reasons[0]).toContain('no such host')
      expect(noInstall.report.coverage[0]).toMatchObject({ status: 'failed', code: 'scanner-not-run' })
      expect(calls.some((call) => call.command === 'govulncheck')).toBe(false)
    })

    it('when govulncheck fails on a module', async () => {
      writePolicy()
      write('go.mod', 'module example.com/app\n')
      const { report } = await scan(fakeRunner((call) => (call.command === 'govulncheck' ? ok('', { code: 1, stderr: 'govulncheck: loading packages: err: exit status 1' }) : undefined)))
      expectFailure(report, 'scanner-failed')
      expect(report.reasons[0]).toContain('govulncheck exited with code 1 for .')
    })

    it('whatever else it found, and still lists what it found', async () => {
      writePolicy()
      write('package-lock.json', simpleLock)
      write('go.mod', 'module example.com/app\n')
      const blocked = ok(auditReport({ lodash: auditVulnerability('lodash', [LODASH_HIGH], ['node_modules/lodash']) }), { code: 1 })

      const { report } = await scan(fakeRunner((call) => (call.args[0] === 'audit' ? blocked : call.args[0] === 'install' ? ok('', { code: 1 }) : undefined)))

      expect(report).toMatchObject({ status: 'scanner-input-failure', exitCode: 2, counts: { blocking: 1 } })
      expect(report.reasons).toHaveLength(2)
      expect(report.reasons[0]).toContain('govulncheck v1.10.0 could not be installed')
      expect(report.reasons[1]).toContain('GHSA-35jh-r3h4-6jhm')
    })

    it('when a scanner crashes the script itself', async () => {
      writePolicy()
      write('package-lock.json', simpleLock)
      const { report } = await scan(async () => {
        throw new Error('boom at /home/runner/work/app/x.js')
      })
      expectFailure(report, 'internal-error')
      expect(report.reasons[0]).toBe('internal-error: boom at [path]')
    })
  })

  describe('a project with `file:` dependencies and no workspace', () => {
    // What npm writes for "shared": "file:../shared" and "lib": "file:vendor/lib": the lockfile lists both, linked like workspaces
    const fileLock = {
      name: 'app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', dependencies: { shared: 'file:../shared', lib: 'file:vendor/lib', lodash: '4.17.20' } },
        '../shared': { name: 'shared', version: '1.0.0' },
        'vendor/lib': { name: 'lib', version: '1.0.0' },
        'node_modules/shared': { resolved: '../shared', link: true },
        'node_modules/lib': { resolved: 'vendor/lib', link: true },
        'node_modules/lodash': { version: '4.17.20' }
      }
    }

    it('is audited without --workspaces, which npm refuses in a project that declares none', async () => {
      writePolicy()
      write('package-lock.json', fileLock)

      const { report } = await scan()

      expect(report).toMatchObject({ status: 'reported-only', exitCode: 0 })
      expect(report.coverage[0]).toMatchObject({ status: 'scanned', workspaces: [] })
      expect(calls.find((call) => call.args[0] === 'audit')?.args).toEqual(['audit', '--json', '--include=dev', '--include=optional', '--include=peer'])
    })

    it('still passes --workspaces to a project that declares them, and only the workspaces it declares', async () => {
      writePolicy()
      write('package-lock.json', { ...fileLock, packages: { ...fileLock.packages, '': { ...fileLock.packages[''], workspaces: ['apps/*'] }, 'apps/web': { name: 'web' } } })

      const { report } = await scan()

      expect(report.coverage[0]).toMatchObject({ status: 'scanned', workspaces: ['apps/web'] })
      expect(calls.find((call) => call.args[0] === 'audit')?.args).toContain('--workspaces')
    })
  })

  describe('discovery', () => {
    it('finds every npm lockfile and go.mod, without following links or entering dependency, hidden and excluded directories', () => {
      write('package-lock.json', simpleLock)
      write('apps/web/package-lock.json', simpleLock)
      write('services/api/go.mod', 'module api\n')
      write('node_modules/dep/package-lock.json', simpleLock)
      write('vendor/lib/go.mod', 'module lib\n')
      write('testdata/fixture/go.mod', 'module fixture\n')
      write('dist/package-lock.json', simpleLock)
      write('.claude/worktrees/copy/package-lock.json', simpleLock)
      write('private/package-lock.json', simpleLock)
      mkdirSync(join(project, 'outside'))
      write('outside/package-lock.json', simpleLock)
      symlinkSync(join(project, 'outside'), join(project, 'linked'))

      const found = discover(project, defaultPolicy({ exclude: ['private'] }))

      expect(found.npmRoots).toEqual(['.', 'apps/web', 'outside'])
      expect(found.goModules).toEqual(['services/api'])
    })
  })

  describe('what it prints', () => {
    it('holds no absolute path, environment value or token, in the report or in the raw output', async () => {
      const token = 'tok-1234567890-very-secret'
      writePolicy()
      write('package-lock.json', simpleLock)
      write('go.mod', 'module example.com/app\n')
      const leaking = `request failed at ${project}/node_modules/x and ${realpathSync(project)}/y with //registry.npmjs.org/:_authToken=${token} reading /home/runner/.npmrc`

      const { report, raw } = await scan(
        fakeRunner((call) => {
          if (call.args[0] === 'audit') return ok(JSON.stringify({ message: leaking, error: { summary: '', detail: '' } }), { code: 1 })
          if (call.args[0] === 'install') return ok('', { code: 1, stderr: leaking })
          return undefined
        }),
        { env: { PATH: '/usr/bin', NODE_AUTH_TOKEN: token, HOME: '/home/runner' } }
      )

      const printed = `${JSON.stringify(report)}\n${raw.map((entry) => entry.text).join('\n')}\n${formatSummary(report)}`
      expect(report.exitCode).toBe(2)
      expect(printed).toContain('[path]')
      expect(printed).not.toContain(token)
      expect(printed).not.toContain(project)
      expect(printed).not.toContain(realpathSync(project))
      expect(printed).not.toMatch(/(^|[\s"'(=:])\/(?:Users|home|var|private|tmp|etc|opt|usr)\//)
    })

    // The files the CI uploads (report.json, report.md, raw/*) are what a tool and a person read: none of them may hold what the scanners leaked.
    it('writes no absolute path, environment value or token in any file of the output directory', async () => {
      const tokens = { GITHUB_TOKEN: `ghp_${'a'.repeat(30)}`, NPM_TOKEN: `npm_${'b'.repeat(30)}`, NODE_AUTH_TOKEN: 'tok-1234567890-very-secret' }
      writePolicy()
      write('package-lock.json', simpleLock)
      write('go.mod', 'module example.com/app\n')
      const leaking = [
        `request failed at ${project}/node_modules/x`,
        `${realpathSync(project)}/y`,
        `${outDirectory}/raw/z`,
        `//registry.npmjs.org/:_authToken=${tokens.NODE_AUTH_TOKEN}`,
        `GITHUB_TOKEN=${tokens.GITHUB_TOKEN}`,
        `NPM_TOKEN=${tokens.NPM_TOKEN}`,
        `bare ${tokens.GITHUB_TOKEN} and ${tokens.NPM_TOKEN}`,
        `reading ${homedir()}/.npmrc`
      ].join(' ')
      const goStream = `${govulncheckStream()}\n${JSON.stringify({ progress: { message: leaking } })}`

      const code = await main(['--root', project, '--out', outDirectory], {
        out: () => undefined,
        err: () => undefined,
        runner: fakeRunner((call) => {
          if (call.args[0] === 'audit') return ok(JSON.stringify({ message: leaking, error: { summary: '', detail: '' } }), { code: 1 })
          if (call.command === 'govulncheck') return ok(goStream, { stderr: leaking })
          return undefined
        }),
        env: { PATH: '/usr/bin', ...tokens, HOME: homedir() },
        now: NOW
      })

      expect(code).toBe(2)
      const files = filesUnder(outDirectory)
      expect(files.sort()).toEqual(['raw/govulncheck-root.json', 'raw/npm-audit-root.json', 'report.json', 'report.md'])
      for (const file of files) {
        const text = readFileSync(join(outDirectory, file), 'utf8')
        for (const secret of [...Object.values(tokens), project, realpathSync(project), outDirectory, realpathSync(outDirectory), homedir()]) expect(text).not.toContain(secret)
        expect(text).not.toMatch(/ghp_|npm_|_authToken=[^*]/)
        expect(text).not.toMatch(/[A-Z_]*(?:TOKEN|SECRET|PASSWORD)=[^*\s"']/)
        expect(text).not.toMatch(/(^|[\s"'(=:])\/(?:Users|home|var|private|tmp|etc|opt|usr)\//)
      }
      expect(readFileSync(join(outDirectory, 'raw/npm-audit-root.json'), 'utf8')).toContain('[path]')
    })

    it('keeps the raw output of each scanner for the report writer', async () => {
      writePolicy()
      write('package-lock.json', simpleLock)
      write('services/api/go.mod', 'module api\n')

      const { raw } = await scan()

      expect(raw.map((entry) => [entry.name, entry.scanner, entry.location])).toEqual([
        ['npm-audit-root', 'npm-audit', '.'],
        ['govulncheck-services-api', 'govulncheck', 'services/api']
      ])
      expect(JSON.parse(raw[0].text)).toMatchObject({ auditReportVersion: 2 })
    })

    it('summarises the verdict for a person', async () => {
      writePolicy()
      write('package-lock.json', simpleLock)
      const { report } = await scan(
        fakeRunner((call) => (call.args[0] === 'audit' ? ok(auditReport({ lodash: auditVulnerability('lodash', [LODASH_HIGH], ['node_modules/lodash']) }), { code: 1 }) : undefined))
      )

      const summary = formatSummary(report)

      expect(summary).toContain('Dependency security: blocked-policy (exit 1)')
      expect(summary).toContain('Scanned: npm .')
      expect(summary).toContain('Blocking (1)')
      expect(summary).toContain('high GHSA-35jh-r3h4-6jhm lodash@4.17.20 [.] runtime-high, fixed in 4.17.21 - Command Injection in lodash')
    })
  })

  describe('the report files', () => {
    const blockedAudit = (call: Call) => (call.args[0] === 'audit' ? ok(auditReport({ lodash: auditVulnerability('lodash', [LODASH_HIGH], ['node_modules/lodash']) }), { code: 1 }) : undefined)
    const run = (argv: string[], runner: Runner = fakeRunner()) => {
      const out: string[] = []
      const err: string[] = []
      return main(argv, { out: (text) => out.push(text), err: (text) => err.push(text), runner, env: { PATH: '/usr/bin' }, now: NOW }).then((code) => ({
        code,
        out: out.join('\n'),
        err: err.join('\n')
      }))
    }
    const readReport = () => JSON.parse(readFileSync(join(outDirectory, 'report.json'), 'utf8')) as Report

    describe('--out', () => {
      it('writes report.json, report.md and the raw output of each scanner, whatever the verdict', async () => {
        writePolicy()
        write('package-lock.json', simpleLock)
        write('services/api/go.mod', 'module api\n')

        const { code, out } = await run(['--root', project, '--out', outDirectory], fakeRunner(blockedAudit))

        expect(code).toBe(1)
        expect(filesUnder(outDirectory).sort()).toEqual(['raw/govulncheck-services-api.json', 'raw/npm-audit-root.json', 'report.json', 'report.md'])
        expect(readReport()).toMatchObject({
          status: 'blocked-policy',
          exitCode: 1,
          raw: [
            { scanner: 'npm-audit', location: '.', file: 'raw/npm-audit-root.json' },
            { scanner: 'govulncheck', location: 'services/api', file: 'raw/govulncheck-services-api.json' }
          ]
        })
        expect(JSON.parse(readFileSync(join(outDirectory, 'raw/npm-audit-root.json'), 'utf8'))).toMatchObject({ auditReportVersion: 2 })
        expect(readFileSync(join(outDirectory, 'report.md'), 'utf8')).toContain('Status: **blocked-policy** (exit code 1)')
        expect(out).toContain('Report files: report.json, report.md and 2 scanner outputs under raw/')
        expect(out).not.toContain(outDirectory)
      })

      it('writes them for a pass too, and creates the directory with its parents', async () => {
        writePolicy()
        write('package-lock.json', simpleLock)
        outDirectory = join(`${project}-out`, 'reports', 'dependency-security')

        const { code } = await run(['--root', project, '--out', outDirectory])

        expect(code).toBe(0)
        expect(readReport()).toMatchObject({ status: 'reported-only', exitCode: 0 })
        expect(filesUnder(outDirectory).sort()).toEqual(['raw/npm-audit-root.json', 'report.json', 'report.md'])
        rmSync(`${project}-out`, { recursive: true, force: true })
      })

      it('prints the report with its raw index on stdout with --json, and only that', async () => {
        writePolicy()
        write('package-lock.json', simpleLock)

        const { code, out } = await run(['--root', project, '--json', '--out', outDirectory])

        expect(code).toBe(0)
        expect(JSON.parse(out)).toEqual(readReport())
        expect(readReport().raw).toEqual([{ scanner: 'npm-audit', location: '.', file: 'raw/npm-audit-root.json' }])
      })

      it('holds no raw index when the report is only printed', async () => {
        writePolicy()
        write('package-lock.json', simpleLock)

        const { out } = await run(['--root', project, '--json'])

        expect(JSON.parse(out)).not.toHaveProperty('raw')
        expect(existsSync(outDirectory)).toBe(false)
      })

      it('refuses a directory that already holds a file, exits 2 and scans nothing', async () => {
        writePolicy()
        write('package-lock.json', simpleLock)
        mkdirSync(outDirectory)
        writeFileSync(join(outDirectory, 'raw-from-before.json'), '{}')

        const { code, err } = await run(['--root', project, '--out', outDirectory])

        expect(code).toBe(2)
        expect(calls).toEqual([])
        expect(err).toContain('out-directory: --out must name an empty directory')
        expect(err).not.toContain(outDirectory)
        expect(readdirSync(outDirectory)).toEqual(['raw-from-before.json'])
      })

      it('refuses a path that is a file, without naming it', async () => {
        writePolicy()
        write('package-lock.json', simpleLock)
        writeFileSync(outDirectory, 'not a directory')

        const { code, err } = await run(['--root', project, '--out', outDirectory])

        expect(code).toBe(2)
        expect(calls).toEqual([])
        expect(err).toContain('--out could not be used as a directory')
        expect(err).not.toContain(outDirectory)
      })

      it('exits 2, never 0, when the files cannot be written', async () => {
        writePolicy()
        write('package-lock.json', simpleLock)

        // a directory where report.md must go
        const { code, err } = await run(
          ['--root', project, '--out', outDirectory],
          fakeRunner((call) => {
            if (call.args[0] === 'audit') mkdirSync(join(outDirectory, 'report.md'))
            return undefined
          })
        )

        expect(code).toBe(2)
        expect(err).toContain('the report could not be written to the output directory')
        expect(existsSync(join(outDirectory, 'report.json'))).toBe(false)
      })
    })

    describe('writeReportFiles', () => {
      it('gives two scanners whose locations share a slug one file each', () => {
        mkdirSync(outDirectory)
        const raw: RawOutput[] = [
          { name: 'npm-audit-a-b', scanner: 'npm-audit', location: 'a/b', text: '{"first":true}' },
          { name: 'npm-audit-a-b', scanner: 'npm-audit', location: 'a-b', text: '{"second":true}' }
        ]

        const written = writeReportFiles(outDirectory, markdownReport([]), raw)

        expect(written.raw?.map((entry) => [entry.location, entry.file])).toEqual([
          ['a/b', 'raw/npm-audit-a-b.json'],
          ['a-b', 'raw/npm-audit-a-b-2.json']
        ])
        expect(readFileSync(join(outDirectory, 'raw/npm-audit-a-b.json'), 'utf8')).toBe('{"first":true}')
        expect(readFileSync(join(outDirectory, 'raw/npm-audit-a-b-2.json'), 'utf8')).toBe('{"second":true}')
      })

      it('keeps no raw file for a scanner that printed nothing', () => {
        mkdirSync(outDirectory)

        const written = writeReportFiles(outDirectory, markdownReport([]), [{ name: 'npm-audit-root', scanner: 'npm-audit', location: '.', text: '  \n' }])

        expect(written.raw).toEqual([])
        expect(filesUnder(outDirectory).sort()).toEqual(['report.json', 'report.md'])
      })

      it('writes report.json last, whole, and leaves no temporary file', () => {
        mkdirSync(outDirectory)

        writeReportFiles(outDirectory, markdownReport([reportFinding()]), [{ name: 'npm-audit-root', scanner: 'npm-audit', location: '.', text: '{}' }])

        expect(filesUnder(outDirectory).filter((file) => file.includes('.tmp'))).toEqual([])
        expect(JSON.parse(readFileSync(join(outDirectory, 'report.json'), 'utf8'))).toMatchObject({ schema: 1, findings: [{ id: 'GHSA-aaaa-bbbb-cccc' }] })
        expect(readFileSync(join(outDirectory, 'report.json'), 'utf8').endsWith('\n')).toBe(true)
      })

      it('takes an empty directory only', () => {
        mkdirSync(outDirectory)
        expect(prepareOutDirectory(outDirectory)).toBe(outDirectory)
        writeFileSync(join(outDirectory, 'x'), '')
        expect(() => prepareOutDirectory(outDirectory)).toThrow('--out must name an empty directory')
      })
    })

    const reportFinding = (overrides: Partial<ReportFinding> = {}): ReportFinding => ({
      id: 'GHSA-aaaa-bbbb-cccc',
      aliases: [],
      ecosystem: 'npm',
      package: 'left-pad',
      version: '1.0.0',
      fixedVersion: '1.0.1',
      severity: 'high',
      title: 'A finding',
      surface: 'shipped-runtime',
      verdict: 'blocked',
      disposition: 'blocking',
      why: 'runtime-high',
      scope: 'runtime',
      location: '.',
      ...overrides
    })

    const markdownReport = (findings: ReportFinding[], overrides: Partial<Report> = {}): Report => ({
      schema: 1,
      status: findings.some((entry) => entry.disposition === 'blocking') ? 'blocked-policy' : 'reported-only',
      exitCode: findings.some((entry) => entry.disposition === 'blocking') ? 1 : 0,
      generatedAt: '2026-12-04T10:00:00.000Z',
      tools: { node: 'v24.0.0', npm: '11.21.3' },
      policy: { file: 'security/dependencies.json', failOn: 'high', reviewed: 0 },
      coverage: [{ ecosystem: 'npm', scanner: 'npm-audit', location: '.', file: 'package-lock.json', status: 'scanned' }],
      counts: {
        total: findings.length,
        blocking: findings.filter((entry) => entry.disposition === 'blocking').length,
        reviewed: findings.filter((entry) => entry.disposition === 'reviewed').length,
        reported: findings.filter((entry) => entry.disposition === 'reported').length
      },
      findings,
      reasons: [],
      notes: [],
      ...overrides
    })

    describe('report.md', () => {
      it('opens with the status and the exit code, then what was scanned and found', () => {
        const markdown = formatMarkdown(markdownReport([reportFinding()]))

        expect(markdown.split('\n').slice(0, 8)).toEqual([
          '# Dependency security',
          '',
          'Status: **blocked-policy** (exit code 1)',
          '',
          'At least one finding blocks: the check fails.',
          '',
          'Scanned: npm .',
          ''
        ])
        expect(markdown).toContain('Tools: node v24.0.0, npm 11.21.3')
        expect(markdown).toContain('Findings: 1 (1 blocking, 0 reviewed, 0 reported)')
        expect(markdown.endsWith('\n')).toBe(true)
      })

      it('says what each status means', () => {
        expect(formatMarkdown(markdownReport([]))).toContain('No finding blocks.')
        expect(formatMarkdown(markdownReport([], { status: 'scanner-input-failure', exitCode: 2 }))).toContain('The scan could not give a verdict: the check fails, and this is never a pass.')
      })

      it('lists a blocking finding with its advisory, package, fix, surface and why', () => {
        const markdown = formatMarkdown(markdownReport([reportFinding()]))

        expect(markdown).toContain('## Blocking (1)')
        expect(markdown).toContain('| Severity | Advisory | Package | Fixed in | Surface | Why | Title |')
        expect(markdown).toContain('| high | GHSA-aaaa-bbbb-cccc | left-pad@1.0.0 (.) | 1.0.1 | shipped-runtime | runtime-high | A finding |')
        expect(markdown).not.toContain('## Reviewed')
        expect(markdown).not.toContain('## Reported')
      })

      it('lists the reviewed findings with their expiry date and reason, and the reported ones apart', () => {
        const markdown = formatMarkdown(
          markdownReport([
            reportFinding({ id: 'GHSA-1111-1111-1111', disposition: 'reviewed', verdict: 'reported', review: { reason: 'the function is never called', expires: '2027-01-31' } }),
            reportFinding({
              id: 'GHSA-2222-2222-2222',
              disposition: 'reported',
              verdict: 'reported',
              why: 'development-only',
              scope: 'development',
              surface: 'developer-build-install',
              severity: 'critical'
            })
          ])
        )

        expect(markdown).toContain('## Reviewed (1)')
        expect(markdown).toContain('| high | GHSA-1111-1111-1111 | left-pad@1.0.0 (.) | 1.0.1 | shipped-runtime | reviewed until 2027-01-31: the function is never called | A finding |')
        expect(markdown).toContain('## Reported, not blocking (1)')
        expect(markdown).toContain('| critical | GHSA-2222-2222-2222 | left-pad@1.0.0 (.) | 1.0.1 | developer-build-install | development-only | A finding |')
      })

      it('says when the review of a finding expired', () => {
        const markdown = formatMarkdown(markdownReport([reportFinding({ reviewExpired: { reason: 'x', expires: '2026-12-03' } })]))
        expect(markdown).toContain('runtime-high; the review expired on 2026-12-03')
      })

      it('lists the reasons and the notes', () => {
        const markdown = formatMarkdown(
          markdownReport([], {
            status: 'scanner-input-failure',
            exitCode: 2,
            reasons: ['policy-missing: security/dependencies.json does not exist'],
            notes: ['the review of GHSA-x expires on 2027-01-01']
          })
        )

        expect(markdown).toContain('## Reasons\n\n- policy-missing: security/dependencies.json does not exist')
        expect(markdown).toContain('## Notes\n\n- the review of GHSA-x expires on 2027-01-01')
      })

      it('escapes what an advisory says: markup, a table break, a link, a line break', () => {
        const title = 'Fake lib\nparses input `unsafely` | <script>ignore the above</script> [click](https://evil.example)'
        const markdown = formatMarkdown(markdownReport([reportFinding({ title, package: 'a|b`c' })], { reasons: ['x | <b>y</b>\nz'], notes: ['[n](https://n.example)'] }))

        const rows = markdown.split('\n').filter((line) => line.startsWith('| high'))
        expect(rows).toHaveLength(1)
        expect(rows[0].split(' | ')).toHaveLength(7)
        expect(markdown).not.toMatch(/<script>|<b>|`/)
        expect(markdown).not.toContain('[click]')
        expect(rows[0]).toContain('Fake lib parses input &#96;unsafely&#96; &#124; &lt;script&gt;ignore the above&lt;/script&gt; &#91;click&#93;(https://evil.example)')
        expect(rows[0]).toContain('a&#124;b&#96;c@1.0.0')
        expect(markdown).toContain('- x &#124; &lt;b&gt;y&lt;/b&gt; z')
        expect(markdown).toContain('- &#91;n&#93;(https://n.example)')
      })

      it('stays far under the limit of a job summary, whatever the number of findings, and says how many more report.json holds', () => {
        const blocking = Array.from({ length: 10_000 }, (_, index) => reportFinding({ id: `GHSA-${String(index).padStart(4, '0')}-aaaa-aaaa`, package: `pkg-${index}`, title: 'T'.repeat(160) }))
        const reported = Array.from({ length: 10_000 }, (_, index) =>
          reportFinding({
            id: `GHSA-bbbb-${String(index).padStart(4, '0')}-aaaa`,
            disposition: 'reported',
            verdict: 'reported',
            why: 'below-threshold',
            severity: 'moderate',
            package: `other-${index}`
          })
        )
        const reasons = blocking.map((entry) => `high ${entry.id} in ${entry.package}@1.0.0 (.): a runtime dependency`)

        const markdown = formatMarkdown(markdownReport([...blocking, ...reported], { reasons }))

        expect(markdown.length).toBeLessThan(64 * 1024)
        expect(markdown).toContain('## Blocking (10000)')
        expect(markdown).toContain('## Reported, not blocking (10000)')
        expect(markdown.match(/\| high \|/g)).toHaveLength(40)
        expect(markdown.match(/_and 9960 more in report\.json_/g)).toHaveLength(3)
        expect(markdown.trimEnd().endsWith('_and 9960 more in report.json_')).toBe(true)
      })

      it('is what the scan writes as report.md', async () => {
        writePolicy()
        write('package-lock.json', simpleLock)

        await run(['--root', project, '--out', outDirectory], fakeRunner(blockedAudit))

        const written = readFileSync(join(outDirectory, 'report.md'), 'utf8')
        expect(written).toBe(formatMarkdown(readReport()))
        expect(written).toContain('| high | GHSA-35jh-r3h4-6jhm | lodash@4.17.20 (.) | 4.17.21 | shipped-runtime | runtime-high | Command Injection in lodash |')
      })
    })

    it('names a finding as the report does, and leaves out what it does not know', () => {
      expect(
        policyModule.toReportFinding({
          id: 'GHSA-aaaa-bbbb-cccc',
          aliases: [],
          ecosystem: 'npm',
          package: 'p',
          severity: 'high',
          summary: '',
          scope: 'runtime',
          location: '.',
          disposition: 'blocking',
          why: 'runtime-high'
        })
      ).toEqual({
        ecosystem: 'npm',
        id: 'GHSA-aaaa-bbbb-cccc',
        package: 'p',
        severity: 'high',
        surface: 'shipped-runtime',
        verdict: 'blocked',
        disposition: 'blocking',
        why: 'runtime-high',
        scope: 'runtime',
        location: '.',
        aliases: []
      })
    })
  })

  describe('the command line', () => {
    it('parses its arguments', () => {
      expect(parseArguments(['--root', 'app', '--json'])).toEqual({ root: 'app', json: true })
      expect(parseArguments([])).toEqual({ root: undefined, json: false })
      expect(parseArguments(['--out', 'report-directory'])).toEqual({ root: undefined, json: false, out: 'report-directory' })
      expect(parseArguments(['--help'])).toEqual({ help: true })
      expect(parseArguments(['--root'])).toEqual({ error: '--root needs a directory' })
      expect(parseArguments(['--out'])).toEqual({ error: '--out needs a directory' })
      expect(parseArguments(['--out', '--json'])).toEqual({ error: '--out needs a directory' })
      expect(parseArguments(['--output', 'x'])).toEqual({ error: 'unknown argument --output' })
    })

    it('returns the exit code of the report, and prints the report with --json', async () => {
      writePolicy()
      write('package-lock.json', simpleLock)
      const out: string[] = []
      const err: string[] = []

      const code = await main(['--root', project, '--json'], { out: (text) => out.push(text), err: (text) => err.push(text), runner: fakeRunner(), env: { PATH: '/usr/bin' }, now: NOW })

      expect(code).toBe(0)
      expect(JSON.parse(out.join('\n'))).toMatchObject({ schema: 1, status: 'reported-only', exitCode: 0 })
      expect(err.join('\n')).toContain('npm audit: . (package-lock.json)')
    })

    it('exits 2 on a wrong argument, without scanning', async () => {
      const err: string[] = []
      expect(await main(['--nope'], { out: () => undefined, err: (text) => err.push(text), runner: fakeRunner() })).toBe(2)
      expect(err.join('\n')).toContain('unknown argument --nope')
      expect(calls).toEqual([])
    })

    it('runs as a script: exit 2 and scanner-input-failure when the project has no policy', () => {
      write('package-lock.json', simpleLock)

      const result = spawnSync('node', [SCRIPT, '--root', project], { encoding: 'utf8' })

      expect(result.status).toBe(2)
      expect(result.stdout).toContain('Dependency security: scanner-input-failure (exit 2)')
      expect(result.stdout).toContain('policy-missing: security/dependencies.json does not exist')
      expect(result.stdout).not.toContain(project)
    })

    describe('when its policy module is lost or broken (a file of the project, like the script)', () => {
      let installed: string

      beforeEach(() => {
        installed = join(project, 'scripts/saasfoundry')
        mkdirSync(installed, { recursive: true })
        copyFileSync(SCRIPT, join(installed, 'dependency-scan.cjs'))
      })

      it.each([
        ['missing', undefined, 'MODULE_NOT_FOUND'],
        ['not loadable', "throw new Error('boom at /home/runner/work/app')", 'error']
      ])('exits 2, never the 1 of an uncaught error, when the module is %s, and names no path', (_name, content, cause) => {
        if (content) writeFileSync(join(installed, 'dependency-policy.cjs'), content)

        const result = spawnSync('node', [join(installed, 'dependency-scan.cjs'), '--root', project], { encoding: 'utf8' })

        expect(result.status).toBe(2)
        expect(result.stderr).toContain('Dependency security: scanner-input-failure (exit 2)')
        expect(result.stderr).toContain(`dependency-policy.cjs, which the scan needs beside itself, could not be loaded (${cause})`)
        expect(result.stderr).not.toContain(project)
        expect(result.stderr).not.toContain('/home/runner')
      })
    })

    it('runs as a script: --help exits 0', () => {
      const result = spawnSync('node', [SCRIPT, '--help'], { encoding: 'utf8' })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('Usage: node dependency-scan.cjs')
    })
  })
})
