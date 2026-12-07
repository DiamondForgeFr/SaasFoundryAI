import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { load } from 'js-yaml'

import {
  DEPENDENCY_POLICY_FILE,
  DEPENDENCY_REPORT_ARTIFACT_GLOB,
  DEPENDENCY_REPORT_FILE,
  DEPENDENCY_REPORT_FORMAT,
  DEPENDENCY_SCAN_SCRIPT,
  DEPENDENCY_SECURITY_NAME,
  DEPENDENCY_WORKFLOW_FILE,
  renderDependencySecurityWorkflow
} from '../../../installers/dependency-security'
import {
  REPORT_FORMATS,
  declarationProblems,
  describeDeclaration,
  harnessScanDeclaration,
  harnessScanInstalled,
  isValidGlob,
  parseDeclaration,
  sameDeclaration,
  scanRepositories,
  workflowRunsHarnessScan,
  type DependencyScanDeclaration
} from '../../../security/scan-declaration'

interface Step {
  name?: string
  uses?: string
  with?: Record<string, unknown>
}
interface Workflow {
  name: string
  jobs: Record<string, { name: string; steps: Step[] }>
}

const REPOSITORY_WORKFLOW = join(__dirname, '../../../../.github/workflows/dependency-security.yml')

/** `<workflow name> / <job name>`, the way a pull request lists the check. */
const checkNames = (workflow: Workflow): string[] => Object.values(workflow.jobs).map((job) => `${workflow.name} / ${job.name}`)

/** The glob of a declaration as MoltenTerm matches an artifact name: `*` stands for any text. */
const globMatches = (glob: string, name: string): boolean =>
  new RegExp(
    `^${glob
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`
  ).test(name)

describe('the declaration of the harness scan (#1386, AC-2)', () => {
  it('declares the check the installed workflow produces, the report glob and the files that decide the verdict', () => {
    expect(harnessScanDeclaration()).toEqual({
      checks: ['Dependency security / Dependency security'],
      report: { artifact: 'dependency-security-*', file: 'report.json', format: 'moltenterm' },
      dependencyfiles: ['security/dependencies.json', 'scripts/saasfoundry/dependency-*.cjs']
    })
  })

  it('is built from the installer constants, so it cannot drift from them', () => {
    const declaration = harnessScanDeclaration()
    expect(declaration.checks).toEqual([`${DEPENDENCY_SECURITY_NAME} / ${DEPENDENCY_SECURITY_NAME}`])
    expect(declaration.report).toEqual({ artifact: DEPENDENCY_REPORT_ARTIFACT_GLOB, file: DEPENDENCY_REPORT_FILE, format: DEPENDENCY_REPORT_FORMAT })
    expect(declaration.dependencyfiles).toContain(DEPENDENCY_POLICY_FILE)
  })

  it('shares its three report constants with the workflow ticket, under the names both tickets use', () => {
    expect([DEPENDENCY_REPORT_ARTIFACT_GLOB, DEPENDENCY_REPORT_FILE, DEPENDENCY_REPORT_FORMAT]).toEqual(['dependency-security-*', 'report.json', 'moltenterm'])
  })

  it('is one MoltenTerm accepts, and one the schema format list names', () => {
    expect(declarationProblems(harnessScanDeclaration())).toEqual([])
    expect(REPORT_FORMATS).toContain(harnessScanDeclaration().report?.format)
  })

  it('hands out a fresh object each time, so a caller cannot change what the next one gets', () => {
    const first = harnessScanDeclaration()
    first.checks.push('mutated')
    expect(harnessScanDeclaration().checks).toHaveLength(1)
  })

  it('names the check the workflow template renders, `<workflow name> / <job name>`', async () => {
    const workflow = load(await renderDependencySecurityWorkflow({ mainBranch: 'master', workingBranch: 'develop' })) as Workflow
    expect(checkNames(workflow)).toEqual(harnessScanDeclaration().checks)
  })

  it('names the check this repository`s own workflow produces', () => {
    const workflow = load(readFileSync(REPOSITORY_WORKFLOW, 'utf8')) as Workflow
    expect(checkNames(workflow)).toEqual(harnessScanDeclaration().checks)
  })

  it('declares the artifact glob exactly, dependency-security-*', () => {
    expect(harnessScanDeclaration().report?.artifact).toBe('dependency-security-*')
  })

  it('covers the script, its policy module and the policy file in dependencyfiles', () => {
    const globs = harnessScanDeclaration().dependencyfiles ?? []
    const covered = (path: string) => globs.some((glob) => globMatches(glob, path) || glob === path)
    for (const path of [DEPENDENCY_POLICY_FILE, DEPENDENCY_SCAN_SCRIPT, 'scripts/saasfoundry/dependency-policy.cjs']) expect(covered(path)).toBe(true)
    expect(covered('scripts/saasfoundry/other.cjs')).toBe(false)
  })

  /** The name the workflow's upload step gives the artifact, with the run number and attempt (expressions of the run) as numbers. */
  const uploadedArtifactName = (workflow: Workflow): string => {
    const upload = Object.values(workflow.jobs)
      .flatMap((job) => job.steps)
      .find((step) => step.uses?.startsWith('actions/upload-artifact'))
    expect(upload).toBeDefined()
    return String(upload?.with?.name).replace(/\$\{\{[^}]*\}\}/g, '7')
  }

  it("matches the glob with the upload step's artifact name", async () => {
    const workflow = load(await renderDependencySecurityWorkflow({ mainBranch: 'master', workingBranch: 'develop' })) as Workflow
    const name = uploadedArtifactName(workflow)
    expect(name).toMatch(/^dependency-security-/)
    expect(globMatches(harnessScanDeclaration().report?.artifact ?? '', name)).toBe(true)
  })

  it("matches the glob with the artifact name of this repository's own upload step", () => {
    const workflow = load(readFileSync(REPOSITORY_WORKFLOW, 'utf8')) as Workflow
    expect(globMatches(harnessScanDeclaration().report?.artifact ?? '', uploadedArtifactName(workflow))).toBe(true)
  })

  it('does not match an artifact the workflow would not upload', () => {
    expect(globMatches(harnessScanDeclaration().report?.artifact ?? '', 'other-report-7-1')).toBe(false)
  })
})

