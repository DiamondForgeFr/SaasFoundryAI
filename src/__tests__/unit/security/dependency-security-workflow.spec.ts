import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { load } from 'js-yaml'

import { lineBranchGlobs } from '../../../lines/ci-branches'
import { matchesBranchGlob } from '../../helpers/branch-glob'
import { spawnSync } from '../../helpers/bounded-child'
import {
  DEPENDENCY_POLICY_FILE,
  DEPENDENCY_REPORT_ARTIFACT_GLOB,
  DEPENDENCY_REPORT_FILE,
  DEPENDENCY_SCAN_SCRIPT,
  DEPENDENCY_SECURITY_NAME,
  DEPENDENCY_SECURITY_TEMPLATES,
  DEPENDENCY_WORKFLOW_FILE,
  dependencySecurityTemplatePath,
  planDependencySecurity,
  renderDependencySecurityWorkflow
} from '../../../installers/dependency-security'

interface Step {
  name?: string
  uses?: string
  if?: string
  run?: string
  shell?: string
  with?: Record<string, unknown>
}

interface Workflow {
  name: string
  on: { pull_request: { branches: string[] }; push: { branches: string[] }; schedule: Array<{ cron: string }>; workflow_dispatch: unknown }
  permissions: Record<string, string>
  concurrency: { group: string; 'cancel-in-progress': boolean }
  jobs: Record<string, { name: string; 'runs-on': string; 'timeout-minutes': number; steps: Step[] }>
}

describe('the dependency security templates', () => {
  it.each(Object.keys(DEPENDENCY_SECURITY_TEMPLATES) as Array<keyof typeof DEPENDENCY_SECURITY_TEMPLATES>)('ships the %s template', (name) => {
    expect(existsSync(dependencySecurityTemplatePath(name))).toBe(true)
  })

  it('lands each file where the workflow, the scan and the policy expect it', () => {
    expect(Object.values(DEPENDENCY_SECURITY_TEMPLATES).map((entry) => entry.target)).toEqual([
      'scripts/saasfoundry/dependency-scan.cjs',
      'scripts/saasfoundry/dependency-policy.cjs',
      'scripts/saasfoundry/dependency-report.schema.json',
      'security/dependencies.json',
      '.github/workflows/dependency-security.yml'
    ])
  })
})

