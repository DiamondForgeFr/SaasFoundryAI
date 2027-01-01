import chalk from 'chalk'

import { readCiResources } from '../../../ci/resources'
import { usagePeriod } from '../../../ci/usage-core'
import { buildUsageReport, COMMITMENT_CHECK_STEP, COMMITMENT_GATE_JOB, COMMITMENT_REFUSE_STEP, usageJson, usageLines } from '../../../ci/usage-report'
import type { ExecutorReading, ExecutorUsage, ForgeJob, ForgeReading } from '../../../ci/usage-read'
import { MACHINES_CI } from '../../helpers/report-sandbox'

// #1424 (FR-CIP-009) — what `sf ci report` prints: the machines with their hours and their commitments, what is unavailable said as unavailable, and a
// partial read said to be partial. The colours are off, so that the words are what is compared.

const NOW = new Date('2026-12-22T14:03:00Z')
const { machines } = readCiResources({ ci: MACHINES_CI })

let nextId = 1
const forgeJob = (started: string, completed: string, extra: Partial<ForgeJob> = {}): ForgeJob => ({
  id: nextId++,
  runId: 100,
  attempt: 1,
  name: 'unit',
  labels: ['self-hosted', 'mac-mini'],
  status: 'completed',
  conclusion: 'success',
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
const usage = (extra: Partial<ExecutorUsage> = {}): ExecutorUsage => ({ breaches: 0, suspensions: 0, incidents: 0, byCommitment: {}, bySite: {}, ...extra })
const none: ExecutorReading = { available: false, reason: 'no executor has recorded anything in this clone (the journal is not there)', cause: 'not-there' }
/** The steps of the job `CI / Commitment gate` when the machine said no: the check completed, and the step that refuses failed. */
const refused = [
  { name: COMMITMENT_CHECK_STEP, conclusion: 'success' },
  { name: COMMITMENT_REFUSE_STEP, conclusion: 'failure' }
]
const gateJob = (started: string, completed: string, extra: Partial<ForgeJob> = {}): ForgeJob =>
  forgeJob(started, completed, { name: COMMITMENT_GATE_JOB, conclusion: 'failure', steps: refused, ...extra })

const build = (forge: ForgeReading, executor: ExecutorReading = none, month = '2026-12', list = machines) =>
  buildUsageReport({ period: usagePeriod(month, NOW), machines: list, forge, executor, now: NOW })

describe('usageLines', () => {
  let level: typeof chalk.level
  beforeAll(() => {
    level = chalk.level
    chalk.level = 0
  })
  afterAll(() => {
    chalk.level = level
  })

  it('without an executor: the hours of each machine from the forge, its commitment, and the rest said to be unavailable', () => {
    const lines = usageLines(build(read([forgeJob('2026-12-03T00:00:00Z', '2026-12-03T14:00:00Z'), forgeJob('2026-12-04T00:00:00Z', '2026-12-04T03:00:00Z', { labels: ['ubuntu-latest'] })])))

    expect(lines).toEqual([
      'CI usage per machine, 2026-12 (2026-12-01 to 2026-12-31, UTC, month to date at 2026-12-22 14:03Z, a later run gives more)',
      '',
      "Hours come from the forge's job timings: 3 runs and 2 jobs read from GitHub.",
      '',
      'Machines',
      '  mac-mini  14 h over 1 job',
      '            commitment: macos arm64, trusted, self-hosted runner, 4 cores at most, only mon-fri 20:00-07:00',
      '  builder   0 s over 0 jobs',
      '            commitment: linux, not trusted',
      '',
      'GitHub-hosted runners (no machine you lend): 3 h over 1 job',
      '',
      `Jobs held back by the commitment of a machine: unavailable, no job that ran on a lent machine carries the commitment gate (the step "${COMMITMENT_CHECK_STEP}" of the job ${COMMITMENT_GATE_JOB}): the generated workflow has it for a runner whose commitment holds a window, a load per core or a disk limit (sf ci generate).`,
      'Executor measurements (breaches, suspensions, protected-site incidents): unavailable, no executor has recorded anything in this clone (the journal is not there).',
      '',
      "The hours are the forge's: a machine driven by an executor (via executor, the default) shows the jobs the forge saw, not the ones the executor ran itself over SSH."
    ])
  })

  it('with an executor: its breaches, suspensions and incidents under each machine, and a site that never crossed its threshold said so', () => {
    const december = usageLines(
      build(read([forgeJob('2026-12-03T00:00:00Z', '2026-12-03T14:00:00Z')]), {
        available: true,
        machines: new Map([
          ['mac-mini', usage({ breaches: 2, suspensions: 1, incidents: 3, byCommitment: { maxCores: 1, window: 1 }, bySite: { blog: 2, shop: 1 } })],
          ['builder', usage()]
        ]),
        problems: [],
        partial: false,
        notes: [],
        older: null
      })
    )
    expect(december).toContain('  mac-mini  14 h over 1 job')
    expect(december).toContain('            executor: 2 breaches (maxCores 1, window 1), 1 suspension, 3 protected-site incidents (blog 2, shop 1)')
    expect(december).toContain('            executor: 0 breaches, 0 suspensions, no protected site crossed its threshold')
    expect(december).toContain('Executor measurements: 2 breaches, 1 suspension, 3 protected-site incidents in all.')
    expect(december).toContain('sf ci events tells each of them: the machine, the job, what the executor did and what is left to do.')
    expect(december.join('\n')).not.toContain('Executor measurements (breaches, suspensions, protected-site incidents): unavailable')
  })

  it('names the jobs the commitment of a machine held back when jobs carry the gate, and lists them, as no hour and no failed test', () => {
    const lines = usageLines(build(read([gateJob('2026-12-03T01:00:00Z', '2026-12-03T01:00:09Z', { runId: 7 })])))

    expect(lines).toContain('  mac-mini  0 s over 0 jobs')
    expect(lines).toContain('            held back by its commitment: 1 job (no hour of CI, no failed test)')
    // a machine none of whose jobs carries the gate has nothing that says it was asked
    expect(lines.join('\n')).not.toContain('held back by its commitment: 0 jobs')
    expect(lines).toContain(`Jobs held back by the commitment of a machine (${COMMITMENT_GATE_JOB}): 1`)
    expect(lines).toContain(`  2026-12-03 01:00Z  mac-mini  ${COMMITMENT_GATE_JOB} (run 7)`)
    expect(lines.join('\n')).not.toContain('pre-job')
  })

  it('says a machine whose gate let every job through held back none: zero, because the gate was there to say so', () => {
    const allowed = [
      { name: COMMITMENT_CHECK_STEP, conclusion: 'success' },
      { name: COMMITMENT_REFUSE_STEP, conclusion: 'skipped' }
    ]
    const lines = usageLines(build(read([gateJob('2026-12-03T01:00:00Z', '2026-12-03T01:00:30Z', { conclusion: 'success', steps: allowed })])))

    expect(lines).toContain('            held back by its commitment: 0 jobs (no hour of CI, no failed test)')
    expect(lines).toContain(`Jobs held back by the commitment of a machine (${COMMITMENT_GATE_JOB}): 0`)
  })

  it('shows at most twenty held-back jobs, and says how many more the JSON lists', () => {
    const jobs = Array.from({ length: 23 }, (_, index) => gateJob(`2026-12-03T01:${String(index).padStart(2, '0')}:00Z`, `2026-12-03T01:${String(index).padStart(2, '0')}:09Z`, { runId: index + 1 }))
    const lines = usageLines(build(read(jobs)))

    expect(lines.filter((line) => /^ {2}2026-12-03 /.test(line))).toHaveLength(20)
    expect(lines).toContain('  and 3 more (--json lists them all)')
  })

  it('counts the re-runs of a machine, and the jobs that did not finish', () => {
    const lines = usageLines(
      build(
        read([
          forgeJob('2026-12-03T00:00:00Z', '2026-12-03T01:00:00Z', { attempt: 2 }),
          forgeJob('2026-12-03T00:00:00Z', '2026-12-03T01:00:00Z', { attempt: 1, status: 'in_progress', completedAt: null })
        ])
      )
    )

    expect(lines).toContain('  mac-mini  1 h over 1 job (1 re-run)')
    expect(lines).toContain('1 job not finished, or with no usable timing: not counted.')
  })

  it('says the forge could not be read, and gives no hours: unavailable, which is not zero', () => {
    const lines = usageLines(build({ status: 'unavailable', reason: 'gh is not installed' }))

    expect(lines[2]).toBe('The forge could not be read (gh is not installed): no hours are given, and that is not zero hours.')
    expect(lines).toContain('  mac-mini  unavailable')
    expect(lines).toContain('  builder   unavailable')
    expect(lines.join('\n')).not.toContain('GitHub-hosted runners')
    expect(lines.join('\n')).not.toContain('0 s over 0 jobs')
  })

  it('says a partial read is a lower bound, and why', () => {
    const problems = [
      'the jobs of 4 run(s) could not be read (GitHub answered HTTP 502)',
      'page 2 of the runs created from 2026-11-01T00:00:00Z to 2026-12-31T23:59:59Z could not be read (GitHub answered HTTP 500)'
    ]
    const lines = usageLines(build(read([forgeJob('2026-12-03T00:00:00Z', '2026-12-03T01:00:00Z')], { partial: true, problems })))

    expect(lines).toContain('PARTIAL: what follows is a lower bound, because')
    expect(lines).toContain(`  - ${problems[0]}`)
    expect(lines).toContain(`  - ${problems[1]}`)
  })

  it('shows eight reasons of a partial read, and how many more there are', () => {
    const problems = Array.from({ length: 11 }, (_, index) => `problem ${index}`)
    const lines = usageLines(build(read([], { partial: true, problems })))

    expect(lines.filter((line) => line.startsWith('  - problem'))).toHaveLength(8)
    expect(lines).toContain('  - and 3 more')
  })

  it('does not say partial when nothing is', () => {
    expect(usageLines(build(read([]))).join('\n')).not.toContain('PARTIAL')
  })

  it('says no machine is lent, and still gives the hours GitHub ran', () => {
    const lines = usageLines(build(read([forgeJob('2026-12-03T00:00:00Z', '2026-12-03T01:00:00Z', { labels: ['ubuntu-latest'] })]), none, '2026-12', []))

    expect(lines).toContain('Machines: none is lent to the CI (ci.resources.machines declares none).')
    expect(lines).toContain('GitHub-hosted runners (no machine you lend): 1 h over 1 job')
    expect(lines.join('\n')).not.toContain('driven by an executor')
  })

  it('names the self-hosted runners no machine claims, when there are some, without naming their labels', () => {
    const lines = usageLines(build(read([forgeJob('2026-12-03T00:00:00Z', '2026-12-03T02:00:00Z', { labels: ['self-hosted', 'some-host-name'] })])))

    expect(lines).toContain('Self-hosted runners that no declared machine claims: 2 h over 1 job')
    expect(lines.join('\n')).not.toContain('some-host-name')
  })

  it('says a month that has ended is a month, and not a month to date', () => {
    const lines = usageLines(build(read([]), none, '2026-11'))

    expect(lines[0]).toBe('CI usage per machine, 2026-11 (2026-11-01 to 2026-11-30, UTC)')
  })

  it('shows the warnings it was given, at the end', () => {
    const lines = usageLines(
      buildUsageReport({
        period: usagePeriod('2026-12', NOW),
        machines,
        forge: read([]),
        executor: none,
        now: NOW,
        warnings: ['ci.resources has 1 issue(s), so a machine may be missing from this report']
      })
    )

    expect(lines[lines.length - 1]).toBe('ci.resources has 1 issue(s), so a machine may be missing from this report')
  })

  it('prints no control character, escape or bidirectional override, whatever a job was called: a name that is not the gate is no refusal, and is never printed', () => {
    const text = usageLines(build(read([forgeJob('2026-12-03T01:00:00Z', '2026-12-03T01:00:09Z', { name: 'unit\u001b[2J\u202egpj.exe\u0007\r\nforged line', steps: refused })]))).join('\n')

    // the only control character of the text is the line break between its lines
    const unsafe = Array.from(text.replace(/\n/g, '')).filter((char) => {
      const code = char.codePointAt(0) ?? 0
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
    })
    expect(unsafe).toEqual([])
    expect(text).not.toContain('forged line')
    expect(text).toContain('mac-mini  9 s over 1 job')
  })
})

describe('usageJson', () => {
  it('is the report itself, versioned, with null where a figure is not known', () => {
    const report = build({ status: 'unavailable', reason: 'gh is not installed' })
    const json = JSON.parse(JSON.stringify(usageJson(report)))

    expect(json.reportVersion).toBe(1)
    expect(json.forge).toMatchObject({ available: false, reason: 'gh is not installed', jobs: null })
    expect(json.machines[0]).toMatchObject({ label: 'mac-mini', hours: null, seconds: null, skipped: null, executor: null })
    expect(json.githubHosted).toBeNull()
    expect(json.executor).toMatchObject({ available: false, totals: null })
  })

  it('gives the hours of a read, and the seconds they come from', () => {
    const json = JSON.parse(JSON.stringify(usageJson(build(read([forgeJob('2026-12-03T00:00:00Z', '2026-12-03T14:12:00Z')])))))

    expect(json.machines[0]).toMatchObject({ label: 'mac-mini', jobs: 1, seconds: 51_120, hours: 14.2, skipped: null, executor: null })
    expect(json.period).toMatchObject({ month: '2026-12', state: 'in-progress' })
    expect(json.partial).toBe(false)
  })
})
