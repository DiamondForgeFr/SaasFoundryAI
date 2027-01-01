import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  EXECUTOR_COMMITMENTS,
  EXECUTOR_EVENT_ACTIONS,
  EXECUTOR_EVENT_TYPES,
  EXECUTOR_EVENT_VERSION,
  EXECUTOR_JOURNAL_FILE,
  EXECUTOR_MAX_BYTES,
  EXECUTOR_MAX_LINE_LENGTH,
  EXECUTOR_UNDECLARED_JOB,
  EXECUTOR_WITHHELD,
  LineFingerprints,
  parseExecutorEvent,
  parseInstant,
  protectedSites,
  scanExecutorJournal,
  type DeclaredJobs,
  type EventContext,
  type ExecutorEvent,
  type JournalScanOptions
} from '../../../ci/executor-journal'
import { EXECUTOR_MAX_LINES } from '../../../ci/usage-read'
import { execFileSync } from '../../helpers/bounded-child'

// #1423 (FR-CIP-008, AC-2) — the journal of an executor is read by one parser, for `sf ci report` and for `sf ci events`. Every line of it is hostile data: whoever
// can write to the Git directory of the clone can write one, and so can a program that is confused. These specs are what the parser has to refuse, keep, cut and
// say, line by line and for a file as a whole.

const event = (extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, at: '2026-12-03T02:14:00Z', machine: 'mac-mini', type: 'breach', ...extra })
const LABELS = ['mac-mini', 'builder']

/** What a project declares, as the parser reads it: these jobs, spelled so, and `github` and these machines as places a job can go to. */
const declares = (jobs: readonly string[], machines: readonly string[] = []): EventContext => ({
  job: (name) => jobs.find((declared) => declared === name),
  resource: (name) => (name.toLowerCase() === 'github' ? 'github' : machines.find((machine) => machine.toLowerCase() === name.toLowerCase()))
})
/** A project that declares every name a spec writes: most of what is held here is about the lines, and not about which jobs a project declares. */
const everyJob: DeclaredJobs = { resolve: (name) => name }

describe('the contract of the journal', () => {
  it('stays at version 1, with the closed sets that the docs name', () => {
    expect(EXECUTOR_EVENT_VERSION).toBe(1)
    expect(EXECUTOR_JOURNAL_FILE).toBe('ci-executor-events.jsonl')
    expect([...EXECUTOR_EVENT_TYPES]).toEqual(['breach', 'suspension', 'incident'])
    expect([...EXECUTOR_EVENT_ACTIONS]).toEqual(['waited', 'suspended', 'resumed', 'rescheduled', 'cancelled', 'notified'])
    expect([...EXECUTOR_COMMITMENTS]).toEqual(['maxCores', 'maxMemoryGb', 'maxDiskGb', 'window', 'windows', 'load', 'maxLoadPerCore'])
    expect(EXECUTOR_WITHHELD).toBe('(withheld)')
    expect(EXECUTOR_UNDECLARED_JOB).toBe('a job this project does not declare')
  })
})

