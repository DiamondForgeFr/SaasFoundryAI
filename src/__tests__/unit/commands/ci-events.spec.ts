import chalk from 'chalk'
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { EVENTS_LIMIT_DEFAULT, EVENTS_LIMIT_MAX, EVENTS_VERSION, eventsCommand, eventsJson, eventsLines, readEvents, type EventsReport } from '../../../ci/events'
import { EXECUTOR_EVENT_ACTIONS, EXECUTOR_JOURNAL_FILE, EXECUTOR_UNDECLARED_JOB, EXECUTOR_WITHHELD, type DeclaredJobs } from '../../../ci/executor-journal'
import { readDeclaredJobs } from '../../../ci/declared-jobs'
import { CiPlacementError } from '../../../ci/placement-record'
import { printable } from '../../../ci/usage-core'
import { execFileSync } from '../../helpers/bounded-child'
import { CANARY, canaryJournal } from '../../helpers/executor-canary'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'

// #1423 (FR-CIP-008, AC-2) — `sf ci events`: what an executor recorded about the machines the project lends, one event at a time, with what it did and what is
// left to do. It only reads the journal of the clone and the manifest. A journal that is not there is said as "no executor recorded anything", which is never
// "nothing happened"; a job that an executor sent elsewhere is said not to move the placement.

// `readDeclaredJobs` is the real one, and is counted: `sf ci events` must read the workflow files of the project only when there is an event to name a job of
jest.mock('../../../ci/declared-jobs', () => {
  const actual = jest.requireActual('../../../ci/declared-jobs')
  return { ...actual, readDeclaredJobs: jest.fn(actual.readDeclaredJobs) }
})

