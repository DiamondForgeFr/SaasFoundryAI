import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import {
  appendEntry,
  appendRun,
  appendSignal,
  buildRouteRecord,
  buildRunRecord,
  buildSignalRecord,
  buildStatusRecord,
  LedgerValidationError,
  readLedger,
  type LedgerState
} from '../../../harness/delegation-ledger'
import { resolveAdjustPolicy } from '../../../harness/routing-adjust-config'
import { emptyLocalRouting } from '../../../harness/routing-local'
import { buildRoutingReport } from '../../../harness/routing-report'
import type { TicketRef } from '../../../workflow/ticket-key'

// #1575 (AC-4) — the ledger holds a ticket as a number or as a key of any project, whatever the manifest says; anything else is no record.
jest.mock('../../../harness/routing-grid.json', () => jest.requireActual('../../helpers/frozen-grid').frozenGrid())

const FIXTURE = resolve(__dirname, '../../fixtures/ticket-key/numeric-ledger.jsonl')
const NOW = new Date('2026-10-23T08:00:00.000Z')
const at = (hours: number): string => new Date(NOW.getTime() + hours * 3_600_000).toISOString()

const runOf = (ticket: TicketRef | null, when = at(0), taskKind = 'multi-file-feature') =>
  buildRunRecord({
    host: 'claude-code',
    eventKey: `run:${String(ticket)}:${when}:${taskKind}`,
    at: when,
    provider: 'claude-code',
    tier: 'build',
    taskKind,
    ticket,
    outcome: 'pass',
    checks: ['type-check']
  })

const WRITERS: Record<string, (ticket: TicketRef) => unknown> = {
  run: (ticket) => runOf(ticket),
  route: (ticket) => buildRouteRecord({ taskKind: 'tests', provider: 'claude-code', tier: 'build', trial: false, ticket, now: NOW }),
  status: (ticket) => buildStatusRecord({ ticket, status: 'In progress', at: at(0) }),
  signal: (ticket) => buildSignalRecord({ target: { ticket, taskKind: null }, signal: 'rework', at: at(1) })
}
/** The record of each type, with a value the type does not allow where its ticket is: what a hand edit or another tool may leave. */
let lines = 0
const lineWith = (type: string, ticket: unknown): string => {
  const record = JSON.parse(JSON.stringify(WRITERS[type](7))) as { id: string; ticket?: unknown; target?: { ticket: unknown } }
  record.id = String(++lines).padStart(20, '0')
  if (record.target) record.target.ticket = ticket
  else record.ticket = ticket
  return JSON.stringify(record)
}

const TICKETS: TicketRef[] = [12, 'PROJ-12', 'OTHER_2-7']
const NOT_TICKETS: unknown[] = [0, -1, 1.5, '12', '#12', 'proj-1', 'PROJ-0', 'PROJ-012', '#PROJ-12', 'PROJ-12\n', ' PROJ-12', 'PROJ-', 'P-1', 'PROJ-1-2', '../PROJ-1', true, {}, ['PROJ-1']]