describe('parseExecutorEvent', () => {
  it('reads the event that version 1 shipped with, and adds nothing to it', () => {
    expect(parseExecutorEvent(event())).toEqual({ event: { at: Date.parse('2026-12-03T02:14:00Z'), machine: 'mac-mini', type: 'breach' }, dropped: [] })
  })

  it('reads the fields that #1423 adds, each optional: the job, what was done, where a job went, and the kind of work', () => {
    const line = event({ commitment: 'maxCores', job: 'unit', action: 'rescheduled', to: 'builder', kind: 'nightly' })
    expect(parseExecutorEvent(line, declares(['unit'], ['builder']))?.event).toEqual({
      at: Date.parse('2026-12-03T02:14:00Z'),
      machine: 'mac-mini',
      type: 'breach',
      commitment: 'maxCores',
      job: 'unit',
      action: 'rescheduled',
      to: 'builder',
      kind: 'nightly'
    })
    expect(parseExecutorEvent(event({ type: 'incident', site: 'blog' }))?.event).toMatchObject({ type: 'incident', site: 'blog' })
  })

  it.each(EXECUTOR_EVENT_ACTIONS)('reads the action %s', (action) => {
    expect(parseExecutorEvent(event({ action }))?.event.action).toBe(action)
  })

  it('reads a line of an executor that does not know the new fields exactly as before, and ignores the fields it does not know', () => {
    const before = parseExecutorEvent(event({ commitment: 'window' }))
    const after = parseExecutorEvent(event({ commitment: 'window', somethingLater: { deep: [1, 2, 3] }, version: 'x' }))
    expect(after).toEqual(before)
  })

  describe('refuses a line that is no event of version 1', () => {
    it.each([
      ['text that is not JSON', 'not json'],
      ['a half of a line', '{"v":1,"at":"2026-12-03T02:14:00Z","mach'],
      ['JSON that is not an object', '[1,2,3]'],
      ['null', 'null'],
      ['a number', '7'],
      ['a string', '"breach"'],
      ['an empty object', '{}'],
      ['another version', event({ v: 2 })],
      ['the version as a string', event({ v: '1' })],
      ['no version', JSON.stringify({ at: '2026-12-03T02:14:00Z', machine: 'mac-mini', type: 'breach' })],
      ['no instant', JSON.stringify({ v: 1, machine: 'mac-mini', type: 'breach' })],
      ['an instant that is a number', event({ at: 1764728040000 })],
      ['an instant that is not one', event({ at: 'yesterday' })],
      ['no machine', JSON.stringify({ v: 1, at: '2026-12-03T02:14:00Z', type: 'breach' })],
      ['a machine that is not a string', event({ machine: 7 })],
      ['a type that is not one', event({ type: 'error' })],
      ['a type with another case', event({ type: 'Breach' })],
      ['no type', JSON.stringify({ v: 1, at: '2026-12-03T02:14:00Z', machine: 'mac-mini' })]
    ])('%s', (_name, line) => {
      expect(parseExecutorEvent(line)).toBeUndefined()
    })

    it('a line longer than an event can be, without reading it', () => {
      expect(parseExecutorEvent(event({ job: 'a'.repeat(EXECUTOR_MAX_LINE_LENGTH) }))).toBeUndefined()
    })
  })

  describe('keeps the event and leaves out what it cannot read, and says so', () => {
    it.each([
      ['an action that is not in the closed set', { action: 'formatted-the-disk' }, ['action']],
      ['an action with another case', { action: 'Suspended' }, ['action']],
      ['an action that is not a string', { action: ['suspended'] }, ['action']],
      ['a target that is an address', { action: 'rescheduled', to: '10.0.0.1' }, ['to']],
      ['a target that is a host name', { action: 'rescheduled', to: 'ci.example.com' }, ['to']],
      ['a target that is an account on a host', { action: 'rescheduled', to: 'user@host' }, ['to']],
      ['a target that is a path', { action: 'rescheduled', to: '/home/someone/box' }, ['to']],
      ['a target with a space', { action: 'rescheduled', to: 'my box' }, ['to']],
      ['a target of 33 characters', { action: 'rescheduled', to: 'a'.repeat(33) }, ['to']],
      ['a target that is not a string', { action: 'rescheduled', to: 7 }, ['to']],
      ['a kind that is not one', { kind: 'deploy' }, ['kind']],
      ['all of them at once', { action: 'x', to: '1.2.3.4', kind: 'y' }, ['action', 'to', 'kind']]
    ])('%s', (_name, fields, dropped) => {
      const parsed = parseExecutorEvent(event(fields))
      expect(parsed).toBeDefined()
      expect(parsed?.dropped).toEqual(dropped)
      for (const field of dropped) expect(parsed?.event).not.toHaveProperty(field)
      // the rest of the event is read as it was written
      expect(parsed?.event).toMatchObject({ machine: 'mac-mini', type: 'breach' })
    })

    it.each(['github', 'GitHub'])('but takes %s as a place to go to, with no declaration to read: github is the one place that needs none', (to) => {
      expect(parseExecutorEvent(event({ action: 'rescheduled', to }))?.event.to).toBe('github')
    })

    it.each([
      ['mac-mini', 'mac-mini'],
      ['MAC-MINI', 'mac-mini'],
      ['Box_2', 'Box_2'],
      ['a', 'a'],
      [' builder ', 'builder']
    ])('takes %j as the machine of the project that it is, spelled as the project spells it', (to, spelled) => {
      expect(parseExecutorEvent(event({ action: 'rescheduled', to }), declares([], ['mac-mini', 'builder', 'Box_2', 'a']))?.event.to).toBe(spelled)
    })

    it.each(['mac-mini', 'builder', 'local', 'other-box', 'ci.example.com', '10.0.0.1'])('does not read %s as a place when the project does not declare it', (to) => {
      for (const context of [{}, declares([], ['one-box'])]) {
        const parsed = parseExecutorEvent(event({ action: 'rescheduled', to }), context)
        expect(parsed?.dropped).toEqual(['to'])
        expect(parsed?.event).not.toHaveProperty('to')
      }
    })
  })

  describe('when it happened is an instant with its zone, and nothing else', () => {
    it.each([
      ['2026-12-03T02:14:00Z', Date.UTC(2026, 11, 3, 2, 14)],
      ['2026-12-03T02:14Z', Date.UTC(2026, 11, 3, 2, 14)],
      ['2026-12-03T04:14:00+02:00', Date.UTC(2026, 11, 3, 2, 14)],
      ['2026-12-02T21:14:00-05:00', Date.UTC(2026, 11, 3, 2, 14)],
      ['2026-12-03T02:14:00.5Z', Date.UTC(2026, 11, 3, 2, 14, 0, 500)],
      ['2028-02-29T00:00:00Z', Date.UTC(2028, 1, 29)],
      ['2026-12-31T23:59:59Z', Date.UTC(2026, 11, 31, 23, 59, 59)]
    ])('reads %s', (value, expected) => {
      expect(parseInstant(value)).toBe(expected)
      expect(parseExecutorEvent(event({ at: value }))?.event.at).toBe(expected)
    })

    it.each([
      ['no zone', '2026-12-03T02:14:00'],
      ['a day only', '2026-12-03'],
      ['a space for the T', '2026-12-03 02:14:00Z'],
      ['a lower case t or z', '2026-12-03t02:14:00z'],
      ['a day that does not exist', '2026-02-30T10:00:00Z'],
      ['a 29 February of a year that has none', '2026-02-29T10:00:00Z'],
      ['the 31st of April', '2026-04-31T10:00:00Z'],
      ['a month that does not exist', '2026-13-01T10:00:00Z'],
      ['day zero', '2026-12-00T10:00:00Z'],
      ['an hour 24', '2026-12-03T24:00:00Z'],
      ['a minute 60', '2026-12-03T10:60:00Z'],
      ['a second 60', '2026-12-03T10:00:60Z'],
      ['an offset hour past 23', '2026-12-03T10:00:00+24:00'],
      ['an offset minute past 59', '2026-12-03T10:00:00+01:60'],
      ['an offset without a colon', '2026-12-03T10:00:00+0200'],
      ['something after the zone', '2026-12-03T10:00:00Z and more'],
      ['a number', '1764728040000'],
      ['a long form that Date.parse would read', 'Thu, 03 Dec 2026 02:14:00 GMT'],
      ['an empty text', '']
    ])('refuses %s', (_name, value) => {
      expect(parseInstant(value)).toBeUndefined()
      expect(parseExecutorEvent(event({ at: value }))).toBeUndefined()
    })

    it('reads a bare day only when it is asked to (a bound of --since), and a day that exists', () => {
      expect(parseInstant('2026-12-03')).toBeUndefined()
      expect(parseInstant('2026-12-03', { day: true })).toBe(Date.UTC(2026, 11, 3))
      expect(parseInstant('2026-02-30', { day: true })).toBeUndefined()
      expect(parseInstant('2028-02-29', { day: true })).toBe(Date.UTC(2028, 1, 29))
      expect(parseInstant('2100-02-29', { day: true })).toBeUndefined()
    })
  })

  describe('nothing a line says is shown as it says it: a name of a closed set, or a name that the project declares', () => {
    describe('commitment: a name of a closed set', () => {
      it.each([...EXECUTOR_COMMITMENTS])('keeps %s', (commitment) => {
        const parsed = parseExecutorEvent(event({ commitment }))
        expect(parsed?.event.commitment).toBe(commitment)
        expect(parsed?.dropped).toEqual([])
      })

      it('trims a blank around the name, as it always did', () => {
        expect(parseExecutorEvent(event({ commitment: ' maxCores ' }))?.event.commitment).toBe('maxCores')
      })

      it.each(['10.0.0.5:22', 'https://ci.example.com', 'user@host', '/etc/passwd', 'maxcores', 'MaxCores', 'cpu', 'a'.repeat(40)])('withholds %p, and says so', (commitment) => {
        const parsed = parseExecutorEvent(event({ commitment }))
        expect(parsed?.event.commitment).toBe(EXECUTOR_WITHHELD)
        expect(parsed?.dropped).toEqual(['commitment'])
        expect(JSON.stringify(parsed)).not.toContain(commitment)
      })
    })

    describe('site: a label that the machine lists in commitment.protect', () => {
      const context = { sites: (machine: string) => (machine.toLowerCase() === 'mac-mini' ? ['blog', 'Shop'] : machine === 'builder' ? [] : undefined) }

      it('keeps a listed site, with the spelling the machine lists it with', () => {
        expect(parseExecutorEvent(event({ type: 'incident', site: 'blog' }), context)?.event.site).toBe('blog')
        expect(parseExecutorEvent(event({ type: 'incident', site: 'SHOP' }), context)?.event.site).toBe('Shop')
        expect(parseExecutorEvent(event({ type: 'incident', site: 'blog' }), context)?.dropped).toEqual([])
      })

      it.each(['shop-2', 'https://blog.example.com/health', 'blog.example.com', '10.0.0.5', 'user@host', '/var/www/blog', 'my blog'])('withholds %p', (site) => {
        const parsed = parseExecutorEvent(event({ type: 'incident', site }), context)
        expect(parsed?.event.site).toBe(EXECUTOR_WITHHELD)
        expect(parsed?.dropped).toEqual(['site'])
        expect(JSON.stringify(parsed)).not.toContain(site)
      })

      it('withholds a site of a machine that lists none, and takes the site of a machine it knows nothing of as a label only', () => {
        expect(parseExecutorEvent(event({ machine: 'builder', type: 'incident', site: 'blog' }), context)?.event.site).toBe(EXECUTOR_WITHHELD)
        expect(parseExecutorEvent(event({ machine: 'someone-elses', type: 'incident', site: 'blog' }), context)?.event.site).toBe('blog')
      })

      it('takes a label, and only a label, when it is not told what a machine lists', () => {
        expect(parseExecutorEvent(event({ type: 'incident', site: 'blog' }))?.event.site).toBe('blog')
        expect(parseExecutorEvent(event({ type: 'incident', site: 'blog.example.com' }))?.event.site).toBe(EXECUTOR_WITHHELD)
      })

      it('lists the sites of each declared machine, by its label', () => {
        const machines = [{ label: 'mac-mini', commitment: { protect: [{ label: 'blog' }, { label: 'shop' }] } }, { label: 'builder' }, { label: 'winbox', commitment: { maxCores: 2 } }]
        expect([...protectedSites(machines)]).toEqual([
          ['mac-mini', ['blog', 'shop']],
          ['builder', []],
          ['winbox', []]
        ])
      })
    })

    describe('job: a name that the project declares, in the spelling of the project, and no other', () => {
      // the shape of a name decides nothing: a host, a path and a plain word are all refused, and `lint/unit` and `release 1.0.0.1` are names like any other
      const project = declares(['unit', 'lint/unit', 'release 1.0.0.1', 'CI / Impact validation', 'build (ubuntu-latest, 20.x)', 'Run the suite'])

      it.each(['unit', 'lint/unit', 'release 1.0.0.1', 'CI / Impact validation', 'build (ubuntu-latest, 20.x)', 'Run the suite'])('keeps %p, which the project declares', (job) => {
        const parsed = parseExecutorEvent(event({ job }), project)
        expect(parsed?.event.job).toBe(job)
        expect(parsed?.dropped).toEqual([])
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
        'ssh://git@ci.example.com:22/x',
        'ssh user@10.0.0.5',
        'deploy@ci.example.com',
        '10.0.0.5',
        '/home/someone/work/unit',
        '~/work/unit',
        'C:\\Users\\someone\\work',
        'lint',
        'Unit',
        'unit ok',
        'ci / impact validation',
        'any other word'
      ])('shows %j as a job that the project does not declare, and never as written', (job) => {
        const parsed = parseExecutorEvent(event({ job }), project)
        expect(parsed?.event.job).toBe(EXECUTOR_UNDECLARED_JOB)
        expect(parsed?.dropped).toEqual(['job'])
        expect(JSON.stringify(parsed)).not.toContain(job)
      })

      it('trims a blank around the name, as every text field is', () => {
        expect(parseExecutorEvent(event({ job: '  unit  ' }), project)?.event.job).toBe('unit')
      })

      it('shows the spelling of the project, which is the one the resolver gives and never the one of the line', () => {
        const spelled: EventContext = { job: (name) => (name === 'unit' ? 'Unit tests' : undefined) }
        expect(parseExecutorEvent(event({ job: 'unit' }), spelled)?.event.job).toBe('Unit tests')
      })

      it('reads no job at all when it is not told which the project declares, and counts nothing as undeclared', () => {
        const parsed = parseExecutorEvent(event({ job: 'unit' }))
        expect(parsed?.event).not.toHaveProperty('job')
        expect(parsed?.dropped).toEqual([])
      })
    })
  })

  describe('prints nothing that a terminal would act on, and cuts what is long', () => {
    it('withholds a commitment and a site that carry a control character, an escape sequence or a bidirectional override, and shows a job that carries one as undeclared', () => {
      const parsed = parseExecutorEvent(event({ commitment: 'max\u001b[2JCores', site: 'blog\u202egpj', job: 'unit\u0007\r\nforged line' }), declares(['unit']))
      const found = parsed?.event as ExecutorEvent
      expect(found.job).toBe(EXECUTOR_UNDECLARED_JOB)
      expect(found.commitment).toBe(EXECUTOR_WITHHELD)
      expect(found.site).toBe(EXECUTOR_WITHHELD)
      expect(parsed?.dropped).toEqual(['commitment', 'site', 'job'])
      for (const text of [found.commitment, found.site, found.job]) expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/)
    })

    it('withholds a commitment or a site that is no name of the closed sets, and shows a job that is not declared as such, however long', () => {
      const parsed = parseExecutorEvent(event({ commitment: 'c'.repeat(500), site: 's'.repeat(500), job: 'j'.repeat(500) }), declares(['unit']))?.event as ExecutorEvent
      expect(parsed.job).toBe(EXECUTOR_UNDECLARED_JOB)
      expect(parsed.commitment).toBe(EXECUTOR_WITHHELD)
      expect(parsed.site).toBe(EXECUTOR_WITHHELD)
    })

    it('leaves out a text that is empty or only blanks, and one that is not text', () => {
      const parsed = parseExecutorEvent(event({ commitment: '   ', site: '', job: 7 }))?.event as ExecutorEvent
      expect(parsed).not.toHaveProperty('commitment')
      expect(parsed).not.toHaveProperty('site')
      expect(parsed).not.toHaveProperty('job')
    })

    it('reads a key that tries to change the prototype as any other key it does not know: no event of the journal changes what an object is', () => {
      const parsed = parseExecutorEvent('{"v":1,"at":"2026-12-03T02:14:00Z","machine":"mac-mini","type":"breach","__proto__":{"polluted":true},"constructor":{"x":1}}')
      expect(parsed?.event).toEqual({ at: Date.parse('2026-12-03T02:14:00Z'), machine: 'mac-mini', type: 'breach' })
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    })
  })
})

