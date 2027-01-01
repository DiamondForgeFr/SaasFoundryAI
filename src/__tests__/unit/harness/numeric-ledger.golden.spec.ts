import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { appendEntry, appendRun, appendSignal, buildRunRecord, buildSignalRecord, buildStatusRecord, readLedger, type LedgerState } from '../../../harness/delegation-ledger'
import { resolveAdjustPolicy } from '../../../harness/routing-adjust-config'
import { emptyLocalRouting } from '../../../harness/routing-local'
import { buildRoutingReport, renderRoutingReport } from '../../../harness/routing-report'

// #1575 (AC-4) — a ledger of numeric lines is read, appended to and reported exactly as before keys existed. The snapshot was recorded from the code
// before any of it accepted a key: a difference here is a change for every project that keeps GitHub numbers, never a snapshot to update.
jest.mock('../../../harness/routing-grid.json', () => jest.requireActual('../../helpers/frozen-grid').frozenGrid())

const FIXTURE = resolve(__dirname, '../../fixtures/ticket-key/numeric-ledger.jsonl')
const NOW = new Date('2026-10-23T08:00:00.000Z')

describe('a ledger of numeric tickets (#1575, AC-4)', () => {
  let dir: string
  let file: string
  let original: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-numeric-ledger-'))
    file = join(dir, 'delegations.jsonl')
    original = await readFile(FIXTURE, 'utf8')
    await writeFile(file, original)
  })
  afterEach(async () => rm(dir, { recursive: true, force: true }))

  const reportOf = async (ledger: LedgerState) => {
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
    return { report, text: renderRoutingReport(report) }
  }

  it('reads as before, and reading writes nothing', async () => {
    const state = await readLedger(dir)
    expect(JSON.stringify(state, null, 2)).toMatchSnapshot('folded history')
    expect(await readFile(file, 'utf8')).toBe(original)
  })

  it('reports as before', async () => {
    const { report, text } = await reportOf(await readLedger(dir))
    expect(JSON.stringify(report, null, 2)).toMatchSnapshot('report, JSON')
    expect(text).toMatchSnapshot('report, text')
  })

  it('appends a run, a mark and a status of a number as the same bytes as before, after the lines that were there', async () => {
    const run = buildRunRecord({
      host: 'claude-code',
      eventKey: 'claude-code:a9:10',
      at: '2026-10-22T11:00:00.000Z',
      provider: 'claude-code',
      tier: 'build',
      taskKind: 'tests',
      ticket: 12,
      outcome: 'pass',
      checks: ['type-check']
    })
    const mark = { ...buildSignalRecord({ target: { ticket: 12, taskKind: 'tests' }, signal: 'rework', at: '2026-10-22T12:00:00.000Z' }), id: 'c0000000000000000009' }
    const status = { ...buildStatusRecord({ ticket: 12, status: 'Done', at: '2026-10-22T13:00:00.000Z' }), id: 'd0000000000000000009' }
    await appendRun(dir, run)
    await appendSignal(dir, mark)
    await appendEntry(dir, status)
    const after = await readFile(file, 'utf8')
    expect(after.startsWith(original)).toBe(true)
    expect(after.slice(original.length)).toMatchSnapshot('appended lines')
  })
})
