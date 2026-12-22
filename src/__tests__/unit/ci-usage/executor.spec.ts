import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { EXECUTOR_JOURNAL_FILE, EXECUTOR_MAX_KEYS, EXECUTOR_MAX_LINES, executorJournalPath, readExecutorJournal, type ExecutorReading } from '../../../ci/usage-executor'
import { usagePeriod } from '../../../ci/usage-period'
import { reportSandbox, withoutGitEnv } from '../../helpers/report-sandbox'

// #1424 (FR-CIP-009, AC-2) — the journal an executor keeps in the clone, which the report reads for the breaches of a commitment, the suspensions and the
// incidents of a protected site. No executor writes it yet (FR-CIP-008, #1423): these specs are what a journal must look like for the report to read it.

const period = usagePeriod('2026-12', new Date('2026-12-22T00:00:00Z'))
const machines = ['mac-mini', 'builder']

const event = (extra: Record<string, unknown>) => JSON.stringify({ v: 1, at: '2026-12-03T02:14:00Z', machine: 'mac-mini', type: 'breach', ...extra })

describe('readExecutorJournal', () => {
  let dir: string
  let journal: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-ci-journal-'))
    journal = join(dir, EXECUTOR_JOURNAL_FILE)
  })

  afterEach(async () => {
    await chmod(journal, 0o644).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  })

  const write = (...lines: string[]) => writeFile(journal, `${lines.join('\n')}\n`)

  function counted(reading: ExecutorReading) {
    if (!reading.available) throw new Error(`the journal is unavailable: ${reading.reason}`)
    return reading
  }

  it('is unavailable, and not zero, when no executor wrote a journal', async () => {
    const reading = await readExecutorJournal(journal, period, machines)

    expect(reading).toEqual({ available: false, reason: 'no executor has recorded anything in this clone (the journal is not there)' })
  })

  it('is unavailable outside a Git checkout, where a clone has no place to keep one', async () => {
    expect(await readExecutorJournal(undefined, period, machines)).toEqual({ available: false, reason: 'this is not a Git checkout, so there is no journal of an executor' })
  })

  it('is unavailable when what is there is not a file', async () => {
    await mkdir(journal)
    expect(await readExecutorJournal(journal, period, machines)).toEqual({ available: false, reason: 'the journal of the executor is not a file' })
  })

  it('is unavailable, with the reason, when the journal cannot be read', async () => {
    await write(event({}))
    await chmod(journal, 0o000)
    // a process that may read any file (root) is not refused: the specs then say nothing about the refusal
    if (process.getuid?.() === 0) return

    const reading = await readExecutorJournal(journal, period, machines)

    expect(reading.available).toBe(false)
    expect(reading.available === false && reading.reason).toBe('the journal of the executor cannot be read (EACCES)')
  })

  it('reads an empty journal as an executor that watched and saw nothing: zero, and measured', async () => {
    await writeFile(journal, '')

    const reading = counted(await readExecutorJournal(journal, period, machines))

    expect(reading.partial).toBe(false)
    expect(reading.machines.get('mac-mini')).toEqual({ breaches: 0, suspensions: 0, incidents: 0, byCommitment: {}, bySite: {} })
    expect(reading.machines.get('builder')).toEqual({ breaches: 0, suspensions: 0, incidents: 0, byCommitment: {}, bySite: {} })
  })

  it('counts the breaches, the suspensions and the incidents of each machine, by what was crossed and by site', async () => {
    await write(
      event({ commitment: 'maxCores' }),
      event({ commitment: 'maxCores', at: '2026-12-04T02:14:00Z' }),
      event({ commitment: 'window', at: '2026-12-05T02:14:00Z' }),
      event({ type: 'suspension', job: 'unit', action: 'suspended' }),
      event({ type: 'incident', site: 'blog' }),
      event({ type: 'incident', site: 'blog', at: '2026-12-09T09:00:00Z' }),
      event({ type: 'incident', site: 'shop', at: '2026-12-10T09:00:00Z' }),
      event({ machine: 'builder', type: 'breach', commitment: 'load' })
    )

    const reading = counted(await readExecutorJournal(journal, period, machines))

    expect(reading.machines.get('mac-mini')).toEqual({
      breaches: 3,
      suspensions: 1,
      incidents: 3,
      byCommitment: { maxCores: 2, window: 1 },
      bySite: { blog: 2, shop: 1 }
    })
    expect(reading.machines.get('builder')).toMatchObject({ breaches: 1, byCommitment: { load: 1 } })
    expect(reading.partial).toBe(false)
  })

  it('counts only the events of the month: the first instant of it, and not the first instant of the next', async () => {
    await write(
      event({ at: '2026-11-30T23:59:59Z' }),
      event({ at: '2026-12-01T00:00:00Z' }),
      event({ at: '2026-12-31T23:59:59Z' }),
      event({ at: '2027-01-01T00:00:00Z' }),
      event({ at: '2026-12-15T12:00:00+02:00' })
    )

    expect(counted(await readExecutorJournal(journal, period, machines)).machines.get('mac-mini')?.breaches).toBe(3)
  })

  it('matches a machine without regard to case, as the labels are compared everywhere, and says that an event of an undeclared machine was not counted', async () => {
    await write(event({ machine: 'MAC-MINI' }), event({ machine: 'somewhere-else' }))

    const reading = counted(await readExecutorJournal(journal, period, machines))

    expect(reading.machines.get('mac-mini')?.breaches).toBe(1)
    expect(reading.machines.has('somewhere-else')).toBe(false)
    expect(reading.partial).toBe(true)
    expect(reading.problems).toEqual(['1 event(s) of the journal name a machine that ci.resources.machines does not declare and were not counted'])
  })

  it('counts the lines it cannot read, and makes the totals a lower bound', async () => {
    await write(
      event({}),
      'not json',
      '{"v":2,"at":"2026-12-03T02:14:00Z","machine":"mac-mini","type":"breach"}',
      '{"at":"2026-12-03T02:14:00Z","machine":"mac-mini","type":"breach"}',
      event({ type: 'explosion' }),
      event({ at: 'yesterday' }),
      '[]',
      '',
      '   ',
      event({ machine: 7 })
    )

    const reading = counted(await readExecutorJournal(journal, period, machines))

    expect(reading.machines.get('mac-mini')?.breaches).toBe(1)
    expect(reading.partial).toBe(true)
    expect(reading.problems).toEqual(['7 line(s) of the journal of the executor are not events of version 1 and were not counted'])
  })

  it('does not read a line longer than an event can be', async () => {
    await write(event({ commitment: 'x'.repeat(20_000) }), event({}))

    const reading = counted(await readExecutorJournal(journal, period, machines))

    expect(reading.machines.get('mac-mini')?.breaches).toBe(1)
    expect(reading.partial).toBe(true)
  })

  it('keeps no control character of what the journal says: a commitment or a site is shown, and it is shown plain', async () => {
    await write(event({ commitment: 'max\u001b[2JCores' }), event({ type: 'incident', site: 'blog\u202egpj.exe' }))

    const usage = counted(await readExecutorJournal(journal, period, machines)).machines.get('mac-mini')

    expect(Object.keys(usage?.byCommitment ?? {})).toEqual(['max?[2JCores'])
    expect(Object.keys(usage?.bySite ?? {})).toEqual(['blog?gpj.exe'])
  })

  it('reads a breach that names no commitment, and an incident that names no site, as not stated', async () => {
    await write(event({}), event({ type: 'incident' }))

    const usage = counted(await readExecutorJournal(journal, period, machines)).machines.get('mac-mini')

    expect(usage?.byCommitment).toEqual({ 'not stated': 1 })
    expect(usage?.bySite).toEqual({ 'not stated': 1 })
  })

  it('folds the commitments past the limit into other, so that a program cannot make the report as long as it likes', async () => {
    await write(...Array.from({ length: EXECUTOR_MAX_KEYS + 5 }, (_, index) => event({ commitment: `c${index}` })))

    const usage = counted(await readExecutorJournal(journal, period, machines)).machines.get('mac-mini')

    expect(Object.keys(usage?.byCommitment ?? {})).toHaveLength(EXECUTOR_MAX_KEYS + 1)
    expect(usage?.byCommitment.other).toBe(5)
    expect(usage?.breaches).toBe(EXECUTOR_MAX_KEYS + 5)
  })

  it('stops at the line limit, and says only the first lines were read', async () => {
    await writeFile(journal, `${event({})}\n`.repeat(25))

    const reading = counted(await readExecutorJournal(journal, period, machines, { maxLines: 20 }))

    expect(reading.machines.get('mac-mini')?.breaches).toBe(20)
    expect(reading.partial).toBe(true)
    expect(reading.problems).toEqual(['the journal of the executor has more than 20 lines: the first 20 were read'])
  })

  it('limits a journal to half a million lines unless it is told otherwise', () => {
    expect(EXECUTOR_MAX_LINES).toBe(500_000)
  })

  it('keeps the labels the project declares, in the order it declares them, whether or not they appear', async () => {
    await write(event({ machine: 'builder' }))

    expect([...counted(await readExecutorJournal(journal, period, ['mac-mini', 'builder'])).machines.keys()]).toEqual(['mac-mini', 'builder'])
  })

  it('reads CRLF line ends as well as LF', async () => {
    await writeFile(journal, `${event({})}\r\n${event({ type: 'suspension' })}\r\n`)

    const usage = counted(await readExecutorJournal(journal, period, machines)).machines.get('mac-mini')

    expect(usage).toMatchObject({ breaches: 1, suspensions: 1 })
  })
})

describe('executorJournalPath', () => {
  let restoreGitEnv: () => void
  beforeAll(() => {
    restoreGitEnv = withoutGitEnv()
  })
  afterAll(() => restoreGitEnv())

  it('is in the Git directory of the clone, where nothing is committed, and not in the working tree', async () => {
    const sandbox = reportSandbox(undefined)
    try {
      expect(await executorJournalPath(sandbox.root)).toBe(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE))
    } finally {
      sandbox.cleanup()
    }
  })

  it('is nowhere outside a Git checkout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-ci-journal-nogit-'))
    try {
      expect(await executorJournalPath(dir)).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
