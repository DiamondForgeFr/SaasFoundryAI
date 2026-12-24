import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { usagePeriod } from '../../../ci/usage-core'
import { EXECUTOR_JOURNAL_FILE, EXECUTOR_MAX_KEYS, EXECUTOR_MAX_LINES, executorJournalPath, protectedSites, readExecutorJournal, type ExecutorReading } from '../../../ci/usage-read'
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

    expect(reading).toEqual({ available: false, cause: 'not-there', reason: 'no executor has recorded anything in this clone (the journal is not there)' })
  })

  it('is unavailable outside a Git checkout, where a clone has no place to keep one', async () => {
    expect(await readExecutorJournal(undefined, period, machines)).toEqual({ available: false, cause: 'not-a-checkout', reason: 'this is not a Git checkout, so there is no journal of an executor' })
  })

  it('is unavailable when what is there is not a file, and says what it is', async () => {
    await mkdir(journal)
    expect(await readExecutorJournal(journal, period, machines)).toEqual({ available: false, cause: 'folder', reason: 'the journal of the executor is a folder, not a file' })
  })

  it('is unavailable, with the reason, when the journal cannot be read', async () => {
    await write(event({}))
    await chmod(journal, 0o000)
    // a process that may read any file (root) is not refused: the specs then say nothing about the refusal
    if (process.getuid?.() === 0) return

    const reading = await readExecutorJournal(journal, period, machines)

    expect(reading.available).toBe(false)
    expect(reading.available === false && reading.reason).toBe('the journal of the executor is there, but the system refuses to read it (EACCES)')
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

    // the clock is told, since the last of these events is dated at the end of the month and the real clock may not have reached it
    const reading = counted(await readExecutorJournal(journal, period, machines, { now: Date.parse('2027-01-02T00:00:00Z') }))
    expect(reading.machines.get('mac-mini')?.breaches).toBe(3)
  })

  it('does not count an event dated in the future, and says so in a note: it has not happened yet', async () => {
    await write(event({ at: '2026-12-10T00:00:00Z' }), event({ at: '2026-12-30T00:00:00Z' }))

    const reading = counted(await readExecutorJournal(journal, period, machines, { now: Date.parse('2026-12-22T00:00:00Z') }))

    expect(reading.machines.get('mac-mini')?.breaches).toBe(1)
    expect(reading.notes).toEqual([expect.stringContaining('1 event(s) are dated in the future')])
    expect(reading.partial).toBe(false)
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

  it('shows no text of the journal that is not a name of a closed set or a label of the project: a commitment or a site with a control character is withheld, and counted', async () => {
    await write(event({ commitment: 'max\u001b[2JCores' }), event({ type: 'incident', site: 'blog\u202egpj.exe' }))

    const reading = counted(await readExecutorJournal(journal, period, machines))
    const usage = reading.machines.get('mac-mini')

    expect(Object.keys(usage?.byCommitment ?? {})).toEqual(['(withheld)'])
    expect(Object.keys(usage?.bySite ?? {})).toEqual(['(withheld)'])
    expect(reading.notes).toHaveLength(2)
    expect(JSON.stringify(reading.notes) + JSON.stringify([...reading.machines])).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]|gpj|2JCores/)
  })

  it('counts the sites that the machine lists, and withholds the others, with the protected sites that the project gives', async () => {
    await write(
      event({ type: 'incident', site: 'blog' }),
      event({ type: 'incident', site: 'blog', at: '2026-12-04T00:00:00Z' }),
      event({ type: 'incident', site: 'https://shop.example.com/', at: '2026-12-05T00:00:00Z' }),
      event({ type: 'incident', site: 'shop', at: '2026-12-06T00:00:00Z' })
    )

    const reading = counted(
      await readExecutorJournal(journal, period, machines, { sites: protectedSites([{ label: 'mac-mini', commitment: { protect: [{ label: 'blog' }] } }, { label: 'builder' }]) })
    )

    expect(reading.machines.get('mac-mini')?.bySite).toEqual({ blog: 2, '(withheld)': 2 })
    expect(JSON.stringify(reading)).not.toContain('example.com')
  })

  it('reads a breach that names no commitment, and an incident that names no site, as not stated', async () => {
    await write(event({}), event({ type: 'incident' }))

    const usage = counted(await readExecutorJournal(journal, period, machines)).machines.get('mac-mini')

    expect(usage?.byCommitment).toEqual({ 'not stated': 1 })
    expect(usage?.bySite).toEqual({ 'not stated': 1 })
  })

  it('folds the sites past the limit into other, so that a program cannot make the report as long as it likes', async () => {
    await write(...Array.from({ length: EXECUTOR_MAX_KEYS + 5 }, (_, index) => event({ type: 'incident', site: `site-${index}` })))

    // no list of sites is given: a label is taken as it is, and there are more of them than a report holds
    const usage = counted(await readExecutorJournal(journal, period, machines)).machines.get('mac-mini')

    expect(Object.keys(usage?.bySite ?? {})).toHaveLength(EXECUTOR_MAX_KEYS + 1)
    expect(usage?.bySite.other).toBe(5)
    expect(usage?.incidents).toBe(EXECUTOR_MAX_KEYS + 5)
  })

  it('stops at the line limit, reads the last lines, and says that the older ones were not read, with the oldest date read', async () => {
    await write(...Array.from({ length: 25 }, (_, index) => event({ at: `2026-12-${String(index + 1).padStart(2, '0')}T00:00:00Z` })))

    const reading = counted(await readExecutorJournal(journal, period, machines, { maxLines: 20, now: Date.parse('2027-01-02T00:00:00Z') }))

    // the 20 last of 25: from the 6th of December
    expect(reading.machines.get('mac-mini')?.breaches).toBe(20)
    expect(reading.partial).toBe(true)
    expect(reading.problems).toEqual([
      'the journal of the executor has more than 20 lines: only its last 20 were read, so its older events were not read (the oldest event read is dated 2026-12-06T00:00Z)'
    ])
    expect(reading.older).toEqual({ oldest: Date.UTC(2026, 11, 6), limit: 'lines' })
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
