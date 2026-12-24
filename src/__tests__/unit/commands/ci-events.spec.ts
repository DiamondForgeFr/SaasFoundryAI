import chalk from 'chalk'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { EVENTS_LIMIT_DEFAULT, EVENTS_LIMIT_MAX, EVENTS_VERSION, eventsCommand, eventsJson, eventsLines, readEvents, type EventsReport } from '../../../ci/events'
import { EXECUTOR_JOURNAL_FILE } from '../../../ci/executor-journal'
import { CiPlacementError } from '../../../ci/placement-record'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'

// #1423 (FR-CIP-008, AC-2) — `sf ci events`: what an executor recorded about the machines the project lends, one event at a time, with what it did and what is
// left to do. It only reads the journal of the clone and the manifest. A journal that is not there is said as "no executor recorded anything", which is never
// "nothing happened"; a job that an executor sent elsewhere is said not to move the placement.

const CI = {
  resources: {
    github: {},
    local: {},
    machines: [
      { label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: true, via: 'executor', commitment: { maxCores: 4, whenBusy: 'next' } },
      { label: 'builder', platform: 'linux', trusted: false, commitment: { maxMemoryGb: 8 } }
    ]
  }
}

const event = (extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, at: '2026-12-03T02:14:00Z', machine: 'mac-mini', type: 'breach', ...extra })

