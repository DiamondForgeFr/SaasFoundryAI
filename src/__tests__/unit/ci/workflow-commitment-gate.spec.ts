import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { load } from 'js-yaml'

import { readValidationWorkflowTemplate, renderValidationWorkflow } from '../../../builders/impact-validation'
import { windowText } from '../../../ci/placement-view'
import { CI_DAYS, windowCovers } from '../../../ci/resources'
import { NIGHTLY_SCHEDULE, type CiWorkflowPlan, type RunnerCommitment } from '../../../ci/workflow-plan'
import { renderWorkflowTemplate } from '../../../ci/workflow-render'
import type { CiWindow } from '../../../types'
import { spawnSync } from '../../helpers/bounded-child'

// #1423 (FR-CIP-008, slice S5) — a lent machine's commitment is checked on the machine before any heavy job starts. The scripts are run as they are
// rendered: the gate with a fake clock, a fake load and a fake disk, the place step and the verdict with bash, and the conditions of the heavy jobs
// with a small reader of the expressions of GitHub, for every combination of where the work runs and what the gate said.

interface Step {
  id?: string
  name?: string
  run?: string
  if?: string
  'continue-on-error'?: boolean
  env?: Record<string, string>
  uses?: string
  with?: { script?: string }
}
interface Job {
  name: string
  needs?: string | string[]
  if?: string
  'runs-on': string
  permissions?: Record<string, string>
  'timeout-minutes'?: number
  outputs?: Record<string, string>
  services?: Record<string, { options?: string }>
  steps: Step[]
}
const parse = (text: string) => load(text) as { jobs: Record<string, Job> }

const WORKING_WINDOW: CiWindow = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }
const COMMITMENT: RunnerCommitment = { windows: [WORKING_WINDOW], timezone: 'Europe/Paris', maxLoadPerCore: 0.7, maxDiskGb: 40, maxCores: 4, maxMemoryGb: 8 }
const planOf = (commitment: RunnerCommitment, release: CiWorkflowPlan['places']['release'] = { type: 'github' }): CiWorkflowPlan => ({
  places: { prReady: { type: 'runner', label: 'build-box', commitment }, nightly: { type: 'runner', label: 'build-box', commitment }, release },
  localStatuses: []
})
const COMMITTED = planOf(COMMITMENT)
const NO_COMMITMENT: CiWorkflowPlan = { places: { prReady: { type: 'runner', label: 'build-box' }, nightly: { type: 'runner', label: 'build-box' }, release: { type: 'github' } }, localStatuses: [] }

let template: string
beforeAll(async () => {
  template = await readValidationWorkflowTemplate()
})
const render = (plan?: CiWorkflowPlan) => renderValidationWorkflow(template, { profile: 'monorepo', mainBranch: 'master', workingBranch: 'develop', plan })
const parsed = new Map<CiWorkflowPlan | undefined, Record<string, Job>>()
/** The jobs of the workflow rendered for a plan, parsed once (the property test below reads the gate several hundred times). */
function jobsOf(plan: CiWorkflowPlan | undefined): Record<string, Job> {
  if (!parsed.has(plan)) parsed.set(plan, parse(render(plan)).jobs)
  return parsed.get(plan) as Record<string, Job>
}

