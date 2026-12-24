import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  EXECUTOR_EVENT_ACTIONS,
  EXECUTOR_EVENT_TYPES,
  EXECUTOR_EVENT_VERSION,
  EXECUTOR_JOURNAL_FILE,
  EXECUTOR_MAX_LINE_LENGTH,
  parseExecutorEvent,
  scanExecutorJournal,
  type ExecutorEvent
} from '../../../ci/executor-journal'
import { EXECUTOR_MAX_LINES } from '../../../ci/usage-read'

// #1423 (FR-CIP-008, AC-2) — the journal of an executor is read by one parser, for `sf ci report` and for `sf ci events`. Every line of it is hostile data: whoever
// can write to the Git directory of the clone can write one, and so can a program that is confused. These specs are what the parser has to refuse, keep, cut and
// say, line by line and for a file as a whole.

const event = (extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, at: '2026-12-03T02:14:00Z', machine: 'mac-mini', type: 'breach', ...extra })
const LABELS = ['mac-mini', 'builder']

describe('the contract of the journal', () => {
  it('stays at version 1, with the closed sets that the docs name', () => {
    expect(EXECUTOR_EVENT_VERSION).toBe(1)
    expect(EXECUTOR_JOURNAL_FILE).toBe('ci-executor-events.jsonl')
    expect([...EXECUTOR_EVENT_TYPES]).toEqual(['breach', 'suspension', 'incident'])
    expect([...EXECUTOR_EVENT_ACTIONS]).toEqual(['waited', 'suspended', 'resumed', 'rescheduled', 'cancelled', 'notified'])
  })
})