describe('sf ci events', () => {
  let sandbox: ReportSandbox
  let level: typeof chalk.level
  let restoreGitEnv: () => void
  let printed: string[]

  beforeAll(() => {
    level = chalk.level
    chalk.level = 0
    restoreGitEnv = withoutGitEnv()
  })
  afterAll(() => {
    chalk.level = level
    restoreGitEnv()
  })
  beforeEach(() => {
    sandbox = reportSandbox(CI)
    printed = []
  })
  afterEach(() => sandbox.cleanup())

  const journal = (...lines: string[]) => {
    mkdirSync(join(sandbox.gitDir, 'saasfoundry'), { recursive: true })
    writeFileSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), `${lines.join('\n')}\n`)
  }
  const raw = (text: string) => {
    mkdirSync(join(sandbox.gitDir, 'saasfoundry'), { recursive: true })
    writeFileSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), text)
  }
  const read = (options: Parameters<typeof readEvents>[1] = {}) => readEvents(sandbox.root, options)
  const text = async (options: Parameters<typeof readEvents>[1] = {}) => eventsLines(await read(options)).join('\n')
  const failure = async (options: Parameters<typeof readEvents>[1]): Promise<CiPlacementError> => {
    try {
      await read(options)
    } catch (error) {
      return error as CiPlacementError
    }
    throw new Error('it did not refuse')
  }

  describe('with no journal', () => {
    it('says that no executor recorded anything in this clone, and that this says nothing of what happened on the machines', async () => {
      const report = await read()
      expect(report.journal).toEqual({
        available: false,
        reason: 'no executor has recorded anything in this clone (the journal is not there)',
        partial: false,
        problems: [],
        notes: []
      })
      expect(report.total).toBeNull()
      expect(report.events).toEqual([])

      const said = await text()
      expect(said).toContain('No executor has recorded anything here: no executor has recorded anything in this clone (the journal is not there).')
      expect(said).toContain('It says nothing of what happened on the machines you lend')
      // never "nothing happened", which would say that someone watched
      expect(said).not.toMatch(/nothing happened|no event|0 shown|all clear|no breach/i)
    })

    it('exits 0 and prints a reading: a journal that is not there is a degradation, not an error', async () => {
      await eventsCommand(sandbox.root, {}, { out: (line) => printed.push(line) })
      expect(printed).toHaveLength(1)
      expect(printed[0]).toContain('No executor has recorded anything here')
      expect(process.exitCode ?? 0).toBe(0)
    })

    it('says it in the JSON as available false, with the reason, and null where a count is not known', async () => {
      await eventsCommand(sandbox.root, { json: true }, { out: (line) => printed.push(line) })
      const json = JSON.parse(printed[0])
      expect(json).toEqual({
        eventsVersion: 1,
        journal: { available: false, reason: 'no executor has recorded anything in this clone (the journal is not there)', partial: false, problems: [], notes: [] },
        filters: { machine: null, since: null, limit: EVENTS_LIMIT_DEFAULT },
        total: null,
        events: []
      })
    })
  })

  describe('with a journal that holds no event', () => {
    it('says that an executor watched and recorded none: it is a measurement, and not the absence of one', async () => {
      raw('')
      const report = await read()
      expect(report.journal).toMatchObject({ available: true, partial: false, problems: [] })
      expect(report.total).toBe(0)
      expect(await text()).toContain('The journal is there and holds no event: an executor watched and recorded none.')
    })
  })

  describe('with events', () => {
    it('tells each one: when, which machine, what it crossed, which job, what was done and what is left to do, the most recent last', async () => {
      journal(
        event({ commitment: 'maxCores', job: 'unit', action: 'suspended', at: '2026-12-03T02:14:00Z' }),
        event({ machine: 'builder', commitment: 'window', job: 'lifecycle', action: 'waited', at: '2026-12-04T03:00:00Z' }),
        event({ type: 'incident', site: 'blog', action: 'notified', at: '2026-12-05T09:00:00Z' })
      )
      const said = await text()
      const lines = said.split('\n')

      expect(lines[0]).toBe('Executor events: 3 shown of 3, the most recent last')
      expect(said).toContain('2026-12-03 02:14Z  mac-mini  breach of maxCores, job unit')
      expect(said).toContain('  done:   the executor suspended the job on mac-mini.')
      expect(said).toContain('2026-12-04 03:00Z  builder  breach of window, job lifecycle')
      expect(said).toContain('  done:   the executor made the job wait for builder.')
      expect(said).toContain('2026-12-05 09:00Z  mac-mini  protected site blog crossed its threshold')
      expect(said).toContain('  done:   the executor told you, and changed nothing.')
      expect(said.indexOf('2026-12-03')).toBeLessThan(said.indexOf('2026-12-04'))
      expect(said.indexOf('2026-12-04')).toBeLessThan(said.indexOf('2026-12-05'))
      // each one says what is left to do
      expect(said.match(/ {2}to do: /g)).toHaveLength(3)
    })

    it('says what is left to do when the journal does not say what the executor did: ask it, and look at the machine', async () => {
      journal(event({ commitment: 'maxCores' }), event({ type: 'incident', site: 'blog' }))
      const said = await text()
      expect(said).toContain('  done:   the journal does not say what the executor did.')
      expect(said).toContain('Ask the executor what it did, and look at mac-mini')
      expect(said).toContain('Look at the protected site blog and at what the CI ran on mac-mini then')
    })

    it('names the kind of work of a job when the journal does', async () => {
      journal(event({ job: 'nightly-suites', kind: 'nightly', action: 'waited' }))
      expect(await text()).toContain('breach of a commitment, job nightly-suites (nightly full suites)')
    })

    it('puts the same facts in the JSON, versioned, with the machine as the project names it', async () => {
      journal(event({ machine: 'MAC-MINI', commitment: 'maxCores', job: 'unit', action: 'suspended', kind: 'prReady' }))
      const json = eventsJson(await read())
      expect(json.eventsVersion).toBe(EVENTS_VERSION)
      expect(json.total).toBe(1)
      expect(json.events).toEqual([
        {
          at: '2026-12-03T02:14:00.000Z',
          machine: 'mac-mini',
          type: 'breach',
          crossed: 'maxCores',
          job: 'unit',
          action: 'suspended',
          to: null,
          kind: 'prReady',
          done: 'the executor suspended the job on mac-mini',
          todo: expect.stringContaining('Nothing, unless it stays suspended'),
          placementUnchanged: false,
          outsideAllowed: null,
          againstDeclaration: false
        }
      ])
    })

    it('prints every text it shows plain, and never the spelling of the journal for a machine', async () => {
      journal(event({ machine: 'MAC-MINI', commitment: 'max\u001b[2JCores', job: 'unit\u202e\r\nforged line' }))
      const said = await text()
      expect(said).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/)
      expect(said).not.toContain('MAC-MINI')
      expect(said).toContain('mac-mini')
    })
  })

  describe('a reschedule is one job going elsewhere, and not a move', () => {
    it('says that the placement is unchanged, and that sf ci placement still says where each kind runs', async () => {
      journal(event({ type: 'suspension', commitment: 'window', job: 'unit', action: 'rescheduled', to: 'github', kind: 'agentTests' }))
      const report = await read()
      expect(report.events[0]).toMatchObject({ action: 'rescheduled', to: 'github', placementUnchanged: true, outsideAllowed: false, againstDeclaration: false })
      const said = await text()
      expect(said).toContain('the executor rescheduled the job to github.')
      expect(said).toContain('The placement is unchanged: this is one job sent elsewhere, not a move of its kind. sf ci placement still says where each kind of work runs.')
      expect(said).not.toContain('WARNING')
    })

    it('says that it is unchanged for a reschedule that does not say where, and for one with a kind', async () => {
      journal(event({ action: 'rescheduled' }), event({ action: 'rescheduled', to: 'builder', kind: 'nightly', at: '2026-12-04T00:00:00Z' }))
      const report = await read()
      expect(report.events.map((one) => one.placementUnchanged)).toEqual([true, true])
      expect(report.events[0]).toMatchObject({ to: null, outsideAllowed: null })
      expect(report.events[0].done).toBe('the executor rescheduled the job, and did not say where')
      expect(report.events[1]).toMatchObject({ to: 'builder', outsideAllowed: false })
    })

    it('warns when a job went to a resource the constraints do not accept for its kind, and this computer is never one of them', async () => {
      journal(event({ action: 'rescheduled', to: 'local', kind: 'prReady' }), event({ action: 'rescheduled', to: 'elsewhere', kind: 'release', at: '2026-12-04T00:00:00Z' }))
      const report = await read()
      expect(report.events.map((one) => one.outsideAllowed)).toEqual([true, true])
      const said = await text()
      expect(said).toContain('WARNING: local is not one the constraints accept for the pull-request-ready check')
      expect(said).toContain('an executor goes no further than kinds[].allowed of sf ci placement --json')
    })

    it('warns when the machine says wait, which is the default, and the executor rescheduled all the same', async () => {
      journal(event({ machine: 'builder', action: 'rescheduled', to: 'github' }), event({ machine: 'mac-mini', action: 'rescheduled', to: 'github', at: '2026-12-04T00:00:00Z' }))
      const report = await read()
      expect(report.events.map((one) => [one.machine, one.againstDeclaration])).toEqual([
        ['builder', true],
        ['mac-mini', false]
      ])
      expect(await text()).toContain('WARNING: builder says when busy: wait (it is the default), and the executor rescheduled all the same.')
    })

    it('does not warn about a job that was not rescheduled', async () => {
      journal(event({ machine: 'builder', action: 'suspended' }), event({ machine: 'builder', action: 'waited', at: '2026-12-04T00:00:00Z' }))
      const report = await read()
      for (const one of report.events) expect(one).toMatchObject({ placementUnchanged: false, outsideAllowed: null, againstDeclaration: false })
    })
  })

  describe('--machine, --since and --limit', () => {
    beforeEach(() => {
      journal(
        event({ job: 'one', at: '2026-12-01T10:00:00Z' }),
        event({ job: 'two', machine: 'builder', at: '2026-12-02T10:00:00Z' }),
        event({ job: 'three', at: '2026-12-03T10:00:00Z' }),
        event({ job: 'four', machine: 'builder', at: '2026-12-04T10:00:00Z' }),
        event({ job: 'five', at: '2026-12-05T10:00:00Z' })
      )
    })
    const jobs = (report: EventsReport) => report.events.map((one) => one.job)

    it('keeps the most recent events, and says how many there are in all', async () => {
      const report = await read({ limit: '2' })
      expect(jobs(report)).toEqual(['four', 'five'])
      expect(report.total).toBe(5)
      expect(await text({ limit: '2' })).toContain('Executor events: 2 shown of 5, the most recent last')
      expect(await text({ limit: '2' })).toContain('3 older events not shown (--limit, --since and --machine choose them).')
    })

    it('shows twenty by default, and no more than 500 at most', async () => {
      expect(EVENTS_LIMIT_DEFAULT).toBe(20)
      expect(EVENTS_LIMIT_MAX).toBe(500)
      journal(...Array.from({ length: 30 }, (_, index) => event({ job: `job-${index}`, at: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString() })))
      const report = await read()
      expect(report.events).toHaveLength(20)
      expect(report.total).toBe(30)
      expect(report.events[19].job).toBe('job-29')
      expect(report.events[0].job).toBe('job-10')
    })

    it('keeps the events of one machine, the way the project spells it', async () => {
      expect(jobs(await read({ machine: 'builder' }))).toEqual(['two', 'four'])
      expect(jobs(await read({ machine: 'BUILDER' }))).toEqual(['two', 'four'])
      const report = await read({ machine: 'mac-mini' })
      expect(jobs(report)).toEqual(['one', 'three', 'five'])
      expect(report.filters.machine).toBe('mac-mini')
      expect(await text({ machine: 'builder' })).toContain('Executor events (machine builder): 2 shown of 2')
    })

    it('keeps the events from a day, UTC, or from an instant', async () => {
      expect(jobs(await read({ since: '2026-12-03' }))).toEqual(['three', 'four', 'five'])
      expect(jobs(await read({ since: '2026-12-03T10:00:01Z' }))).toEqual(['four', 'five'])
      expect(jobs(await read({ since: '2026-12-04T12:00:00+02:00' }))).toEqual(['four', 'five'])
      expect((await read({ since: '2026-12-03' })).filters.since).toBe('2026-12-03T00:00:00.000Z')
    })

    it('puts the three together', async () => {
      const report = await read({ machine: 'mac-mini', since: '2026-12-02', limit: '1' })
      expect(jobs(report)).toEqual(['five'])
      expect(report.total).toBe(2)
    })

    it('says that no event matches, and not that nothing happened, when the filters leave none', async () => {
      const said = await text({ since: '2027-01-01' })
      expect(said).toContain('No event matches.')
      expect(said).not.toContain('holds no event')
    })

    it.each([
      ['a machine that the project does not declare', { machine: 'ghost' }, /--machine "ghost" is not a machine that ci\.resources\.machines declares/],
      ['a machine named by an address', { machine: '10.0.0.1' }, /--machine "10\.0\.0\.1" is not a machine/],
      ['a machine that is not a label', { machine: 'a b' }, /is not a machine that ci\.resources\.machines declares/],
      ['a day that is not one', { since: '2026-13-45' }, /--since takes a day or an instant/],
      ['a date in words', { since: 'last week' }, /--since takes a day or an instant/],
      ['an instant with no zone', { since: '2026-12-03T10:00:00' }, /--since takes a day or an instant/],
      ['a limit of zero', { limit: '0' }, /--limit takes a whole number from 1 to 500/],
      ['a limit past 500', { limit: '501' }, /--limit takes a whole number from 1 to 500/],
      ['a limit that is not a number', { limit: 'many' }, /--limit takes a whole number from 1 to 500/],
      ['a limit with a fraction', { limit: '1.5' }, /--limit takes a whole number from 1 to 500/],
      ['a negative limit', { limit: '-1' }, /--limit takes a whole number from 1 to 500/]
    ])('refuses %s, exit 1, before it reads anything', async (_name, options, message) => {
      const error = await failure(options)
      expect(error).toBeInstanceOf(CiPlacementError)
      expect(error.exitCode).toBe(1)
      expect(error.message).toMatch(message)
      expect(error.remediation).toBeDefined()
    })

    it('names the machines the project declares when it refuses one, and says that none is lent when none is', async () => {
      expect((await failure({ machine: 'ghost' })).remediation).toContain('The machines are mac-mini, builder')
      sandbox.cleanup()
      sandbox = reportSandbox({})
      expect((await failure({ machine: 'ghost' })).remediation).toContain('No machine is lent to the CI')
    })

    it('prints a value it refuses plain and cut', async () => {
      const error = await failure({ since: `x\u001b[2J${'y'.repeat(200)}` })
      expect(error.message).not.toContain('\u001b')
      expect(error.message.length).toBeLessThan(160)
    })
  })

  describe('a journal that is not whole', () => {
    it('says PARTIAL, with the reasons, when a line is not an event, and counts what it could read', async () => {
      journal(event({ job: 'ok' }), 'garbage', event({ machine: 'someone-elses' }))
      const report = await read()
      expect(report.journal.partial).toBe(true)
      expect(report.journal.problems).toEqual([
        '1 line(s) of the journal of the executor are not events of version 1 and were not counted',
        '1 event(s) of the journal name a machine that ci.resources.machines does not declare and were not counted'
      ])
      expect(report.total).toBe(1)
      const said = await text()
      expect(said).toContain('PARTIAL: what follows is what was read, not all the journal holds, because')
      expect(said).toContain('  - 1 line(s) of the journal of the executor are not events of version 1 and were not counted')
      expect(said).not.toContain('someone-elses')
    })

    it('does not count the last line while an executor may be writing it, and says so', async () => {
      raw(`${event({ job: 'whole' })}\n${event({ job: 'half' }).slice(0, 30)}`)
      const report = await read()
      expect(report.events.map((one) => one.job)).toEqual(['whole'])
      expect(report.journal.problems).toEqual(['the last line of the journal of the executor is not complete (an executor may be writing it) and was not counted'])
      expect(await text()).toContain('PARTIAL')
    })

    it('says a field that it could not read as not stated, and keeps the event', async () => {
      journal(event({ action: 'formatted-the-disk', job: 'unit' }))
      const report = await read()
      expect(report.events[0]).toMatchObject({ job: 'unit', action: null })
      expect(report.journal).toMatchObject({ partial: false, notes: ['1 event(s) carry an action that this version does not read: it is shown as not stated'] })
      expect(await text()).toContain('1 event(s) carry an action that this version does not read: it is shown as not stated')
    })

    it('reads a journal of 100000 events and keeps no more of them than it shows', async () => {
      const line = event({ job: 'bulk' })
      raw(`${Array.from({ length: 100_000 }, () => line).join('\n')}\n`)
      const report = await read({ limit: '3' })
      expect(report.total).toBe(100_000)
      expect(report.events).toHaveLength(3)
    })
  })

  describe('it reads, and writes nothing', () => {
    it('leaves the manifest and the journal as they were', async () => {
      journal(event({ action: 'rescheduled', to: 'github' }))
      const { readFileSync } = await import('node:fs')
      const manifestBefore = readFileSync(join(sandbox.root, '.saasfoundry.json'), 'utf8')
      const journalBefore = readFileSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), 'utf8')
      await read()
      await eventsCommand(sandbox.root, { json: true }, { out: () => undefined })
      expect(readFileSync(join(sandbox.root, '.saasfoundry.json'), 'utf8')).toBe(manifestBefore)
      expect(readFileSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), 'utf8')).toBe(journalBefore)
    })

    it('says nothing of an address, an account or a path of a machine, whatever the journal holds', async () => {
      journal(event({ job: 'unit', action: 'rescheduled', to: 'ci.example.com', commitment: 'maxCores' }), event({ machine: '10.0.0.1' }))
      const said = JSON.stringify(await read()) + (await text())
      expect(said).not.toContain('ci.example.com')
      expect(said).not.toContain('10.0.0.1')
    })
  })
})
