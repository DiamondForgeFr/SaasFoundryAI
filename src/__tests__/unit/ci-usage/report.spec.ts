import { readCiResources } from '../../../ci/resources'
import { usagePeriod } from '../../../ci/usage-core'
import { buildUsageReport, COMMITMENT_CHECK_STEP, COMMITMENT_GATE_JOB, COMMITMENT_HEAVY_JOBS, COMMITMENT_REFUSE_STEP, commitmentOutcome, usageLines, whereRan } from '../../../ci/usage-report'
import type { ExecutorReading, ExecutorUsage, ForgeJob, ForgeReading } from '../../../ci/usage-read'
import { MACHINES_CI } from '../../helpers/report-sandbox'

// #1424 (FR-CIP-009) — the reading of the facts: where a job ran, how many seconds of it fall in the month, what the commitment of a machine held back (#1423),
// and the difference between a figure that is zero and a figure that is not known.

const NOW = new Date('2026-12-22T14:03:00Z')
const december = usagePeriod('2026-12', NOW)
const { machines } = readCiResources({ ci: MACHINES_CI })

let nextId = 1
const forgeJob = (started: string, completed: string | null, extra: Partial<ForgeJob> = {}): ForgeJob => ({
  id: nextId++,
  runId: 100,
  attempt: 1,
  name: 'unit',
  labels: ['self-hosted', 'mac-mini'],
  status: completed === null ? 'in_progress' : 'completed',
  conclusion: completed === null ? null : 'success',
  startedAt: started,
  completedAt: completed,
  steps: [],
  url: null,
  ...extra
})

const read = (jobs: ForgeJob[], extra: Partial<Extract<ForgeReading, { status: 'read' }>> = {}): ForgeReading => ({
  status: 'read',
  jobs,
  runs: 3,
  requests: 4,
  partial: false,
  problems: [],
  ...extra
})
const unavailable = (reason = 'gh is not installed'): ForgeReading => ({ status: 'unavailable', reason })
const NO_EXECUTOR = 'no executor has recorded anything in this clone (the journal is not there)'
const noExecutor: ExecutorReading = { available: false, reason: NO_EXECUTOR, cause: 'not-there' }
const usage = (extra: Partial<ExecutorUsage> = {}): ExecutorUsage => ({ breaches: 0, suspensions: 0, incidents: 0, byCommitment: {}, bySite: {}, ...extra })

const report = (forge: ForgeReading, executor: ExecutorReading = noExecutor) => buildUsageReport({ period: december, machines, forge, executor, now: NOW })
const machineOf = (built: ReturnType<typeof report>, label: string) => built.machines.find((machine) => machine.label === label)!

describe('whereRan', () => {
  it.each([
    [['self-hosted', 'mac-mini'], { kind: 'machine', label: 'mac-mini' }],
    [['self-hosted', 'macOS', 'ARM64', 'Mac-Mini'], { kind: 'machine', label: 'mac-mini' }],
    [['self-hosted', 'builder'], { kind: 'machine', label: 'builder' }],
    [['ubuntu-latest'], { kind: 'github' }],
    [['ubuntu-latest-4-cores'], { kind: 'github' }],
    [['macos-14'], { kind: 'github' }],
    [['Self-Hosted', 'some-other-box'], { kind: 'unclaimed' }],
    [['self-hosted'], { kind: 'unclaimed' }],
    [['self-hosted', 'mac-mini', 'builder'], { kind: 'unclaimed' }],
    [[], undefined]
  ])('reads the labels %j as %j', (labels, expected) => {
    expect(whereRan({ labels }, machines)).toEqual(expected)
  })

  it('does not give a GitHub-hosted job to a machine that is named like its image', () => {
    // the label of a machine is only read once the job asked for a self-hosted runner
    expect(whereRan({ labels: ['mac-mini'] }, machines)).toEqual({ kind: 'github' })
  })
})