describe('parseExecutorEvent', () => {
  it('reads the event that version 1 shipped with, and adds nothing to it', () => {
    expect(parseExecutorEvent(event())).toEqual({ event: { at: Date.parse('2026-12-03T02:14:00Z'), machine: 'mac-mini', type: 'breach' }, dropped: [] })
  })

  it('reads the fields that #1423 adds, each optional: the job, what was done, where a job went, and the kind of work', () => {
    const line = event({ commitment: 'maxCores', job: 'unit', action: 'rescheduled', to: 'builder', kind: 'nightly' })
    expect(parseExecutorEvent(line)?.event).toEqual({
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

    it.each(['github', 'mac-mini', 'a', 'Box_2'])('but takes %s as a place to go to: a place is named', (to) => {
      expect(parseExecutorEvent(event({ action: 'rescheduled', to }))?.event.to).toBe(to)
    })
  })

  describe('prints nothing that a terminal would act on, and cuts what is long', () => {
    it('turns a control character, an escape sequence and a bidirectional override of a text field into a question mark', () => {
      const parsed = parseExecutorEvent(event({ commitment: 'max\u001b[2JCores', site: 'blog\u202egpj', job: 'unit\u0007\r\nforged line' }))?.event as ExecutorEvent
      expect(parsed.commitment).toBe('max?[2JCores')
      expect(parsed.site).toBe('blog?gpj')
      expect(parsed.job).toBe('unit???forged line')
      for (const text of [parsed.commitment, parsed.site, parsed.job]) expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/)
    })

    it('cuts a job at 80 characters and a commitment or a site at 40', () => {
      const parsed = parseExecutorEvent(event({ commitment: 'c'.repeat(500), site: 's'.repeat(500), job: 'j'.repeat(500) }))?.event as ExecutorEvent
      expect((parsed.job as string).length).toBeLessThanOrEqual(80)
      expect((parsed.commitment as string).length).toBeLessThanOrEqual(40)
      expect((parsed.site as string).length).toBeLessThanOrEqual(40)
      expect(parsed.job?.startsWith('jjjj')).toBe(true)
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
  async function scan(options: { maxLines?: number; maxBytes?: number } = {}) {
    const seen: Array<{ label: string; event: ExecutorEvent }> = []
    const result = await scanExecutorJournal(journal, LABELS, (found, label) => seen.push({ label, event: found }), options)
    return { result, seen }
  }
  const available = (result: Awaited<ReturnType<typeof scan>>['result']) => {
    if (!result.available) throw new Error(`the journal is unavailable: ${result.reason}`)
    return result
  }

  describe('a journal that cannot be read is unavailable, and never zero', () => {
    it('when it is not there', async () => {
      const { result, seen } = await scan()
      expect(result).toEqual({ available: false, reason: 'no executor has recorded anything in this clone (the journal is not there)' })
      expect(seen).toEqual([])
    })

    it('outside a Git checkout', async () => {
      expect(await scanExecutorJournal(undefined, LABELS, () => undefined)).toEqual({ available: false, reason: 'this is not a Git checkout, so there is no journal of an executor' })
    })

    it('when it is a folder', async () => {
      await mkdir(journal)
      expect((await scan()).result).toEqual({ available: false, reason: 'the journal of the executor is not a file' })
    })

    it('when it is a link: a link is followed to nowhere', async () => {
      await writeFile(join(dir, 'elsewhere.jsonl'), `${event()}\n`)
      await symlink(join(dir, 'elsewhere.jsonl'), journal)
      const { result, seen } = await scan()
      expect(result).toEqual({ available: false, reason: 'the journal of the executor is not a file' })
      expect(seen).toEqual([])
    })

    it('when the system refuses it, with the code and nothing else', async () => {
      if (process.getuid?.() === 0) return
      await write(event())
      await chmod(journal, 0o000)
      expect((await scan()).result).toEqual({ available: false, reason: 'the journal of the executor cannot be read (EACCES)' })
    })
  })

  describe('a journal that is there', () => {
    it('is an executor that watched and saw nothing when it is empty: available, no event, nothing missing', async () => {
      await writeFile(journal, '')
      const { result, seen } = await scan()
      expect(available(result)).toEqual({ available: true, problems: [], partial: false, notes: [], lines: 0 })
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
      const lines = Array.from({ length: 3000 }, (_, index) => event({ job, at: `2026-12-03T02:${String(index % 60).padStart(2, '0')}:00Z` }))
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
        lines: 5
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

  describe('a journal that is too big', () => {
    it('is read as far as the limit of lines, and says the first ones were read', async () => {
      await write(...Array.from({ length: 12 }, (_, index) => event({ job: `job-${index}` })))
      const { result, seen } = await scan({ maxLines: 5 })
      expect(available(result)).toMatchObject({ problems: ['the journal of the executor has more than 5 lines: the first 5 were read'], partial: true, lines: 5 })
      expect(seen.map(({ event: found }) => found.job)).toEqual(['job-0', 'job-1', 'job-2', 'job-3', 'job-4'])
    })

    it('keeps the limit that `sf ci report` always had', () => {
      expect(EXECUTOR_MAX_LINES).toBe(500_000)
    })

    it('is read as far as the limit of bytes, and the line that limit cuts is not taken for one that is being written', async () => {
      const lines = Array.from({ length: 40 }, (_, index) => event({ job: `job-${String(index).padStart(2, '0')}` }))
      await write(...lines)
      const each = lines[0].length + 1
      const { result, seen } = await scan({ maxBytes: each * 10 + 20 })
      const reading = available(result)
      expect(reading.partial).toBe(true)
      expect(reading.problems).toContainEqual(expect.stringMatching(/^the journal of the executor is larger than \d+ bytes: the first \d+ bytes were read$/))
      expect(reading.problems.join('\n')).not.toContain('being written')
      expect(seen).toHaveLength(10)
      expect(seen[0].event.job).toBe('job-00')
    })

    it('reads a journal of a million lines of no use without keeping any of them', async () => {
      const filler = 'x\n'.repeat(1_000_000)
      await writeFile(journal, filler)
      const { result, seen } = await scan({ maxLines: 100 })
      expect(available(result)).toMatchObject({ partial: true, lines: 100 })
      expect(seen).toEqual([])
    })
  })

  describe('what an event carries that this version cannot read', () => {
    it('is told in a note and does not make the totals a lower bound: the event is counted, with the field as not stated', async () => {
      await write(event({ action: 'invented', job: 'a' }), event({ action: 'rescheduled', to: '10.0.0.1', job: 'b' }), event({ action: 'invented', job: 'c' }))
      const { result, seen } = await scan()
      expect(available(result)).toMatchObject({
        problems: [],
        partial: false,
        notes: ['2 event(s) carry an action that this version does not read: it is shown as not stated', '1 event(s) carry a target that this version does not read: it is shown as not stated']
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