/** The script of the step of a job that runs a github-script, as rendered. */
function scriptOf(plan: CiWorkflowPlan, job: string, step: string): string {
  const found = jobsOf(plan)[job].steps.find((candidate) => candidate.id === step || candidate.name === step)?.with?.script
  if (!found) throw new Error(`no script in ${job}/${step}`)
  return found
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// the render: a machine that commits to nothing leaves the workflow as it was

describe('what the commitment adds to the workflow, and to which workflows', () => {
  it('adds nothing to a runner that commits to nothing: the render is the one it had before the commitments were enforced', () => {
    const jobs = jobsOf(NO_COMMITMENT)
    expect(Object.keys(jobs)).toEqual(['classify', 'validate', 'lifecycle', 'local_statuses', 'required_gate', 'validation_result'])
    expect(render(NO_COMMITMENT)).not.toMatch(/commitment|Commitment|gated|service_options/)
    expect(jobs.validate.needs).toBe('classify')
    expect(jobs.validation_result.needs).toEqual(['classify', 'validate', 'lifecycle', 'local_statuses'])
    expect(jobs.validation_result.permissions).toBeUndefined()
  })

  it('adds nothing to a placement that has no runner, and nothing to the legacy workflow', () => {
    const local: CiWorkflowPlan = { places: { prReady: { type: 'elsewhere', resource: 'local' }, nightly: { type: 'github' }, release: { type: 'github' } }, localStatuses: ['AI testing / Local CI'] }
    expect(render(local)).not.toMatch(/commitment|Commitment|gated|service_options/)
    expect(render()).not.toMatch(/commitment|Commitment|gated|service_options/)
  })

  it('adds the commitment job, between the classification and the heavy jobs, with the one scope it needs nowhere', () => {
    const jobs = jobsOf(COMMITTED)
    expect(Object.keys(jobs)).toEqual(['classify', 'commitment', 'validate', 'lifecycle', 'local_statuses', 'required_gate', 'validation_result'])
    const gate = jobs.commitment
    expect(gate.name).toBe('CI / Commitment gate')
    expect(gate.needs).toBe('classify')
    expect(gate.if).toBe("needs.classify.outputs.execute == 'true' && needs.classify.outputs.gated == 'true'")
    expect(gate['runs-on']).toBe('${{ fromJSON(needs.classify.outputs.runs_on) }}')
    expect(gate.permissions).toEqual({})
    expect(gate['timeout-minutes']).toBe(10)
    expect(Object.keys(gate.outputs ?? {})).toEqual(['refused', 'code', 'machine', 'reason', 'title', 'summary'])
  })

  it('refuses by failing a step of its own, which the required gate and a re-run both know by name', () => {
    const steps = jobsOf(COMMITTED).commitment.steps
    expect(steps.map((step) => step.name)).toEqual(['Check the tools of the machine', 'Check the commitment of the machine', 'Refuse the run'])
    expect(steps[2].if).toBe("steps.gate.outputs.refused == 'true'")
  })

  // a "Re-run failed jobs" keeps the commitment job as it was, and a job that waited for the machine behind another one starts when it is free: both may start after the window closed
  it('has each heavy job read the window again as its first steps, before the checkout, with the very steps and outputs of the commitment job', () => {
    const jobs = jobsOf(COMMITTED)
    for (const name of ['validate', 'lifecycle']) {
      // after the tools check of the commitment job, its two steps
      expect(jobs[name].steps.slice(0, 2)).toEqual(jobs.commitment.steps.slice(1))
      expect(jobs[name].outputs).toEqual(jobs.commitment.outputs)
      // the same bytes of the script, and not only the same parsed value
      expect(scriptOf(COMMITTED, name, 'gate')).toBe(scriptOf(COMMITTED, 'commitment', 'gate'))
    }
    expect(jobs.validate.steps[2].uses).toContain('actions/checkout')
    // the lifecycle job checks the tools once more, after its window and before the checkout
    expect(jobs.lifecycle.steps[2].name).toBe('Check the tools of the machine')
    expect(jobs.lifecycle.steps[3].uses).toContain('actions/checkout')
    const text = render(COMMITTED)
    const occurrences = (needle: string) => text.split(needle).length - 1
    expect(occurrences('name: Check the commitment of the machine')).toBe(3)
    expect(occurrences('const again = [')).toBe(3)
    expect(occurrences('name: Refuse the run')).toBe(3)
  })

  it('asks the repeated check only when a commitment is checked for this run, so that it never holds back a run that was not asked for it', () => {
    const jobs = jobsOf(COMMITTED)
    expect(jobs.commitment.steps[1].if).toBe("needs.classify.outputs.gated == 'true'")
    for (const name of ['validate', 'lifecycle']) expect(jobs[name].steps[0].if).toBe("needs.classify.outputs.gated == 'true'")
    for (const name of ['validate', 'lifecycle']) expect(jobs[name].steps[1].if).toBe("steps.gate.outputs.refused == 'true'")
    expect(jobsOf(NO_COMMITMENT).validate.steps[0].uses).toContain('actions/checkout')
    expect(jobsOf(NO_COMMITMENT).validate.outputs).toBeUndefined()
    expect(jobsOf(NO_COMMITMENT).lifecycle.outputs).toBeUndefined()
  })

  it('has no check of two jobs under one name, and none under the name of the check the verdict publishes', () => {
    const names = Object.values(jobsOf(COMMITTED)).map((job) => job.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names).not.toContain('CI / Commitment')
  })

  it('lets exactly one job write a check, and only the check scope: the verdict', () => {
    const jobs = jobsOf(COMMITTED)
    const writers = Object.entries(jobs).filter(([, job]) => job.permissions !== undefined && Object.keys(job.permissions).length > 0)
    expect(Object.fromEntries(writers.map(([key, job]) => [key, job.permissions]))).toEqual({
      local_statuses: { statuses: 'read' },
      required_gate: { actions: 'read' },
      validation_result: { checks: 'write' }
    })
    expect(writers.filter(([, job]) => job.permissions?.checks === 'write').map(([key]) => key)).toEqual(['validation_result'])
    // the machine's job holds no scope at all, and the heavy jobs only the default of the workflow (contents: read)
    expect(jobs.commitment.permissions).toEqual({})
    expect(jobs.validate.permissions).toBeUndefined()
    expect(jobs.lifecycle.permissions).toBeUndefined()
    expect(jobs.validation_result.needs).toEqual(['classify', 'validate', 'lifecycle', 'local_statuses', 'commitment'])
  })

  it('keeps the heavy jobs waiting for the commitment, with the condition that never skips them for a commitment that was not asked', () => {
    const jobs = jobsOf(COMMITTED)
    expect(jobs.validate.needs).toEqual(['classify', 'commitment'])
    expect(jobs.lifecycle.needs).toEqual(['classify', 'commitment'])
    for (const name of ['validate', 'lifecycle']) expect(jobs[name].if).toContain("(needs.classify.outputs.gated != 'true' || needs.commitment.result == 'success')")
  })

  it('holds the service container to half of what the machine caps, only when the lifecycle job runs on a machine that caps', () => {
    const lifecycle = jobsOf(COMMITTED).lifecycle
    expect(lifecycle.services?.postgres.options).toContain('${{ needs.classify.outputs.service_options }}')
    expect(lifecycle.services?.postgres.options).toContain('--health-cmd')
    expect(jobsOf(NO_COMMITMENT).lifecycle.services?.postgres.options).not.toContain('service_options')
    expect(render()).not.toContain('service_options')
  })

  it('writes the schedule the warning reasons about', () => {
    expect(template).toContain(`cron: '${NIGHTLY_SCHEDULE.cron}'`)
  })

  it('leaves no marker and no placeholder behind, and is not the legacy workflow', () => {
    expect(render(COMMITTED)).not.toBe(render())
    expect(render(COMMITTED)).not.toMatch(/@ci:|\{\{[A-Z_]+\}\}/)
    expect(render(NO_COMMITMENT)).not.toMatch(/@ci:|\{\{[A-Z_]+\}\}/)
    expect(renderWorkflowTemplate(template, COMMITTED)).not.toMatch(/@ci:|\{\{CI_(?:PLACE|RUNS_ON|COMMITMENT|SERVICE_OPTIONS|LOCAL)/)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// #1425: what a lent machine must have, checked on the machine before a job needs it. GitHub-hosted runners ship all of it, so a lent machine that lacks one
// failed with "docker: command not found" at the set-up of the job, or with a database script that hides why.

describe('the tools the machine must have are checked on it, and named with what installs them', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sf-commitment-tools-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const toolsStep = (plan: CiWorkflowPlan, job: string): Step => {
    const found = jobsOf(plan)[job].steps.find((step) => step.name === 'Check the tools of the machine')
    if (!found) throw new Error(`no tools step in ${job}`)
    return found
  }

  it('checks them in the job that runs on the machine before the heavy jobs, and again in the lifecycle job, on a self-hosted machine only', () => {
    for (const job of ['commitment', 'lifecycle']) {
      const step = toolsStep(COMMITTED, job)
      expect(step.if).toBe("runner.environment == 'self-hosted'")
      expect(step.env).toEqual({ PROFILE: 'monorepo' })
    }
    expect(jobsOf(COMMITTED).commitment.steps[0].name).toBe('Check the tools of the machine')
    // the impact validation needs none of the list
    expect(jobsOf(COMMITTED).validate.steps.map((step) => step.name)).not.toContain('Check the tools of the machine')
  })

  it('checks them in the lifecycle job of a machine that commits to nothing checked before a job, where there is no commitment job', () => {
    for (const plan of [NO_COMMITMENT, planOf({ maxCores: 2 })]) {
      expect(toolsStep(plan, 'lifecycle').if).toBe("runner.environment == 'self-hosted'")
    }
    expect(jobsOf(NO_COMMITMENT).lifecycle.steps[0].name).toBe('Check the tools of the machine')
  })

  it('leaves the workflow of a project that placed nothing, or that lends no machine, without the step', () => {
    const local: CiWorkflowPlan = { places: { prReady: { type: 'elsewhere', resource: 'local' }, nightly: { type: 'github' }, release: { type: 'github' } }, localStatuses: ['AI testing / Local CI'] }
    for (const plan of [undefined, local]) expect(render(plan)).not.toContain('Check the tools of the machine')
  })

  async function check(plan: CiWorkflowPlan, profile: string, installed: string[]): Promise<{ status: number | null; output: string }> {
    const bin = path.join(dir, 'bin')
    await rm(bin, { recursive: true, force: true })
    await mkdir(bin, { recursive: true })
    for (const name of installed) {
      await writeFile(path.join(bin, name), '#!/bin/sh\nexit 0\n')
      await chmod(path.join(bin, name), 0o755)
    }
    const script = path.join(dir, 'tools.sh')
    await writeFile(script, toolsStep(plan, 'commitment').run ?? '')
    // the shell GitHub runs a `shell: bash` step with, on a PATH that holds nothing but the tools the machine has
    const run = spawnSync('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], { encoding: 'utf8', env: { PATH: bin, PROFILE: profile } })
    return { status: run.status, output: `${run.stdout}${run.stderr}` }
  }

  it('passes on a machine that has Docker and psql', async () => {
    expect(await check(COMMITTED, 'monorepo', ['docker', 'psql'])).toEqual({ status: 0, output: '' })
  })

  it('fails at once on a machine without them, naming each one missing and what installs it on Debian or Ubuntu', async () => {
    const { status, output } = await check(COMMITTED, 'monorepo', [])
    expect(status).toBe(1)
    expect(output).toContain('::error')
    expect(output).toContain('Docker')
    expect(output).toContain('sudo apt-get install -y docker.io')
    expect(output).toContain('sudo usermod -aG docker')
    expect(output).toContain('sudo apt-get install -y postgresql-client')
    const oneMissing = await check(COMMITTED, 'api', ['docker'])
    expect(oneMissing.status).toBe(1)
    expect(oneMissing.output).not.toContain('docker.io')
    expect(oneMissing.output).toContain('postgresql-client')
  })

  it('does not ask a web project for psql: no job of it uses a database script', async () => {
    expect(await check(COMMITTED, 'web', ['docker'])).toEqual({ status: 0, output: '' })
  })

  it('says of Docker that it is not usable when the daemon does not answer the user of the runner', async () => {
    const bin = path.join(dir, 'bin')
    await mkdir(bin, { recursive: true })
    await writeFile(path.join(bin, 'docker'), '#!/bin/sh\necho permission denied >&2\nexit 1\n')
    await chmod(path.join(bin, 'docker'), 0o755)
    const script = path.join(dir, 'tools.sh')
    await writeFile(script, toolsStep(COMMITTED, 'commitment').run ?? '')
    const run = spawnSync('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], { encoding: 'utf8', env: { PATH: bin, PROFILE: 'web' } })
    expect(run.status).toBe(1)
    expect(`${run.stdout}${run.stderr}`).toContain('sudo usermod -aG docker')
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// the place step: which work has a commitment to check

describe('the place step gives the commitment of the work that runs on a machine, and of nothing else', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sf-commitment-place-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  const OWN = { REPOSITORY: 'acme/app', PR_HEAD_REPO: 'acme/app', PR_HEAD_FORK: 'false' }

  async function place(plan: CiWorkflowPlan, env: Record<string, string>): Promise<Record<string, string>> {
    const step = jobsOf(plan).classify.steps.find((candidate) => candidate.id === 'place')
    const script = path.join(dir, 'place.sh')
    const output = path.join(dir, 'output')
    await writeFile(script, step?.run ?? '')
    await writeFile(output, '')
    const baked = Object.fromEntries(Object.entries(step?.env ?? {}).filter(([, value]) => !value.startsWith('${{')))
    const run = spawnSync('bash', [script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ...baked, EVENT_NAME: '', FORCE_REASON: '', DEFERRED: 'false', REPOSITORY: '', PR_HEAD_REPO: '', PR_HEAD_FORK: '', ...env, GITHUB_OUTPUT: output }
    })
    expect(run.status).toBe(0)
    return Object.fromEntries(
      (await readFile(output, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
    )
  }

  const GATED = { label: 'build-box', windows: [WORKING_WINDOW], timezone: 'Europe/Paris', maxLoadPerCore: 0.7, maxDiskGb: 40 }

  it('gives a pull request of the repository, which runs on the machine, the commitment and the limits of the service container', async () => {
    const outputs = await place(COMMITTED, { EVENT_NAME: 'pull_request', ...OWN })
    expect(outputs).toMatchObject({ where: 'runner', gated: 'true', service_options: '--cpus 2 --memory 4096m' })
    expect(JSON.parse(outputs.commitment)).toEqual(GATED)
  })

  it('gives the nightly suites the commitment of their own machine', async () => {
    const other: CiWorkflowPlan = { ...COMMITTED, places: { ...COMMITTED.places, nightly: { type: 'runner', label: 'night-box', commitment: { maxDiskGb: 10 } } } }
    const outputs = await place(other, { EVENT_NAME: 'schedule' })
    expect(outputs).toMatchObject({ where: 'runner', gated: 'true', service_options: '' })
    expect(JSON.parse(outputs.commitment)).toEqual({ label: 'night-box', maxDiskGb: 10 })
  })

  it.each([
    ['a pull request from a fork', { EVENT_NAME: 'pull_request', ...OWN, PR_HEAD_REPO: 'mallory/app', PR_HEAD_FORK: 'true' }],
    ['a pull request that names no origin', { EVENT_NAME: 'pull_request', ...OWN, PR_HEAD_REPO: '', PR_HEAD_FORK: '' }],
    ['the merge queue', { EVENT_NAME: 'merge_group', ...OWN }],
    ['a manual run', { EVENT_NAME: 'workflow_dispatch', ...OWN }],
    ['the release builds, which are on GitHub', { EVENT_NAME: 'push', FORCE_REASON: 'RELEASE_EVENT_FULL' }]
  ])('gives %s no commitment to check and no limit: it runs on GitHub-hosted runners', async (_name, env) => {
    expect(await place(COMMITTED, env)).toMatchObject({ where: 'github', gated: 'false', commitment: '', service_options: '' })
  })

  it('does not gate a machine that only caps its cores: there is nothing to check before a job, and the service container still gets its limit', async () => {
    const caps = planOf({ maxCores: 2 })
    expect(await place(caps, { EVENT_NAME: 'pull_request', ...OWN })).toMatchObject({ where: 'runner', gated: 'false', commitment: '', service_options: '--cpus 1' })
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// the gate itself: what it decides on a fake clock, a fake load and a fake disk

/** A `Date` that tells the time `utc` says, and whose local clock is `offsetMinutes` ahead of UTC: the clock of the machine, as the script reads it without a zone. */
function machineClock(utc: string, offsetMinutes = 0): DateConstructor {
  const fixed = Date.parse(utc)
  class MachineDate extends Date {
    constructor(...args: unknown[]) {
      super(...((args.length === 0 ? [fixed] : args) as [number]))
    }
    static now(): number {
      return fixed
    }
    private shifted(): Date {
      return new Date(this.getTime() + offsetMinutes * 60000)
    }
    getDay(): number {
      return this.shifted().getUTCDay()
    }
    getHours(): number {
      return this.shifted().getUTCHours()
    }
    getMinutes(): number {
      return this.shifted().getUTCMinutes()
    }
  }
  return MachineDate as unknown as DateConstructor
}

interface Machine {
  utc: string
  /** How far the local clock of the machine is ahead of UTC, in minutes. */
  offset?: number
  cores?: number
  /** The one-minute load average. */
  load?: number
  /** What `du -sk` prints, or the error it throws. */
  du?: string | Error
}

const WORK = '/runner-home/actions-runner/_work'

async function gate(commitment: Record<string, unknown>, machine: Machine, env: Record<string, string> = {}) {
  const outputs: Record<string, string> = {}
  const core = {
    setOutput: jest.fn((key: string, value: string) => {
      outputs[key] = value
    }),
    setFailed: jest.fn(),
    info: jest.fn(),
    warning: jest.fn()
  }
  const execFileSync = jest.fn<string, unknown[]>(() => {
    if (machine.du instanceof Error) throw machine.du
    return machine.du ?? '1024\t/'
  })
  const modules: Record<string, unknown> = {
    os: { cpus: () => Array.from({ length: machine.cores ?? 4 }), loadavg: () => [machine.load ?? 0, 0, 0] },
    path,
    child_process: { execFileSync }
  }
  const body = scriptOf(COMMITTED, 'commitment', 'gate')
  const run = new Function('core', 'process', 'require', 'Date', `return (async () => {${body}})()`)
  await run(
    core,
    { env: { COMMITMENT: JSON.stringify(commitment), RUNNER_WORKSPACE: `${WORK}/app`, GITHUB_RUN_ID: '4242', GITHUB_REPOSITORY: 'acme/app', ...env } },
    (name: string) => modules[name],
    machineClock(machine.utc, machine.offset)
  )
  return { outputs, core, execFileSync }
}

const LABEL = { label: 'build-box' }
const WINDOWED = { ...LABEL, windows: [WORKING_WINDOW], timezone: 'Europe/Paris' }

describe('the window', () => {
  it('lets a run start inside the window, on the clock of the zone the commitment names', async () => {
    // Tuesday 23:30 in Paris is 22:30 UTC
    const run = await gate(WINDOWED, { utc: '2026-12-22T22:30:00Z' })
    expect(run.outputs).toMatchObject({ refused: 'false', machine: 'build-box' })
    expect(run.core.setFailed).not.toHaveBeenCalled()
  })

  it('refuses a run outside it, with the code, the machine, the window, the zone, the time there and when it opens next', async () => {
    // Saturday 14:12 in Paris is 13:12 UTC; Saturday opens nothing, so the window opens on Monday at 20:00, 2 d 5 h 48 min later
    const run = await gate(WINDOWED, { utc: '2026-12-26T13:12:00Z' })
    expect(run.outputs.refused).toBe('true')
    expect(run.outputs.code).toBe('COMMITMENT_WINDOW')
    expect(run.outputs.title).toBe('Action required: build-box is outside its window')
    expect(run.outputs.reason).toBe('build-box lends itself to the CI only mon-fri 20:00-07:00 (Europe/Paris). It is sat 14:12 there, and the window opens next on mon 20:00 (in 2 d 5 h 48 min).')
    expect(run.outputs.summary).toContain('**COMMITMENT_WINDOW**')
    expect(run.outputs.summary).toContain(run.outputs.reason)
    expect(run.outputs.summary).toContain('Re-run the failed jobs of this run once the window opens (mon 20:00)')
    expect(run.outputs.summary).toContain('gh run rerun 4242 --failed')
  })

  // GitHub gives the check it publishes the page of the check, which does not name the run: the summary is where a person gets to the run
  it('links the summary to the page of the run, on the server the run is on, and says no more than "this run" when it cannot know the page', async () => {
    const closed = { utc: '2026-12-26T13:12:00Z' }
    const github = await gate(WINDOWED, closed)
    expect(github.outputs.summary).toContain('open [the page of the run](https://github.com/acme/app/actions/runs/4242), Re-run jobs, Re-run failed jobs, or gh run rerun 4242 --failed')
    const enterprise = await gate(WINDOWED, closed, { GITHUB_SERVER_URL: 'https://ghe.example' })
    expect(enterprise.outputs.summary).toContain('[the page of the run](https://ghe.example/acme/app/actions/runs/4242)')
    const unknown = await gate(WINDOWED, closed, { GITHUB_REPOSITORY: '' })
    expect(unknown.outputs.summary).not.toContain('](')
    expect(unknown.outputs.summary).toContain('Actions, this run, Re-run jobs, Re-run failed jobs, or gh run rerun 4242 --failed')
  })

  it('reads the clock of the machine itself when the commitment names no zone', async () => {
    // 13:12 UTC on a Saturday is 14:12 on a machine whose clock is an hour ahead of UTC
    const run = await gate({ ...LABEL, windows: [WORKING_WINDOW] }, { utc: '2026-12-26T13:12:00Z', offset: 60 })
    expect(run.outputs.reason).toBe('build-box lends itself to the CI only mon-fri 20:00-07:00 (its own clock). It is sat 14:12 there, and the window opens next on mon 20:00 (in 2 d 5 h 48 min).')
    // 05:12 UTC on that Saturday is Friday 21:12 on a machine eight hours behind UTC: inside the window that opened that evening
    const behind = await gate({ ...LABEL, windows: [WORKING_WINDOW] }, { utc: '2026-12-26T05:12:00Z', offset: -8 * 60 })
    expect(behind.outputs.refused).toBe('false')
  })

  // a window belongs to the day it opens
  it.each([
    ['Saturday 03:00, in the window that opened on Friday', '2026-12-26T02:00:00Z', false],
    ['Saturday 07:00, where `to` is not inside', '2026-12-26T06:00:00Z', true],
    ['Friday 03:00, in the window that opened on Thursday', '2026-12-25T02:00:00Z', false],
    ['Friday 19:59, before the window of that evening opens', '2026-12-25T18:59:00Z', true],
    ['Saturday 20:30, since Saturday opens nothing', '2026-12-26T19:30:00Z', true],
    ['Monday 20:00, where `from` is inside', '2026-12-21T19:00:00Z', false],
    ['Monday 03:00, in the window of Sunday, which opens nothing', '2026-12-21T02:00:00Z', true]
  ])('reads %s', async (_name, utc, refused) => {
    expect((await gate(WINDOWED, { utc })).outputs.refused).toBe(String(refused))
  })

  it('follows the zone through a change of the clocks: the same wall time is a different instant in winter and in summer', async () => {
    // Paris moves from UTC+1 to UTC+2 on Sunday 2026-03-29
    expect((await gate(WINDOWED, { utc: '2026-03-27T18:30:00Z' })).outputs.refused).toBe('true') // Friday 19:30 CET
    expect((await gate(WINDOWED, { utc: '2026-03-30T18:30:00Z' })).outputs.refused).toBe('false') // Monday 20:30 CEST
    expect((await gate(WINDOWED, { utc: '2026-03-30T17:30:00Z' })).outputs.reason).toContain('opens next on mon 20:00 (in 30 min)')
  })

  it('says every window it reads, the way sf ci says it', async () => {
    const windows: CiWindow[] = [
      { days: ['sat', 'sun'], from: '08:00', to: '12:00' },
      { days: ['mon', 'wed'], from: '22:00', to: '02:00' },
      { days: ['tue', 'wed', 'thu'], from: '18:30', to: '23:15' }
    ]
    const run = await gate({ ...LABEL, windows, timezone: 'UTC' }, { utc: '2026-12-23T14:00:00Z' })
    expect(run.outputs.reason).toContain(`only ${windows.map(windowText).join(' and ')} (UTC)`)
  })

  it('never reads the clock when the commitment holds no window', async () => {
    const run = await gate({ ...LABEL, maxLoadPerCore: 1 }, { utc: '2026-12-26T13:12:00Z' })
    expect(run.outputs.refused).toBe('false')
  })

  // the rule is `windowCovers` of the CLI, which the views and an executor share: the copy in the workflow follows it on every instant of a week
  it('agrees with windowCovers on 150 instants of random windows, and finds the moment it opens next by itself', async () => {
    let seed = 20261223
    const random = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296
      return seed / 4294967296
    }
    const time = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
    for (let sample = 0; sample < 150; sample++) {
      const windows: CiWindow[] = Array.from({ length: 1 + Math.floor(random() * 2) }, () => {
        const days = CI_DAYS.filter(() => random() < 0.45)
        const from = Math.floor(random() * 96) * 15
        let to = Math.floor(random() * 96) * 15
        if (to === from) to = (to + 15) % 1440
        return { days: days.length > 0 ? [...days] : ['wed'], from: time(from), to: time(to) }
      })
      // Monday 2026-12-21 00:00 UTC is a Monday: the machine's clock is UTC
      const minute = Math.floor(random() * 7 * 1440)
      const at = Date.parse('2026-12-21T00:00:00Z') + minute * 60000
      const day = CI_DAYS[Math.floor(minute / 1440)]
      const covered = windowCovers(windows, day, minute % 1440)
      const run = await gate({ ...LABEL, windows }, { utc: new Date(at).toISOString() })
      expect({ sample, refused: run.outputs.refused }).toEqual({ sample, refused: String(!covered) })
      if (covered) continue
      let opens: number | undefined
      for (let ahead = 1; ahead <= 8 * 1440 && opens === undefined; ahead++) {
        const moment = minute + ahead
        if (windowCovers(windows, CI_DAYS[Math.floor(moment / 1440) % 7], moment % 1440)) opens = moment
      }
      const text = opens === undefined ? 'no opening in the next 8 days' : `the window opens next on ${CI_DAYS[Math.floor(opens / 1440) % 7]} ${time(opens % 1440)}`
      expect({ sample, reason: run.outputs.reason }).toEqual({ sample, reason: expect.stringContaining(text) })
    }
  })
})

describe('the load', () => {
  const LOADED = { ...LABEL, maxLoadPerCore: 0.7 }

  it('refuses a run when the load of the last minute, per core, is above what the machine commits to', async () => {
    const run = await gate(LOADED, { utc: '2026-12-22T22:30:00Z', cores: 4, load: 3.2 })
    expect(run.outputs).toMatchObject({ refused: 'true', code: 'COMMITMENT_LOAD', title: 'Action required: build-box is too busy' })
    expect(run.outputs.reason).toBe('build-box commits to no job above a load of 0.7 per core, and its load is 0.80 per core (3.20 over 4 cores).')
    expect(run.outputs.summary).toContain('once the machine is quieter')
  })

  it('lets a run start at exactly the load it commits to: only above it, no job starts', async () => {
    expect((await gate(LOADED, { utc: '2026-12-22T22:30:00Z', cores: 4, load: 2.8 })).outputs.refused).toBe('false')
  })

  it('counts the logical cores of the machine, whatever the caps say', async () => {
    expect((await gate(LOADED, { utc: '2026-12-22T22:30:00Z', cores: 16, load: 3.2 })).outputs.refused).toBe('false')
  })

  it('does not ask for the load when the commitment holds none', async () => {
    const run = await gate(LABEL, { utc: '2026-12-22T22:30:00Z', cores: 1, load: 99 })
    expect(run.outputs.refused).toBe('false')
  })
})

describe('the disk', () => {
  const DISK = { ...LABEL, maxDiskGb: 40 }
  const GIB = 1024 * 1024

  it('measures the work folder of the runner, the one the folder of the repository is in, with du and no shell', async () => {
    const run = await gate(DISK, { utc: '2026-12-22T22:30:00Z', du: `${10 * GIB}\t${WORK}\n` })
    expect(run.execFileSync).toHaveBeenCalledWith('du', ['-sk', WORK], expect.objectContaining({ encoding: 'utf8' }))
    expect(run.outputs.refused).toBe('false')
  })

  it('refuses a run when the work folder already holds what the machine commits to, and says the size without saying where', async () => {
    const run = await gate(DISK, { utc: '2026-12-22T22:30:00Z', du: `${52 * GIB}\t${WORK}\n` })
    expect(run.outputs).toMatchObject({ refused: 'true', code: 'COMMITMENT_DISK', title: 'Action required: build-box is over its disk commitment' })
    expect(run.outputs.reason).toBe('build-box commits to 40 GB of disk at most, and the work folder of its runner already holds 52.0 GB.')
    for (const field of ['reason', 'summary', 'title']) expect(run.outputs[field]).not.toContain(WORK)
  })

  it('reads the size du prints even when it could not read an entry and exited with an error', async () => {
    const partial = Object.assign(new Error('du: some entries could not be read'), { stdout: `${41 * GIB}\t${WORK}\n` })
    expect((await gate(DISK, { utc: '2026-12-22T22:30:00Z', du: partial })).outputs.code).toBe('COMMITMENT_DISK')
  })

  it('fails, and does not refuse, when the size cannot be read: a commitment nobody can check is not a pass, and not a request to wait either', async () => {
    const run = await gate(DISK, { utc: '2026-12-22T22:30:00Z', du: new Error('du: command not found') })
    expect(run.core.setFailed).toHaveBeenCalledWith(expect.stringContaining('could not be checked'))
    expect(run.outputs.refused).toBeUndefined()
  })
})

describe('the time zone', () => {
  it('fails with a plain failure that names the zone and what to do when the machine does not know the zone of the commitment', async () => {
    const run = await gate({ ...LABEL, windows: [WORKING_WINDOW], timezone: 'Nowhere/Atlantis' }, { utc: '2026-12-22T22:30:00Z' })
    expect(run.core.setFailed).toHaveBeenCalledTimes(1)
    const [[message]] = run.core.setFailed.mock.calls as unknown as Array<[string]>
    expect(message).toContain('The time zone Nowhere/Atlantis of the commitment of build-box is not one this machine knows')
    expect(message).toContain('This is a failure and not a refusal')
    expect(message).toContain('sf ci machine commit build-box --timezone <IANA name>')
    expect(message).toContain('tzdata')
    // a failure and not a refusal: nothing is said as an output, so the commitment is not published as action required and the verdict says the gate did not complete
    expect(run.outputs.refused).toBeUndefined()
    expect(run.outputs.code).toBeUndefined()
  })

  it.each(['validate', 'lifecycle'])('fails the same way in the %s job, which repeats the check', async (job) => {
    const run = await gate({ ...LABEL, windows: [WORKING_WINDOW], timezone: 'Nowhere/Atlantis' }, { utc: '2026-12-22T22:30:00Z' }, { GITHUB_JOB: job })
    expect(run.core.setFailed).toHaveBeenCalledWith(expect.stringContaining('Nowhere/Atlantis'))
    expect(run.outputs.refused).toBeUndefined()
  })

  it('reads the clock of the machine when the commitment names no zone', async () => {
    expect((await gate({ ...LABEL, windows: [WORKING_WINDOW] }, { utc: '2026-12-22T22:30:00Z' })).core.setFailed).not.toHaveBeenCalled()
  })
})

describe('the check that a heavy job repeats when it starts', () => {
  const FULL = { ...WINDOWED, maxLoadPerCore: 0.7, maxDiskGb: 40 }
  const OUTSIDE = '2026-12-26T13:12:00Z' // Saturday afternoon in Paris
  const INSIDE = '2026-12-22T22:30:00Z' // Tuesday 23:30 in Paris
  const BUSY = { cores: 2, load: 4, du: `${50 * 1024 * 1024}\t${WORK}\n` }

  it.each(['validate', 'lifecycle'])('refuses %s outside the window, with the same reason and code as the commitment job, and says it is this job that was held back', async (job) => {
    const first = await gate(FULL, { utc: OUTSIDE })
    const again = await gate(FULL, { utc: OUTSIDE }, { GITHUB_JOB: job })
    expect(again.outputs).toMatchObject({ refused: 'true', code: 'COMMITMENT_WINDOW', machine: 'build-box', reason: first.outputs.reason, title: first.outputs.title })
    expect(again.outputs.summary).toContain('build-box did not let this job start')
    expect(first.outputs.summary).toContain('build-box did not let this run start')
  })

  it.each(['validate', 'lifecycle'])('lets %s start inside the window, whatever the load and the disk are: they are not read again', async (job) => {
    const run = await gate(FULL, { utc: INSIDE, ...BUSY }, { GITHUB_JOB: job })
    expect(run.outputs).toMatchObject({ refused: 'false', machine: 'build-box' })
    expect(run.execFileSync).not.toHaveBeenCalled()
    expect(run.core.setFailed).not.toHaveBeenCalled()
  })

  it('reads the load and the disk in the commitment job, and in a job it does not know', async () => {
    for (const env of [{ GITHUB_JOB: 'commitment' }, { GITHUB_JOB: 'something-else' }, {}] as Array<Record<string, string>>) {
      const run = await gate(FULL, { utc: INSIDE, ...BUSY }, env)
      expect(run.outputs.refused).toBe('true')
      expect(run.outputs.reason).toContain('load of 0.7 per core')
      expect(run.outputs.reason).toContain('GB of disk at most')
    }
  })

  it('has nothing to read in a heavy job of a machine that only commits to a load or a disk, and lets it start', async () => {
    const run = await gate({ ...LABEL, maxLoadPerCore: 0.7, maxDiskGb: 40 }, { utc: OUTSIDE, ...BUSY }, { GITHUB_JOB: 'validate' })
    expect(run.outputs.refused).toBe('false')
  })
})

describe('what the gate says when several commitments refuse, and what it never says', () => {
  it('names the first as the code and every one in the summary, in the order window, load, disk', async () => {
    const run = await gate({ ...WINDOWED, maxLoadPerCore: 0.7, maxDiskGb: 40 }, { utc: '2026-12-26T13:12:00Z', cores: 2, load: 4, du: `${50 * 1024 * 1024}\t${WORK}\n` })
    expect(run.outputs.code).toBe('COMMITMENT_WINDOW')
    expect(run.outputs.summary).toContain('**COMMITMENT_WINDOW, COMMITMENT_LOAD, COMMITMENT_DISK**')
    expect(run.outputs.reason).toContain('lends itself')
    expect(run.outputs.reason).toContain('load of 0.7 per core')
    expect(run.outputs.reason).toContain('GB of disk at most')
  })

  it('writes a reason on one line, so that it is safe in the annotation of the verdict', async () => {
    const run = await gate({ ...WINDOWED, maxLoadPerCore: 0.7, maxDiskGb: 40 }, { utc: '2026-12-26T13:12:00Z', cores: 2, load: 4, du: `${50 * 1024 * 1024}\t${WORK}\n` })
    expect(run.outputs.reason).not.toMatch(/[\r\n%]/)
    expect(run.outputs.title).not.toMatch(/[\r\n]/)
  })

  it('carries no address, no account and no path of the machine in what it says', async () => {
    const run = await gate(
      { ...WINDOWED, maxLoadPerCore: 0.7, maxDiskGb: 40 },
      { utc: '2026-12-26T13:12:00Z', cores: 2, load: 4, du: `${50 * 1024 * 1024}\t${WORK}\n` },
      { GITHUB_REPOSITORY: 'acme/app', RUNNER_NAME: 'build-box' }
    )
    for (const field of ['reason', 'title']) expect(run.outputs[field]).not.toMatch(/\/runner-home|acme|@|https?:/)
    // the one address the summary carries is the page of the run, in the repository the check is published in (which is not the machine's): nothing else
    const page = 'https://github.com/acme/app/actions/runs/4242'
    expect(run.outputs.summary.match(/https?:[^\s)]+/g)).toEqual([page])
    expect(run.outputs.summary.replace(`(${page})`, '')).not.toMatch(/\/runner-home|acme|@|https?:/)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// the verdict: never a pass, never a skip

describe('the verdict of the validation when a machine commits to something', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sf-commitment-verdict-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const ALL_FALSE = { GUARDS: 'false', DOCS: 'false', FRONTEND: 'false', BACKEND: 'false', SHARED: 'false', HARNESS_SCAFFOLD: 'false', LIFECYCLE: 'false' }
  const GREEN = { CLASSIFY_RESULT: 'success', CONTRACT_VERSION: '1', EXECUTE: 'true', FULL: 'false', MODE: 'selective', REASON_CODE: 'X' }
  const ON_RUNNER = {
    WHERE: 'runner',
    LOCAL_STATUSES_RESULT: 'skipped',
    GATED: 'true',
    COMMITMENT_RESULT: 'success',
    COMMITMENT_REFUSED: 'false',
    COMMITMENT_CODE: '',
    COMMITMENT_MACHINE: 'build-box',
    COMMITMENT_REASON: '',
    SHARED: 'true',
    VALIDATE_RESULT: 'success'
  }

  async function verdict(env: Record<string, string>) {
    const step = jobsOf(COMMITTED).validation_result.steps.find((candidate) => candidate.name === 'Verify the requested validation plan completed')
    const script = path.join(dir, 'verdict.sh')
    await writeFile(script, step?.run ?? '')
    return spawnSync('bash', [script], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', LIFECYCLE_RESULT: 'skipped', ...GREEN, ...ALL_FALSE, ...ON_RUNNER, ...env } })
  }

  const REFUSAL = {
    COMMITMENT_RESULT: 'failure',
    COMMITMENT_REFUSED: 'true',
    COMMITMENT_CODE: 'COMMITMENT_WINDOW',
    COMMITMENT_REASON: 'build-box lends itself to the CI only mon-fri 20:00-07:00. It is sat 14:12 there, and the window opens next on mon 20:00 (in 2 d 5 h 48 min).',
    VALIDATE_RESULT: 'skipped'
  }

  it('is green when the machine allowed the run and the heavy jobs ran', async () => {
    const run = await verdict({})
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('build-box is within what it commits to')
  })

  it.each(['COMMITMENT_WINDOW', 'COMMITMENT_LOAD', 'COMMITMENT_DISK'])('is red when the machine refused the run, and names the machine and %s in the annotation', async (code) => {
    const run = await verdict({ ...REFUSAL, COMMITMENT_CODE: code })
    expect(run.status).toBe(1)
    expect(run.stdout).toContain(`::error title=Outside the commitment of build-box (${code})::build-box lends itself`)
    expect(run.stdout).toContain('Re-run the failed jobs once the machine allows the run.')
    expect(run.stdout).toContain('skipped by the commitment of build-box')
  })

  it('puts the reason on one line for the annotation, whether the machine wrote a line feed or a carriage return', async () => {
    const run = await verdict({ ...REFUSAL, COMMITMENT_REASON: 'build-box lends itself\r\nto the CI\rat night.\n::error::forged' })
    expect(run.status).toBe(1)
    expect(run.stdout).not.toContain('\r')
    const annotations = run.stdout.split('\n').filter((line) => line.startsWith('::'))
    // the reason is one annotation: the command that its text imitates is mid-line, where GitHub reads none
    expect(annotations).toEqual([
      '::error title=Outside the commitment of build-box (COMMITMENT_WINDOW)::build-box lends itself  to the CI at night. ::error::forged Re-run the failed jobs once the machine allows the run.',
      '::error::The impact-aware validation plan did not complete.'
    ])
  })

  // the window is read again when a heavy job starts: a refusal there is the cause of the failure of the job, and the commitment job was within its word
  it.each([
    ['VALIDATE', 'The impact validation was held back when it started'],
    ['LIFECYCLE', 'The lifecycle validation was held back when it started']
  ])('is red, and names the commitment as the cause, when the %s job read the window again and refused', async (job, held) => {
    const run = await verdict({
      [`${job}_RESULT`]: 'failure',
      [`${job}_REFUSED`]: 'true',
      [`${job}_CODE`]: 'COMMITMENT_WINDOW',
      [`${job}_MACHINE`]: 'build-box',
      [`${job}_REASON`]: REFUSAL.COMMITMENT_REASON
    })
    expect(run.status).toBe(1)
    expect(run.stdout).toContain('build-box is within what it commits to')
    expect(run.stdout).toContain(`${held} by the commitment of build-box (COMMITMENT_WINDOW), which is still a failure: build-box lends itself`)
    expect(run.stdout).toContain('::error title=Outside the commitment of build-box (COMMITMENT_WINDOW)::build-box lends itself')
  })

  it('says nothing of a refusal that no heavy job made, and stays red for a heavy job that failed on its own', async () => {
    const run = await verdict({ VALIDATE_RESULT: 'failure', VALIDATE_REFUSED: 'false', LIFECYCLE_REFUSED: '' })
    expect(run.status).toBe(1)
    expect(run.stdout).not.toContain('held back')
    expect(run.stdout).not.toContain('Outside the commitment')
  })

  // a skipped job reads as a pass for a required check: whatever the heavy jobs did, a refused run is red
  it.each(['success', 'skipped', 'failure', 'cancelled'])('is red for a refused run whatever the validation job did (%s)', async (result) => {
    expect((await verdict({ ...REFUSAL, VALIDATE_RESULT: result })).status).toBe(1)
    expect((await verdict({ ...REFUSAL, VALIDATE_RESULT: result, SHARED: 'false' })).status).toBe(1)
  })

  it('is red for a refused run that asked for nothing to validate: the refusal is not a lane, and nothing may read as a pass', async () => {
    expect((await verdict({ ...REFUSAL, SHARED: 'false' })).status).toBe(1)
  })

  it('is red when the gate did not complete, and says that it is a failure and not a refusal', async () => {
    const run = await verdict({ COMMITMENT_RESULT: 'failure', COMMITMENT_REFUSED: '', VALIDATE_RESULT: 'skipped' })
    expect(run.status).toBe(1)
    expect(run.stdout).toContain('The commitment gate did not complete (result: failure)')
    expect(run.stdout).not.toContain('Outside the commitment')
  })

  it.each(['skipped', 'cancelled', ''])('is red when the gate that was asked for is %j: nothing says the machine allows the run', async (result) => {
    expect((await verdict({ COMMITMENT_RESULT: result, COMMITMENT_REFUSED: '', VALIDATE_RESULT: 'skipped' })).status).toBe(1)
  })

  it.each(['github', 'local'])('does not ask a run that is %s for a commitment: it is green when the gate was skipped', async (where) => {
    const run = await verdict({
      WHERE: where,
      GATED: 'false',
      COMMITMENT_RESULT: 'skipped',
      LOCAL_STATUSES_RESULT: where === 'local' ? 'success' : 'skipped',
      SHARED: where === 'local' ? 'false' : 'true',
      VALIDATE_RESULT: where === 'local' ? 'skipped' : 'success'
    })
    expect(run.status).toBe(0)
  })

  it('is red when the gate ran for work that is not on a machine that commits: it would run in two places', async () => {
    expect((await verdict({ WHERE: 'github', GATED: 'false', COMMITMENT_RESULT: 'success' })).status).toBe(1)
  })

  it.each(['', 'maybe'])('is red when the place step gave no clear answer to whether a commitment applies (%j)', async (gated) => {
    expect((await verdict({ GATED: gated, COMMITMENT_RESULT: 'skipped' })).status).toBe(1)
  })

  it('stays green for a run that was deferred: nothing was asked of the machine', async () => {
    expect((await verdict({ EXECUTE: 'false', COMMITMENT_RESULT: 'skipped', VALIDATE_RESULT: 'skipped', SHARED: 'false' })).status).toBe(0)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// the check of the commitment: action required, never a pass, and gone when the machine allows the run

describe('the check CI / Commitment that says a refusal is action required', () => {
  const SHA = 'a'.repeat(40)
  const REFUSED_ENV = {
    RESULT: 'failure',
    REFUSED: 'true',
    MACHINE: 'build-box',
    TITLE: 'Action required: build-box is outside its window',
    SUMMARY: '**COMMITMENT_WINDOW**\n\nbuild-box lends itself to the CI only mon-fri 20:00-07:00. It is sat 14:12 there.\n\n**What to do.** Re-run the failed jobs of this run.',
    HEAD_SHA: SHA
  }
  const ALLOWED_ENV = { RESULT: 'success', REFUSED: 'false', MACHINE: 'build-box', TITLE: '', SUMMARY: '', HEAD_SHA: SHA }
  const own = (id: number, conclusion: string | null, extra: Record<string, unknown> = {}) => ({ id, name: 'CI / Commitment', conclusion, app: { slug: 'github-actions' }, ...extra })

  async function publish(env: Record<string, string>, options: { existing?: unknown[]; failing?: 'list' | 'create' | 'update'; status?: number; serverUrl?: string } = {}) {
    const github = {
      rest: {
        checks: {
          listForRef: jest.fn(async () => {
            if (options.failing === 'list') throw Object.assign(new Error('Resource not accessible by integration'), { status: options.status ?? 403 })
            return { data: { check_runs: options.existing ?? [] } }
          }),
          create: jest.fn(async () => {
            if (options.failing === 'create') throw Object.assign(new Error('Resource not accessible by integration'), { status: options.status ?? 403 })
            return { data: {} }
          }),
          update: jest.fn(async () => {
            if (options.failing === 'update') throw Object.assign(new Error('Resource not accessible by integration'), { status: options.status ?? 403 })
            return { data: {} }
          })
        }
      }
    }
    const core = { info: jest.fn(), warning: jest.fn(), setFailed: jest.fn() }
    const context = { runId: 4242, repo: { owner: 'acme', repo: 'app' } }
    const body = scriptOf(COMMITTED, 'validation_result', 'publish')
    const run = new Function('github', 'context', 'core', 'process', `return (async () => {${body}})()`)
    await run(github, context, core, { env: options.serverUrl ? { ...env, GITHUB_SERVER_URL: options.serverUrl } : env })
    return { github, core, checks: github.rest.checks }
  }

  it('is a step of the verdict job, which fails the verdict by nothing it does itself, and only asks the gate it was given', () => {
    const step = jobsOf(COMMITTED).validation_result.steps[0]
    expect(step.id).toBe('publish')
    expect(step.if).toBe("needs.classify.outputs.execute == 'true' && needs.classify.outputs.gated == 'true'")
    expect(step['continue-on-error']).toBe(true)
    expect(step.env).toEqual({
      RESULT: '${{ needs.commitment.result }}',
      REFUSED: '${{ needs.commitment.outputs.refused }}',
      MACHINE: '${{ needs.commitment.outputs.machine }}',
      TITLE: '${{ needs.commitment.outputs.title }}',
      SUMMARY: '${{ needs.commitment.outputs.summary }}',
      VALIDATE_REFUSED: '${{ needs.validate.outputs.refused }}',
      VALIDATE_MACHINE: '${{ needs.validate.outputs.machine }}',
      VALIDATE_TITLE: '${{ needs.validate.outputs.title }}',
      VALIDATE_SUMMARY: '${{ needs.validate.outputs.summary }}',
      LIFECYCLE_REFUSED: '${{ needs.lifecycle.outputs.refused }}',
      LIFECYCLE_MACHINE: '${{ needs.lifecycle.outputs.machine }}',
      LIFECYCLE_TITLE: '${{ needs.lifecycle.outputs.title }}',
      LIFECYCLE_SUMMARY: '${{ needs.lifecycle.outputs.summary }}',
      HEAD_SHA: '${{ github.event.pull_request.head.sha || github.sha }}'
    })
  })

  it('creates the check as action required on the head commit, with a title, the reason, what to do, and the run it is about in external_id', async () => {
    const run = await publish(REFUSED_ENV)
    expect(run.checks.update).not.toHaveBeenCalled()
    expect(run.checks.create).toHaveBeenCalledTimes(1)
    expect(run.checks.create).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'app',
      name: 'CI / Commitment',
      head_sha: SHA,
      status: 'completed',
      conclusion: 'action_required',
      completed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
      external_id: '4242',
      output: { title: REFUSED_ENV.TITLE, summary: REFUSED_ENV.SUMMARY }
    })
    expect(run.core.setFailed).not.toHaveBeenCalled()
  })

  // GitHub REPLACES the details_url of a check run made with the token of a run by the page of the check itself (measured on a real pull request): sending one says
  // something that is not so, and the page of the run is in the summary instead
  it('sends no details_url, on the server of github.com or any other: GitHub would replace it by the page of the check', async () => {
    for (const serverUrl of [undefined, 'https://ghe.example']) {
      const run = await publish(REFUSED_ENV, { serverUrl })
      expect((run.checks.create.mock.calls as unknown[][])[0][0]).not.toHaveProperty('details_url')
    }
    const update = await publish(REFUSED_ENV, { existing: [own(7, 'action_required')] })
    expect((update.checks.update.mock.calls as unknown[][])[0][0]).not.toHaveProperty('details_url')
    const success = await publish(ALLOWED_ENV, { existing: [own(7, 'action_required')] })
    expect((success.checks.update.mock.calls as unknown[][])[0][0]).not.toHaveProperty('details_url')
    expect((success.checks.update.mock.calls as unknown[][])[0][0]).toMatchObject({ external_id: '4242' })
  })

  it.each(['VALIDATE', 'LIFECYCLE'])('publishes the refusal of the %s job, which read the window again when it started and refused after the commitment job allowed the run', async (job) => {
    const run = await publish({
      ...ALLOWED_ENV,
      [`${job}_REFUSED`]: 'true',
      [`${job}_MACHINE`]: 'build-box',
      [`${job}_TITLE`]: 'Action required: build-box is outside its window',
      [`${job}_SUMMARY`]: 'The window of build-box closed at 07:00.'
    })
    expect(run.checks.create).toHaveBeenCalledTimes(1)
    expect(run.checks.create).toHaveBeenCalledWith(
      expect.objectContaining({ conclusion: 'action_required', output: { title: 'Action required: build-box is outside its window', summary: 'The window of build-box closed at 07:00.' } })
    )
  })

  it('publishes the refusal of the commitment job when a heavy job refused too: the first gate that said no is the cause', async () => {
    const run = await publish({ ...REFUSED_ENV, VALIDATE_REFUSED: 'true', VALIDATE_TITLE: 'another title', VALIDATE_SUMMARY: 'another summary' })
    expect(run.checks.create).toHaveBeenCalledWith(expect.objectContaining({ output: { title: REFUSED_ENV.TITLE, summary: REFUSED_ENV.SUMMARY } }))
  })

  it('replaces the action required check by a success when the heavy jobs of a re-run no longer refuse', async () => {
    const run = await publish({ ...ALLOWED_ENV, VALIDATE_REFUSED: 'false', LIFECYCLE_REFUSED: '' }, { existing: [own(7, 'action_required')] })
    expect(run.checks.update).toHaveBeenCalledWith(expect.objectContaining({ check_run_id: 7, conclusion: 'success' }))
  })

  it('looks for its own check on that commit first, by name, so that a re-run updates it instead of adding a second', async () => {
    const run = await publish(REFUSED_ENV)
    expect(run.checks.listForRef).toHaveBeenCalledWith({ owner: 'acme', repo: 'app', ref: SHA, check_name: 'CI / Commitment', filter: 'latest', per_page: 100 })
  })

  it('updates the check it published, and does not add another, when the machine refuses the next run of the same commit too', async () => {
    const run = await publish(REFUSED_ENV, { existing: [own(7, 'action_required'), own(3, 'action_required')] })
    expect(run.checks.create).not.toHaveBeenCalled()
    expect(run.checks.update).toHaveBeenCalledWith(expect.objectContaining({ owner: 'acme', repo: 'app', check_run_id: 7, conclusion: 'action_required', status: 'completed' }))
  })

  it('never changes the check of another app that carries the same name: it publishes its own', async () => {
    const run = await publish(REFUSED_ENV, { existing: [own(9, 'success', { app: { slug: 'some-other-app' } })] })
    expect(run.checks.update).not.toHaveBeenCalled()
    expect(run.checks.create).toHaveBeenCalledTimes(1)
  })

  it('replaces the action required check by a success when a re-run of the same commit is within the commitment', async () => {
    const run = await publish(ALLOWED_ENV, { existing: [own(7, 'action_required')] })
    expect(run.checks.create).not.toHaveBeenCalled()
    expect(run.checks.update).toHaveBeenCalledTimes(1)
    expect(run.checks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        check_run_id: 7,
        status: 'completed',
        conclusion: 'success',
        external_id: '4242',
        output: { title: 'build-box is within its commitment', summary: expect.stringContaining('no longer applies') }
      })
    )
  })

  it.each([
    ['there is no earlier check', []],
    ['the earlier check is already a success', [own(7, 'success')]],
    ['the check of another app is action required', [own(7, 'action_required', { app: { slug: 'some-other-app' } })]]
  ])('writes nothing when the machine allows the run and %s: no check is added to a run that was never refused', async (_name, existing) => {
    const run = await publish(ALLOWED_ENV, { existing })
    expect(run.checks.create).not.toHaveBeenCalled()
    expect(run.checks.update).not.toHaveBeenCalled()
  })

  it.each([
    ['failed without refusing: the gate crashed', { RESULT: 'failure', REFUSED: '' }],
    ['was cancelled', { RESULT: 'cancelled', REFUSED: '' }],
    ['was skipped', { RESULT: 'skipped', REFUSED: '' }]
  ])('writes no check when the gate %s: nothing says whether the machine allows the run, and the verdict is red by itself', async (_name, env) => {
    const run = await publish({ ...ALLOWED_ENV, ...env }, { existing: [own(7, 'action_required')] })
    expect(run.checks.listForRef).not.toHaveBeenCalled()
    expect(run.checks.create).not.toHaveBeenCalled()
    expect(run.checks.update).not.toHaveBeenCalled()
  })

  it.each([
    ['listing the checks', 'list'],
    ['creating the check', 'create'],
    ['updating the check', 'update']
  ] as const)('does not fail the verdict, and says why, when the token cannot write a check while %s', async (_name, failing) => {
    const run = await publish(REFUSED_ENV, { failing, existing: failing === 'update' ? [own(7, 'action_required')] : [] })
    expect(run.core.setFailed).not.toHaveBeenCalled()
    expect(run.core.warning).toHaveBeenCalledWith(expect.stringContaining('could not be published (HTTP 403)'))
    expect(run.core.warning).toHaveBeenCalledWith(expect.stringContaining('The verdict of this job carries the reason'))
  })

  it('does not publish for a commit it cannot name', async () => {
    const run = await publish({ ...REFUSED_ENV, HEAD_SHA: '' })
    expect(run.checks.create).not.toHaveBeenCalled()
    expect(run.core.warning).toHaveBeenCalledWith(expect.stringContaining('head commit of this run is not known'))
  })

  it('says nothing about an address, an account or a machine beyond its label and what the gate said', async () => {
    const run = await publish(REFUSED_ENV)
    const [[body]] = run.checks.create.mock.calls as unknown as Array<[Record<string, unknown>]>
    expect(JSON.stringify(body)).not.toMatch(/token|password|secret|@|\/Users\/|\/home\//i)
  })
})

describe('the required gate when a commitment held the run back', () => {
  const gateJobs = (refusal: { conclusion: string; steps: Array<{ name: string; conclusion: string }> } | undefined) => [
    { name: 'CI / Validation result', status: 'completed', conclusion: 'failure', run_id: 101 },
    ...(refusal ? [{ name: 'CI / Commitment gate', status: 'completed', ...refusal, run_id: 101 }] : [])
  ]

  async function gateRun(jobs: unknown[], plan: CiWorkflowPlan | undefined) {
    const found = plan ? jobsOf(plan).required_gate : jobsOf(undefined).required_gate
    const body = found.steps.find((step) => step.with?.script)?.with?.script ?? ''
    const core = { info: jest.fn(), warning: jest.fn(), setFailed: jest.fn() }
    const github = { paginate: jest.fn(async () => jobs) }
    const run = new Function('github', 'context', 'core', 'process', 'Date', 'setTimeout', `return (async () => {${body}})()`)
    await run(github, { runId: 101, repo: { owner: 'acme', repo: 'app' } }, core, { env: { GITHUB_RUN_ATTEMPT: '1' } }, { now: () => 0 }, (callback: () => void) => callback())
    return core
  }

  const REFUSED = {
    conclusion: 'failure',
    steps: [
      { name: 'Check the commitment of the machine', conclusion: 'success' },
      { name: 'Refuse the run', conclusion: 'failure' }
    ]
  }

  it('stays failed, and names the commitment as the cause instead of a plain failure of the verdict', async () => {
    const core = await gateRun(gateJobs(REFUSED), COMMITTED)
    expect(core.setFailed).toHaveBeenCalledTimes(1)
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('The commitment of the lent machine held this run back'))
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('CI / Commitment'))
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('re-run the failed jobs'))
    expect(core.info).not.toHaveBeenCalledWith('Current validation plan completed successfully.')
  })

  it.each(['CI / Impact validation', 'CI / Lifecycle validation'])('names the commitment as the cause when %s read the window again when it started and refused', async (name) => {
    const jobs = [
      { name: 'CI / Validation result', status: 'completed', conclusion: 'failure', run_id: 101 },
      { name: 'CI / Commitment gate', status: 'completed', conclusion: 'success', run_id: 101 },
      { name, status: 'completed', ...REFUSED, run_id: 101 }
    ]
    const core = await gateRun(jobs, COMMITTED)
    expect(core.setFailed).toHaveBeenCalledTimes(1)
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('The commitment of the lent machine held this run back'))
  })

  it('says the plain failure for a heavy job whose tests failed, even when its first step ran: the commitment is blamed for a refusal only', async () => {
    const tests = {
      conclusion: 'failure',
      steps: [
        { name: 'Check the commitment of the machine', conclusion: 'success' },
        { name: 'Refuse the run', conclusion: 'skipped' },
        { name: 'Shared-contract validation', conclusion: 'failure' }
      ]
    }
    const jobs = [
      { name: 'CI / Validation result', status: 'completed', conclusion: 'failure', run_id: 101 },
      { name: 'CI / Impact validation', status: 'completed', ...tests, run_id: 101 }
    ]
    const core = await gateRun(jobs, COMMITTED)
    expect(core.setFailed).toHaveBeenCalledWith('Current validation verdict is failure, expected success.')
  })

  it.each([
    ['a gate that crashed instead of refusing', { conclusion: 'failure', steps: [{ name: 'Check the commitment of the machine', conclusion: 'failure' }] }],
    ['a gate that was cancelled', { conclusion: 'cancelled', steps: [{ name: 'Refuse the run', conclusion: 'cancelled' }] }],
    ['no gate at all', undefined]
  ])('says the plain failure of the verdict for %s: the commitment is not blamed for what it did not do', async (_name, refusal) => {
    const core = await gateRun(gateJobs(refusal), COMMITTED)
    expect(core.setFailed).toHaveBeenCalledWith('Current validation verdict is failure, expected success.')
  })

  it.each([
    ['a success', 'success'],
    ['a skipped verdict', 'skipped'],
    ['a neutral verdict', 'neutral']
  ])('never turns a verdict that is %s into a failure, nor a failure into a pass', async (_name, conclusion) => {
    const jobs = [
      { name: 'CI / Validation result', status: 'completed', conclusion, run_id: 101 },
      { name: 'CI / Commitment gate', status: 'completed', ...REFUSED, run_id: 101 }
    ]
    const core = await gateRun(jobs, COMMITTED)
    if (conclusion === 'success') expect(core.setFailed).not.toHaveBeenCalled()
    else expect(core.setFailed).toHaveBeenCalled()
  })

  it('is the gate of before for a project with no commitment: a failed verdict is a plain failure, whatever job carries the name of the gate', async () => {
    const core = await gateRun(gateJobs(REFUSED), undefined)
    expect(core.setFailed).toHaveBeenCalledWith('Current validation verdict is failure, expected success.')
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// the conditions of the heavy jobs, for every combination: a run that is not on a machine that commits is never held back by a gate that was not asked

interface Needs {
  [job: string]: { result: string; outputs?: Record<string, string> }
}

/** The expressions of GitHub that the workflow uses, read as GitHub reads them: `&&`, `||`, `==`, `!=`, `!`, the status functions, contexts and strings. */
function evaluate(expression: string, needs: Needs, cancelled: boolean): boolean {
  const source = expression
    .replace(/^\s*\$\{\{/, '')
    .replace(/\}\}\s*$/, '')
    .trim()
  const tokens = [...source.matchAll(/\s*(&&|\|\||==|!=|!(?!=)|\(|\)|'[^']*'|[A-Za-z_][A-Za-z0-9_.]*(?:\(\))?)/g)].map((match) => match[1])
  expect(tokens.join('')).toBe(source.replace(/\s+/g, ''))
  let position = 0
  const peek = () => tokens[position]
  const take = () => tokens[position++]
  const truthy = (value: string | boolean) => (typeof value === 'boolean' ? value : value !== '')
  const lookup = (name: string): string => {
    const [root, job, ...rest] = name.split('.')
    if (root !== 'needs' || needs[job] === undefined) throw new Error(`unknown context ${name}`)
    if (rest[0] === 'result') return needs[job].result
    if (rest[0] === 'outputs') return needs[job].outputs?.[rest[1]] ?? ''
    throw new Error(`unknown context ${name}`)
  }
  const primary = (): string | boolean => {
    const token = take()
    if (token === '(') {
      const value = or()
      take()
      return value
    }
    if (token.startsWith("'")) return token.slice(1, -1)
    if (token === 'cancelled()') return cancelled
    if (token === 'always()') return true
    if (token === 'success()') return !cancelled && Object.values(needs).every((need) => need.result === 'success')
    if (token === 'failure()') return !cancelled && Object.values(needs).some((need) => need.result === 'failure')
    return lookup(token)
  }
  const unary = (): string | boolean => {
    if (peek() === '!') {
      take()
      return !truthy(unary())
    }
    return primary()
  }
  const equality = (): string | boolean => {
    let value = unary()
    while (peek() === '==' || peek() === '!=') {
      const operator = take()
      const other = unary()
      value = operator === '==' ? String(value).toLowerCase() === String(other).toLowerCase() : String(value).toLowerCase() !== String(other).toLowerCase()
    }
    return value
  }
  const and = (): string | boolean => {
    let value = equality()
    while (peek() === '&&') {
      take()
      const other = equality()
      value = truthy(value) && truthy(other)
    }
    return value
  }
  const or = (): string | boolean => {
    let value = and()
    while (peek() === '||') {
      take()
      const other = and()
      value = truthy(value) || truthy(other)
    }
    return value
  }
  return truthy(or())
}

/** Whether GitHub runs a job: its condition, with the implicit `success()` of a condition that holds no status function, and the jobs it waits for. */
function runs(job: Job, needs: Needs, cancelled = false): boolean {
  const expression = String(job.if).replace(/\s+/g, ' ')
  const hasStatusFunction = /\b(?:always|cancelled|failure|success)\(\)/.test(expression)
  const waited = (Array.isArray(job.needs) ? job.needs : job.needs === undefined ? [] : [job.needs]).map((name) => name)
  const value = evaluate(expression, Object.fromEntries(waited.map((name) => [name, needs[name]])), cancelled)
  return hasStatusFunction ? value : value && !cancelled && waited.every((name) => needs[name]?.result === 'success')
}

describe('the conditions of the heavy jobs, in every combination', () => {
  let jobs: Record<string, Job>
  beforeAll(() => {
    jobs = jobsOf(COMMITTED)
  })
  const LANES = { execute: 'true', guards: 'true', docs: 'false', frontend: 'false', backend: 'false', shared: 'false', harness_scaffold: 'false', lifecycle: 'true' }

  const combinations = [
    ...(['github', 'local', 'runner'] as const).flatMap((where) =>
      (['true', 'false'] as const).flatMap((gated) =>
        (['success', 'failure', 'cancelled', 'skipped'] as const).flatMap((commitment) =>
          (['success', 'failure', 'skipped', 'cancelled'] as const).map((classify) => ({ where, gated, commitment, classify }))
        )
      )
    )
  ].filter(({ where, gated }) => (where === 'runner') === (gated === 'true'))

  it.each(['validate', 'lifecycle'])('runs %s exactly when the classification succeeded, a run was asked for, and the machine allowed it if it commits to something', (name) => {
    for (const { where, gated, commitment, classify } of combinations) {
      const needs: Needs = { classify: { result: classify, outputs: { ...LANES, where, gated } }, commitment: { result: commitment } }
      const expected = classify === 'success' && (gated !== 'true' || commitment === 'success')
      expect({ name, where, gated, commitment, classify, runs: runs(jobs[name], needs) }).toEqual({ name, where, gated, commitment, classify, runs: expected })
    }
  })

  it.each(['validate', 'lifecycle'])('never holds %s back for a gate that was skipped because the work is not on a machine that commits: github, local, or a runner without commitment', (name) => {
    for (const where of ['github', 'local', 'runner']) {
      const needs: Needs = { classify: { result: 'success', outputs: { ...LANES, where, gated: 'false' } }, commitment: { result: 'skipped' } }
      expect({ name, where, runs: runs(jobs[name], needs) }).toEqual({ name, where, runs: true })
    }
  })

  it.each(['validate', 'lifecycle'])('does not run %s for a cancelled run, a deferred run, or a lane that was not asked', (name) => {
    const allowed: Needs = { classify: { result: 'success', outputs: { ...LANES, where: 'runner', gated: 'true' } }, commitment: { result: 'success' } }
    expect(runs(jobs[name], allowed)).toBe(true)
    expect(runs(jobs[name], allowed, true)).toBe(false)
    expect(runs(jobs[name], { ...allowed, classify: { result: 'success', outputs: { ...LANES, execute: 'false', where: 'runner', gated: 'true' } } })).toBe(false)
    const off = name === 'validate' ? { guards: 'false' } : { lifecycle: 'false' }
    expect(runs(jobs[name], { ...allowed, classify: { result: 'success', outputs: { ...LANES, ...off, where: 'runner', gated: 'true' } } })).toBe(false)
  })

  it('reads the conditions of the workflow of a project with no commitment as it always did: a skipped need skips the job', () => {
    const plain = jobsOf(NO_COMMITMENT)
    expect(runs(plain.validate, { classify: { result: 'success', outputs: { ...LANES, where: 'runner' } } })).toBe(true)
    expect(runs(plain.validate, { classify: { result: 'skipped', outputs: { ...LANES } } })).toBe(false)
  })

  it('runs the gate only for a run that was asked for, on a machine that commits to something', () => {
    const asked = (execute: string, gated: string): Needs => ({ classify: { result: 'success', outputs: { execute, gated } } })
    expect(runs(jobs.commitment, asked('true', 'true'))).toBe(true)
    expect(runs(jobs.commitment, asked('true', 'false'))).toBe(false)
    expect(runs(jobs.commitment, asked('false', 'true'))).toBe(false)
  })
})