describe('scanExecutorJournal', () => {
  let dir: string
  let journal: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-ci-journal-scan-'))
    journal = join(dir, EXECUTOR_JOURNAL_FILE)
  })
  afterEach(async () => {
    await chmod(journal, 0o644).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  })

  const write = (...lines: string[]) => writeFile(journal, `${lines.join('\n')}\n`)
  async function scan(options: JournalScanOptions = {}) {
    const seen: Array<{ label: string; event: ExecutorEvent }> = []
    const result = await scanExecutorJournal(journal, LABELS, (found, label) => seen.push({ label, event: found }), { jobs: everyJob, ...options })
    return { result, seen }
  }
  const available = (result: Awaited<ReturnType<typeof scan>>['result']) => {
    if (!result.available) throw new Error(`the journal is unavailable: ${result.reason}`)
    return result
  }

  describe('a journal that cannot be read is unavailable, and never zero', () => {
    it('when it is not there', async () => {
      const { result, seen } = await scan()
      expect(result).toEqual({ available: false, cause: 'not-there', reason: 'no executor has recorded anything in this clone (the journal is not there)' })
      expect(seen).toEqual([])
    })

    it('outside a Git checkout', async () => {
      expect(await scanExecutorJournal(undefined, LABELS, () => undefined)).toEqual({
        available: false,
        cause: 'not-a-checkout',
        reason: 'this is not a Git checkout, so there is no journal of an executor'
      })
    })

    it('when it is a folder', async () => {
      await mkdir(journal)
      expect((await scan()).result).toEqual({ available: false, cause: 'folder', reason: 'the journal of the executor is a folder, not a file' })
    })

    it('when it is a link: a link is never followed, and it says it is a link', async () => {
      await writeFile(join(dir, 'elsewhere.jsonl'), `${event()}\n`)
      await symlink(join(dir, 'elsewhere.jsonl'), journal)
      const { result, seen } = await scan()
      expect(result).toEqual({ available: false, cause: 'link', reason: 'the journal of the executor is a symbolic link, and a link is never followed' })
      expect(seen).toEqual([])
    })

    it('when it is a link to nowhere: it is a link, and not a journal that is not there', async () => {
      await symlink(join(dir, 'nowhere.jsonl'), journal)
      expect((await scan()).result).toMatchObject({ available: false, cause: 'link' })
    })

    it('when it is a pipe: it never waits for a writer', async () => {
      if (process.platform === 'win32') return
      execFileSync('mkfifo', [journal])
      expect((await scan()).result).toEqual({ available: false, cause: 'pipe', reason: 'the journal of the executor is a pipe (FIFO), not a file' })
    })

    it('when the system refuses it, with the code and nothing else', async () => {
      if (process.getuid?.() === 0) return
      await write(event())
      await chmod(journal, 0o000)
      expect((await scan()).result).toEqual({ available: false, cause: 'permission', reason: 'the journal of the executor is there, but the system refuses to read it (EACCES)' })
    })
  })

  describe('a journal that is there', () => {
    it('is an executor that watched and saw nothing when it is empty: available, no event, nothing missing', async () => {
      await writeFile(journal, '')
      const { result, seen } = await scan()
      expect(available(result)).toEqual({ available: true, problems: [], partial: false, notes: [], lines: 0, older: null })
      expect(seen).toEqual([])
    })

    it('hands over each event with the label the project gives its machine, in the order of the file, and never the spelling of the journal', async () => {
      await write(event({ machine: 'MAC-MINI', job: 'first' }), event({ machine: 'builder', job: 'second', type: 'suspension' }), event({ machine: 'Mac-Mini', job: 'third' }))
      const { result, seen } = await scan()
      expect(available(result).problems).toEqual([])
      expect(seen.map(({ label, event: found }) => [label, found.job])).toEqual([
        ['mac-mini', 'first'],
        ['builder', 'second'],
        ['mac-mini', 'third']
      ])
    })

    it('skips blank lines, and reads a journal written with CRLF line ends', async () => {
      await writeFile(journal, `${event({ job: 'a' })}\r\n\r\n   \r\n${event({ job: 'b' })}\r\n`)
      const { result, seen } = await scan()
      expect(available(result)).toMatchObject({ problems: [], partial: false, lines: 2 })
      expect(seen.map(({ event: found }) => found.job)).toEqual(['a', 'b'])
    })

    it('reads a journal that holds characters of several bytes, whichever block of the file they fall on', async () => {
      const job = 'é'.repeat(30)
      // each line differs from the others by its instant, since a line repeated exactly is read once
      const lines = Array.from({ length: 3000 }, (_, index) => event({ job, at: new Date(Date.UTC(2026, 11, 3, 0, 0, index)).toISOString() }))
      await write(...lines)
      const { result, seen } = await scan()
      expect(available(result)).toMatchObject({ problems: [], partial: false, lines: 3000 })
      expect(seen).toHaveLength(3000)
      expect(seen.every(({ event: found }) => found.job === job)).toBe(true)
    })
  })

  describe('hostile lines are counted, said, and never read', () => {
    it('counts a line that is not an event of version 1 and says the totals are a lower bound', async () => {
      await write(event(), 'garbage', event({ v: 2 }), '{"v":1}', event({ job: 'ok' }))
      const { result, seen } = await scan()
      expect(available(result)).toEqual({
        available: true,
        problems: ['3 line(s) of the journal of the executor are not events of version 1 and were not counted'],
        partial: true,
        notes: [],
        lines: 5,
        older: null
      })
      expect(seen).toHaveLength(2)
    })

    it('counts an event of a machine the project does not declare, and says so, whatever it is called', async () => {
      await write(event(), event({ machine: 'someone-elses-box' }), event({ machine: '10.0.0.1' }), event({ machine: 'ci.example.com' }))
      const { result, seen } = await scan()
      expect(available(result).problems).toEqual(['3 event(s) of the journal name a machine that ci.resources.machines does not declare and were not counted'])
      expect(seen).toHaveLength(1)
      // what the journal calls a machine it does not know is never repeated
      expect(JSON.stringify(result)).not.toContain('10.0.0.1')
      expect(JSON.stringify(result)).not.toContain('someone-elses-box')
    })

    it('refuses a line longer than an event can be, without keeping it, and goes on to the lines after it', async () => {
      await write(event({ job: 'before' }), `{"v":1,"pad":"${'x'.repeat(2_000_000)}"}`, event({ job: 'after' }))
      const { result, seen } = await scan()
      expect(available(result).problems).toEqual(['1 line(s) of the journal of the executor are not events of version 1 and were not counted'])
      expect(seen.map(({ event: found }) => found.job)).toEqual(['before', 'after'])
    })

    it('refuses a journal that is one line with no end, however long it is, as an unreadable line and not as one that is being written', async () => {
      await writeFile(journal, 'a'.repeat(3_000_000))
      const { result, seen } = await scan()
      expect(available(result).problems).toEqual(['1 line(s) of the journal of the executor are not events of version 1 and were not counted'])
      expect(seen).toEqual([])
    })

    it('reads binary garbage as lines that are not events, and does not throw', async () => {
      await writeFile(journal, Buffer.from([0, 255, 254, 10, 0xc3, 0x28, 10, 123, 34, 118, 34, 58, 49, 125, 10, ...Buffer.from(event())]))
      const { result, seen } = await scan()
      expect(available(result).partial).toBe(true)
      expect(seen.length).toBeLessThanOrEqual(1)
    })

    it('does not let a line forged inside a field become a line of the journal: the journal is JSON lines, and a line feed in a string is escaped', async () => {
      await write(event({ job: 'unit\n{"v":1,"at":"2026-12-03T02:14:00Z","machine":"builder","type":"incident","site":"forged"}' }))
      const { result, seen } = await scan()
      expect(available(result).problems).toEqual([])
      expect(seen).toHaveLength(1)
      expect(seen[0].label).toBe('mac-mini')
    })
  })

  describe('the last line of the journal', () => {
    it('is not counted while it is being written, and the totals say they are a lower bound', async () => {
      await writeFile(journal, `${event({ job: 'whole' })}\n${event({ job: 'half' }).slice(0, 40)}`)
      const { result, seen } = await scan()
      expect(available(result)).toMatchObject({
        problems: ['the last line of the journal of the executor is not complete (an executor may be writing it) and was not counted'],
        partial: true
      })
      expect(seen.map(({ event: found }) => found.job)).toEqual(['whole'])
    })

    it('is not counted as a line that was refused: it is not there yet', async () => {
      await writeFile(journal, event().slice(0, 25))
      const { result } = await scan()
      expect(available(result).problems).toEqual(['the last line of the journal of the executor is not complete (an executor may be writing it) and was not counted'])
      expect(JSON.stringify(result)).not.toContain('not events of version')
    })

    it('is counted when it is whole, with no line feed after it: nothing is waiting for the end of a line that already says everything', async () => {
      await writeFile(journal, `${event({ job: 'a' })}\n${event({ job: 'b' })}`)
      const { result, seen } = await scan()
      expect(available(result)).toMatchObject({ problems: [], partial: false })
      expect(seen.map(({ event: found }) => found.job)).toEqual(['a', 'b'])
    })

    it('is counted as refused when it ends with a line feed and is not an event: it was written, and it is not one', async () => {
      await writeFile(journal, `${event()}\n{"v":1,"at":"2026-12-03T02:14:00Z","mach\n`)
      const { result } = await scan()
      expect(available(result).problems).toEqual(['1 line(s) of the journal of the executor are not events of version 1 and were not counted'])
    })
  })

  describe('a journal that is too big: its most recent part is read, and the older events are said not to have been', () => {
    const jobs = (seen: Array<{ event: ExecutorEvent }>) => seen.map(({ event: found }) => found.job)
    const dated = (index: number) => event({ job: `job-${String(index).padStart(2, '0')}`, at: `2026-12-${String(1 + Math.floor(index / 10)).padStart(2, '0')}T0${index % 10}:00:00Z` })

    it('reads the last lines when there are more than the limit of lines, and not the first ones', async () => {
      await write(...Array.from({ length: 12 }, (_, index) => event({ job: `job-${index}`, at: `2026-12-${String(index + 1).padStart(2, '0')}T00:00:00Z` })))
      const { result, seen } = await scan({ maxLines: 5 })
      expect(available(result)).toMatchObject({
        problems: ['the journal of the executor has more than 5 lines: only its last 5 were read, so its older events were not read (the oldest event read is dated 2026-12-08T00:00Z)'],
        partial: true,
        lines: 5,
        older: { oldest: Date.UTC(2026, 11, 8), limit: 'lines' }
      })
      expect(jobs(seen)).toEqual(['job-7', 'job-8', 'job-9', 'job-10', 'job-11'])
    })

    it('reads the whole journal when it holds exactly the limit of lines, with or without a line feed at its end', async () => {
      await write(...Array.from({ length: 5 }, (_, index) => event({ job: `job-${index}` })))
      const withFeed = await scan({ maxLines: 5 })
      expect(available(withFeed.result)).toMatchObject({ problems: [], partial: false, lines: 5, older: null })
      expect(jobs(withFeed.seen)).toHaveLength(5)

      await writeFile(journal, Array.from({ length: 5 }, (_, index) => event({ job: `job-${index}` })).join('\n'))
      const withoutFeed = await scan({ maxLines: 5 })
      expect(available(withoutFeed.result)).toMatchObject({ problems: [], partial: false, lines: 5, older: null })
      expect(jobs(withoutFeed.seen)).toHaveLength(5)
    })

    it('reads the last lines of a journal whose last line has no end yet, and says that line is not complete', async () => {
      await writeFile(journal, `${Array.from({ length: 8 }, (_, index) => event({ job: `job-${index}` })).join('\n')}\n${event({ job: 'half' }).slice(0, 30)}`)
      const { result, seen } = await scan({ maxLines: 4 })
      const reading = available(result)
      expect(reading.older).toMatchObject({ limit: 'lines' })
      expect(reading.problems).toEqual([
        expect.stringContaining('only its last 4 were read'),
        'the last line of the journal of the executor is not complete (an executor may be writing it) and was not counted'
      ])
      expect(jobs(seen)).toEqual(['job-5', 'job-6', 'job-7'])
    })

    it('says that no event of the part read has a date when none can be read', async () => {
      await writeFile(journal, 'x\n'.repeat(20))
      const { result } = await scan({ maxLines: 5 })
      expect(available(result).problems).toContain(
        'the journal of the executor has more than 5 lines: only its last 5 were read, so its older events were not read (no event of the part read has a date)'
      )
      expect(available(result).older).toEqual({ oldest: null, limit: 'lines' })
    })

    it('keeps the limit that `sf ci report` always had', () => {
      expect(EXECUTOR_MAX_LINES).toBe(500_000)
    })

    it('reads the last bytes when the journal is larger than the limit of bytes, from the first whole line, and drops the line the limit cuts', async () => {
      const lines = Array.from({ length: 40 }, (_, index) => dated(index))
      await write(...lines)
      const each = lines[0].length + 1
      const { result, seen } = await scan({ maxBytes: each * 10 + 20 })
      const reading = available(result)
      expect(reading.partial).toBe(true)
      expect(reading.problems).toEqual([
        expect.stringMatching(
          /^the journal of the executor is larger than \d+ bytes: only its last \d+ bytes were read, so its older events were not read \(the oldest event read is dated 2026-12-04T/
        )
      ])
      // the partial line at the start is dropped, and nothing of it is counted as a line that was refused
      expect(reading.problems.join('\n')).not.toContain('not events of version')
      expect(reading.problems.join('\n')).not.toContain('being written')
      expect(jobs(seen)).toEqual(Array.from({ length: 10 }, (_, index) => `job-${30 + index}`))
      expect(reading.older).toEqual({ oldest: Date.parse('2026-12-04T00:00:00Z'), limit: 'bytes' })
    })

    it('keeps a first line that the limit of bytes leaves whole, when the byte before it ends a line', async () => {
      const lines = Array.from({ length: 10 }, (_, index) => dated(index))
      await write(...lines)
      const each = lines[0].length + 1
      const { result, seen } = await scan({ maxBytes: each * 4 })
      expect(available(result).older).toMatchObject({ limit: 'bytes' })
      expect(jobs(seen)).toEqual(['job-06', 'job-07', 'job-08', 'job-09'])
    })

    it('reads a multi-byte character that the start of the part falls inside, as a part of the line that is dropped', async () => {
      const lines = Array.from({ length: 10 }, (_, index) => event({ job: `é${'ü'.repeat(20)}-${index}`, at: `2026-12-0${index}T00:00:00Z` }))
      await write(...lines)
      const each = Buffer.byteLength(lines[0]) + 1
      for (const offset of [1, 2, 3, 40, 60]) {
        const { result, seen } = await scan({ maxBytes: each * 3 + offset })
        expect(available(result).problems.join('\n')).not.toContain('not events of version')
        expect(jobs(seen)).toEqual([`é${'ü'.repeat(20)}-7`, `é${'ü'.repeat(20)}-8`, `é${'ü'.repeat(20)}-9`])
      }
    })

    it('reads nothing of a journal that is a single line longer than the limit of bytes, and says so', async () => {
      await writeFile(journal, 'y'.repeat(5000))
      const { result, seen } = await scan({ maxBytes: 1000 })
      expect(available(result)).toMatchObject({ lines: 0, partial: true, older: { oldest: null, limit: 'bytes' } })
      expect(seen).toEqual([])
    })

    it('keeps the limit of bytes at 256 MiB', () => {
      expect(EXECUTOR_MAX_BYTES).toBe(256 * 1024 * 1024)
    })

    it('reads a journal of a million lines of no use without keeping any of them', async () => {
      const filler = 'x\n'.repeat(1_000_000)
      await writeFile(journal, filler)
      const { result, seen } = await scan({ maxLines: 100 })
      expect(available(result)).toMatchObject({ partial: true, lines: 100, older: { oldest: null, limit: 'lines' } })
      expect(seen).toEqual([])
    })
  })

  describe('a line repeated exactly is one event', () => {
    it('counts it once, and says how many lines it did not count', async () => {
      await write(event({ job: 'a' }), event({ job: 'a' }), event({ job: 'b' }), event({ job: 'a' }), 'garbage', 'garbage')
      const { result, seen } = await scan()
      expect(seen.map(({ event: found }) => found.job)).toEqual(['a', 'b'])
      expect(available(result)).toMatchObject({
        notes: ['3 line(s) repeat an earlier line of the journal exactly and were counted once'],
        problems: ['1 line(s) of the journal of the executor are not events of version 1 and were not counted'],
        lines: 6
      })
    })

    it('does not take two lines for one when they differ by a byte', async () => {
      await write(event({ job: 'a' }), event({ job: 'a ' }), event({ job: 'a', action: 'waited' }))
      expect((await scan()).seen).toHaveLength(3)
    })

    it('counts a last line that has no end as a repeat when it repeats a whole line, and reads it as one when it does not', async () => {
      await writeFile(journal, `${event({ job: 'a' })}\n${event({ job: 'a' })}`)
      const { result, seen } = await scan()
      expect(seen).toHaveLength(1)
      expect(available(result).notes).toEqual(['1 line(s) repeat an earlier line of the journal exactly and were counted once'])
    })
  })

  describe('the lines already read are remembered by a fingerprint each, in a table of a fixed size', () => {
    it('takes a line for a repeat when it was seen, and for new when it was not', () => {
      const table = new LineFingerprints(100)
      expect(table.seen('one')).toBe(false)
      expect(table.seen('two')).toBe(false)
      expect(table.seen('one')).toBe(true)
      expect(table.seen('two')).toBe(true)
      expect(table.seen('three')).toBe(false)
      expect(table.seen('')).toBe(false)
      expect(table.seen('')).toBe(true)
    })

    it('never takes a line for a repeat for want of room: past what it holds it reads a line as new, and the events are all kept', () => {
      const table = new LineFingerprints(4)
      const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`)
      for (const line of lines) expect(table.seen(line)).toBe(false)
      // the lines it had room for are repeats; the others are read as new again, never dropped
      const repeats = lines.filter((line) => table.seen(line))
      expect(repeats.length).toBeGreaterThan(0)
      expect(repeats.length).toBeLessThan(lines.length)
      expect(repeats).toEqual(lines.slice(0, repeats.length))
    })

    it('holds twice the lines the limit allows in 8 MiB, whatever the journal is', () => {
      const table = new LineFingerprints(EXECUTOR_MAX_LINES)
      expect(table.bytes).toBe(8 * 1024 * 1024)
    })

    it('finds a repeat among a hundred thousand different lines, and no repeat that is not one', () => {
      const table = new LineFingerprints(100_000)
      for (let index = 0; index < 100_000; index += 1) expect(table.seen(`{"line":${index}}`)).toBe(false)
      expect(table.seen('{"line":0}')).toBe(true)
      expect(table.seen('{"line":99999}')).toBe(true)
      expect(table.seen('{"line":100000}')).toBe(false)
    })
  })

  describe('the jobs the project declares, and what is said when they are not known', () => {
    it('shows a job by the name the project gives it, and as undeclared when it does not declare it, counting those', async () => {
      await write(event({ job: 'unit' }), event({ job: 'db.internal' }), event({ job: 'localhost:8080', machine: 'builder' }), event({ job: 'lifecycle' }))
      const { result, seen } = await scan({ jobs: { resolve: (name) => (name === 'unit' ? 'unit' : name === 'lifecycle' ? 'Lifecycle' : undefined) } })
      expect(seen.map(({ event: found }) => found.job)).toEqual(['unit', EXECUTOR_UNDECLARED_JOB, EXECUTOR_UNDECLARED_JOB, 'Lifecycle'])
      expect(available(result).notes).toEqual([`2 event(s) carry a job that this project does not declare: it is shown as "${EXECUTOR_UNDECLARED_JOB}"`])
      expect(available(result).partial).toBe(false)
      expect(JSON.stringify(seen)).not.toMatch(/db\.internal|localhost/)
    })

    it('says why, beside the count, when no job name can be shown', async () => {
      await write(event({ job: 'unit' }))
      const why = 'no job name is shown: this project declares none'
      const { result, seen } = await scan({ jobs: { resolve: () => undefined, why } })
      expect(seen[0].event.job).toBe(EXECUTOR_UNDECLARED_JOB)
      expect(available(result).notes).toEqual([`1 event(s) carry a job that this project does not declare: it is shown as "${EXECUTOR_UNDECLARED_JOB}" (${why})`])
    })

    it('reads no job, and counts none as undeclared, when the caller shows none (sf ci report)', async () => {
      await write(event({ job: 'unit' }), event({ job: 'db.internal' }))
      const seen: ExecutorEvent[] = []
      const result = await scanExecutorJournal(journal, LABELS, (found) => seen.push(found))
      expect(seen.every((found) => !('job' in found))).toBe(true)
      expect(available(result).notes).toEqual([])
    })

    it('reads a place that a job went to as github or a machine of the project, in the spelling of the project', async () => {
      await write(
        event({ action: 'rescheduled', to: 'GITHUB' }),
        event({ action: 'rescheduled', to: 'BUILDER' }),
        event({ action: 'rescheduled', to: 'other-box' }),
        event({ action: 'rescheduled', to: 'local' })
      )
      const { result, seen } = await scan()
      expect(seen.map(({ event: found }) => found.to)).toEqual(['github', 'builder', undefined, undefined])
      expect(available(result).notes).toEqual(['2 event(s) carry a target that is neither github nor a machine of the project: it is shown as not stated'])
    })
  })

  describe('an event dated in the future is flagged, and is still handed over', () => {
    it('flags what is dated more than five minutes after now, and not what is dated within the skew', async () => {
      const now = Date.parse('2026-12-10T00:00:00Z')
      await write(event({ job: 'past', at: '2026-12-09T00:00:00Z' }), event({ job: 'skew', at: '2026-12-10T00:05:00Z' }), event({ job: 'ahead', at: '2026-12-10T00:05:01Z' }))
      const seen: ExecutorEvent[] = []
      const result = await scanExecutorJournal(journal, LABELS, (found) => seen.push(found), { now, jobs: everyJob })
      expect(seen.map((found) => [found.job, found.future])).toEqual([
        ['past', undefined],
        ['skew', undefined],
        ['ahead', true]
      ])
      expect(available(result).notes).toEqual([expect.stringContaining('1 event(s) are dated in the future')])
      expect(available(result).partial).toBe(false)
    })
  })

  describe('what the scan is told about the sites a machine lists', () => {
    it('withholds the site that a machine does not list, by the label of the machine, and counts it', async () => {
      await write(
        event({ type: 'incident', site: 'blog' }),
        event({ type: 'incident', site: 'shop', at: '2026-12-04T00:00:00Z' }),
        event({ machine: 'builder', type: 'incident', site: 'blog', at: '2026-12-05T00:00:00Z' })
      )
      const { result, seen } = await scan({ sites: protectedSites([{ label: 'mac-mini', commitment: { protect: [{ label: 'blog' }] } }, { label: 'builder' }]) })
      expect(seen.map(({ event: found }) => found.site)).toEqual(['blog', EXECUTOR_WITHHELD, EXECUTOR_WITHHELD])
      expect(available(result).notes).toEqual([`2 event(s) carry a site that the machine does not list in commitment.protect: it is shown as ${EXECUTOR_WITHHELD}`])
    })
  })

  describe('what an event carries that this version cannot read', () => {
    it('is told in a note and does not make the totals a lower bound: the event is counted, with the field as not stated', async () => {
      await write(event({ action: 'invented', job: 'a' }), event({ action: 'rescheduled', to: '10.0.0.1', job: 'b' }), event({ action: 'invented', job: 'c' }))
      const { result, seen } = await scan()
      expect(available(result)).toMatchObject({
        problems: [],
        partial: false,
        notes: [
          '2 event(s) carry an action that this version does not read: it is shown as not stated',
          '1 event(s) carry a target that is neither github nor a machine of the project: it is shown as not stated'
        ]
      })
      expect(seen).toHaveLength(3)
      expect(seen.map(({ event: found }) => found.action)).toEqual([undefined, 'rescheduled', undefined])
      expect(seen.map(({ event: found }) => found.to)).toEqual([undefined, undefined, undefined])
    })
  })

  it('never throws, and never reads past the line cap: a journal of 500000 lines is the limit of the report as well', async () => {
    await write(event())
    const { result } = await scan({ maxLines: EXECUTOR_MAX_LINES })
    expect(available(result).lines).toBe(1)
  })
})
