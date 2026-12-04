import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'

import { spawnSync } from '../../helpers/bounded-child'
import {
  LODASH_HIGH,
  LODASH_MODERATE,
  MARKED_HIGH,
  MINIMIST_CRITICAL,
  Policy,
  Report,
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
  scanModule
} from './dependency-scan.fixtures'

const { discover, formatSummary, main, parseArguments, runScan } = scanModule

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
  let calls: Call[]

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'sf-dependency-scan-'))
    calls = []
  })

  afterEach(() => {
    rmSync(project, { recursive: true, force: true })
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

      expect(report).toMatchObject({ schema: 1, status: 'pass', exitCode: 0, reasons: [], counts: { total: 0, blocking: 0 } })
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

      expect(report).toMatchObject({ status: 'blocked', exitCode: 1, counts: { total: 2, blocking: 1, reported: 1 } })
      expect(report.reasons).toEqual(['high GHSA-35jh-r3h4-6jhm in lodash@4.17.20 (.): a runtime dependency'])
      expect(report.findings[0]).toMatchObject({ id: 'GHSA-35jh-r3h4-6jhm', disposition: 'blocking', scope: 'runtime', fixed: '4.17.21' })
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

      expect(report).toMatchObject({ status: 'pass', exitCode: 0, counts: { total: 3, blocking: 0, reported: 3 } })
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

      expect(report).toMatchObject({ status: 'blocked', exitCode: 1 })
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

      expect(report).toMatchObject({ status: 'pass', exitCode: 0, counts: { blocking: 0, reviewed: 1 } })
      expect(report.findings[0]).toMatchObject({ disposition: 'reviewed', review: { reason: 'the template function is never called', expires: '2026-12-04' } })
    })

    it('blocks again once its expiry date is past', async () => {
      writePolicy({ reviewed: [{ advisory: 'GHSA-35jh-r3h4-6jhm', reason: 'the template function is never called', expires: '2026-12-03' }] })

      const { report } = await scan(fakeRunner(blockedAudit))

      expect(report).toMatchObject({ status: 'blocked', exitCode: 1, counts: { blocking: 1, reviewed: 0 } })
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

      expect(report).toMatchObject({ status: 'pass', exitCode: 0, tools: { go: 'go1.27.1', govulncheck: 'v1.10.0' } })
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

      expect(report).toMatchObject({ status: 'blocked', exitCode: 1 })
      expect(report.reasons).toEqual(['unknown GO-2021-0113 in golang.org/x/text@0.3.5 (.): called from the project code'])
    })

    it('only reports a vulnerability in a package the code imports without calling it', async () => {
      const { report } = await scan(fakeRunner((call) => (call.command === 'govulncheck' ? ok(goOutput([importedFinding])) : undefined)))

      expect(report).toMatchObject({ status: 'pass', exitCode: 0, counts: { reported: 1 } })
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

      expect(report).toMatchObject({ status: 'pass', exitCode: 0 })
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
      expect(report.status).toBe('pass')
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

        expect(report).toMatchObject({ status: 'pass', exitCode: 0 })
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

      expect(report).toMatchObject({ status: 'pass', exitCode: 0 })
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

      expect(summary).toContain('Dependency security: blocked (exit 1)')
      expect(summary).toContain('Scanned: npm .')
      expect(summary).toContain('Blocking (1)')
      expect(summary).toContain('high GHSA-35jh-r3h4-6jhm lodash@4.17.20 [.] runtime-high, fixed in 4.17.21 - Command Injection in lodash')
    })
  })

  describe('the command line', () => {
    it('parses its arguments', () => {
      expect(parseArguments(['--root', 'app', '--json'])).toEqual({ root: 'app', json: true })
      expect(parseArguments([])).toEqual({ root: undefined, json: false })
      expect(parseArguments(['--help'])).toEqual({ help: true })
      expect(parseArguments(['--root'])).toEqual({ error: '--root needs a directory' })
      expect(parseArguments(['--out', 'x'])).toEqual({ error: 'unknown argument --out' })
    })

    it('returns the exit code of the report, and prints the report with --json', async () => {
      writePolicy()
      write('package-lock.json', simpleLock)
      const out: string[] = []
      const err: string[] = []

      const code = await main(['--root', project, '--json'], { out: (text) => out.push(text), err: (text) => err.push(text), runner: fakeRunner(), env: { PATH: '/usr/bin' }, now: NOW })

      expect(code).toBe(0)
      expect(JSON.parse(out.join('\n'))).toMatchObject({ schema: 1, status: 'pass', exitCode: 0 })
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
