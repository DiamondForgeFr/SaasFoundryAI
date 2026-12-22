import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../../builders/impact-validation'
import type { CiWorkflowPlan } from '../../../ci/workflow-plan'
import { spawnSync } from '../../helpers/bounded-child'

// #1419 (FR-CIP-005) — the workflow the placement gives is a workflow GitHub accepts: every render of the template is read by actionlint, when it is
// installed (`brew install actionlint`). Without it the specs below are skipped, never failed: it is a check the CI of this repository does not carry.
// The shell and Python linters actionlint can start are off (`-shellcheck=`, `-pyflakes=`): what is judged here is the workflow, and a finding of an
// optional linter that one machine has and another has not would make the result depend on the machine.

const actionlint = spawnSync('actionlint', ['-version'], { encoding: 'utf8' })
const installed = actionlint.status === 0
const whenInstalled = installed ? describe : describe.skip

const LOCAL: CiWorkflowPlan = {
  places: { prReady: { type: 'elsewhere', resource: 'local' }, nightly: { type: 'elsewhere', resource: 'local' }, release: { type: 'elsewhere', resource: 'local' } },
  localStatuses: ['AI testing / Local CI']
}
const RUNNER: CiWorkflowPlan = {
  places: { prReady: { type: 'runner', label: 'build-box' }, nightly: { type: 'runner', label: 'build-box' }, release: { type: 'github' } },
  localStatuses: []
}
const MIXED: CiWorkflowPlan = {
  places: { prReady: { type: 'elsewhere', resource: 'mac-mini' }, nightly: { type: 'runner', label: 'build-box' }, release: { type: 'github' } },
  localStatuses: ['local-lint', 'local-unit']
}

whenInstalled('actionlint reads the workflow the placement gives', () => {
  let dir: string
  let template: string
  beforeAll(async () => {
    template = await readValidationWorkflowTemplate()
  })
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sf-actionlint-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const lint = async (plan: CiWorkflowPlan | undefined, profile: 'monorepo' | 'api' | 'web' = 'monorepo'): Promise<string> => {
    const file = path.join(dir, 'test.yml')
    await writeFile(file, renderValidationWorkflow(template, { profile, mainBranch: 'master', workingBranch: 'develop', workflow: { workingBranch: 'develop' }, plan }))
    const run = spawnSync('actionlint', ['-shellcheck=', '-pyflakes=', '-no-color', file], { encoding: 'utf8' })
    return run.status === 0 ? '' : `${run.stdout}${run.stderr}`
  }

  it.each([
    ['the workflow of a project that chose nothing', undefined],
    ['the checks on this computer', LOCAL],
    ['a self-hosted runner', RUNNER],
    ['a machine an executor drives and a runner', MIXED]
  ])('finds nothing to say about %s', async (_name, plan) => {
    expect(await lint(plan)).toBe('')
  })

  it.each(['api', 'web'] as const)('finds nothing to say about the workflow of the %s repository of a multirepo, placed', async (profile) => {
    expect(await lint(LOCAL, profile)).toBe('')
  })

  it('does read the file: a job that runs on nothing is reported', async () => {
    const file = path.join(dir, 'broken.yml')
    await writeFile(file, 'on: push\njobs:\n  broken:\n    steps:\n      - run: echo hi\n')
    const run = spawnSync('actionlint', ['-shellcheck=', '-pyflakes=', '-no-color', file], { encoding: 'utf8' })
    expect(run.status).not.toBe(0)
    expect(run.stdout).toContain('runs-on')
  })
})