describe('the dependency security workflow', () => {
  /** The release, milestone and stream lines of the default branch patterns. */
  const LINES = ['rc-*', 'milestone/**', 'stream/**']
  const render = async (mainBranch = 'master', workingBranch: string | undefined = 'develop') => load(await renderDependencySecurityWorkflow({ mainBranch, workingBranch })) as Workflow

  it('is named Dependency security, and so is its one job, for the check "Dependency security / Dependency security"', async () => {
    const workflow = await render()
    expect(workflow.name).toBe(DEPENDENCY_SECURITY_NAME)
    expect(Object.values(workflow.jobs).map((job) => job.name)).toEqual([DEPENDENCY_SECURITY_NAME])
  })

  it('runs on pull requests, on pushes to the working branch and every week', async () => {
    const { on } = await render('master', 'develop')
    expect(on.pull_request.branches).toEqual(['develop', 'master', ...LINES])
    expect(on.push.branches).toEqual(['develop'])
    expect(on.schedule).toHaveLength(1)
    expect(on.schedule[0].cron).toMatch(/^\d{1,2} \d{1,2} \* \* [0-6]$/)
    expect(on).toHaveProperty('workflow_dispatch')
  })

  it('takes the branch names of the project, whatever they are', async () => {
    const { on } = await render('trunk', 'integration')
    expect(on.pull_request.branches).toEqual(['integration', 'trunk', ...LINES])
    expect(on.push.branches).toEqual(['integration'])
  })

  it('has one branch of its own when the project has no separate working branch', async () => {
    for (const workingBranch of [undefined, 'main']) {
      const { on } = load(await renderDependencySecurityWorkflow({ mainBranch: 'main', workingBranch })) as Workflow
      expect(on.pull_request.branches).toEqual(['main', ...LINES])
      expect(on.push.branches).toEqual(['main'])
    }
  })

  // #1434 (FR-LINES-003, AC-4): the check it reports is required, so a pull request into a line must run it or it cannot merge.
  it('runs on a pull request into a release, a milestone or a stream line', async () => {
    const { on } = await render('master', 'develop')
    for (const branch of ['rc-1.7.0', 'milestone/1.7.0', 'stream/skylode']) {
      expect(on.pull_request.branches.some((glob) => matchesBranchGlob(glob, branch))).toBe(true)
    }
    expect(on.pull_request.branches.some((glob) => matchesBranchGlob(glob, 'feature/1434-line-base-target'))).toBe(false)
  })

  it('names the lines the patterns of the project name', async () => {
    const lineBranches = lineBranchGlobs({ branchNaming: { release: 'release/{version}', milestone: 'lines/{version}', stream: 'work/{name}' } })
    const { on } = load(await renderDependencySecurityWorkflow({ mainBranch: 'master', workingBranch: 'develop', lineBranches })) as Workflow
    expect(on.pull_request.branches).toEqual(['develop', 'master', 'release/**', 'lines/**', 'work/**'])
    expect(on.push.branches).toEqual(['develop'])
  })

  it('leaves no placeholder behind', async () => {
    expect(await renderDependencySecurityWorkflow({ mainBranch: 'master', workingBranch: 'develop' })).not.toMatch(/\{\{[A-Z_]+\}\}/)
  })

  it('only reads the repository, and cancels a superseded run', async () => {
    const workflow = await render()
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(workflow.concurrency['cancel-in-progress']).toBe(true)
  })

  it('runs the installed scan after the scanners it needs are in place, and has it write its report outside the checkout', async () => {
    const [job] = Object.values((await render()).jobs)
    expect(job['runs-on']).toBe('ubuntu-latest')
    expect(job['timeout-minutes']).toBeGreaterThan(0)
    const scan = job.steps.findIndex((step) => step.name === 'Scan the dependencies')
    expect(job.steps[scan]).toEqual({ name: 'Scan the dependencies', run: `node ${DEPENDENCY_SCAN_SCRIPT} --out "$RUNNER_TEMP/dependency-security"` })
    const before = job.steps.slice(0, scan)
    expect(before.filter((step) => step.uses?.startsWith('actions/setup-go@'))).toHaveLength(2)
    expect(before.some((step) => step.name === 'Install the npm the policy pins')).toBe(true)
  })

  // The report is the artifact a tool reads when the check failed: it must exist, in the job summary and as an artifact, on a failed run too.
  describe('the report of every run', () => {
    const REPORT_STEPS = ['Write a report if the scan wrote none', 'Show the report in the job summary', 'Upload the report']

    it('is written, shown and uploaded by steps after the scan, each of which runs whatever the scan did', async () => {
      const [job] = Object.values((await render()).jobs)
      const scan = job.steps.findIndex((step) => step.name === 'Scan the dependencies')

      expect(job.steps.slice(scan + 1).map((step) => step.name)).toEqual(REPORT_STEPS)
      for (const step of job.steps.slice(scan + 1)) expect(step.if).toBe('${{ always() }}')
    })

    it('uploads the directory the scan wrote, as an artifact named after the run and its attempt, with report.json at its root', async () => {
      const [job] = Object.values((await render()).jobs)
      const scan = job.steps.find((step) => step.name === 'Scan the dependencies')
      const upload = job.steps.find((step) => step.name === 'Upload the report')

      expect(upload?.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/)
      expect(upload?.with).toEqual({
        name: 'dependency-security-${{ github.run_number }}-${{ github.run_attempt }}',
        path: '${{ runner.temp }}/dependency-security',
        'if-no-files-found': 'error',
        'retention-days': 30
      })
      // the directory the scan writes is the one that is uploaded: an upload of the directory puts report.json at the root of the artifact
      expect(scan?.run).toContain(String(upload?.with?.path).replace('${{ runner.temp }}', '$RUNNER_TEMP'))
      // the name is one a reader finds with the glob it declares
      const name = String(upload?.with?.name).replace('${{ github.run_number }}', '42').replace('${{ github.run_attempt }}', '2')
      expect(name).toBe('dependency-security-42-2')
      expect(new RegExp(`^${DEPENDENCY_REPORT_ARTIFACT_GLOB.replaceAll('*', '.*')}$`).test(name)).toBe(true)
      expect(DEPENDENCY_REPORT_FILE).toBe('report.json')
    })

    it('keeps the report 30 days and fails the step, instead of warning, when there is nothing to upload', async () => {
      const [job] = Object.values((await render()).jobs)
      const upload = job.steps.find((step) => step.name === 'Upload the report')
      expect(upload?.with?.['retention-days']).toBe(30)
      expect(upload?.with?.['if-no-files-found']).toBe('error')
    })

    describe('the step that shows the report in the job summary', () => {
      let directory: string

      beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'sf-dependency-summary-'))
        mkdirSync(join(directory, 'temp'))
      })

      afterEach(() => {
        rmSync(directory, { recursive: true, force: true })
      })

      const runSummaryStep = async () => {
        const [job] = Object.values((await render()).jobs)
        const step = job.steps.find((candidate) => candidate.name === 'Show the report in the job summary')
        expect(step?.shell).toBe('bash')
        const summary = join(directory, 'summary.md')
        const result = spawnSync('bash', ['-eo', 'pipefail', '-c', step?.run ?? ''], {
          cwd: directory,
          encoding: 'utf8',
          env: { ...process.env, RUNNER_TEMP: join(directory, 'temp'), GITHUB_STEP_SUMMARY: summary }
        })
        return { status: result.status, summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '' }
      }

      it('appends report.md to the summary of the job, so a person reads the verdict without downloading anything', async () => {
        mkdirSync(join(directory, 'temp', 'dependency-security'))
        writeFileSync(join(directory, 'temp', 'dependency-security', 'report.md'), '# Dependency security\n\nStatus: **blocked-policy** (exit code 1)\n')

        expect(await runSummaryStep()).toEqual({ status: 0, summary: '# Dependency security\n\nStatus: **blocked-policy** (exit code 1)\n' })
      })

      it('says there is no report when there is none, and does not fail', async () => {
        const { status, summary } = await runSummaryStep()
        expect(status).toBe(0)
        expect(summary).toContain('no report.md was written')
      })
    })
  })

  // govulncheck judges the standard library against the Go it runs on: the project's own, not the latest one, when it names one
  it('sets Go up from the root go.mod when there is one, and to the latest stable only when the modules are in subdirectories', async () => {
    const [job] = Object.values((await render()).jobs)
    const [fromGoMod, stable, ...others] = job.steps.filter((step) => step.uses?.startsWith('actions/setup-go@'))

    expect(others).toEqual([])
    expect(fromGoMod.if).toBe("${{ hashFiles('go.mod') != '' }}")
    expect(fromGoMod.with).toEqual({ 'go-version-file': 'go.mod', cache: false })
    expect(stable.if).toBe("${{ hashFiles('go.mod') == '' && hashFiles('**/go.mod') != '' }}")
    expect(stable.with).toEqual({ 'go-version': 'stable', cache: false })
    // never both at once, whatever the project holds: a root go.mod takes the first, a project with no go.mod at all takes neither
    expect(stable.if).toContain("hashFiles('go.mod') == ''")
  })

  it('pins every action to a commit', async () => {
    const [job] = Object.values((await render()).jobs)
    const uses = job.steps.flatMap((step) => (step.uses ? [step.uses] : []))
    expect(uses.length).toBeGreaterThanOrEqual(3)
    for (const reference of uses) expect(reference).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/)
  })

  describe('the step that installs the npm the policy pins', () => {
    let project: string
    let binDirectory: string

    beforeEach(() => {
      project = mkdtempSync(join(tmpdir(), 'sf-dependency-workflow-'))
      binDirectory = join(project, 'bin')
      mkdirSync(binDirectory)
      writeFileSync(join(binDirectory, 'npm'), '#!/bin/sh\necho "$@" >> "$NPM_LOG"\n')
      chmodSync(join(binDirectory, 'npm'), 0o755)
    })

    afterEach(() => {
      rmSync(project, { recursive: true, force: true })
    })

    async function installStep(): Promise<string> {
      const [job] = Object.values((await render()).jobs)
      const step = job.steps.find((candidate) => candidate.name === 'Install the npm the policy pins')
      expect(step?.shell).toBe('bash')
      return step?.run ?? ''
    }

    async function runStep(policy: string | undefined): Promise<{ status: number | null; installed: string }> {
      if (policy !== undefined) {
        mkdirSync(join(project, 'security'))
        writeFileSync(join(project, DEPENDENCY_POLICY_FILE), policy)
      }
      const log = join(project, 'npm.log')
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', await installStep()], {
        cwd: project,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${binDirectory}:${process.env.PATH}`, NPM_LOG: log }
      })
      return { status: result.status, installed: existsSync(log) ? readFileSync(log, 'utf8').trim() : '' }
    }

    it('installs the exact version the policy pins', async () => {
      expect(await runStep(JSON.stringify({ version: 1, scanners: { npm: '11.21.3' } }))).toEqual({ status: 0, installed: 'install --global npm@11.21.3' })
    })

    it('installs the latest of a major the policy pins', async () => {
      expect(await runStep(JSON.stringify({ version: 1, scanners: { npm: '11' } }))).toEqual({ status: 0, installed: 'install --global npm@11' })
    })

    it.each([
      ['a policy that pins no npm', JSON.stringify({ version: 1, scanners: { govulncheck: 'v1.10.0' } })],
      ['a policy without scanners', JSON.stringify({ version: 1 })],
      ['a policy that is not JSON', '{ nope'],
      ['no policy file', undefined]
    ])('installs nothing and does not fail for %s: the scan reports it with its own status', async (_name, policy) => {
      expect(await runStep(policy)).toEqual({ status: 0, installed: '' })
    })
  })
})

describe('planDependencySecurity', () => {
  let project: string

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'sf-dependency-plan-'))
  })

  afterEach(() => {
    rmSync(project, { recursive: true, force: true })
  })

  function write(path: string, content = '{}'): void {
    mkdirSync(join(project, path, '..'), { recursive: true })
    writeFileSync(join(project, path), content)
  }

  it('installs the workflow for a project with an npm lockfile', async () => {
    write('apps/web/package-lock.json')
    expect(await planDependencySecurity(project)).toEqual({ install: true, npmRoots: ['apps/web'], goModules: [] })
  })

  it('installs it for a project with a go.mod only', async () => {
    write('go.mod', 'module example.com/app\n')
    expect(await planDependencySecurity(project)).toEqual({ install: true, npmRoots: [], goModules: ['.'] })
  })

  it('installs it for both ecosystems', async () => {
    write('package-lock.json')
    write('services/api/go.mod', 'module api\n')
    expect(await planDependencySecurity(project)).toEqual({ install: true, npmRoots: ['.'], goModules: ['services/api'] })
  })

  it('installs nothing, and says why, for a project with no npm lockfile and no go.mod', async () => {
    write('README.md', '# app')
    expect(await planDependencySecurity(project)).toEqual({ install: false, reason: 'the project has no package-lock.json and no go.mod, so there is nothing for the scan to read' })
  })

  it('says what it found instead: another package manager, or a package.json that has no lockfile', async () => {
    write('package.json', '{"name":"app"}')
    write('pnpm-lock.yaml', 'lockfileVersion: 9\n')
    write('yarn.lock', '')
    expect(await planDependencySecurity(project)).toEqual({
      install: false,
      reason:
        'the project has no package-lock.json and no go.mod, so there is nothing for the scan to read; it found pnpm-lock.yaml and yarn.lock, which the scan does not read (it reads npm lockfiles only)'
    })

    rmSync(join(project, 'pnpm-lock.yaml'))
    rmSync(join(project, 'yarn.lock'))
    expect(await planDependencySecurity(project)).toEqual({
      install: false,
      reason: 'the project has no package-lock.json and no go.mod, so there is nothing for the scan to read; it found a package.json without a package-lock.json: run npm install to create one'
    })
  })

  it('does not count what is in a dependency directory or what the policy excludes', async () => {
    write('node_modules/dep/package-lock.json')
    write('legacy/package-lock.json')
    write(DEPENDENCY_POLICY_FILE, JSON.stringify({ version: 1, exclude: ['legacy'] }))
    expect(await planDependencySecurity(project)).toMatchObject({ install: false })
  })

  it('ignores a policy it cannot read', async () => {
    write('legacy/package-lock.json')
    write(DEPENDENCY_POLICY_FILE, '{ nope')
    expect(await planDependencySecurity(project)).toEqual({ install: true, npmRoots: ['legacy'], goModules: [] })
  })

  it('names the workflow file the installer writes', () => {
    expect(DEPENDENCY_WORKFLOW_FILE).toBe('.github/workflows/dependency-security.yml')
  })
})