const CI = {
  resources: {
    github: {},
    local: {},
    machines: [
      { label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: true, via: 'executor', commitment: { maxCores: 4, whenBusy: 'next', protect: [{ label: 'blog', maxResponseMs: 800 }] } },
      { label: 'builder', platform: 'linux', trusted: false, commitment: { maxMemoryGb: 8 } },
      // a runner: GitHub queues its jobs and no executor drives it (the whenBusy it holds is reported, and ignored)
      { label: 'winbox', platform: 'windows', trusted: false, via: 'runner', commitment: { maxCores: 2, whenBusy: 'next' } }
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
  // most of what is held here is about the events, and not about which jobs the project declares: it declares the name of every job that these specs write. The
  // describe "a job is shown only by a name the project declares" reads the declarations of the project for real.
  const everyJob: DeclaredJobs = { resolve: (name) => printable(name, 80) }
  const read = (options: Parameters<typeof readEvents>[1] = {}, deps: Parameters<typeof readEvents>[2] = {}) => readEvents(sandbox.root, options, { jobs: everyJob, ...deps })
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
        cause: 'not-there',
        partial: false,
        problems: [],
        notes: [],
        lines: 0,
        older: null
      })
      expect(report.total).toBeNull()
      expect(report.events).toEqual([])

      const said = await text()
      expect(said).toContain('No executor has recorded anything here: no executor has recorded anything in this clone (the journal is not there).')
      expect(said).toContain('It says nothing of what happened on the machines you lend')
      // never "nothing happened", which would say that someone watched
      expect(said).not.toMatch(/nothing happened|no event|0 shown|all clear|no breach/i)
    })

    describe('the workflow files of the project are read only when there is an event to name a job of', () => {
      const declared = readDeclaredJobs as jest.Mock
      beforeEach(() => declared.mockClear())

      it('reads none when the journal is not there, is empty, is a link or is a folder', async () => {
        await readEvents(sandbox.root)
        raw('')
        await readEvents(sandbox.root)
        rmSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE))
        mkdirSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE))
        await readEvents(sandbox.root)
        rmSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), { recursive: true })
        symlinkSync(join(sandbox.root, '.saasfoundry.json'), join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE))
        await readEvents(sandbox.root)
        expect(declared).not.toHaveBeenCalled()
      })

      it('reads them when the journal holds something, once, and not when the caller already says which jobs the project declares', async () => {
        journal(event({ job: 'unit' }))
        await readEvents(sandbox.root)
        expect(declared).toHaveBeenCalledTimes(1)
        await readEvents(sandbox.root, {}, { jobs: everyJob })
        expect(declared).toHaveBeenCalledTimes(1)
      })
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
        journal: {
          available: false,
          reason: 'no executor has recorded anything in this clone (the journal is not there)',
          cause: 'not-there',
          partial: false,
          problems: [],
          notes: [],
          lines: 0,
          older: null
        },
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
          againstDeclaration: false,
          declares: 'next',
          future: false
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

    it('warns when a job went to a machine of the project that the constraints do not accept for its kind (a Windows runner takes no work)', async () => {
      journal(event({ action: 'rescheduled', to: 'winbox', kind: 'prReady' }), event({ action: 'rescheduled', to: 'WINBOX', kind: 'release', at: '2026-12-04T00:00:00Z' }))
      const report = await read()
      expect(report.events.map((one) => [one.to, one.outsideAllowed])).toEqual([
        ['winbox', true],
        ['winbox', true]
      ])
      const said = await text()
      expect(said).toContain('WARNING: winbox is not one the constraints accept for the pull-request-ready check')
      expect(said).toContain('an executor goes no further than kinds[].allowed of sf ci placement --json')
    })

    it('does not name this computer, nor a place the project does not declare, as where a job went: a place is github or a machine of the project', async () => {
      journal(event({ action: 'rescheduled', to: 'local', kind: 'prReady' }), event({ action: 'rescheduled', to: 'elsewhere', kind: 'release', at: '2026-12-04T00:00:00Z' }))
      const report = await read()
      expect(report.events.map((one) => [one.to, one.outsideAllowed])).toEqual([
        [null, null],
        [null, null]
      ])
      expect(await text()).toContain('the executor rescheduled the job, and did not say where')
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

    describe('what it proposes is a command that the CLI accepts for that machine', () => {
      const todoOf = async (machine: string) => {
        journal(event({ machine, action: 'rescheduled', to: 'github', kind: 'nightly' }))
        const [view] = (await read()).events
        return view
      }

      it('proposes to wait on a machine that is told to move work on to the next resource', async () => {
        const view = await todoOf('mac-mini')
        expect(view).toMatchObject({ declares: 'next', againstDeclaration: false })
        expect(view.todo).toContain('sf ci machine commit mac-mini --when-busy wait.')
      })

      it('proposes next, and not wait, on a machine that already waits: wait would change nothing', async () => {
        const view = await todoOf('builder')
        expect(view).toMatchObject({ declares: 'wait', againstDeclaration: true })
        expect(view.todo).toContain('sf ci machine commit builder --when-busy next.')
        expect(view.todo).not.toContain('--when-busy wait')
      })

      it('proposes nothing on a runner that commit --when-busy would refuse: it flags the reschedule, and gives a remedy that works', async () => {
        const view = await todoOf('winbox')
        expect(view).toMatchObject({ declares: 'runner', againstDeclaration: true, placementUnchanged: true })
        expect(view.todo).not.toContain('--when-busy')
        expect(view.todo).toContain('sf ci machine join winbox --as executor.')
        const said = await text()
        expect(said).toContain('WARNING: winbox is registered as a self-hosted runner, which GitHub queues and no executor drives, and a job was rescheduled from it all the same.')
        expect(said).not.toContain('--when-busy')
      })

      it('never proposes a --when-busy that the CLI refuses or that is no change, for any machine and any event', async () => {
        journal(
          ...['mac-mini', 'builder', 'winbox'].flatMap((machine) =>
            EXECUTOR_EVENT_ACTIONS.map((action) => event({ machine, action, to: 'github', kind: 'nightly', at: `2026-12-0${EXECUTOR_EVENT_ACTIONS.indexOf(action) + 1}T00:00:00Z` }))
          )
        )
        const proposed = (await read({ limit: '500' })).events.flatMap((view) =>
          [...view.todo.matchAll(/sf ci machine commit (\S+) --when-busy (\S+?)\./g)].map((match) => [view.machine, view.declares, match[2]])
        )
        expect(proposed.length).toBeGreaterThan(0)
        for (const [machine, declares, proposal] of proposed) {
          expect(machine).not.toBe('winbox')
          expect(proposal).not.toBe(declares)
        }
      })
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

    it('takes a 29 February of a leap year, and the last day of a month', async () => {
      expect((await read({ since: '2028-02-29' })).filters.since).toBe('2028-02-29T00:00:00.000Z')
      expect((await read({ since: '2026-04-30' })).filters.since).toBe('2026-04-30T00:00:00.000Z')
      expect((await read({ since: '2026-12-31T23:59:59-05:00' })).filters.since).toBe('2027-01-01T04:59:59.000Z')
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
      ['a day that does not exist (30 February)', { since: '2026-02-30' }, /--since takes a day or an instant/],
      ['a 29 February of a year that has none', { since: '2026-02-29' }, /--since takes a day or an instant/],
      ['the 31st of a month of 30 days', { since: '2026-04-31' }, /--since takes a day or an instant/],
      ['an instant that rolls over (30 February)', { since: '2026-02-30T10:00:00Z' }, /--since takes a day or an instant/],
      ['an hour that does not exist', { since: '2026-12-03T25:00:00Z' }, /--since takes a day or an instant/],
      ['a minute that does not exist', { since: '2026-12-03T10:60:00Z' }, /--since takes a day or an instant/],
      ['a zone that does not exist', { since: '2026-12-03T10:00:00+25:00' }, /--since takes a day or an instant/],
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
      // each line differs from the others by its job, since a line repeated exactly is read once
      raw(`${Array.from({ length: 100_000 }, (_, index) => event({ job: `bulk-${index}` })).join('\n')}\n`)
      const report = await read({ limit: '3' })
      expect(report.total).toBe(100_000)
      expect(report.events).toHaveLength(3)
    })
  })

  describe('a journal that is there and cannot be read says why, and never that no executor recorded anything', () => {
    const path = () => join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE)
    const prepare = () => mkdirSync(join(sandbox.gitDir, 'saasfoundry'), { recursive: true })

    it.each([
      ['a folder', 'folder', 'the journal of the executor is a folder, not a file'],
      ['a symbolic link', 'link', 'the journal of the executor is a symbolic link, and a link is never followed'],
      ['a pipe', 'pipe', 'the journal of the executor is a pipe (FIFO), not a file']
    ] as const)('says it of %s', async (_name, cause, reason) => {
      if (cause === 'pipe' && process.platform === 'win32') return
      prepare()
      if (cause === 'folder') mkdirSync(path())
      if (cause === 'link') {
        writeFileSync(join(sandbox.root, 'elsewhere.jsonl'), `${event()}\n`)
        symlinkSync(join(sandbox.root, 'elsewhere.jsonl'), path())
      }
      if (cause === 'pipe') execFileSync('mkfifo', [path()])
      const report = await read()
      expect(report.journal).toMatchObject({ available: false, cause, reason, partial: false })
      const said = await text()
      expect(said).toContain(`The journal is there and cannot be read: ${reason}.`)
      expect(said).toContain('That says nothing of what the executor recorded')
      expect(said).not.toMatch(/No executor has recorded anything|nothing happened|no event/i)
    })

    it('says it of a journal that the system refuses to read', async () => {
      if (process.getuid?.() === 0 || process.platform === 'win32') return
      raw(`${event()}\n`)
      chmodSync(path(), 0o000)
      try {
        const report = await read()
        expect(report.journal).toMatchObject({ available: false, cause: 'permission', reason: 'the journal of the executor is there, but the system refuses to read it (EACCES)' })
        expect(await text()).toContain('The journal is there and cannot be read: the journal of the executor is there, but the system refuses to read it (EACCES).')
        expect(await text()).not.toContain('No executor has recorded anything')
      } finally {
        chmodSync(path(), 0o644)
      }
    })

    it('says that a clone that is no Git checkout has no journal, and does not say that no executor recorded anything', () => {
      const said = eventsLines({
        eventsVersion: 1,
        journal: {
          available: false,
          reason: 'this is not a Git checkout, so there is no journal of an executor',
          cause: 'not-a-checkout',
          partial: false,
          problems: [],
          notes: [],
          lines: 0,
          older: null
        },
        filters: { machine: null, since: null, limit: 20 },
        total: null,
        events: []
      }).join('\n')
      expect(said).toContain('There is no journal to read: this is not a Git checkout')
      expect(said).not.toContain('No executor has recorded anything')
    })
  })

  describe('a journal with lines in it never says that none was recorded unless it holds no line', () => {
    it('does not say none when every line is unreadable', async () => {
      journal('garbage', '{"v":1}')
      const said = await text()
      expect(said).toContain('PARTIAL')
      expect(said).toContain('No event could be read from the journal (2 lines read): that is not the same as none recorded.')
      expect(said).not.toContain('recorded none')
      expect(said).not.toContain('holds no event')
    })

    it('does not say none when every event is of a machine the project does not declare', async () => {
      journal(event({ machine: 'someone-elses' }))
      const said = await text()
      expect(said).toContain('No event could be read from the journal (1 line read)')
      expect(said).not.toContain('recorded none')
    })

    it('says that no event matches in what was read, with a filter and a journal that is not whole', async () => {
      journal(event({ job: 'ok' }), 'garbage')
      const said = await text({ since: '2027-01-01' })
      expect(said).toContain('No event matches in what was read: that is not the same as none recorded.')
    })

    it('still says none, and only then, of a journal with no line in it', async () => {
      raw('\n\n   \n')
      expect(await text()).toContain('an executor watched and recorded none')
      journal(event())
      expect(await text()).not.toContain('recorded none')
    })
  })

  describe('a journal longer than the limits: the most recent part is read, and the older events are said not to have been', () => {
    it('keeps the last 500000 lines and not the first ones, and says from when the part read is', async () => {
      const old = Array.from({ length: 10 }, (_, index) => event({ job: `old-${index}`, at: '2026-11-01T08:00:00Z' }))
      const recent = Array.from({ length: 500_000 }, (_, index) => event({ job: `new-${index}`, at: '2026-12-03T02:14:00Z' }))
      raw(`${[...old, ...recent].join('\n')}\n`)

      const report = await read({ limit: '3' })
      expect(report.events.map((view) => view.job)).toEqual(['new-499997', 'new-499998', 'new-499999'])
      expect(report.total).toBe(500_000)
      expect(report.journal.older).toEqual({ oldest: '2026-12-03T02:14:00.000Z', limit: 'lines' })
      expect(report.journal.partial).toBe(true)
      expect(report.journal.problems).toEqual([
        'the journal of the executor has more than 500000 lines: only its last 500000 were read, so its older events were not read (the oldest event read is dated 2026-12-03T02:14Z)'
      ])
      const said = await text({ limit: '3' })
      expect(said).toContain('PARTIAL')
      expect(said).toContain('the oldest event read is dated 2026-12-03T02:14Z')
    }, 120_000)
  })

  describe('what the journal says is shown only when it is a name the project declares', () => {
    const address = /example\.com|10\.0\.0\.5|someone|user@10|\/home\/|C:\\|www\./i

    it('withholds a site the machine does not list and a commitment that is not one, and counts each', async () => {
      journal(
        event({ type: 'incident', site: 'https://blog.example.com/health', at: '2026-12-01T00:00:00Z' }),
        event({ type: 'incident', site: 'shop', at: '2026-12-01T00:01:00Z' }),
        event({ type: 'incident', site: 'blog', at: '2026-12-01T00:02:00Z' }),
        event({ commitment: '10.0.0.5:22', at: '2026-12-01T00:03:00Z' }),
        event({ commitment: 'window', at: '2026-12-01T00:07:00Z' })
      )
      const report = await read()
      const shown = JSON.stringify(report) + (await text())

      expect(shown).not.toMatch(address)
      expect(report.events.map((view) => view.crossed)).toEqual([EXECUTOR_WITHHELD, EXECUTOR_WITHHELD, 'blog', EXECUTOR_WITHHELD, 'window'])
      expect(report.journal.partial).toBe(false)
      expect(report.journal.notes).toEqual([
        '1 event(s) carry a commitment that is none of maxCores, maxMemoryGb, maxDiskGb, window, windows, load, maxLoadPerCore: it is shown as (withheld)',
        '2 event(s) carry a site that the machine does not list in commitment.protect: it is shown as (withheld)'
      ])
      expect(await text()).toContain('protected site (withheld) crossed its threshold')
    })

    describe('a job', () => {
      // the project declares: the jobs of the workflow that sf ci generate writes (always), of a workflow of its own, of .molten/project.json and of its gate
      const declare = (): void => {
        mkdirSync(join(sandbox.root, '.molten'), { recursive: true })
        writeFileSync(join(sandbox.root, '.molten', 'project.json'), JSON.stringify({ ci: { statuses: 'github', jobs: [{ name: 'unit', title: 'Unit tests' }, { name: 'lint' }] } }))
        mkdirSync(join(sandbox.root, '.github', 'workflows'), { recursive: true })
        writeFileSync(
          join(sandbox.root, '.github', 'workflows', 'site.yml'),
          'name: Site\n\njobs:\n  build:\n    name: Build the site\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n'
        )
        const manifest = JSON.parse(readFileSync(join(sandbox.root, '.saasfoundry.json'), 'utf8'))
        writeFileSync(join(sandbox.root, '.saasfoundry.json'), JSON.stringify({ ...manifest, workflow: { localCi: { requiredStatuses: ['AI testing / Local CI'] } } }))
      }
      const real = (options: Parameters<typeof readEvents>[1] = {}) => readEvents(sandbox.root, options)

      it.each([
        ['a job of the workflow that sf ci generate writes', 'CI / Impact validation'],
        ['a job of .molten/project.json', 'unit'],
        ['the title of a job of .molten/project.json', 'Unit tests'],
        ['the commit status that a job of .molten/project.json publishes', 'local-lint'],
        ['a job of a workflow of the project, by its name', 'Build the site'],
        ['a job of a workflow of the project, by its id when it has no name', 'deploy'],
        ['a job of a workflow of the project, as a pull request shows it', 'Site / Build the site'],
        ['a status that the gate of the project requires', 'AI testing / Local CI']
      ])('is shown, in the spelling of the project, when it is %s', async (_name, job) => {
        declare()
        journal(event({ job }))
        const report = await real()
        expect(report.events.map((view) => view.job)).toEqual([job])
        expect(report.journal.notes).toEqual([])
      })

      it.each([
        'build.example.com:22',
        'localhost:8080',
        'db.internal',
        '[::1]:22',
        'fe80::1%en0',
        '10%2E0%2E0%2E1',
        '\uff42\uff55\uff49\uff4c\uff44\uff0e\uff45\uff58\uff41\uff4d\uff50\uff4c\uff45\uff0e\uff43\uff4f\uff4d',
        'https://ci.example.com/run/1',
        'ssh user@10.0.0.5',
        '/home/someone/work/unit',
        'lint/unit',
        'release 1.0.0.1',
        'a-job-nobody-declared'
      ])('is shown as a job the project does not declare, and never as written, when it is %j', async (job) => {
        declare()
        journal(event({ job }))
        const report = await real()
        const shown = JSON.stringify(report) + eventsLines(report).join('\n')
        expect(report.events[0].job).toBe(EXECUTOR_UNDECLARED_JOB)
        expect(shown).not.toContain(job)
        expect(shown).not.toMatch(address)
        expect(report.journal.notes).toEqual([`1 event(s) carry a job that this project does not declare: it is shown as "${EXECUTOR_UNDECLARED_JOB}"`])
        expect(report.journal.partial).toBe(false)
      })

      it('says it in the text without a job label that would name nothing, and counts each job left out', async () => {
        declare()
        journal(event({ job: 'ssh://10.0.0.5', at: '2026-12-01T00:00:00Z' }), event({ job: 'unit', at: '2026-12-01T00:01:00Z' }), event({ job: 'db.internal', at: '2026-12-01T00:02:00Z' }))
        const report = await real()
        const said = eventsLines(report).join('\n')
        expect(said).toContain('2026-12-01 00:00Z  mac-mini  breach of a commitment, a job this project does not declare')
        expect(said).toContain('2026-12-01 00:01Z  mac-mini  breach of a commitment, job unit')
        expect(report.journal.notes).toEqual([`2 event(s) carry a job that this project does not declare: it is shown as "${EXECUTOR_UNDECLARED_JOB}"`])
        expect(said).toContain(`2 event(s) carry a job that this project does not declare`)
        expect(said).not.toMatch(address)
      })

      it('matches a name exactly: the case, the dots and the slashes of a declared name are its own', async () => {
        declare()
        journal(event({ job: 'UNIT' }), event({ job: 'CI/Impact validation' }), event({ job: 'ci / impact validation' }))
        expect((await real()).events.map((view) => view.job)).toEqual([EXECUTOR_UNDECLARED_JOB, EXECUTOR_UNDECLARED_JOB, EXECUTOR_UNDECLARED_JOB])
      })

      it('shows no job name at all when none of the places that declare them could be read, and says why', async () => {
        journal(event({ job: 'unit' }), event({ job: 'CI / Impact validation' }))
        const none: DeclaredJobs = {
          resolve: () => undefined,
          why: 'no job name is shown: the places that declare the jobs of this project gave none, and .molten/project.json (it is not valid JSON) could not be read'
        }
        const report = await read({}, { jobs: none })
        expect(report.events.map((view) => view.job)).toEqual([EXECUTOR_UNDECLARED_JOB, EXECUTOR_UNDECLARED_JOB])
        expect(report.journal.notes).toEqual([`2 event(s) carry a job that this project does not declare: it is shown as "${EXECUTOR_UNDECLARED_JOB}" (${none.why})`])
        expect(JSON.stringify(report)).not.toContain('"unit"')
      })

      it('says that a place could not be read, when a job is left out and a place that declares jobs was unreadable', async () => {
        mkdirSync(join(sandbox.root, '.molten'), { recursive: true })
        writeFileSync(join(sandbox.root, '.molten', 'project.json'), '{ not json')
        journal(event({ job: 'unit' }))
        const report = await real()
        expect(report.events[0].job).toBe(EXECUTOR_UNDECLARED_JOB)
        expect(report.journal.notes).toHaveLength(1)
        expect(report.journal.notes[0]).toContain('.molten/project.json (it is not valid JSON) could not be read, so a job that it declares may be shown as undeclared')
        expect(report.journal.notes[0]).not.toContain('{ not json')
      })
    })

    it('takes the label of a site with the spelling the machine lists it with', async () => {
      journal(event({ type: 'incident', site: 'BLOG' }))
      expect((await read()).events[0].crossed).toBe('blog')
    })

    it('withholds the site of another machine: a site is the one of the machine that names it', async () => {
      journal(event({ machine: 'builder', type: 'incident', site: 'blog' }))
      expect((await read()).events[0].crossed).toBe('(withheld)')
    })
  })

  describe('when it happened is an instant with its zone, and an event of the future is flagged', () => {
    it.each([
      ['no zone', '2026-12-03T02:14:00'],
      ['a day only', '2026-12-03'],
      ['a space for the T', '2026-12-03 02:14:00Z'],
      ['a day that does not exist', '2026-02-30T10:00:00Z'],
      ['an hour that does not exist', '2026-12-03T24:00:00Z'],
      ['a word', 'yesterday'],
      ['a number as text', '1764728040']
    ])('reads a line with %s as a line that is not an event', async (_name, at) => {
      journal(event({ at }), event({ job: 'ok' }))
      const report = await read()
      expect(report.events.map((view) => view.job)).toEqual(['ok'])
      expect(report.journal.problems).toEqual(['1 line(s) of the journal of the executor are not events of version 1 and were not counted'])
    })

    it('reads an instant with an offset, and with fractions of a second', async () => {
      journal(event({ at: '2026-12-03T04:14:00+02:00', job: 'offset' }), event({ at: '2026-12-03T02:14:00.123456Z', job: 'fraction', machine: 'builder' }))
      const report = await read()
      expect(report.events.map((view) => [view.job, view.at])).toEqual([
        ['offset', '2026-12-03T02:14:00.000Z'],
        ['fraction', '2026-12-03T02:14:00.123Z']
      ])
    })

    it('flags an event dated in the future, in the text and in the JSON, and tells it in a note', async () => {
      const now = () => new Date('2026-12-10T00:00:00Z')
      journal(
        event({ at: '2026-12-09T23:00:00Z', job: 'past' }),
        event({ at: '2026-12-10T00:03:00Z', job: 'skew' }),
        event({ at: '2026-12-10T00:10:00Z', job: 'ahead' }),
        event({ at: '2999-01-01T00:00:00Z', job: 'forged' })
      )
      const report = await read({}, { now })
      expect(report.events.map((view) => [view.job, view.future])).toEqual([
        ['past', false],
        ['skew', false],
        ['ahead', true],
        ['forged', true]
      ])
      expect(report.journal.notes).toEqual([expect.stringContaining('2 event(s) are dated in the future')])
      expect(eventsLines(report).join('\n')).toContain('WARNING: this event is dated in the future')
    })
  })

  describe('a line that is repeated exactly is one event', () => {
    it('counts it once, and says how many repeated lines there were', async () => {
      journal(event({ job: 'one' }), event({ job: 'one' }), event({ job: 'two' }), event({ job: 'one' }))
      const report = await read()
      expect(report.events.map((view) => view.job)).toEqual(['one', 'two'])
      expect(report.total).toBe(2)
      expect(report.journal.notes).toEqual(['2 line(s) repeat an earlier line of the journal exactly and were counted once'])
      expect(report.journal.partial).toBe(false)
    })

    it('does not count a line as a repeat when one field differs', async () => {
      journal(event({ job: 'one' }), event({ job: 'one', action: 'waited' }))
      expect((await read()).total).toBe(2)
    })
  })

  describe('it reads, and writes nothing', () => {
    it('leaves the manifest and the journal as they were', async () => {
      journal(event({ action: 'rescheduled', to: 'github' }))
      const manifestBefore = readFileSync(join(sandbox.root, '.saasfoundry.json'), 'utf8')
      const journalBefore = readFileSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), 'utf8')
      await read()
      await eventsCommand(sandbox.root, { json: true }, { out: () => undefined })
      expect(readFileSync(join(sandbox.root, '.saasfoundry.json'), 'utf8')).toBe(manifestBefore)
      expect(readFileSync(join(sandbox.gitDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE), 'utf8')).toBe(journalBefore)
    })

    it('prints nothing of what the journal says as it says it: a canary in every field of every line appears nowhere, in the text or in the JSON (M2)', async () => {
      raw(canaryJournal())
      for (const options of [{}, { json: true }, { machine: 'MAC-MINI' }, { machine: 'mac-mini', json: true }]) {
        printed = []
        // the declarations of the project are read for real: the workflow it generates, its Molten pipeline, its gate
        await eventsCommand(sandbox.root, { limit: '500', ...options }, { out: (line) => printed.push(line) })
        expect(printed).toHaveLength(1)
        expect(printed[0]).not.toContain(CANARY)
      }
      // the three valid events are there, each with what the project declares and nothing else
      const report = await readEvents(sandbox.root, { limit: '500' })
      expect(report.total).toBe(3)
      expect(report.events.map((view) => [view.type, view.crossed, view.job, view.action, view.to, view.kind])).toEqual([
        ['breach', EXECUTOR_WITHHELD, EXECUTOR_UNDECLARED_JOB, null, null, null],
        ['incident', EXECUTOR_WITHHELD, EXECUTOR_UNDECLARED_JOB, null, null, null],
        ['suspension', EXECUTOR_WITHHELD, EXECUTOR_UNDECLARED_JOB, 'rescheduled', null, null]
      ])
      expect(JSON.stringify(report.journal)).not.toContain(CANARY)
    })

    it('shows a place that a job went to only when it is github or a machine of the project, as the project spells it', async () => {
      journal(
        event({ action: 'rescheduled', to: 'GITHUB', at: '2026-12-01T00:00:00Z' }),
        event({ action: 'rescheduled', to: 'BUILDER', at: '2026-12-01T00:01:00Z' }),
        event({ action: 'rescheduled', to: 'local', at: '2026-12-01T00:02:00Z' }),
        event({ action: 'rescheduled', to: 'some-other-box', at: '2026-12-01T00:03:00Z' }),
        event({ action: 'rescheduled', to: 'ci.example.com', at: '2026-12-01T00:04:00Z' })
      )
      const report = await read()
      expect(report.events.map((view) => view.to)).toEqual(['github', 'builder', null, null, null])
      expect(report.journal.notes).toEqual(['3 event(s) carry a target that is neither github nor a machine of the project: it is shown as not stated'])
      expect(JSON.stringify(report) + eventsLines(report).join('\n')).not.toMatch(/local|some-other-box|example\.com/)
    })

    it('says nothing of an address, an account or a path of a machine, whatever the journal holds', async () => {
      journal(event({ job: 'unit', action: 'rescheduled', to: 'ci.example.com', commitment: 'maxCores' }), event({ machine: '10.0.0.1' }))
      const said = JSON.stringify(await read()) + (await text())
      expect(said).not.toContain('ci.example.com')
      expect(said).not.toContain('10.0.0.1')
    })
  })
})