describe('the hours of each machine, from the timings of the forge (AC-1)', () => {
  it('adds the time of every finished job of a machine, and gives GitHub-hosted time apart', () => {
    const built = report(
      read([
        forgeJob('2026-12-03T10:00:00Z', '2026-12-03T11:30:00Z'),
        forgeJob('2026-12-04T10:00:00Z', '2026-12-04T10:42:30Z'),
        forgeJob('2026-12-04T10:00:00Z', '2026-12-04T12:00:00Z', { labels: ['self-hosted', 'builder'] }),
        forgeJob('2026-12-05T10:00:00Z', '2026-12-05T10:10:00Z', { labels: ['ubuntu-latest'] }),
        forgeJob('2026-12-05T10:00:00Z', '2026-12-05T10:20:00Z', { labels: ['ubuntu-latest'] })
      ])
    )

    expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 2, seconds: 5400 + 2550, hours: 2.21, reruns: 0 })
    expect(machineOf(built, 'builder')).toMatchObject({ jobs: 1, seconds: 7200, hours: 2 })
    expect(built.githubHosted).toEqual({ jobs: 2, seconds: 1800, hours: 0.5 })
    expect(built.unclaimed).toEqual({ jobs: 0, seconds: 0, hours: 0 })
  })

  it('says a machine that ran nothing ran nothing: zero hours, from a forge that was read', () => {
    const built = report(read([]))
    expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 0, seconds: 0, hours: 0 })
    expect(built.forge.available).toBe(true)
  })

  it('counts the 14 hours of the example of the ticket as 14 hours', () => {
    const built = report(read([forgeJob('2026-12-03T00:00:00Z', '2026-12-03T14:00:00Z')]))
    expect(machineOf(built, 'mac-mini').hours).toBe(14)
  })

  it('keeps the self-hosted jobs that no declared machine claims apart, so that they are neither lost nor given to a machine that did not run them', () => {
    const built = report(
      read([
        forgeJob('2026-12-03T10:00:00Z', '2026-12-03T11:00:00Z', { labels: ['self-hosted', 'an-undeclared-box'] }),
        forgeJob('2026-12-03T10:00:00Z', '2026-12-03T10:30:00Z', { labels: ['self-hosted', 'mac-mini', 'builder'] })
      ])
    )
    expect(built.unclaimed).toEqual({ jobs: 2, seconds: 5400, hours: 1.5 })
    expect(machineOf(built, 'mac-mini').jobs).toBe(0)
    expect(JSON.stringify(built)).not.toContain('an-undeclared-box')
  })

  it('counts a job that never reached a runner nowhere: it ran nowhere', () => {
    const built = report(read([forgeJob('2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z', { labels: [], conclusion: 'skipped' })]))
    expect(built.githubHosted).toEqual({ jobs: 0, seconds: 0, hours: 0 })
    expect(built.unclaimed).toEqual({ jobs: 0, seconds: 0, hours: 0 })
    expect(machineOf(built, 'mac-mini').jobs).toBe(0)
    expect(built.forge.notCounted).toBe(0)
  })

  it('counts a job the workflow skipped nowhere either, although GitHub lists the labels it asked for: it never reached a runner', () => {
    const built = report(
      read([
        forgeJob('2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z', { labels: ['self-hosted', 'mac-mini'], conclusion: 'skipped' }),
        forgeJob('2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z', { labels: ['ubuntu-latest'], conclusion: 'skipped' }),
        forgeJob('2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z', { labels: ['self-hosted', 'an-undeclared-box'], conclusion: 'skipped' }),
        forgeJob('2026-12-03T10:00:00Z', '2026-12-03T11:00:00Z', { labels: ['self-hosted', 'mac-mini'] })
      ])
    )
    expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 1, seconds: 3600 })
    expect(built.githubHosted).toEqual({ jobs: 0, seconds: 0, hours: 0 })
    expect(built.unclaimed).toEqual({ jobs: 0, seconds: 0, hours: 0 })
    expect(built.forge.notCounted).toBe(0)
  })

  describe('a job across the boundary of the month', () => {
    it('counts for the part that fell in December, when it started in November', () => {
      const built = report(read([forgeJob('2026-11-30T23:00:00Z', '2026-12-01T01:00:00Z')]))
      expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 1, seconds: 3600 })
    })

    it('counts for the part that fell in December, when it ended in January: and January reads the rest', () => {
      const crossing = forgeJob('2026-12-31T23:50:00Z', '2027-01-01T00:20:00Z')
      expect(machineOf(report(read([crossing])), 'mac-mini')).toMatchObject({ jobs: 1, seconds: 600 })
      const january = buildUsageReport({ period: usagePeriod('2027-01', new Date('2027-02-01T00:00:00Z')), machines, forge: read([crossing]), executor: noExecutor, now: NOW })
      expect(machineOf(january, 'mac-mini')).toMatchObject({ jobs: 1, seconds: 1200 })
    })

    it('leaves out a job that ended when the month began, and one that began when it ended', () => {
      const built = report(read([forgeJob('2026-11-30T23:00:00Z', '2026-12-01T00:00:00Z'), forgeJob('2027-01-01T00:00:00Z', '2027-01-01T01:00:00Z')]))
      expect(machineOf(built, 'mac-mini').jobs).toBe(0)
    })

    it('counts a job with no length in the month it began in, and not twice', () => {
      const instant = '2026-12-01T00:00:00Z'
      expect(machineOf(report(read([forgeJob(instant, instant)])), 'mac-mini').jobs).toBe(1)
      const november = buildUsageReport({ period: usagePeriod('2026-11', NOW), machines, forge: read([forgeJob(instant, instant)]), executor: noExecutor, now: NOW })
      expect(machineOf(november, 'mac-mini').jobs).toBe(0)
    })
  })

  describe('re-runs', () => {
    it('counts the time of every attempt, because the machine spent it, and says how many of the jobs were a re-run', () => {
      const built = report(
        read([
          forgeJob('2026-12-03T10:00:00Z', '2026-12-03T10:30:00Z', { attempt: 1 }),
          forgeJob('2026-12-03T11:00:00Z', '2026-12-03T11:30:00Z', { attempt: 2 }),
          forgeJob('2026-12-03T12:00:00Z', '2026-12-03T12:30:00Z', { attempt: 3 })
        ])
      )
      expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 3, reruns: 2, seconds: 5400 })
    })
  })

  describe('a job that did not finish', () => {
    it('is not counted as hours, and is said not to be counted', () => {
      const built = report(
        read([
          forgeJob('2026-12-22T13:00:00Z', null),
          forgeJob('2026-12-22T13:00:00Z', null, { status: 'queued', startedAt: '2026-12-22T13:00:00Z' }),
          forgeJob('2026-12-03T10:00:00Z', '2026-12-03T11:00:00Z')
        ])
      )
      expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 1, seconds: 3600 })
      expect(built.forge.notCounted).toBe(2)
    })

    it('is not counted when its timings are missing or do not make sense, rather than counted as zero', () => {
      const built = report(
        read([
          forgeJob('2026-12-03T11:00:00Z', '2026-12-03T10:00:00Z'),
          forgeJob('not a date', '2026-12-03T10:00:00Z'),
          forgeJob('2026-12-03T10:00:00Z', 'not a date'),
          forgeJob('2026-12-03T10:00:00Z', '2026-12-03T10:10:00Z')
        ])
      )
      expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 1, seconds: 600 })
      expect(built.forge.notCounted).toBe(3)
    })
  })

  describe('when the forge could not be read', () => {
    it('gives no hours at all, and not zero hours: the machines are listed with nothing measured', () => {
      const built = report(unavailable())

      expect(built.forge).toMatchObject({ available: false, reason: 'gh is not installed', jobs: null, runs: null })
      for (const machine of built.machines) expect(machine).toMatchObject({ jobs: null, seconds: null, hours: null, reruns: null, skipped: null })
      expect(built.githubHosted).toBeNull()
      expect(built.unclaimed).toBeNull()
      expect(built.partial).toBe(false)
    })
  })

  describe('a read that is partial', () => {
    it('keeps what it counted, says it is a lower bound, and carries the reasons', () => {
      const built = report(read([forgeJob('2026-12-03T10:00:00Z', '2026-12-03T11:00:00Z')], { partial: true, problems: ['the jobs of 4 run(s) could not be read (GitHub answered HTTP 502)'] }))

      expect(built.partial).toBe(true)
      expect(built.forge).toMatchObject({ available: true, partial: true, problems: ['the jobs of 4 run(s) could not be read (GitHub answered HTTP 502)'] })
      expect(machineOf(built, 'mac-mini').hours).toBe(1)
    })
  })

  it('reads the commitment of each machine as `sf ci resources list` says it, and how it is driven', () => {
    const built = report(read([]))
    expect(machineOf(built, 'mac-mini')).toMatchObject({ commitment: 'macos arm64, trusted, self-hosted runner, 4 cores at most, only mon-fri 20:00-07:00', via: 'runner' })
    expect(machineOf(built, 'builder')).toMatchObject({ commitment: 'linux, not trusted', via: 'executor' })
  })

  it('reports a project that lends no machine, with the hours of GitHub alone', () => {
    const built = buildUsageReport({
      period: december,
      machines: [],
      forge: read([forgeJob('2026-12-03T10:00:00Z', '2026-12-03T11:00:00Z', { labels: ['ubuntu-latest'] })]),
      executor: noExecutor,
      now: NOW
    })
    expect(built.machines).toEqual([])
    expect(built.githubHosted).toEqual({ jobs: 1, seconds: 3600, hours: 1 })
    expect(built.skipped).toMatchObject({ available: false, reason: 'no machine is lent to the CI' })
  })
})