describe('declarationProblems, a mirror of MoltenTerm`s Declaration.Problems (#1386, AC-1)', () => {
  const valid = (overrides: Partial<DependencyScanDeclaration> = {}): DependencyScanDeclaration => ({ checks: ['Scan / Scan'], ...overrides })

  it('accepts a declaration with checks only, and one with everything', () => {
    expect(declarationProblems(valid())).toEqual([])
    expect(declarationProblems(valid({ report: { artifact: 'a-*', file: 'out/report.json', format: 'osv' }, dependencyfiles: ['go.sum', 'policy/*.json'] }))).toEqual([])
  })

  it.each([
    ['no check', valid({ checks: [] }), ['checks must name at least one check']],
    ['a blank check', valid({ checks: ['Scan', '   '] }), ['checks[1] is empty']],
    ['a blank dependency file', valid({ dependencyfiles: [''] }), ['dependencyfiles[0] is empty']],
    ['a dependency file that is not a glob', valid({ dependencyfiles: ['ok', 'a[b'] }), ['dependencyfiles[1] is not a valid glob']],
    ['a report without an artifact', valid({ report: { artifact: ' ' } }), ['report.artifact is required']],
    ['an artifact that starts like an option', valid({ report: { artifact: '-x' } }), ['report.artifact must be an artifact name or a glob of one']],
    ['an artifact with a line break', valid({ report: { artifact: 'a\nb' } }), ['report.artifact must be an artifact name or a glob of one']],
    ['an artifact that is not a glob', valid({ report: { artifact: 'a[' } }), ['report.artifact is not a valid glob']],
    ['an absolute report file', valid({ report: { artifact: 'a', file: '/etc/report.json' } }), ['report.file must be a relative path inside the artifact']],
    ['a report file that leaves the artifact', valid({ report: { artifact: 'a', file: '../report.json' } }), ['report.file must be a relative path inside the artifact']],
    ['a report file in the middle of which it leaves', valid({ report: { artifact: 'a', file: 'x/../../report.json' } }), ['report.file must be a relative path inside the artifact']],
    ['a Windows path as the report file', valid({ report: { artifact: 'a', file: 'x\\report.json' } }), ['report.file must be a relative path inside the artifact']],
    ['an unknown format', valid({ report: { artifact: 'a', format: 'sarif' } }), ['report.format must be one of moltenterm, govulncheck, npm-audit, osv (got "sarif")']]
  ])('reports %s as MoltenTerm does', (_case, declaration, expected) => {
    expect(declarationProblems(declaration)).toEqual(expected)
  })

  it('reports every problem at once, in the order MoltenTerm lists them', () => {
    expect(declarationProblems({ checks: [], dependencyfiles: ['['], report: { artifact: '', format: 'x' } })).toEqual([
      'checks must name at least one check',
      'dependencyfiles[0] is not a valid glob',
      'report.artifact is required',
      'report.format must be one of moltenterm, govulncheck, npm-audit, osv (got "x")'
    ])
  })

  it('accepts a file name that merely contains two dots', () => {
    expect(declarationProblems(valid({ report: { artifact: 'a', file: 'out/report..json' } }))).toEqual([])
  })
})

