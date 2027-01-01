import { load } from 'js-yaml'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../../builders/impact-validation'
import { COMMITMENT_CHECK_STEP, COMMITMENT_GATE_JOB, COMMITMENT_HEAVY_JOBS, COMMITMENT_REFUSE_STEP, commitmentOutcome } from '../../../ci/usage-report'
import type { CiWorkflowPlan, RunnerCommitment } from '../../../ci/workflow-plan'
import type { CiWindow } from '../../../types'

// #1423 (FR-CIP-008) — `sf ci report` reads what the commitment of a machine said by the names of the job and of the steps of the workflow that
// `sf ci generate` writes: the first version looked for a step named `sf-ci pre-job` that no workflow ever had. This spec renders the workflow of a runner that
// commits to something and holds the names the report reads to the ones the workflow really has, so that renaming a job or a step of the template breaks
// here and not silently in a report that counts nothing.

interface Step {
  id?: string
  name?: string
  if?: string
  uses?: string
  with?: { script?: string }
}
interface Job {
  name: string
  needs?: string | string[]
  steps: Step[]
}

const WINDOW: CiWindow = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }
const COMMITMENT: RunnerCommitment = { windows: [WINDOW], timezone: 'Europe/Paris', maxLoadPerCore: 0.7, maxDiskGb: 40, maxCores: 4, maxMemoryGb: 8 }
const PLAN: CiWorkflowPlan = {
  places: { prReady: { type: 'runner', label: 'build-box', commitment: COMMITMENT }, nightly: { type: 'runner', label: 'build-box', commitment: COMMITMENT }, release: { type: 'github' } },
  localStatuses: []
}

let jobs: Record<string, Job>
beforeAll(async () => {
  const template = await readValidationWorkflowTemplate()
  jobs = (load(renderValidationWorkflow(template, { profile: 'monorepo', mainBranch: 'master', workingBranch: 'develop', plan: PLAN })) as { jobs: Record<string, Job> }).jobs
})

const byName = (name: string): Job => {
  const found = Object.values(jobs).find((job) => job.name === name)
  if (found === undefined) throw new Error(`the rendered workflow has no job named ${name}`)
  return found
}

describe('the names `sf ci report` reads, against the workflow that `sf ci generate` writes', () => {
  it('finds the job that asks the machine, and the two heavy jobs that read the window again', () => {
    expect(byName(COMMITMENT_GATE_JOB)).toBeDefined()
    expect(COMMITMENT_HEAVY_JOBS).toEqual(['CI / Impact validation', 'CI / Lifecycle validation'])
    for (const name of COMMITMENT_HEAVY_JOBS) expect(byName(name)).toBeDefined()
  })

  it('finds, in each of them, the step that asks the machine and the step that refuses, the second one after the first', () => {
    for (const name of [COMMITMENT_GATE_JOB, ...COMMITMENT_HEAVY_JOBS]) {
      const names = byName(name).steps.map((step) => step.name)
      expect(names).toContain(COMMITMENT_CHECK_STEP)
      expect(names).toContain(COMMITMENT_REFUSE_STEP)
      expect(names.indexOf(COMMITMENT_CHECK_STEP)).toBeLessThan(names.indexOf(COMMITMENT_REFUSE_STEP))
    }
  })

  it('has the step that refuses fail the job only when the machine said no: it is the step the report counts a refusal by', () => {
    for (const name of [COMMITMENT_GATE_JOB, ...COMMITMENT_HEAVY_JOBS]) {
      const refuse = byName(name).steps.find((step) => step.name === COMMITMENT_REFUSE_STEP) as Step
      // a step that is skipped when the machine said yes, and fails when it said no
      expect(refuse.if).toBe("steps.gate.outputs.refused == 'true'")
      expect(refuse.with?.script).toContain('core.setFailed')
    }
  })

  it('has the step that asks the machine complete whatever the answer, so that "asked" and "refused" are two different things', () => {
    for (const name of [COMMITMENT_GATE_JOB, ...COMMITMENT_HEAVY_JOBS]) {
      const check = byName(name).steps.find((step) => step.name === COMMITMENT_CHECK_STEP) as Step
      expect(check.id).toBe('gate')
    }
  })

  it('reads the steps of the workflow it renders, as the jobs API would list them, as a refusal and as a yes', () => {
    for (const name of [COMMITMENT_GATE_JOB, ...COMMITMENT_HEAVY_JOBS]) {
      const names = byName(name).steps.map((step) => step.name ?? step.uses ?? 'a step')
      const listed = (refusal: string) =>
        names
          .map((step) => ({ name: step, conclusion: step === COMMITMENT_REFUSE_STEP ? refusal : 'success' }))
          .map((step) => (step.name === COMMITMENT_CHECK_STEP ? { ...step, conclusion: 'success' } : step))
      expect(commitmentOutcome({ name, steps: listed('failure') })?.refused).toBe(true)
      expect(commitmentOutcome({ name, steps: listed('skipped') })?.refused).toBe(false)
    }
  })

  it('has no step named like the pre-job step the first version of the report looked for', () => {
    const everyStep = Object.values(jobs).flatMap((job) => job.steps.map((step) => step.name ?? ''))
    expect(everyStep.filter((name) => /pre-job/i.test(name))).toEqual([])
  })

  it('has the commitment job run before the heavy jobs, which wait for it: the first of the three names is the one that opens the run', () => {
    const gateKey = Object.keys(jobs).find((key) => jobs[key].name === COMMITMENT_GATE_JOB) as string
    for (const name of COMMITMENT_HEAVY_JOBS) {
      const needs = byName(name).needs
      expect(([] as string[]).concat(needs ?? [])).toContain(gateKey)
    }
  })
})