describe('the jobs the commitment of a machine held back (#1423, AC-1)', () => {
  const step = (name: string, conclusion: string | null) => ({ name, conclusion })
  /** What the jobs API gives of the job `CI / Commitment gate` when the machine said no: the check completed, and the step that refuses failed. */
  const refusedGate = [step('Set up job', 'success'), step(COMMITMENT_CHECK_STEP, 'success'), step(COMMITMENT_REFUSE_STEP, 'failure'), step('Complete job', 'success')]
  /** The same job when the machine said yes: the refusing step was skipped. */
  const allowedGate = [step('Set up job', 'success'), step(COMMITMENT_CHECK_STEP, 'success'), step(COMMITMENT_REFUSE_STEP, 'skipped'), step('Complete job', 'success')]
  /** A heavy job that read the window again when it started, and was refused: its first steps are the same two, and nothing after them ran. */
  const refusedHeavy = [
    step('Set up job', 'success'),
    step(COMMITMENT_CHECK_STEP, 'success'),
    step(COMMITMENT_REFUSE_STEP, 'failure'),
    step('Run actions/checkout@v4', 'skipped'),
    step('Test', 'skipped'),
    step('Complete job', 'success')
  ]
  const gate = (extra: Partial<ForgeJob> = {}): Partial<ForgeJob> => ({ name: COMMITMENT_GATE_JOB, steps: refusedGate, conclusion: 'failure', ...extra })

  describe('commitmentOutcome', () => {
    it('reads a refusal from the step that refuses, and where it happened', () => {
      expect(commitmentOutcome({ name: COMMITMENT_GATE_JOB, steps: refusedGate })).toEqual({ refused: true, stage: 'gate' })
      for (const name of COMMITMENT_HEAVY_JOBS) expect(commitmentOutcome({ name, steps: refusedHeavy })).toEqual({ refused: true, stage: 'job' })
    })

    it('reads a machine that said yes as asked and not refused', () => {
      expect(commitmentOutcome({ name: COMMITMENT_GATE_JOB, steps: allowedGate })).toEqual({ refused: false, stage: 'gate' })
      expect(commitmentOutcome({ name: COMMITMENT_HEAVY_JOBS[0], steps: [step(COMMITMENT_CHECK_STEP, 'success'), step(COMMITMENT_REFUSE_STEP, 'skipped'), step('Test', 'success')] })).toEqual({
        refused: false,
        stage: 'job'
      })
    })

    it('says nothing of a job the workflow did not ask the machine in: a gate that was skipped, and a job with no such step', () => {
      expect(commitmentOutcome({ name: COMMITMENT_GATE_JOB, steps: [step(COMMITMENT_CHECK_STEP, 'skipped'), step(COMMITMENT_REFUSE_STEP, 'skipped')] })).toBeUndefined()
      expect(commitmentOutcome({ name: COMMITMENT_HEAVY_JOBS[1], steps: [step('Test', 'success')] })).toBeUndefined()
      expect(commitmentOutcome({ name: COMMITMENT_GATE_JOB, steps: [] })).toBeUndefined()
    })

    it('says nothing of a gate that failed instead of answering: a time zone the machine does not know is a failure, not a refusal', () => {
      expect(commitmentOutcome({ name: COMMITMENT_GATE_JOB, steps: [step(COMMITMENT_CHECK_STEP, 'failure'), step(COMMITMENT_REFUSE_STEP, 'skipped')] })).toBeUndefined()
    })

    it('says nothing of a refusal that did not complete (cancelled, or still running), and of a step whose conclusion is not known', () => {
      expect(commitmentOutcome({ name: COMMITMENT_GATE_JOB, steps: [step(COMMITMENT_CHECK_STEP, 'success'), step(COMMITMENT_REFUSE_STEP, 'cancelled')] })).toBeUndefined()
      expect(commitmentOutcome({ name: COMMITMENT_GATE_JOB, steps: [step(COMMITMENT_CHECK_STEP, 'success'), step(COMMITMENT_REFUSE_STEP, null)] })).toBeUndefined()
    })

    it('reads the names exactly: a job or a step that is only like them is not them', () => {
      expect(commitmentOutcome({ name: 'Commitment gate', steps: refusedGate })).toBeUndefined()
      expect(commitmentOutcome({ name: 'CI / Commitment gate 2', steps: refusedGate })).toBeUndefined()
      expect(commitmentOutcome({ name: 'unit', steps: refusedGate })).toBeUndefined()
      expect(commitmentOutcome({ name: COMMITMENT_GATE_JOB, steps: [step('Check the commitment', 'success'), step(COMMITMENT_REFUSE_STEP, 'failure')] })).toBeUndefined()
      expect(commitmentOutcome({ name: COMMITMENT_GATE_JOB, steps: [step(COMMITMENT_CHECK_STEP, 'success'), step('Refuse the run now', 'failure')] })).toBeUndefined()
    })

    it('does not read the pre-job step that never shipped', () => {
      expect(commitmentOutcome({ name: COMMITMENT_GATE_JOB, steps: [step('sf-ci pre-job', 'success'), step('Test', 'skipped')] })).toBeUndefined()
    })
  })

  it('lists a refusal with the machine, the run and where it happened, counts it for the machine, and says nothing of a test that failed', () => {
    const built = report(
      read([
        forgeJob('2026-12-03T01:00:00Z', '2026-12-03T01:00:09Z', gate({ runId: 7, url: 'https://github.com/example/project/actions/runs/7/job/1' })),
        forgeJob('2026-12-04T01:00:00Z', '2026-12-04T01:00:07Z', { runId: 9, labels: ['self-hosted', 'builder'], name: COMMITMENT_HEAVY_JOBS[0], steps: refusedHeavy, conclusion: 'failure' })
      ])
    )

    expect(built.skipped.available).toBe(true)
    expect(built.skipped.jobs).toEqual([
      { machine: 'mac-mini', job: COMMITMENT_GATE_JOB, run: 7, attempt: 1, at: '2026-12-03T01:00:09.000Z', url: 'https://github.com/example/project/actions/runs/7/job/1', stage: 'gate' },
      { machine: 'builder', job: COMMITMENT_HEAVY_JOBS[0], run: 9, attempt: 1, at: '2026-12-04T01:00:07.000Z', url: null, stage: 'job' }
    ])
    expect(machineOf(built, 'mac-mini').skipped).toBe(1)
    expect(machineOf(built, 'builder').skipped).toBe(1)
  })

  it('tells the attempt of each refusal: a run re-run after a refusal is refused again, and the two refusals are not the same line', () => {
    const built = report(
      read([forgeJob('2026-12-03T01:00:00Z', '2026-12-03T01:00:09Z', gate({ runId: 7, attempt: 1 })), forgeJob('2026-12-03T02:00:00Z', '2026-12-03T02:00:09Z', gate({ runId: 7, attempt: 2 }))])
    )
    expect(built.skipped.jobs.map((job) => [job.run, job.attempt])).toEqual([
      [7, 1],
      [7, 2]
    ])
    const said = usageLines(built).join('\n')
    expect(said).toContain(`${COMMITMENT_GATE_JOB} (run 7)`)
    expect(said).toContain(`${COMMITMENT_GATE_JOB} (run 7, attempt 2)`)
  })

  it('counts a refusal as no hour of CI and no job of the machine: the seconds it took to say no are not the machine working for the CI', () => {
    const built = report(
      read([
        forgeJob('2026-12-03T01:00:00Z', '2026-12-03T01:00:09Z', gate({ runId: 7 })),
        forgeJob('2026-12-03T22:00:00Z', '2026-12-03T23:30:00Z', {
          runId: 8,
          name: COMMITMENT_HEAVY_JOBS[0],
          steps: [step(COMMITMENT_CHECK_STEP, 'success'), step(COMMITMENT_REFUSE_STEP, 'skipped'), step('Test', 'success')]
        })
      ])
    )
    expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 1, seconds: 5400, hours: 1.5, reruns: 0, skipped: 1 })
  })

  it('counts a refusal in no rerun either: a re-run attempt that is refused is a refusal, and not time the machine spent', () => {
    const built = report(read([forgeJob('2026-12-03T01:00:00Z', '2026-12-03T01:00:09Z', gate({ attempt: 2 }))]))
    expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 0, seconds: 0, reruns: 0, skipped: 1 })
  })

  it('counts a gate that said yes as the job it is: asked is not refused', () => {
    const built = report(read([forgeJob('2026-12-03T01:00:00Z', '2026-12-03T01:00:30Z', gate({ steps: allowedGate, conclusion: 'success' }))]))
    expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 1, seconds: 30, skipped: 0 })
    expect(built.skipped).toEqual({ available: true, jobs: [] })
  })

  it('says none was held back when jobs carry the gate and every one said yes: zero, because the gate was there to say so', () => {
    const built = report(read([forgeJob('2026-12-03T02:00:00Z', '2026-12-03T02:20:00Z', gate({ steps: allowedGate, conclusion: 'success' }))]))
    expect(built.skipped).toEqual({ available: true, jobs: [] })
    expect(machineOf(built, 'mac-mini').skipped).toBe(0)
    // a machine whose jobs do not carry the gate has nothing that says it was ever asked
    expect(machineOf(built, 'builder').skipped).toBeNull()
  })

  it('says the refusals are unavailable, and not none, while no job of a lent machine carries the gate', () => {
    const built = report(read([forgeJob('2026-12-03T02:00:00Z', '2026-12-03T02:20:00Z', { steps: [step('Test', 'success')] })]))

    expect(built.skipped.available).toBe(false)
    expect(built.skipped.reason).toContain(`no job that ran on a lent machine carries the commitment gate (the step "${COMMITMENT_CHECK_STEP}" of the job ${COMMITMENT_GATE_JOB})`)
    expect(built.skipped.reason).not.toContain('pre-job')
    expect(machineOf(built, 'mac-mini').skipped).toBeNull()
  })

  it('does not take the gate of a GitHub-hosted job as proof that the lent machines have it', () => {
    const built = report(read([forgeJob('2026-12-03T02:00:00Z', '2026-12-03T02:20:00Z', gate({ labels: ['ubuntu-latest'] }))]))
    expect(built.skipped.available).toBe(false)
    expect(built.githubHosted).toMatchObject({ jobs: 1 })
  })

  it('does not take a refusal of a job that a job-level condition skipped: it never reached a runner', () => {
    const built = report(read([forgeJob('2026-12-03T02:00:00Z', '2026-12-03T02:00:00Z', { name: COMMITMENT_GATE_JOB, conclusion: 'skipped', steps: [] })]))
    expect(built.skipped.available).toBe(false)
    expect(machineOf(built, 'mac-mini').jobs).toBe(0)
  })

  it('does not list a refusal whose time is in another month', () => {
    const built = report(
      read([forgeJob('2026-11-03T01:00:00Z', '2026-11-03T01:00:09Z', gate()), forgeJob('2026-12-03T02:00:00Z', '2026-12-03T02:20:00Z', gate({ steps: allowedGate, conclusion: 'success' }))])
    )
    expect(built.skipped).toEqual({ available: true, jobs: [] })
    expect(machineOf(built, 'mac-mini')).toMatchObject({ jobs: 1, skipped: 0 })
  })

  it('does not count a refusal that is not finished: the job that has not completed is not counted as anything', () => {
    const built = report(read([forgeJob('2026-12-03T01:00:00Z', null, gate({ conclusion: null }))]))
    expect(built.skipped.jobs).toEqual([])
    expect(built.forge.notCounted).toBe(1)
  })

  it('is unavailable when the forge could not be read', () => {
    expect(report(unavailable()).skipped).toEqual({ available: false, reason: 'the forge could not be read', jobs: [] })
  })

  it('prints a job it lists with no control character, and takes the name of the job only from the workflow: a hostile name is no refusal', () => {
    const built = report(read([forgeJob('2026-12-03T01:00:00Z', '2026-12-03T01:00:09Z', gate())]))
    for (const unsafe of ['\u001b', '\u202e', '\u0007', '\n']) expect(built.skipped.jobs[0].job).not.toContain(unsafe)
    const hostile = report(read([forgeJob('2026-12-03T01:00:00Z', '2026-12-03T01:00:09Z', { name: 'unit\u001b[31m\u202egpj.exe\n\u0007', steps: refusedGate, conclusion: 'failure' })]))
    expect(hostile.skipped.jobs).toEqual([])
    expect(JSON.stringify(hostile)).not.toContain('\u001b')
  })
})