describe('isValidGlob, the verdict of Go`s path.Match on a pattern', () => {
  it.each(['*', 'dependency-security-*', 'a?c', '[abc]', '[a-z]', '[^a]', '[a-cx-z]', '\\*', '[\\]]', 'scripts/saasfoundry/dependency-*.cjs', 'sécurité-*', ''])('accepts %j', (pattern) => {
    expect(isValidGlob(pattern)).toBe(true)
  })

  it.each(['[', '[]', '[a', '[a-]', '[-a]', '[^]', 'a[b', '\\', 'ab\\', '*[', '[a-'])('rejects %j', (pattern) => {
    expect(isValidGlob(pattern)).toBe(false)
  })
})

describe('parseDeclaration', () => {
  it('keeps what MoltenTerm reads and drops the rest', () => {
    const parsed = parseDeclaration({ checks: ['A'], report: { artifact: 'x', file: 'f.json', format: 'osv', extra: 1 }, dependencyfiles: ['p'], note: 'ignored' })
    expect(parsed).toEqual({ ok: true, declaration: { checks: ['A'], report: { artifact: 'x', file: 'f.json', format: 'osv' }, dependencyfiles: ['p'] } })
  })

  it.each([
    ['a string', 'checks'],
    ['a list', ['checks']],
    ['no checks list', {}],
    ['checks that are not names', { checks: [1] }],
    ['a report that is not an object', { checks: ['A'], report: 'x' }],
    ['a report with no artifact', { checks: ['A'], report: {} }],
    ['a numeric report file', { checks: ['A'], report: { artifact: 'x', file: 1 } }],
    ['a numeric report format', { checks: ['A'], report: { artifact: 'x', format: 1 } }],
    ['dependency files that are not names', { checks: ['A'], dependencyfiles: [1] }]
  ])('refuses %s, with a reason', (_case, value) => {
    const parsed = parseDeclaration(value)
    expect(parsed.ok).toBe(false)
    expect(parsed.ok ? '' : parsed.reason).not.toBe('')
  })

  it('takes null for a report or dependency files that are left out', () => {
    expect(parseDeclaration({ checks: ['A'], report: null, dependencyfiles: null })).toEqual({ ok: true, declaration: { checks: ['A'] } })
  })
})