describe('a ticket in the ledger, a number or a key (#1575)', () => {
  let dir: string
  let file: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-key-ledger-'))
    file = join(dir, 'delegations.jsonl')
  })
  afterEach(async () => rm(dir, { recursive: true, force: true }))

  const ticketsOf = (type: string, state: LedgerState): unknown[] =>
    type === 'run' ? state.runs.map((run) => run.ticket) : type === 'route' ? state.routes.map((route) => route.ticket) : state.statuses.map((status) => status.ticket)
  const perTicket = async (ledger: LedgerState) => {
    const policy = resolveAdjustPolicy(undefined)
    const report = await buildRoutingReport(
      {
        root: dir,
        dir: undefined,
        project: { agents: ['claude-code'], policy, decision: { policy, source: 'shipped', branch: null, invalid: null, differs: false } },
        ledger,
        local: emptyLocalRouting()
      },
      NOW,
      { probe: async () => true }
    )
    return report.tickets.perTicket
  }

  describe.each(Object.keys(WRITERS))('a %s', (type) => {
    it.each(TICKETS)('is written for %j, as it is', (ticket) => {
      expect(JSON.stringify(WRITERS[type](ticket))).toContain(`"ticket":${JSON.stringify(ticket)}`)
    })

    it.each(NOT_TICKETS)('is never written for %j', (value) => {
      expect(() => WRITERS[type](value as TicketRef)).toThrow(LedgerValidationError)
    })

    it('is read for a number and for a key of any project, and is skipped and counted for anything else', async () => {
      await writeFile(file, `${[...TICKETS, ...NOT_TICKETS].map((ticket) => lineWith(type, ticket)).join('\n')}\n`)
      const state = await readLedger(dir)
      expect(state.skipped).toBe(NOT_TICKETS.length)
      // A mark names no run here: the marks that were read are the ones that found none
      if (type === 'signal') expect(state.unmatchedSignals).toBe(TICKETS.length)
      else expect(ticketsOf(type, state)).toEqual(TICKETS)
    })
  })

  it('needs a ticket on a status and on a mark, and none on a run and on a route', async () => {
    expect(() => WRITERS.status(null as never)).toThrow(LedgerValidationError)
    expect(() => WRITERS.signal(null as never)).toThrow(LedgerValidationError)
    await writeFile(file, `${['run', 'route', 'status', 'signal'].map((type) => lineWith(type, null)).join('\n')}\n`)
    const state = await readLedger(dir)
    expect(state.skipped).toBe(2)
    expect([state.runs[0].ticket, state.routes[0].ticket]).toEqual([null, null])
  })

  it('keeps the bytes and the report of the numeric lines when lines with keys follow them', async () => {
    const original = await readFile(FIXTURE, 'utf8')
    await writeFile(file, original)
    const before = await readLedger(dir)
    const rowsBefore = await perTicket(before)
    const added = [
      runOf('PROJ-12', at(1)),
      { ...buildSignalRecord({ target: { ticket: 'PROJ-12', taskKind: null }, signal: 'rework', at: at(2) }) },
      buildStatusRecord({ ticket: 'OTHER-3', status: 'Done', at: at(3) })
    ] as const

    await appendRun(dir, added[0])
    expect(await appendSignal(dir, added[1])).toMatchObject({ matched: 1 })
    await appendEntry(dir, added[2])

    expect(await readFile(file, 'utf8')).toBe(original + added.map((entry) => `${JSON.stringify(entry)}\n`).join(''))
    const after = await readLedger(dir)
    expect(JSON.stringify(after.runs.filter((run) => run.ticket !== 'PROJ-12'))).toBe(JSON.stringify(before.runs))
    expect(after.statuses.map((status) => status.ticket)).toEqual([12, 12, 'OTHER-3'])
    expect([after.skipped, after.unmatchedSignals]).toEqual([before.skipped, before.unmatchedSignals])
    const rows = await perTicket(after)
    expect(rows[0]).toMatchObject({ ticket: 'PROJ-12', runs: 1, failures: 1 })
    expect(JSON.stringify(rows.slice(1))).toBe(JSON.stringify(rowsBefore))
  })

  it('marks the runs of the very ticket: not the ones of a longer number, of another project, or of the same number', async () => {
    for (const ticket of ['PROJ-1', 'PROJ-12', 'OTHER-1', 1] as const) await appendRun(dir, runOf(ticket))
    const marked = async (ticket: TicketRef) => {
      const { matched, state } = await appendSignal(dir, buildSignalRecord({ target: { ticket, taskKind: null }, signal: 'rework', at: at(1) }))
      return { matched, tickets: state.runs.filter((run) => run.signals.length > 0).map((run) => run.ticket) }
    }
    expect(await marked('PROJ-1')).toEqual({ matched: 1, tickets: ['PROJ-1'] })
    const second = await marked(1)
    expect(second.matched).toBe(1)
    expect(new Set(second.tickets)).toEqual(new Set(['PROJ-1', 1]))
  })

  it.each([
    [12, '#12'],
    ['PROJ-12', 'PROJ-12']
  ])('names %j as %s when a mark finds no run', async (ticket, shown) => {
    const mark = (when: string, taskKind: 'tests' | null = null) => appendSignal(dir, buildSignalRecord({ target: { ticket, taskKind }, signal: 'rework', at: when }))
    await expect(mark(at(0))).rejects.toThrow(new Error(`No delegation run is recorded for ticket ${shown}.`))
    await appendRun(dir, runOf(ticket, at(5)))
    await expect(mark(at(0))).rejects.toThrow(new Error(`No run of ticket ${shown} was recorded before now.`))
    await expect(mark(at(6), 'tests')).rejects.toThrow(new Error(`No run of ticket ${shown} for tests was recorded before now.`))
  })

  it('reports each key apart, last delegated first and never in the order of its number, with the time its statuses say', async () => {
    for (const [ticket, hours] of [
      ['PROJ-10', 1],
      ['PROJ-2', 3],
      ['PROJ-3', 2],
      ['OTHER-2', 4]
    ] as const)
      await appendRun(dir, runOf(ticket, at(hours)))
    await appendRun(dir, runOf('PROJ-10', at(1.5), 'tests'))
    await appendEntry(dir, buildStatusRecord({ ticket: 'PROJ-2', status: 'In progress', at: at(0) }))
    await appendEntry(dir, buildStatusRecord({ ticket: 'PROJ-2', status: 'In review', at: at(2) }))
    await appendEntry(dir, buildStatusRecord({ ticket: 'OTHER-2', status: 'In progress', at: at(0) }))
    const rows = await perTicket(await readLedger(dir))
    expect(rows.map((row) => [row.ticket, row.runs, row.ticketMs])).toEqual([
      ['OTHER-2', 1, null],
      ['PROJ-2', 1, 2 * 3_600_000],
      ['PROJ-3', 1, null],
      ['PROJ-10', 2, null]
    ])
  })
})