describe('what an executor adds (AC-2)', () => {
  it('says the executor measurements are unavailable, and not zero, when there is no executor: the baseline works without one', () => {
    const built = report(read([]))

    expect(built.executor).toEqual({ available: false, reason: NO_EXECUTOR, partial: false, problems: [], notes: [], older: null, totals: null })
    for (const machine of built.machines) expect(machine.executor).toBeNull()
  })

  it('adds the breaches, the suspensions and the incidents of each machine when an executor measured them, and their totals', () => {
    const executor: ExecutorReading = {
      available: true,
      machines: new Map([
        ['mac-mini', usage({ breaches: 2, suspensions: 1, incidents: 3, byCommitment: { maxCores: 2 }, bySite: { blog: 3 } })],
        ['builder', usage({ breaches: 1, byCommitment: { window: 1 } })]
      ]),
      problems: [],
      partial: false,
      notes: [],
      older: null
    }

    const built = report(read([]), executor)

    expect(machineOf(built, 'mac-mini').executor).toEqual({ breaches: 2, suspensions: 1, incidents: 3, byCommitment: { maxCores: 2 }, bySite: { blog: 3 } })
    expect(machineOf(built, 'builder').executor).toMatchObject({ breaches: 1, suspensions: 0, incidents: 0 })
    expect(built.executor).toEqual({ available: true, partial: false, problems: [], notes: [], older: null, totals: { breaches: 3, suspensions: 1, incidents: 3 } })
  })

  it('says zero when an executor watched and saw nothing: a measurement, which is not the same as no measurement', () => {
    const executor: ExecutorReading = {
      available: true,
      machines: new Map([
        ['mac-mini', usage()],
        ['builder', usage()]
      ]),
      problems: [],
      partial: false,
      notes: [],
      older: null
    }

    const built = report(read([]), executor)

    expect(machineOf(built, 'mac-mini').executor).toEqual(usage())
    expect(built.executor.totals).toEqual({ breaches: 0, suspensions: 0, incidents: 0 })
  })

  it('adds the measurements to the hours of the forge, and the forge being unreadable does not take them away', () => {
    const executor: ExecutorReading = {
      available: true,
      machines: new Map([
        ['mac-mini', usage({ breaches: 1 })],
        ['builder', usage()]
      ]),
      problems: [],
      partial: false,
      notes: [],
      older: null
    }

    const built = report(unavailable(), executor)

    expect(machineOf(built, 'mac-mini')).toMatchObject({ hours: null, executor: { breaches: 1 } })
  })

  it('is partial when the journal had lines that were not counted', () => {
    const executor: ExecutorReading = {
      available: true,
      machines: new Map([
        ['mac-mini', usage()],
        ['builder', usage()]
      ]),
      problems: ['2 line(s) of the journal of the executor are not events of version 1 and were not counted'],
      partial: true,
      notes: [],
      older: null
    }

    const built = report(read([]), executor)

    expect(built.partial).toBe(true)
    expect(built.executor.problems).toHaveLength(1)
  })

  describe('a journal longer than the limits, of which the most recent part was read', () => {
    const older: ExecutorReading = {
      available: true,
      machines: new Map([
        ['mac-mini', usage({ breaches: 1, byCommitment: { maxCores: 1 } })],
        ['builder', usage()]
      ]),
      problems: ['the journal of the executor has more than 500000 lines: only its last 500000 were read, so its older events were not read (the oldest event read is dated 2026-12-03T02:14Z)'],
      partial: true,
      notes: ['2 line(s) repeat an earlier line of the journal exactly and were counted once'],
      older: { oldest: Date.UTC(2026, 11, 3, 2, 14), limit: 'lines' }
    }

    it('says in the JSON that the older events were not read, with the oldest date that was, and that the totals are a lower bound', () => {
      const built = report(read([]), older)
      expect(built.partial).toBe(true)
      expect(built.executor).toMatchObject({
        available: true,
        partial: true,
        older: { oldest: '2026-12-03T02:14:00.000Z', limit: 'lines' },
        notes: ['2 line(s) repeat an earlier line of the journal exactly and were counted once']
      })
    })

    it('says it in the text, in the lines that give the reasons, and prints the notes', () => {
      const said = usageLines(report(read([]), older)).join('\n')
      expect(said).toContain('PARTIAL')
      expect(said).toContain('the oldest event read is dated 2026-12-03T02:14Z')
      expect(said).toContain('2 line(s) repeat an earlier line of the journal exactly and were counted once')
    })

    it('says that no event of the part read has a date as a null, and never as a date', () => {
      const built = report(read([]), { ...older, older: { oldest: null, limit: 'bytes' } })
      expect(built.executor.older).toEqual({ oldest: null, limit: 'bytes' })
    })
  })
})

describe('the report as data', () => {
  it('is versioned, and says which month it is and when it was read', () => {
    const built = report(read([]))
    expect(built.reportVersion).toBe(1)
    expect(built.period).toEqual({ month: '2026-12', from: '2026-12-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z', state: 'in-progress', readAt: '2026-12-22T14:03:00.000Z' })
  })

  it('carries the warnings it is given', () => {
    const built = buildUsageReport({ period: december, machines, forge: read([]), executor: noExecutor, now: NOW, warnings: ['ci.resources has 1 issue(s)'] })
    expect(built.warnings).toEqual(['ci.resources has 1 issue(s)'])
  })

  it('holds no runner name, no URL of a machine and no label it does not own', () => {
    const built = report(read([forgeJob('2026-12-03T10:00:00Z', '2026-12-03T11:00:00Z', { labels: ['self-hosted', 'mac-mini', 'mac-mini.corp.example'] })]))
    expect(JSON.stringify(built)).not.toContain('corp.example')
  })
})
