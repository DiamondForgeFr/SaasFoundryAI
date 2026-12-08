import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import Ajv from 'ajv'
import { load } from 'js-yaml'

import { spawnSync } from '../../helpers/bounded-child'
import {
  DEPENDENCY_REPORT_ARTIFACT_GLOB,
  DEPENDENCY_REPORT_FILE,
  DEPENDENCY_REPORT_FORMAT,
  DEPENDENCY_REPORT_SCHEMA,
  DEPENDENCY_SECURITY_TEMPLATES,
  dependencySecurityTemplatePath,
  renderDependencySecurityWorkflow
} from '../../../installers/dependency-security'
import {
  LODASH_HIGH,
  LODASH_MODERATE,
  MINIMIST_CRITICAL,
  PUBLISHED_TEXT_OSV,
  Policy,
  Report,
  ReportFinding,
  Runner,
  RunnerResult,
  SECURITY_DIR,
  auditReport,
  auditVulnerability,
  calledFinding,
  defaultPolicy,
  govulncheckStream,
  importedFinding,
  importedOsv,
  policyModule,
  scanModule
} from './dependency-scan.fixtures'

const { main, runScan } = scanModule

const NOW = new Date('2026-12-04T10:00:00Z')
const SCRIPT = resolve(SECURITY_DIR, 'dependency-scan.cjs')
const SCHEMA_FILE = resolve(SECURITY_DIR, 'dependency-report.schema.json')

const schema = JSON.parse(readFileSync(SCHEMA_FILE, 'utf8')) as Record<string, unknown>
const ajv = new Ajv({ allErrors: true })
const validate = ajv.compile(schema)

