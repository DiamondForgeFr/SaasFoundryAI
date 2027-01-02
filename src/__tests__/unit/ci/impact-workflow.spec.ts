import { readFileSync } from 'node:fs'
import path from 'node:path'

import { load } from 'js-yaml'

const ROOT = path.resolve(__dirname, '../../../..')
const WORKFLOW_PATH = path.join(ROOT, '.github/workflows/test.yml')
const VALIDATION_PATH = path.join(ROOT, '.saasfoundry/validation.json')
const CODEOWNERS_PATH = path.join(ROOT, '.github/CODEOWNERS')

interface Step {
  id?: string
  if?: string
  uses?: string
  with?: Record<string, unknown>
  run?: string
  'continue-on-error'?: boolean
}

interface Job {
  if?: string
  needs?: string | string[]
  env?: Record<string, string>
  outputs?: Record<string, string>
  permissions?: Record<string, string>
  steps?: Step[]
}

interface Workflow {
  on: Record<string, unknown>
  permissions: Record<string, string>
  jobs: Record<string, Job>
}

describe('impact-aware SaaSFoundry CI contract', () => {
  const source = readFileSync(WORKFLOW_PATH, 'utf8')
  const workflow = load(source) as Workflow

  // #891 — "re-run failed jobs" re-ran the lifecycle jobs without the image job, under a new attempt
  it('names the lifecycle image artifact without the run attempt, on both sides', () => {
    const names = (job: string) =>
      (workflow.jobs[job].steps ?? [])
        .filter((step) => /actions\/(upload|download)-artifact/.test(step.uses ?? '') && String(step.with?.name ?? '').startsWith('lifecycle-image'))
        .map((step) => step.with?.name)
    const [uploaded] = names('lifecycle_prepare')
    const [downloaded] = names('lifecycle')
    expect(uploaded).toBe('lifecycle-image-${{ github.run_id }}')
    expect(downloaded).toBe(uploaded)
    expect(source).not.toMatch(/lifecycle-image-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/)
  })

  it('classifies every supported event instead of filtering paths before the safety contract runs', () => {
    expect(workflow.on).toHaveProperty('pull_request')
    expect(workflow.on).toHaveProperty('merge_group')
    expect(workflow.on).toHaveProperty('push')
    expect(workflow.on).toHaveProperty('schedule')
    expect(workflow.on).toHaveProperty('workflow_dispatch')
    expect(source).not.toMatch(/^\s+paths(?:-ignore)?:/m)
    expect(source).not.toContain('pull_request_target')
  })

  it('uses complete history and executes pull-request code only through the trusted base classifier', () => {
    const checkout = workflow.jobs.classify.steps?.find((step) => step.uses === 'actions/checkout@v4')
    expect(checkout?.with).toMatchObject({ 'fetch-depth': 0, 'persist-credentials': false })
    expect(source).toContain('git show "${trusted_base}:scaffolds/shared/validation/impact-classifier.mjs"')
    expect(source).toContain('TRUSTED_CLASSIFIER_UNAVAILABLE_FULL')
    expect(source).toContain('--range-mode "$RANGE_MODE"')
  })

  it('declares owner review boundaries for mutable workflow policy', () => {
    const codeowners = readFileSync(CODEOWNERS_PATH, 'utf8')
    expect(codeowners).toContain('/.github/CODEOWNERS @AGachet')
    expect(codeowners).toContain('/.github/workflows/ @AGachet')
    expect(codeowners).toContain('/scaffolds/shared/validation/ @AGachet')
  })

  it('keeps draft runs visible while deferring every expensive lane', () => {
    expect(source).toContain('if [[ "$PR_DRAFT" == "true" ]]; then deferred="true"; fi')
    expect(source).toContain('mode="deferred"')
    expect(source).toContain('execute="false"')
    expect(source).toContain('selected="false"')
  })

  it('forces the release, scheduled and manually requested surfaces through the full matrix', () => {
    expect(source).toContain('refs/heads/master')
    expect(source).toContain('refs/heads/rc-*')
    expect(source).toContain('refs/tags/v*')
    expect(source).toContain('refs/tags/rc-*')
    expect(source).toContain('schedule|workflow_dispatch)')
    expect(source).toContain('force_full="true"')
  })

  it('publishes one stable required gate that rejects missing, extra, failed or malformed execution', () => {
    const gate = workflow.jobs.required_gate
    expect(gate.if).toBe('always()')
    expect(gate.needs).toBeUndefined()
    expect(workflow.jobs.validation_result.needs).toEqual(['classify', 'guards', 'docs', 'unit', 'integration', 'e2e', 'lint_build', 'lifecycle_prepare', 'lifecycle'])
    expect(source).toContain('if [[ "$actual" != "$wanted" ]]; then failed=1; fi')
    expect(source).toContain('if [[ "$CONTRACT_VERSION" != "1" ]]')
    expect(source).toContain('Malformed boolean output')
  })

  // #1655 — a job for the coverage ran the whole suite a second time, and was the only one to run the smoke suite
  describe('the jobs that run the tests', () => {
    const jobs: [string, string[]][] = [
      ['unit', ['unit']],
      ['integration', ['integration', 'smoke']],
      ['e2e', ['e2e']]
    ]
    const stepsOf = (job: string): Step[] => workflow.jobs[job].steps ?? []
    const stepUsing = (job: string, action: string, name?: string): Step | undefined =>
      stepsOf(job).find(({ uses, with: given }) => uses?.startsWith(action) && (name === undefined || given?.name === name))

    it('run every Jest project, each in one job only', () => {
      const { projects } = jest.requireActual<{ projects: { displayName: string }[] }>(path.join(ROOT, 'jest.config.js'))
      const runs = Object.values(workflow.jobs)
        .flatMap(({ steps }) => steps ?? [])
        .map(({ run }) => run ?? '')
      for (const { displayName } of projects) expect([displayName, runs.filter((run) => run.startsWith(`npm run test:${displayName} `)).length]).toEqual([displayName, 1])
      expect(jobs.flatMap(([, suites]) => suites).sort()).toEqual(projects.map(({ displayName }) => displayName).sort())
      expect(source).not.toContain('npx jest')
    })

    it.each(jobs)('%s collects the coverage of its own runs, when the plan asks for it, and sends it under its flag', (job, suites) => {
      expect(workflow.jobs[job].env?.COVERAGE).toBe("${{ needs.classify.outputs.coverage == 'true' && '--coverage --coverageReporters=lcov --coverageReporters=text-summary' || '' }}")
      const runs = stepsOf(job).map(({ run }) => run ?? '')
      // Jest fails once every test has passed when the folder of its report is missing
      const folder = runs.indexOf('mkdir -p "$RUNNER_TEMP/tests"')
      expect(folder).toBeGreaterThan(-1)
      for (const suite of suites) {
        const at = runs.findIndex((run) => run.startsWith(`npm run test:${suite} `))
        // The smoke suite covers nothing of its own, and its report would not name the files from the repository
        const coverage = suite === 'smoke' ? '' : ` --coverageDirectory=coverage/${suite} $COVERAGE`
        expect(runs[at]).toBe(`npm run test:${suite} -- --json --outputFile="$RUNNER_TEMP/tests/${suite}.json"${coverage}`)
        expect(folder).toBeLessThan(at)
      }
      const upload = stepUsing(job, 'codecov/codecov-action')
      expect(upload?.if).toBe("needs.classify.outputs.coverage == 'true'")
      expect(upload?.with).toMatchObject({ flags: job, files: `./coverage/${job}/lcov.info`, fail_ci_if_error: false })
    })

    it('integration runs the smoke suite even when its own failed', () => {
      expect(stepsOf('integration').find(({ run }) => run?.startsWith('npm run test:smoke '))?.if).toBe('${{ !cancelled() }}')
    })

    it.each(jobs)('%s names the tests that pass on a rerun, whatever its verdict, and never changes it', (job) => {
      const lists = { name: `failed-tests-${job}-\${{ github.run_attempt }}`, path: '${{ runner.temp }}/failed' }
      const [read, tell, keep] = [
        stepUsing(job, 'actions/download-artifact'),
        stepsOf(job).find(({ run }) => run?.includes('scripts/rerun-report.mjs')),
        stepUsing(job, 'actions/upload-artifact', lists.name)
      ]
      expect(read).toMatchObject({ if: '${{ !cancelled() && github.run_attempt > 1 }}', with: { pattern: `failed-tests-${job}-*`, path: '${{ runner.temp }}/earlier' } })
      expect(tell).toMatchObject({
        if: '${{ !cancelled() }}',
        run: 'node scripts/rerun-report.mjs "$RUNNER_TEMP/tests" "$RUNNER_TEMP/earlier" "$RUNNER_TEMP/failed/attempt-$GITHUB_RUN_ATTEMPT.json"'
      })
      expect(keep).toMatchObject({ if: 'failure()', with: lists })
      for (const step of [read, tell, keep]) expect(step?.['continue-on-error']).toBe(true)
      expect(stepsOf(job).indexOf(read as Step)).toBeLessThan(stepsOf(job).indexOf(tell as Step))
      expect(stepsOf(job).indexOf(tell as Step)).toBeLessThan(stepsOf(job).indexOf(keep as Step))
    })

    it('give the workflow no right to write', () => {
      expect(workflow.permissions).toEqual({ contents: 'read' })
      for (const { permissions } of Object.values(workflow.jobs)) expect(Object.values(permissions ?? {})).not.toContain('write')
    })
  })

  it('keeps local validation commands data-only and argument-vector based', () => {
    const config = JSON.parse(readFileSync(VALIDATION_PATH, 'utf8')) as {
      version: number
      profile: string
      commands: Record<string, string[][]>
    }
    expect(config).toMatchObject({ version: 1, profile: 'saasfoundry' })
    expect(config.commands).toHaveProperty('guards')
    expect(config.commands).toHaveProperty('docs')
    expect(config.commands).toHaveProperty('frontend')
    expect(config.commands).toHaveProperty('backend')
    expect(config.commands).toHaveProperty('shared')
    expect(config.commands).toHaveProperty('harnessScaffold')
    expect(config.commands).toHaveProperty('lifecycle')
    expect(config.commands).toHaveProperty('full')
    for (const commands of Object.values(config.commands)) {
      for (const command of commands) expect(command.every((part) => typeof part === 'string')).toBe(true)
    }
  })
})