describe('sameDeclaration', () => {
  const base = harnessScanDeclaration()

  it('is true for a declaration and its copy', () => {
    expect(sameDeclaration(base, JSON.parse(JSON.stringify(base)))).toBe(true)
  })

  it('fills in the default report file', () => {
    const withoutFile = { ...base, report: { artifact: base.report!.artifact, format: base.report!.format } }
    expect(sameDeclaration(base, withoutFile)).toBe(true)
  })

  it('ignores the case and the spacing of a check, as MoltenTerm matches checks', () => {
    expect(sameDeclaration(base, { ...base, checks: ['  dependency   SECURITY /  Dependency security '] })).toBe(true)
  })

  it('ignores the order of the checks and of the dependency files', () => {
    const left = { checks: ['A', 'B'], dependencyfiles: ['x', 'y'] }
    expect(sameDeclaration(left, { checks: ['B', 'A'], dependencyfiles: ['y', 'x'] })).toBe(true)
  })

  it('tells another check, another artifact, another file or format, other dependency files, and a missing report', () => {
    expect(sameDeclaration(base, { ...base, checks: ['Scan dependencies'] })).toBe(false)
    expect(sameDeclaration(base, { ...base, report: { ...base.report!, artifact: 'other-*' } })).toBe(false)
    expect(sameDeclaration(base, { ...base, report: { ...base.report!, file: 'other.json' } })).toBe(false)
    expect(sameDeclaration(base, { ...base, report: { ...base.report!, format: 'osv' } })).toBe(false)
    expect(sameDeclaration(base, { ...base, dependencyfiles: ['security/dependencies.json'] })).toBe(false)
    expect(sameDeclaration(base, { checks: base.checks, dependencyfiles: base.dependencyfiles })).toBe(false)
    expect(sameDeclaration({ checks: ['A'] }, { checks: ['A'] })).toBe(true)
  })

  it('does not take a report without a format for the harness`s: MoltenTerm would find the format from the file', () => {
    expect(sameDeclaration(base, { ...base, report: { artifact: base.report!.artifact, file: base.report!.file } })).toBe(false)
  })
})

describe('describeDeclaration', () => {
  it('says the checks, the report and the dependency files', () => {
    expect(describeDeclaration(harnessScanDeclaration())).toEqual([
      'checks: Dependency security / Dependency security',
      'report: artifact dependency-security-*, file report.json, format moltenterm',
      'dependencyfiles: security/dependencies.json, scripts/saasfoundry/dependency-*.cjs'
    ])
  })

  it('names the defaults of a report that leaves them out', () => {
    expect(describeDeclaration({ checks: ['A'], report: { artifact: 'x' } })).toEqual(['checks: A', 'report: artifact x, file report.json, format found from the file'])
  })
})

describe('the harness scan installed in a repository (#1386, AC-2)', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-scan-declaration-'))
  })
  afterEach(async () => rm(dir, { recursive: true, force: true }))

  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  const installScan = async () => {
    await put(DEPENDENCY_SCAN_SCRIPT, '// the scan\n')
    await put(DEPENDENCY_WORKFLOW_FILE, await renderDependencySecurityWorkflow({ mainBranch: 'master', workingBranch: 'develop' }))
  }

  it('is true for the script and the workflow the installer renders', async () => {
    await installScan()
    expect(await harnessScanInstalled(dir)).toBe(true)
  })

  it('is true for this repository`s own copy of the scan', async () => {
    expect(await harnessScanInstalled(join(__dirname, '../../../..'))).toBe(true)
  })

  it('is false for an empty repository, and for a script without its workflow or a workflow without its script', async () => {
    expect(await harnessScanInstalled(dir)).toBe(false)
    await put(DEPENDENCY_SCAN_SCRIPT, '// the scan\n')
    expect(await harnessScanInstalled(dir)).toBe(false)
    await rm(join(dir, DEPENDENCY_SCAN_SCRIPT))
    await put(DEPENDENCY_WORKFLOW_FILE, await renderDependencySecurityWorkflow({ mainBranch: 'master' }))
    expect(await harnessScanInstalled(dir)).toBe(false)
  })

  it('is false for a same-named workflow the project wrote itself: it runs something else', async () => {
    await put(DEPENDENCY_SCAN_SCRIPT, '// the scan\n')
    await put(
      DEPENDENCY_WORKFLOW_FILE,
      ['name: Dependency security', 'on: [push]', 'jobs:', '  audit:', '    name: Dependency security', '    runs-on: ubuntu-latest', '    steps:', '      - run: npm audit', ''].join('\n')
    )
    expect(await harnessScanInstalled(dir)).toBe(false)
  })
})