/** What a report breaks in the schema, one line each; empty when it validates. */
function problems(report: unknown): string[] {
  validate(report)
  return (validate.errors ?? []).map((error) => `${error.instancePath || '/'} ${error.message}`)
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

type Override = (command: string, args: string[]) => Partial<RunnerResult> | undefined

/** A runner that answers as a healthy machine does, unless `override` answers the call first. */
const fakeRunner =
  (override: Override = () => undefined): Runner =>
  async (command, args) => {
    const name = basename(command)
    const custom = override(name, args)
    if (custom) return { code: 0, signal: null, stdout: '', stderr: '', ...custom }
    if (name === 'npm' && args[0] === '--version') return ok('11.21.3\n')
    if (name === 'npm' && args[0] === 'audit') return ok(auditReport())
    if (name === 'go' && args[0] === 'env') return ok('go1.27.1\n')
    if (name === 'go' && args[0] === 'install') return ok('')
    if (name === 'govulncheck') return ok(govulncheckStream())
    throw new Error(`unexpected command ${name} ${args.join(' ')}`)
  }

const lodashHigh = ok(auditReport({ lodash: auditVulnerability('lodash', [LODASH_HIGH], ['node_modules/lodash']) }), { code: 1 })
const onAudit =
  (answer: Partial<RunnerResult>): Override =>
  (command, args) =>
    command === 'npm' && args[0] === 'audit' ? answer : undefined

type Write = (path: string, content: unknown) => void

const npmProject = (write: Write, policy: Partial<Policy> = {}) => {
  write('security/dependencies.json', defaultPolicy(policy))
  write('package.json', { name: 'app', dependencies: { lodash: '4.17.20' } })
  write('package-lock.json', simpleLock)
}
const goProject = (write: Write, policy: Partial<Policy> = {}) => {
  write('security/dependencies.json', defaultPolicy(policy))
  write('go.mod', 'module example.com/app\n\ngo 1.21\n')
}

interface Scenario {
  name: string
  setup: (write: Write) => void
  override?: Override
  runner?: Runner
  status: string
  exitCode: number
}

const goStream = (findings: Array<Record<string, unknown>>) => govulncheckStream({ osvs: [PUBLISHED_TEXT_OSV, importedOsv], findings })

const scenarios: Scenario[] = [
  { name: 'nothing found', setup: (write) => npmProject(write), status: 'reported-only', exitCode: 0 },
  { name: 'a high runtime finding', setup: (write) => npmProject(write), override: onAudit(lodashHigh), status: 'blocked-policy', exitCode: 1 },
  {
    name: 'findings that are only reported (development-only, below the threshold)',
    setup: (write) => npmProject(write),
    override: onAudit(
      ok(
        auditReport({
          minimist: auditVulnerability('minimist', [MINIMIST_CRITICAL], ['node_modules/minimist']),
          lodash: auditVulnerability('lodash', [LODASH_MODERATE], ['node_modules/lodash'])
        }),
        { code: 1 }
      )
    ),
    status: 'reported-only',
    exitCode: 0
  },
  {
    name: 'a reviewed finding',
    setup: (write) => npmProject(write, { reviewed: [{ advisory: 'GHSA-35jh-r3h4-6jhm', reason: 'the template function is never called', expires: '2026-12-31' }] }),
    override: onAudit(lodashHigh),
    status: 'reported-only',
    exitCode: 0
  },
  {
    name: 'a review that expired',
    setup: (write) => npmProject(write, { reviewed: [{ advisory: 'GHSA-35jh-r3h4-6jhm', reason: 'the template function is never called', expires: '2026-12-03' }] }),
    override: onAudit(lodashHigh),
    status: 'blocked-policy',
    exitCode: 1
  },
  {
    name: 'a Go vulnerability the code calls',
    setup: (write) => goProject(write),
    override: (command) => (command === 'govulncheck' ? ok(goStream([calledFinding])) : undefined),
    status: 'blocked-policy',
    exitCode: 1
  },
  {
    name: 'a Go vulnerability the code only imports',
    setup: (write) => goProject(write),
    override: (command) => (command === 'govulncheck' ? ok(goStream([importedFinding])) : undefined),
    status: 'reported-only',
    exitCode: 0
  },
  { name: 'no policy file', setup: (write) => write('package-lock.json', simpleLock), status: 'scanner-input-failure', exitCode: 2 },
  {
    name: 'an invalid policy',
    setup: (write) => {
      write('security/dependencies.json', { version: 1, failOn: 'medium' })
      write('package-lock.json', simpleLock)
    },
    status: 'scanner-input-failure',
    exitCode: 2
  },
  {
    name: 'nothing to scan',
    setup: (write) => {
      write('security/dependencies.json', defaultPolicy())
      write('package.json', { name: 'app' })
    },
    status: 'scanner-input-failure',
    exitCode: 2
  },
  {
    name: 'a package.json that declares dependencies and has no lockfile',
    setup: (write) => {
      write('security/dependencies.json', defaultPolicy())
      write('package.json', { name: 'app', dependencies: { lodash: '4.17.20' } })
    },
    status: 'scanner-input-failure',
    exitCode: 2
  },
  {
    name: 'a lockfile older than version 2',
    setup: (write) => {
      write('security/dependencies.json', defaultPolicy())
      write('package-lock.json', { lockfileVersion: 1, dependencies: {} })
    },
    status: 'scanner-input-failure',
    exitCode: 2
  },
  {
    name: 'another npm than the pinned one',
    setup: (write) => npmProject(write),
    override: (command, args) => (command === 'npm' && args[0] === '--version' ? ok('10.9.2\n') : undefined),
    status: 'scanner-input-failure',
    exitCode: 2
  },
  {
    name: 'another govulncheck than the pinned one',
    setup: (write) => goProject(write),
    override: (command) => (command === 'govulncheck' ? ok(govulncheckStream({ version: 'v1.9.0' })) : undefined),
    status: 'scanner-input-failure',
    exitCode: 2
  },
  {
    name: 'a registry that refuses the audit',
    setup: (write) => npmProject(write),
    override: onAudit(
      ok(
        JSON.stringify({
          message: 'request to https://registry.npmjs.org/-/npm/v1/security/audits/quick failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org',
          error: { summary: '', detail: '' }
        }),
        { code: 1 }
      )
    ),
    status: 'scanner-input-failure',
    exitCode: 2
  },
  { name: 'an audit that times out', setup: (write) => npmProject(write), override: onAudit(ok('', { code: null, error: 'timeout' })), status: 'scanner-input-failure', exitCode: 2 },
  { name: 'an audit that prints no JSON', setup: (write) => npmProject(write), override: onAudit(ok('npm ERR! boom', { code: 1 })), status: 'scanner-input-failure', exitCode: 2 },
  {
    name: 'a runner that crashes',
    setup: (write) => npmProject(write),
    runner: async () => {
      throw new Error('boom at /home/runner/work/app/x.js')
    },
    status: 'scanner-input-failure',
    exitCode: 2
  },
  {
    name: 'a blocking finding and a scanner that could not run',
    setup: (write) => {
      npmProject(write)
      write('go.mod', 'module example.com/app\n')
    },
    override: (command, args) => (command === 'npm' && args[0] === 'audit' ? lodashHigh : command === 'go' && args[0] === 'install' ? ok('', { code: 1 }) : undefined),
    status: 'scanner-input-failure',
    exitCode: 2
  }
]

describe('the schema of the report', () => {
  let workDirectory: string
  let project: string
  let outDirectory: string

  beforeEach(() => {
    workDirectory = mkdtempSync(join(tmpdir(), 'sf-dependency-report-'))
    project = join(workDirectory, 'project')
    outDirectory = join(workDirectory, 'out')
    mkdirSync(project)
  })

  afterEach(() => {
    rmSync(workDirectory, { recursive: true, force: true })
  })

  const write: Write = (path, content) => {
    const file = join(project, path)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`)
  }

  const readReport = (directory = outDirectory): Report => JSON.parse(readFileSync(join(directory, 'report.json'), 'utf8')) as Report

  it('is a schema ajv accepts in strict mode, and the harness ships it', () => {
    expect(() => new Ajv({ strict: true, allErrors: true }).compile(schema)).not.toThrow()
    expect(DEPENDENCY_SECURITY_TEMPLATES.reportSchema.target).toBe(DEPENDENCY_REPORT_SCHEMA)
    expect(readFileSync(dependencySecurityTemplatePath('reportSchema'), 'utf8')).toBe(readFileSync(SCHEMA_FILE, 'utf8'))
  })

  describe('every path of the scan writes a report that validates', () => {
    it.each(scenarios)('$name: $status, exit $exitCode', async (scenario) => {
      scenario.setup(write)

      const code = await main(['--root', project, '--out', outDirectory], {
        out: () => undefined,
        err: () => undefined,
        runner: scenario.runner ?? fakeRunner(scenario.override),
        env: { PATH: '/usr/bin' },
        now: NOW
      })

      const report = readReport()
      expect(problems(report)).toEqual([])
      expect(report).toMatchObject({ schema: 1, status: scenario.status, exitCode: scenario.exitCode })
      expect(code).toBe(scenario.exitCode)
      expect(readFileSync(join(outDirectory, 'report.md'), 'utf8')).toContain(`Status: **${scenario.status}** (exit code ${scenario.exitCode})`)
      for (const entry of report.raw ?? []) expect(existsSync(join(outDirectory, entry.file))).toBe(true)
    })

    it('holds the publication day of a Go advisory, in the day format MoltenTerm reads', async () => {
      goProject(write)
      await main(['--root', project, '--out', outDirectory], {
        out: () => undefined,
        err: () => undefined,
        runner: fakeRunner((command) => (command === 'govulncheck' ? ok(goStream([calledFinding])) : undefined)),
        env: {},
        now: NOW
      })

      expect(readReport().findings[0]).toMatchObject({ id: 'GO-2021-0113', published: '2021-10-06', surface: 'shipped-runtime', verdict: 'blocked' })
    })
  })

  describe('a scan that cannot even start', () => {
    let installed: string

    beforeEach(() => {
      installed = join(project, 'scripts/saasfoundry')
      mkdirSync(installed, { recursive: true })
      copyFileSync(SCRIPT, join(installed, 'dependency-scan.cjs'))
    })

    it.each([
      ['missing', undefined, 'MODULE_NOT_FOUND'],
      ['not loadable', "throw new Error('boom at /home/runner/work/app')", 'error']
    ])('writes a valid scanner-input-failure report, exit 2, when its policy module is %s', (_name, content, cause) => {
      if (content) writeFileSync(join(installed, 'dependency-policy.cjs'), content)

      const result = spawnSync('node', [join(installed, 'dependency-scan.cjs'), '--root', project, '--out', outDirectory], { encoding: 'utf8' })

      expect(result.status).toBe(2)
      const report = readReport()
      expect(problems(report)).toEqual([])
      expect(report).toMatchObject({ status: 'scanner-input-failure', exitCode: 2, findings: [], coverage: [] })
      expect(report.reasons).toEqual([`policy-module: dependency-policy.cjs, which the scan needs beside itself, could not be loaded (${cause})`])
      expect(readFileSync(join(outDirectory, 'report.md'), 'utf8')).toContain('policy-module')
      for (const text of [JSON.stringify(report), readFileSync(join(outDirectory, 'report.md'), 'utf8')]) {
        expect(text).not.toContain(project)
        expect(text).not.toContain('/home/runner')
      }
    })

    it('writes the report of a crash of the script, with the message cleaned and no path', () => {
      scanModule.writeFailureReport(outDirectory, 'internal-error: boom at [path]')

      const report = readReport()
      expect(problems(report)).toEqual([])
      expect(report).toMatchObject({ status: 'scanner-input-failure', exitCode: 2, reasons: ['internal-error: boom at [path]'] })
      expect(readdirSync(outDirectory).sort()).toEqual(['report.json', 'report.md'])
    })

    it('leaves a report that is already there alone', () => {
      mkdirSync(outDirectory)
      writeFileSync(join(outDirectory, 'report.json'), '{"already":"here"}\n')

      scanModule.writeFailureReport(outDirectory, 'internal-error: boom')

      expect(readFileSync(join(outDirectory, 'report.json'), 'utf8')).toBe('{"already":"here"}\n')
    })
  })

  describe('the step of the workflow that writes a report when the scan wrote none', () => {
    interface Step {
      name?: string
      run?: string
      if?: string
      shell?: string
    }
    const stepRun = async (): Promise<string> => {
      const workflow = load(await renderDependencySecurityWorkflow({ mainBranch: 'master', workingBranch: 'develop' })) as { jobs: Record<string, { steps: Step[] }> }
      const step = Object.values(workflow.jobs)[0].steps.find((candidate) => candidate.name === 'Write a report if the scan wrote none')
      expect(step?.shell).toBe('bash')
      return step?.run ?? ''
    }
    const runStep = async (temp: string) => spawnSync('bash', ['-eo', 'pipefail', '-c', await stepRun()], { cwd: project, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: temp } })

    it('writes a report.json that validates, and a report.md that says the scan could not give a verdict', async () => {
      const temp = join(workDirectory, 'runner-temp')
      mkdirSync(temp)

      const result = await runStep(temp)

      expect(result.status).toBe(0)
      const report = readReport(join(temp, 'dependency-security'))
      expect(problems(report)).toEqual([])
      expect(report).toMatchObject({ schema: 1, status: 'scanner-input-failure', exitCode: 2, findings: [], coverage: [] })
      expect(report.reasons).toHaveLength(1)
      const markdown = readFileSync(join(temp, 'dependency-security', 'report.md'), 'utf8')
      expect(markdown).toContain('Status: **scanner-input-failure** (exit code 2)')
      expect(markdown).toContain(report.reasons[0])
    })

    it('leaves the report the scan wrote alone', async () => {
      const temp = join(workDirectory, 'runner-temp')
      mkdirSync(join(temp, 'dependency-security'), { recursive: true })
      writeFileSync(join(temp, 'dependency-security', 'report.json'), '{"the":"scan"}\n')

      const result = await runStep(temp)

      expect(result.status).toBe(0)
      expect(readFileSync(join(temp, 'dependency-security', 'report.json'), 'utf8')).toBe('{"the":"scan"}\n')
      expect(existsSync(join(temp, 'dependency-security', 'report.md'))).toBe(false)
    })
  })

  describe('what the schema refuses', () => {
    let valid: Report

    beforeEach(async () => {
      npmProject(write)
      await main(['--root', project, '--out', outDirectory], { out: () => undefined, err: () => undefined, runner: fakeRunner(onAudit(lodashHigh)), env: {}, now: NOW })
      valid = readReport()
      expect(problems(valid)).toEqual([])
    })

    const withFinding = (change: Partial<ReportFinding> | Record<string, unknown>) => ({ ...valid, findings: [{ ...valid.findings[0], ...change }, ...valid.findings.slice(1)] })

    it.each([
      ['an absolute location', { location: '/home/runner/work/app' }],
      ['a location that leaves the project', { location: '../elsewhere' }],
      ['a location with a drive letter', { location: 'C:\\work\\app' }],
      ['a location with a file: URL', { location: 'file:///work/app' }],
      ['a location in the home directory', { location: '~/app' }],
      ['an absolute path in a lockfile path', { paths: ['/opt/app/node_modules/lodash'] }],
      ['a field the schema does not know', { token: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaa' }],
      ['an advisory id that is not an identifier', { id: 'GO-2099-0002; rm -rf /' }],
      ['a verdict that contradicts the disposition', { verdict: 'reported' }],
      ['a severity that is not one of the scale', { severity: 'medium' }],
      ['a surface MoltenTerm does not read from us', { surface: 'somewhere' }],
      ['a publication date that is not a day', { published: '2021-10-06T17:51:21Z' }]
    ])('a finding with %s', (_name, change) => {
      expect(problems(withFinding(change)).length).toBeGreaterThan(0)
    })

    it.each([
      ['a status that is not one of the three', { status: 'blocked' }],
      ['the status of the first version of this report', { status: 'pass' }],
      ['an exit code that does not go with the status', { exitCode: 0 }],
      ['an exit code that is not 0, 1 or 2', { exitCode: 3 }],
      ['another schema version', { schema: 2 }],
      ['a field the schema does not know', { error: 'x' }],
      ['an absolute path in the coverage', { coverage: [{ ecosystem: 'npm', scanner: 'npm-audit', location: '/abs', file: 'package-lock.json', status: 'scanned' }] }],
      ['a raw output outside raw/', { raw: [{ scanner: 'npm-audit', location: '.', file: '/tmp/npm-audit.json' }] }]
    ])('a report with %s', (_name, change) => {
      expect(problems({ ...valid, ...change }).length).toBeGreaterThan(0)
    })

    it.each(['findings', 'reasons', 'status', 'exitCode', 'coverage', 'generatedAt', 'schema'])('a report with no %s', (key) => {
      expect(problems(Object.fromEntries(Object.entries(valid).filter(([name]) => name !== key))).length).toBeGreaterThan(0)
    })

    it('a reviewed finding with no review', () => {
      expect(valid.findings[0]).not.toHaveProperty('review')
      expect(problems(withFinding({ disposition: 'reviewed', verdict: 'reported' })).length).toBeGreaterThan(0)
    })
  })

  // MoltenTerm reads the report to find which advisories failed a check (`pkg/molten/secfix/advisories.go`, the moltenterm reader). This is
  // that reader's rule, written out: a finding counts only with `verdict: "blocked"`, and when none does, a report whose status is
  // `blocked-policy` stands for all of them. Our first report named these `disposition: "blocking"` and `status: "blocked"`, which
  // that reader takes for no advisory at all.
  describe('the contract with the reader of MoltenTerm', () => {
    const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
    const MOLTENTERM_SURFACES = ['shipped-runtime', 'developer-build-install', 'docs-only', 'needs-review']
    const MOLTENTERM_STATUSES = ['reported-only', 'blocked-policy', 'scanner-input-failure']

    interface Reading {
      status: string
      advisories: Array<{ id: string; package: string; version: string; fixed: string; severity: string; summary: string; surface: string; published: string }>
    }

    function readLikeMoltenTerm(report: Record<string, unknown>): Reading {
      expect(report).toHaveProperty('schema')
      expect(report).toHaveProperty('findings') // the two keys its format detection looks for
      const all: Reading['advisories'] = []
      const blocked: Reading['advisories'] = []
      for (const finding of report.findings as Array<Record<string, string | undefined>>) {
        if (!finding.id || finding.id.length > 64 || !ID.test(finding.id)) continue
        const advisory = {
          id: finding.id,
          package: finding.package ?? '',
          version: finding.version ?? '',
          fixed: finding.fixedVersion ?? '',
          severity: finding.severity ?? '',
          summary: finding.title ?? '',
          surface: MOLTENTERM_SURFACES.includes(finding.surface ?? '') ? (finding.surface as string) : '',
          published: /^\d{4}-\d{2}-\d{2}$/.test(finding.published ?? '') ? (finding.published as string) : ''
        }
        all.push(advisory)
        if (finding.verdict === 'blocked') blocked.push(advisory)
      }
      return { status: String(report.status), advisories: blocked.length === 0 && report.status === 'blocked-policy' ? all : blocked }
    }

    const scan = async (setup: () => void, override?: Override) => {
      setup()
      return (await runScan({ root: project, now: NOW, env: {}, runner: fakeRunner(override) })).report as unknown as Record<string, unknown>
    }

    it('reads the blocking npm advisory of a blocked report, with its fix, title and surface', async () => {
      const reading = readLikeMoltenTerm(await scan(() => npmProject(write), onAudit(lodashHigh)))

      expect(reading.status).toBe('blocked-policy')
      expect(reading.advisories).toEqual([
        {
          id: 'GHSA-35jh-r3h4-6jhm',
          package: 'lodash',
          version: '4.17.20',
          fixed: '4.17.21',
          severity: 'high',
          summary: 'Command Injection in lodash',
          surface: 'shipped-runtime',
          published: ''
        }
      ])
    })

    it('reads the blocking Go advisory, with the day it was published', async () => {
      const reading = readLikeMoltenTerm(
        await scan(
          () => goProject(write),
          (command) => (command === 'govulncheck' ? ok(goStream([calledFinding])) : undefined)
        )
      )

      expect(reading.advisories).toEqual([
        {
          id: 'GO-2021-0113',
          package: 'golang.org/x/text',
          version: '0.3.5',
          fixed: '0.3.7',
          severity: 'unknown',
          summary: 'Out-of-bounds read in golang.org/x/text/language',
          surface: 'shipped-runtime',
          published: '2021-10-06'
        }
      ])
    })

    it('reads no advisory from a report that only reports, a reviewed finding included', async () => {
      const reading = readLikeMoltenTerm(await scan(() => npmProject(write, { reviewed: [{ advisory: 'GHSA-35jh-r3h4-6jhm', reason: 'never called', expires: '2026-12-31' }] }), onAudit(lodashHigh)))

      expect(reading).toEqual({ status: 'reported-only', advisories: [] })
    })

    it('reads no advisory from a scan that could not run, and says so with the status MoltenTerm knows', async () => {
      const reading = readLikeMoltenTerm(await scan(() => write('package-lock.json', simpleLock)))

      expect(reading).toEqual({ status: 'scanner-input-failure', advisories: [] })
    })

    it('uses the status names of MoltenTerm, and surfaces and verdicts it knows, for every finding', async () => {
      npmProject(write)
      for (const override of [onAudit(lodashHigh), onAudit(ok(auditReport({ minimist: auditVulnerability('minimist', [MINIMIST_CRITICAL], ['node_modules/minimist']) }), { code: 1 }))]) {
        const report = (await runScan({ root: project, now: NOW, env: {}, runner: fakeRunner(override) })).report
        expect(MOLTENTERM_STATUSES).toContain(report.status)
        for (const finding of report.findings) {
          expect(MOLTENTERM_SURFACES).toContain(finding.surface)
          expect(['blocked', 'reported']).toContain(finding.verdict)
          expect(finding.id).toMatch(ID)
        }
        const blocking = report.findings.filter((finding) => finding.verdict === 'blocked')
        expect(blocking.length).toBe(report.counts.blocking)
        for (const finding of blocking) {
          expect(finding.fixedVersion).toBeTruthy()
          expect(finding.title).toBeTruthy()
        }
      }
    })

    it('maps the scope of a dependency to the surface MoltenTerm names', () => {
      expect(policyModule.SURFACES).toEqual({ runtime: 'shipped-runtime', development: 'developer-build-install', documentation: 'docs-only' })
    })

    it('is found by the declaration the harness gives: the artifact glob, the file at its root and the format', () => {
      expect(DEPENDENCY_REPORT_ARTIFACT_GLOB).toBe('dependency-security-*')
      expect(DEPENDENCY_REPORT_FILE).toBe('report.json')
      expect(DEPENDENCY_REPORT_FORMAT).toBe('moltenterm')
    })
  })
})