describe('workflowRunsHarnessScan', () => {
  const workflow = (overrides: { name?: string; jobName?: string; run?: string; extraJob?: string[] } = {}) =>
    [
      '# a comment',
      `name: ${overrides.name ?? 'Dependency security'}`,
      '',
      'on:',
      '  push:',
      '    branches: ["develop"]',
      '',
      'jobs:',
      ...(overrides.extraJob ?? []),
      '  # the scan',
      '  scan:',
      '    # the name a pull request shows',
      `    name: ${overrides.jobName ?? 'Dependency security'}`,
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Dependency security',
      `      - run: ${overrides.run ?? `node ${DEPENDENCY_SCAN_SCRIPT}`}`,
      ''
    ].join('\n')

  it('accepts the workflow the harness installs, with the names quoted or followed by a comment', () => {
    expect(workflowRunsHarnessScan(workflow())).toBe(true)
    expect(workflowRunsHarnessScan(workflow({ name: '"Dependency security"', jobName: "'Dependency security' # shown on the pull request" }))).toBe(true)
  })

  it('refuses another workflow name, another job name, and a job that does not run the script', () => {
    expect(workflowRunsHarnessScan(workflow({ name: 'Security' }))).toBe(false)
    expect(workflowRunsHarnessScan(workflow({ jobName: 'Scan dependencies' }))).toBe(false)
    expect(workflowRunsHarnessScan(workflow({ run: 'npm audit' }))).toBe(false)
  })

  it('does not take a step named like the job for the job name', () => {
    expect(workflowRunsHarnessScan(workflow({ jobName: 'Other' }))).toBe(false)
  })

  it('finds the job among others, and needs the script in that job', () => {
    const other = ['  lint:', '    name: Lint', '    runs-on: ubuntu-latest', `    steps:`, `      - run: node ${DEPENDENCY_SCAN_SCRIPT}`]
    expect(workflowRunsHarnessScan(workflow({ extraJob: other }))).toBe(true)
    const elsewhere = [
      'name: Dependency security',
      'jobs:',
      '  lint:',
      '    name: Lint',
      '    steps:',
      `      - run: node ${DEPENDENCY_SCAN_SCRIPT}`,
      '  scan:',
      '    name: Dependency security',
      '    steps:',
      '      - run: npm audit',
      ''
    ].join('\n')
    expect(workflowRunsHarnessScan(elsewhere)).toBe(false)
  })

  it('refuses a file with no jobs, and a file that is not a workflow', () => {
    expect(workflowRunsHarnessScan('name: Dependency security\n')).toBe(false)
    expect(workflowRunsHarnessScan('')).toBe(false)
    expect(workflowRunsHarnessScan('{ not: yaml')).toBe(false)
  })

  it('reads a file with Windows line endings', () => {
    expect(workflowRunsHarnessScan(workflow().replaceAll('\n', '\r\n'))).toBe(true)
  })
})

describe('scanRepositories', () => {
  it('is the project root for a monorepo, a harness project and a repository projected from a multirepo', () => {
    expect(scanRepositories({ structure: 'monorepo', projectName: 'acme' })).toEqual([{ dir: '.', label: 'the project' }])
    expect(scanRepositories({ structure: 'cli', projectName: 'acme' })).toEqual([{ dir: '.', label: 'the project' }])
    expect(scanRepositories({ structure: 'cli', projectName: 'acme-api', projection: { kind: 'multirepo-child', rootProjectName: 'acme', app: 'api' } })).toEqual([{ dir: '.', label: 'the project' }])
  })

  it('is each repository of a multirepo, whose root holds no scan', () => {
    expect(scanRepositories({ structure: 'multirepo', projectName: 'acme' })).toEqual([
      { dir: 'apps/acme-api', label: 'apps/acme-api' },
      { dir: 'apps/acme-web', label: 'apps/acme-web' }
    ])
  })
})
