import { execFile } from 'child_process'
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { promisify } from 'util'

import {
  agentToken,
  appendEntry,
  appendRun,
  appendSignal,
  assertRunRecord,
  buildDetailRecord,
  buildRouteRecord,
  buildRunRecord,
  buildSignalRecord,
  buildStatusRecord,
  findAgentSegments,
  findRoute,
  foldLedger,
  LedgerLockTimeout,
  LedgerValidationError,
  readLedger,
  repriceLedger,
  reportsNoVersion,
  resolveLedgerDir,
  VERSION_UNKNOWN_REF,
  withLock,
  type LedgerEntry,
  type ReadPricing,
  type RunInput
} from '../../../harness/delegation-ledger'
import { getModelPriceCatalogue, type PriceTable } from '../../../harness/model-prices'
import type { RoutingOverrides } from '../../../harness/routing-grid'
import { delaysOf } from '../../helpers/machine-time'

// The ledger, on the ladder the mechanism specs share (frozen-grid.ts): what a run of a tier is priced as follows the family the tier names
jest.mock('../../../harness/routing-grid.json', () => jest.requireActual('../../helpers/frozen-grid').frozenGrid())

const exec = promisify(execFile)
// A commit hook exports GIT_* variables: a fixture repository must never inherit them.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))

const T0 = '2026-10-20T08:00:00.000Z'
const at = (minutes: number): string => new Date(Date.parse(T0) + minutes * 60_000).toISOString()

const run = (overrides: Partial<RunInput> = {}): RunInput => ({
  host: 'claude-code',
  provider: 'claude-code',
  tier: 'build',
  taskKind: 'multi-file-feature',
  ticket: 1035,
  model: 'claude-sonnet-5-5',
  effort: 'xhigh',
  at: T0,
  durationMs: 60_000,
  tokens: { input: 100_000, output: 20_000, cacheRead: 0, cacheWrite: 0 },
  outcome: 'pass',
  checks: ['type-check', 'automated-tests'],
  ...overrides
})

const AGENT = agentToken('a71a1dfc68c3db3d7')

describe('the delegation ledger (#1035)', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sf-ledger-'))
  })
  afterEach(async () => rm(dir, { recursive: true, force: true }))

  describe('building a record', () => {
    it('prices the whole usage exactly from the shipped catalogue, cache included', () => {
      const record = buildRunRecord(run({ tokens: { input: 1_000_000, output: 100_000, cacheRead: 500_000, cacheWrite: 200_000 } }))
      // 1M x $2 + 100k x $10 + 500k x $0.10 + 200k x ($2 x 1.25) per million
      expect(record.cost).toEqual({ amount: '3.55000000', currency: 'USD' })
      expect(record.metering).toBe('complete')
      expect(record.outcome).toBe('success')
    })

    it('leaves an unpriced model without a cost, never a guess, and prices it once the project declares a rate', () => {
      expect(buildRunRecord(run({ provider: 'codex', model: 'gpt-6.1-sol' })).cost).toBeNull()
      const declared = buildRunRecord(run({ provider: 'codex', model: 'gpt-6.1-sol' }), { prices: { 'gpt-6.1-sol': { input: '0.30', output: '1.20' } } })
      expect(declared.cost).toEqual({ amount: '0.05400000', currency: 'USD' })
    })

    it('does not price half a count', () => {
      const record = buildRunRecord(run({ tokens: { output: 5_000 } }))
      expect(record.cost).toBeNull()
      expect(record.metering).toBe('partial')
    })

    it('prices a model with a long-prompt rate call by call, and calls a run without its calls partial: no cost, no comparison', () => {
      const small = { input: 1_000, output: 500, cacheRead: 0, cacheWrite: 0 }
      const long = { input: 150_000, output: 500, cacheRead: 0, cacheWrite: 0 }
      const tokens = { input: 151_000, output: 1_000, cacheRead: 0, cacheWrite: 0 }
      const priced = buildRunRecord(run({ model: 'claude-haiku-5-5', tokens, calls: [small, long] }))
      // small: 1000 x 0.10 + 500 x 0.50 ; long (over 100K prompt tokens): 150000 x 0.50 + 500 x 2.50, per million
      expect(priced.cost).toEqual({ amount: '0.07660000', currency: 'USD' })
      expect(priced.metering).toBe('complete')
      const withoutCalls = buildRunRecord(run({ model: 'claude-haiku-5-5', tokens }))
      expect(withoutCalls.cost).toBeNull()
      expect(withoutCalls.metering).toBe('partial')
    })

    it.each<[string, Partial<RunInput>, string]>([
      ['tokens and duration', {}, 'complete'],
      ['tokens only', { durationMs: null }, 'partial'],
      ['duration only', { tokens: null }, 'partial'],
      ['neither', { durationMs: null, tokens: null }, 'unknown']
    ])('derives the metering from %s', (_, overrides, metering) => {
      expect(buildRunRecord(run(overrides)).metering).toBe(metering)
    })

    it('clamps an absurd duration instead of dropping the measurement', () => {
      expect(buildRunRecord(run({ durationMs: 30 * 24 * 3_600_000 })).durationMs).toBe(7 * 24 * 3_600_000)
    })

    it('records a measurement that is missing as unknown: never a success', () => {
      const record = buildRunRecord(run({ outcome: undefined }))
      expect(record.outcome).toBe('outcome-unknown')
      expect(foldLedger([record]).runs[0]).toMatchObject({ censored: true, effectiveOutcome: 'outcome-unknown' })
    })

    it('accepts pass and fail as the two verdicts a delegate can give', () => {
      expect(buildRunRecord(run({ outcome: 'pass' })).outcome).toBe('success')
      expect(buildRunRecord(run({ outcome: 'fail' })).outcome).toBe('validation-failed')
    })

    it.each<[string, Partial<RunInput>, string]>([
      ['an unknown task kind', { taskKind: 'deploy' }, 'taskKind'],
      ['an unrouted coding agent', { provider: 'gemini-cli' }, 'provider'],
      ['a tier that is not an identifier', { tier: 'Build!' }, 'tier'],
      ['an outcome outside the library codes', { outcome: 'great' }, 'outcome'],
      ['a check outside the library codes', { checks: ['vibes'] }, 'checks'],
      ['a secret in an evidence reference', { evidenceRefs: ['api_key=abcdefabcdef'] }, 'evidenceRefs'],
      ['a negative duration', { durationMs: -1 }, 'durationMs'],
      ['a ticket that is not a number', { ticket: 0 }, 'ticket'],
      ['a model with a terminal escape in it', { model: 'claude\u001b[31m-red' }, 'candidate.model'],
      ['a segment that ends before it starts', { segment: { from: 10, to: 5 } }, 'segment']
    ])('refuses %s', (_, overrides, field) => {
      expect(() => buildRunRecord(run(overrides))).toThrow(LedgerValidationError)
      expect(() => buildRunRecord(run(overrides))).toThrow(field)
    })

    it('refuses an unknown field when a record is read back', () => {
      expect(() => assertRunRecord({ ...buildRunRecord(run()), score: 0.9 })).toThrow('unknown field score')
    })

    it('hashes a host agent id the same way every time and keeps no secret-looking id out of the ledger', () => {
      expect(agentToken('token:abc')).toMatch(/^[0-9a-f]{16}$/)
      expect(agentToken('token:abc')).toBe(agentToken('token:abc'))
      expect(agentToken('token:abc')).not.toBe(agentToken('token:abd'))
    })
  })

  describe('appending and replaying', () => {
    it('appends a run to a file only its owner can read, and reads it back', async () => {
      const record = buildRunRecord(run())
      expect(await appendRun(dir, record)).toMatchObject({ status: 'appended', id: record.id })
      expect(((await stat(join(dir, 'delegations.jsonl'))).mode & 0o777).toString(8)).toBe('600')
      const state = await readLedger(dir)
      expect(state.runs).toHaveLength(1)
      expect(state.runs[0]).toMatchObject({ id: record.id, taskKind: 'multi-file-feature', tier: 'build', censored: false, decisive: true, effectiveOutcome: 'success' })
    })

    it('returns the folded state after the append, so nothing has to be read again', async () => {
      const first = await appendRun(dir, buildRunRecord(run({ at: at(0), eventKey: 'a' })))
      const second = await appendRun(dir, buildRunRecord(run({ at: at(1), eventKey: 'b' })))
      expect(first.state.runs).toHaveLength(1)
      expect(second.state.runs).toHaveLength(2)
    })

    it('reads an absent ledger as an empty one', async () => {
      expect(await readLedger(join(dir, 'never-written'))).toEqual({ runs: [], routes: [], statuses: [], skipped: 0, unmatchedSignals: 0 })
    })

    it('replays a host event seen twice instead of appending it twice', async () => {
      const first = buildRunRecord(run({ eventKey: 'claude-code:agent-1' }))
      await appendRun(dir, first)
      expect(await appendRun(dir, buildRunRecord(run({ eventKey: 'claude-code:agent-1' })))).toMatchObject({ status: 'replayed', id: first.id })
      expect((await readFile(join(dir, 'delegations.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1)
    })

    it('merges the facts a second sighting adds and keeps what the first one knew', async () => {
      const stop = buildRunRecord(run({ eventKey: 'claude-code:agent-2', durationMs: null, model: null, tokens: null, outcome: undefined, taskKind: null }))
      await appendRun(dir, stop)
      const enriched = buildRunRecord(run({ eventKey: 'claude-code:agent-2', durationMs: 90_000, model: 'claude-sonnet-5-5', tokens: { input: 10, output: 20 }, outcome: 'pass' }))
      expect((await appendRun(dir, enriched)).status).toBe('merged')
      const { runs } = await readLedger(dir)
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({ id: stop.id, durationMs: 90_000, outcome: 'success', taskKind: 'multi-file-feature', censored: false })
      expect(runs[0].cost).not.toBeNull()
    })

    it('never turns a verdict into another one: the first known outcome stays', async () => {
      await appendRun(dir, buildRunRecord(run({ eventKey: 'k', outcome: 'fail' })))
      await appendRun(dir, buildRunRecord(run({ eventKey: 'k', outcome: 'pass', durationMs: 5, at: at(1) })))
      expect((await readLedger(dir)).runs[0].outcome).toBe('validation-failed')
    })

    it('reaches the same outcome whatever order two sightings of one event arrive in', () => {
      const unknown = buildRunRecord(run({ eventKey: 'order', at: at(0), outcome: undefined }))
      const failed = buildRunRecord(run({ eventKey: 'order', at: at(1), outcome: 'execution-failed' }))
      const verdict = buildRunRecord(run({ eventKey: 'order', at: at(2), outcome: 'pass' }))
      const outcomes = [
        [unknown, failed, verdict],
        [verdict, failed, unknown],
        [failed, verdict, unknown],
        [unknown, verdict, failed]
      ].map((entries) => foldLedger(entries).runs[0].outcome)
      expect(new Set(outcomes)).toEqual(new Set(['success']))
    })

    it('skips a torn or edited line and counts it', async () => {
      await appendRun(dir, buildRunRecord(run()))
      await writeFile(join(dir, 'delegations.jsonl'), (await readFile(join(dir, 'delegations.jsonl'), 'utf8')) + '{"v":1,"type":"run","id":"trunc\n{"not":"a record"}\n')
      const state = await readLedger(dir)
      expect(state.runs).toHaveLength(1)
      expect(state.skipped).toBe(2)
    })

    it('reads a line written before the segment fields existed', async () => {
      const added = ['agentId', 'segment', 'continues', 'retryOf', 'route']
      const legacy = Object.fromEntries(Object.entries(buildRunRecord(run())).filter(([key]) => !added.includes(key)))
      await writeFile(join(dir, 'delegations.jsonl'), `${JSON.stringify(legacy)}\n`)
      expect((await readLedger(dir)).runs[0]).toMatchObject({ agentId: null, segment: null, route: null, decisive: true })
    })

    it('refuses a ledger that is a link, not a file', async () => {
      await writeFile(join(dir, 'elsewhere.jsonl'), '')
      await symlink(join(dir, 'elsewhere.jsonl'), join(dir, 'delegations.jsonl'))
      await expect(readLedger(dir)).rejects.toThrow('Expected a regular file')
    })
  })

  describe('an agent that is resumed', () => {
    const first = (): ReturnType<typeof buildRunRecord> =>
      buildRunRecord(
        run({
          eventKey: `claude-code:${AGENT}:100`,
          agentId: AGENT,
          segment: { from: 0, to: 100 },
          at: at(0),
          durationMs: 8_000,
          tokens: { input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0 },
          outcome: 'pass'
        })
      )
    const resumed = (continues: string, overrides: Partial<RunInput> = {}): ReturnType<typeof buildRunRecord> =>
      buildRunRecord(
        run({
          eventKey: `claude-code:${AGENT}:250`,
          agentId: AGENT,
          segment: { from: 100, to: 250 },
          continues,
          at: at(30),
          durationMs: 5_000,
          tokens: { input: 2_000, output: 400, cacheRead: 0, cacheWrite: 0 },
          outcome: 'fail',
          ...overrides
        })
      )

    it('records each stop as its own run: the second stop is not dropped as a replay', async () => {
      const one = first()
      expect((await appendRun(dir, one)).status).toBe('appended')
      expect((await appendRun(dir, resumed(one.id))).status).toBe('appended')
      expect((await readFile(join(dir, 'delegations.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2)
    })

    it('counts the cost and the active time of every stop on the last one, and the latest verdict as its outcome', () => {
      const one = first()
      const { runs } = foldLedger([one, resumed(one.id)])
      const [early, last] = runs
      expect(early).toMatchObject({ superseded: true, censored: true, decisive: false })
      expect(last).toMatchObject({ superseded: false, chainSegments: 2, effectiveOutcome: 'validation-failed', censored: false, decisive: true, countedDurationMs: 13_000 })
      // 1000 x 2 + 100 x 10 and 2000 x 2 + 400 x 10, per million
      expect(last.countedCost).toEqual({ amount: '0.01100000', currency: 'USD' })
    })

    it('keeps the earlier verdict when the resumed stop reports none', () => {
      const one = first()
      const { runs } = foldLedger([one, resumed(one.id, { outcome: undefined })])
      expect(runs[1]).toMatchObject({ effectiveOutcome: 'success', censored: false })
    })

    it('cannot price the chain when one stop has no cost', () => {
      const one = first()
      const { runs } = foldLedger([one, resumed(one.id, { tokens: null })])
      expect(runs[1].countedCost).toBeNull()
    })

    it('finds the stops already recorded for an agent, oldest first, from the file', async () => {
      const one = first()
      await appendRun(dir, one)
      await appendRun(dir, resumed(one.id))
      await appendRun(dir, buildRunRecord(run({ eventKey: 'other', agentId: agentToken('someone-else'), segment: { from: 0, to: 9 } })))
      const found = await findAgentSegments(dir, 'claude-code', AGENT)
      expect(found.map((segment) => segment.segment?.to)).toEqual([100, 250])
    })

    it('takes the host duration of the tool result for the first stop, whichever line arrives first', () => {
      const one = first()
      const detail = buildDetailRecord({ host: 'claude-code', agentId: AGENT, durationMs: 7_806, model: 'claude-haiku-5-5', status: null, at: at(1) })
      const forward = foldLedger([one, detail]).runs[0]
      const backward = foldLedger([detail, one]).runs[0]
      expect(forward.durationMs).toBe(7_806)
      expect(backward.durationMs).toBe(7_806)
      expect(forward.countedDurationMs).toBe(7_806)
    })

    it('turns a failed tool status into a failure only when the agent gave no verdict', () => {
      const silent = buildRunRecord(run({ eventKey: 'silent', agentId: AGENT, segment: { from: 0, to: 5 }, outcome: undefined }))
      const failure = buildDetailRecord({ host: 'claude-code', agentId: AGENT, status: 'failed', at: at(1) })
      expect(foldLedger([silent, failure]).runs[0]).toMatchObject({ outcome: 'execution-failed', censored: false })
      expect(foldLedger([failure, silent]).runs[0]).toMatchObject({ outcome: 'execution-failed' })
      const passed = buildRunRecord(run({ eventKey: 'passed', agentId: AGENT, segment: { from: 0, to: 5 }, outcome: 'pass' }))
      expect(foldLedger([passed, failure]).runs[0].outcome).toBe('success')
    })

    it('treats a killed or cancelled tool status as censored, not as a failure', () => {
      const silent = buildRunRecord(run({ eventKey: 'silent', agentId: AGENT, segment: { from: 0, to: 5 }, outcome: undefined }))
      const killed = buildDetailRecord({ host: 'claude-code', agentId: AGENT, status: 'cancelled', at: at(1) })
      expect(foldLedger([silent, killed]).runs[0]).toMatchObject({ outcome: 'cancelled', censored: true })
    })
  })

  // FR-AEX-017: the ledger format does not change, a version a host did not report is one more word in the list of evidence refs
  // #1524, AC-4: an agent can stop several times, and a claim of a shared blocker can be early before it holds
  describe('the verdict of an agent that was stopped by a shared blocker', () => {
    const excused = (blocker = 41) => ({ outcome: undefined, evidenceRefs: [`shared-blocker:${blocker}`] })
    const refused = (blocker = 41) => ({ outcome: 'fail', evidenceRefs: [`shared-blocker-unverified:${blocker}:not-filed`] })
    const fold = (...stops: Partial<RunInput>[]) =>
      foldLedger(
        stops.map((stop, index) =>
          buildRunRecord(run({ eventKey: `claude-code:${AGENT}:${index}`, agentId: AGENT, segment: { from: index * 10, to: (index + 1) * 10 }, at: at(index * 10), outcome: undefined, ...stop }))
        )
      ).runs.at(-1)!

    it('takes the later excuse over an earlier failure on the same blocker: censored, the tier is not charged', () => {
      expect(fold(refused(), excused())).toMatchObject({ effectiveOutcome: 'outcome-unknown', censored: true, decisive: false, blockerClaim: 'excused' })
    })

    it.each<[string, Partial<RunInput>[], string, string | null]>([
      ['a success stays a success', [{ outcome: 'pass' }, excused()], 'success', null],
      ['a failure that claimed nothing stays', [{ outcome: 'fail' }, excused()], 'validation-failed', null],
      ['a failure put on another blocker stays', [refused(42), excused(41)], 'validation-failed', 'unverified'],
      ['a failure after the excuse stays', [excused(), { outcome: 'fail' }], 'validation-failed', null],
      ['a success after a refused claim is a success', [refused(), { outcome: 'pass' }], 'success', null],
      ['an earlier failure is left out, the success before it is the verdict', [{ outcome: 'pass' }, refused(), excused()], 'success', null],
      ['a stop with nothing to say leaves the excuse standing', [excused(), {}], 'outcome-unknown', 'excused']
    ])('%s', (_what, stops, effectiveOutcome, blockerClaim) => {
      expect(fold(...stops)).toMatchObject({ effectiveOutcome, blockerClaim })
    })

    it('says it on the last stop only, and on no other', () => {
      const { runs } = foldLedger([
        buildRunRecord(run({ eventKey: `claude-code:${AGENT}:0`, agentId: AGENT, segment: { from: 0, to: 10 }, ...excused() })),
        buildRunRecord(run({ eventKey: `claude-code:${AGENT}:1`, agentId: AGENT, segment: { from: 10, to: 20 }, at: at(10), ...excused() }))
      ])
      expect(runs.map((stop) => stop.blockerClaim)).toEqual([null, 'excused'])
    })
  })

  describe('the version a run ran (#1517)', () => {
    const stop = (overrides: Partial<RunInput> = {}) => buildRunRecord(run({ eventKey: `claude-code:${AGENT}:100`, agentId: AGENT, segment: { from: 0, to: 100 }, ...overrides }))
    const detailOf = (model: string | null) => buildDetailRecord({ host: 'claude-code', agentId: AGENT, durationMs: 7_806, model, status: null, at: at(1) })

    it('knows a run that reports no version: it carries the mark, or it names a family where a version belongs', () => {
      expect(reportsNoVersion(stop({ evidenceRefs: [VERSION_UNKNOWN_REF] }))).toBe(true)
      expect(reportsNoVersion(stop({ model: 'sonnet' }))).toBe(true)
      expect(reportsNoVersion(stop({ model: 'haiku', evidenceRefs: [VERSION_UNKNOWN_REF] }))).toBe(true)
      expect(reportsNoVersion(stop({ model: 'claude-sonnet-5-5' }))).toBe(false)
      // A run with no model at all asserts nothing: it is the model of its tier, as it always was
      expect(reportsNoVersion(stop({ model: null }))).toBe(false)
      expect(VERSION_UNKNOWN_REF).toBe('version-unknown')
    })

    it('writes the mark as an ordinary evidence ref: the line has the keys of every other run, and is read back whole', async () => {
      const plain = stop({ eventKey: 'plain' })
      const marked = stop({ eventKey: 'marked', at: at(5), model: 'sonnet', evidenceRefs: ['agent:a71a1dfc', VERSION_UNKNOWN_REF] })
      expect(() => assertRunRecord(marked)).not.toThrow()
      await appendRun(dir, plain)
      const before = await readFile(join(dir, 'delegations.jsonl'), 'utf8')
      await appendRun(dir, marked)
      const text = await readFile(join(dir, 'delegations.jsonl'), 'utf8')
      // Appended: the line that was there is not touched
      expect(text.startsWith(before)).toBe(true)
      const [first, second] = text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(Object.keys(second)).toEqual(Object.keys(first))
      expect(second.evidenceRefs).toEqual(['agent:a71a1dfc', VERSION_UNKNOWN_REF])
      const { runs, skipped } = await readLedger(dir)
      expect(skipped).toBe(0)
      expect(runs.map((entry) => entry.candidate.model)).toEqual(['claude-sonnet-5-5', 'sonnet'])
    })

    it.each([
      ['an alias with the mark', { model: 'sonnet', evidenceRefs: [VERSION_UNKNOWN_REF] }],
      ['an alias alone', { model: 'sonnet' }],
      ['a pinned model with the mark', { model: 'claude-sonnet-5-5', evidenceRefs: [VERSION_UNKNOWN_REF] }]
    ])('gives the version the tool result reports to a stop that has none, whichever line arrives first: %s', (_, overrides) => {
      const one = stop(overrides)
      const detail = detailOf('global.anthropic.claude-sonnet-5-6-v1:0')
      for (const lines of [
        [one, detail],
        [detail, one]
      ]) {
        const [filled] = foldLedger(lines).runs
        expect(filled.candidate.model).toBe('claude-sonnet-5-6')
        expect(filled.evidenceRefs).not.toContain(VERSION_UNKNOWN_REF)
        expect(reportsNoVersion(filled)).toBe(false)
      }
    })

    it('does not override a version the stop itself reported', () => {
      const [kept] = foldLedger([stop({ model: 'claude-sonnet-5-5' }), detailOf('claude-sonnet-5-6')]).runs
      expect(kept.candidate.model).toBe('claude-sonnet-5-5')
    })

    // What cannot be mapped (an ARN, a placeholder) never reaches a detail record: the capture writes none, and the ledger refuses an id that is not one
    it.each([
      ['a family alias', 'sonnet'],
      ['nothing', null]
    ])('leaves the stop without a version when the tool result reports %s', (_, reported) => {
      const [unfilled] = foldLedger([stop({ model: 'sonnet', evidenceRefs: [VERSION_UNKNOWN_REF] }), detailOf(reported)]).runs
      expect(unfilled.candidate.model).toBe('sonnet')
      expect(unfilled.evidenceRefs).toContain(VERSION_UNKNOWN_REF)
      expect(reportsNoVersion(unfilled)).toBe(true)
    })

    it('fills every stop of a resumed agent that has no version, and keeps the one that has', () => {
      const one = stop({ model: 'sonnet', evidenceRefs: [VERSION_UNKNOWN_REF] })
      const second = buildRunRecord(
        run({ eventKey: `claude-code:${AGENT}:250`, agentId: AGENT, segment: { from: 100, to: 250 }, continues: one.id, at: at(30), model: 'claude-sonnet-5-5', outcome: 'fail' })
      )
      const third = buildRunRecord(
        run({ eventKey: `claude-code:${AGENT}:400`, agentId: AGENT, segment: { from: 250, to: 400 }, continues: second.id, at: at(40), model: 'sonnet', evidenceRefs: [VERSION_UNKNOWN_REF] })
      )
      const { runs } = foldLedger([one, second, third, detailOf('claude-sonnet-5-6')])
      expect(runs.map((entry) => entry.candidate.model)).toEqual(['claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5-6'])
      expect(runs.map((entry) => reportsNoVersion(entry))).toEqual([false, false, false])
    })

    it('does not touch the record it folds from: the fill is in memory, and the file keeps what the hook wrote', async () => {
      const one = stop({ model: 'sonnet', evidenceRefs: [VERSION_UNKNOWN_REF] })
      await appendRun(dir, one)
      await appendEntry(dir, detailOf('claude-sonnet-5-6'))
      const lines = (await readFile(join(dir, 'delegations.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { type: string; candidate?: { model: string }; evidenceRefs?: string[] })
      expect(lines[0]).toMatchObject({ type: 'run', candidate: { model: 'sonnet' }, evidenceRefs: [VERSION_UNKNOWN_REF] })
      const { runs } = await readLedger(dir)
      expect(runs[0].candidate.model).toBe('claude-sonnet-5-6')
    })
  })

  // FR-AEX-018 (DS-AEX-015): the cost is read from the tokens when the ledger is read, so a line is never edited and a later table reaches it
  describe('the cost read again at the price of today (#1518)', () => {
    const NEW_VERSION = 'claude-sonnet-5-7'
    const stop = (overrides: Partial<RunInput> = {}) => buildRunRecord(run({ eventKey: `claude-code:${AGENT}:100`, agentId: AGENT, segment: { from: 0, to: 100 }, ...overrides }))
    const priced = (record: ReturnType<typeof buildRunRecord>, amount: string): ReturnType<typeof buildRunRecord> => ({ ...record, cost: { amount, currency: 'USD' } })
    const reprice = (records: LedgerEntry[], pricing: ReadPricing = {}) => repriceLedger(foldLedger(records), pricing)
    const ESTIMATE = { model: NEW_VERSION, pricedAs: 'claude-sonnet-5-6', family: 'sonnet' }
    // 100K input and 20K output tokens, at 2.00 and 10.00 per million
    const SONNET_COST = { amount: '0.40000000', currency: 'USD' }

    describe('a version the table does not list', () => {
      it('is priced as the newest listed version of the family its tier names, marked as an estimate that names the version', () => {
        const [read] = reprice([stop({ model: NEW_VERSION })]).runs
        expect(read.countedCost).toEqual(SONNET_COST)
        expect(read.readCost).toEqual(SONNET_COST)
        expect(read.estimates).toEqual([ESTIMATE])
        // What the line recorded is what it says: no cost, since nothing priced the version when it ran
        expect(read.recordedCost).toBeNull()
        expect(read.cost).toBeNull()
      })

      // A host that measured no time still has its token counts: a missing duration must not decide the cost
      it('is priced by estimate when its stop has no duration but its tokens are whole', () => {
        const [read] = reprice([stop({ model: NEW_VERSION, durationMs: null })]).runs
        expect(read.metering).toBe('partial')
        expect(read.countedCost).toEqual(SONNET_COST)
        expect(read.estimates).toEqual([ESTIMATE])
      })

      it('takes the family from the alias of the tier, not from the shape of the id', () => {
        const odd = stop({ model: 'claude-nova-1' })
        expect(reprice([odd]).runs[0].estimates).toEqual([{ model: 'claude-nova-1', pricedAs: 'claude-sonnet-5-6', family: 'sonnet' }])
        // The project routes the tier to another family: the same line is priced as that one (4.00 and 20.00 per million)
        const shared: RoutingOverrides = { tiers: { build: { 'claude-code': { model: 'opus', effort: 'xhigh' } } } }
        const read = reprice([odd], { shared }).runs[0]
        expect(read.estimates).toEqual([{ model: 'claude-nova-1', pricedAs: 'claude-opus-5-6', family: 'opus' }])
        expect(read.countedCost).toEqual({ amount: '0.80000000', currency: 'USD' })
      })

      it('stays unpriced when its family is unknown to the table, as before: a Codex or a Kimi version, no family', () => {
        for (const provider of ['codex', 'kimi'] as const) {
          const [read] = reprice([stop({ provider, model: 'gpt-6.2-sol' })]).runs
          expect({ provider, cost: read.countedCost, estimates: read.estimates }).toEqual({ provider, cost: null, estimates: [] })
        }
      })

      it('is priced the same way for Codex where the table lists a family', () => {
        const table: PriceTable = { 'gpt-6.1-sol': { ...getModelPriceCatalogue().models['claude-sonnet-5-5'], family: 'gpt', input: '1.00', output: '4.00' } }
        const [read] = reprice([stop({ provider: 'codex', model: 'gpt-6.2-sol' })], { table }).runs
        expect(read.estimates).toEqual([{ model: 'gpt-6.2-sol', pricedAs: 'gpt-6.1-sol', family: 'gpt' }])
        // 100K x 1.00 + 20K x 4.00
        expect(read.countedCost).toEqual({ amount: '0.18000000', currency: 'USD' })
      })

      it('never prices from the cache rates of one version and the input rate of another', () => {
        const tokens = { input: 100_000, output: 20_000, cacheRead: 1_000_000, cacheWrite: 200_000 }
        const [read] = reprice([stop({ model: NEW_VERSION, tokens })]).runs
        // 5-6: 100K x 2.00 + 20K x 10.00 + 1M x 0.10 + 200K x 2.50 (the write rate derived from its own input rate)
        expect(read.countedCost).toEqual({ amount: '1.00000000', currency: 'USD' })
      })

      it('is priced at the price the project declared for the exact version, which is no estimate', () => {
        const prices = { [NEW_VERSION]: { input: '1.00', output: '1.00' } }
        const read = reprice([stop({ model: NEW_VERSION })], { prices }).runs[0]
        expect(read.estimates).toEqual([])
        // 100K x 1.00 + 20K x 1.00
        expect(read.countedCost).toEqual({ amount: '0.12000000', currency: 'USD' })
      })

      it('is priced at the real price once a later table lists it, with the line left as it was (AC-4)', async () => {
        const models = getModelPriceCatalogue().models
        const later: PriceTable = { ...models, [NEW_VERSION]: { ...models['claude-sonnet-5-6'], succeeds: 'claude-sonnet-5-6', input: '3.00', output: '15.00' } }
        await appendRun(dir, stop({ model: NEW_VERSION }))
        const before = await readFile(join(dir, 'delegations.jsonl'), 'utf8')
        const estimated = (await readLedger(dir, {})).runs[0]
        const real = (await readLedger(dir, { table: later })).runs[0]
        expect(estimated).toMatchObject({ countedCost: SONNET_COST, estimates: [ESTIMATE] })
        // 100K x 3.00 + 20K x 15.00
        expect(real).toMatchObject({ countedCost: { amount: '0.60000000', currency: 'USD' }, estimates: [] })
        expect(await readFile(join(dir, 'delegations.jsonl'), 'utf8')).toBe(before)
        expect(JSON.parse(before.trim()).cost).toBeNull()
      })

      it('follows the table of the CLI that reads it: once a later version is listed, it is the reference of the versions above it', () => {
        const models = getModelPriceCatalogue().models
        const later: PriceTable = { ...models, 'claude-sonnet-5-7': { ...models['claude-sonnet-5-6'], succeeds: 'claude-sonnet-5-6', input: '3.00', output: '15.00' } }
        const [read] = reprice([stop({ model: 'claude-sonnet-5-8' })], { table: later }).runs
        expect(read.estimates).toEqual([{ model: 'claude-sonnet-5-8', pricedAs: 'claude-sonnet-5-7', family: 'sonnet' }])
        expect(read.countedCost).toEqual({ amount: '0.60000000', currency: 'USD' })
      })
    })

    describe('a version the table lists', () => {
      it('is priced from its tokens at the price of today, whatever its line recorded, which is kept apart (the Sonnet 5.5 cache read, #1519)', () => {
        const tokens = { input: 100_000, output: 20_000, cacheRead: 1_000_000, cacheWrite: 0 }
        // The cache read was listed at 0.20 when this line was written: 0.20 + 0.20 + 0.20
        const [read] = reprice([priced(stop({ model: 'claude-sonnet-5-5', tokens }), '0.60000000')]).runs
        expect(read.recordedCost).toEqual({ amount: '0.60000000', currency: 'USD' })
        expect(read.cost).toEqual({ amount: '0.60000000', currency: 'USD' })
        // 0.20 + 0.20 + 1M x 0.10
        expect(read.countedCost).toEqual({ amount: '0.50000000', currency: 'USD' })
        expect(read.estimates).toEqual([])
      })

      it('keeps the very amount of a line the table has not changed', () => {
        const record = stop({ model: 'claude-opus-5-5' })
        const [read] = reprice([record]).runs
        expect(read.countedCost).toEqual(record.cost)
        expect(read.recordedCost).toEqual(record.cost)
      })
    })

    describe('what is never priced from a guess', () => {
      it('leaves the cost a line recorded when nothing prices the version now, and never replaces it with an estimate', () => {
        const [read] = reprice([priced(stop({ model: NEW_VERSION }), '0.77000000')]).runs
        expect(read.countedCost).toEqual({ amount: '0.77000000', currency: 'USD' })
        expect(read.estimates).toEqual([])
      })

      it.each([
        ['a family alias', { model: 'sonnet' }],
        ['a version the host did not report', { model: NEW_VERSION, evidenceRefs: [VERSION_UNKNOWN_REF] }],
        ['a raw cloud identifier, as old lines stored it', { model: 'global.anthropic.claude-sonnet-5-7-v1:0' }],
        ['no model', { model: null }]
      ])('does not price a run with %s', (_, overrides) => {
        const read = reprice([stop(overrides)]).runs[0]
        expect({ cost: read.countedCost, estimates: read.estimates }).toEqual({ cost: null, estimates: [] })
      })

      it('does not price a run whose tokens are not known to be complete', () => {
        expect(reprice([stop({ model: NEW_VERSION, tokens: null })]).runs[0].countedCost).toBeNull()
        // Only the input, or only the output, was given: the other count is stored as 0, and pricing half a run would understate it
        expect(reprice([stop({ model: NEW_VERSION, tokens: { input: 100_000 } })]).runs[0].countedCost).toBeNull()
        expect(reprice([stop({ model: NEW_VERSION, tokens: { output: 20_000 } })]).runs[0].countedCost).toBeNull()
        expect(reprice([stop({ model: NEW_VERSION, tokens: { input: 100_000 }, durationMs: null })]).runs[0].countedCost).toBeNull()
      })

      // The Agent tool's `model` parameter, or a forced variable, runs another family than the one the tier names
      describe('a version plainly of another family than the one its tier names', () => {
        const OPUS_ON_SONNET = { model: 'claude-opus-5-7' }
        const REFUSAL = { model: 'claude-opus-5-7', family: 'sonnet', ofFamily: 'opus' }

        it('stays unpriced, and says why: an Opus a Sonnet tier ran is not priced as the newest Sonnet', () => {
          const [read] = reprice([stop(OPUS_ON_SONNET)]).runs
          expect({ cost: read.countedCost, readCost: read.readCost, estimates: read.estimates, notEstimated: read.notEstimated }).toEqual({
            cost: null,
            readCost: null,
            estimates: [],
            notEstimated: [REFUSAL]
          })
        })

        it('is the same for a dated snapshot, and for an Opus that a tier naming Opus ran: that one is estimated as usual', () => {
          expect(reprice([stop({ model: 'claude-opus-5-7-20261224' })]).runs[0].notEstimated).toEqual([REFUSAL])
          const shared: RoutingOverrides = { tiers: { build: { 'claude-code': { model: 'opus', effort: 'xhigh' } } } }
          const read = reprice([stop(OPUS_ON_SONNET)], { shared }).runs[0]
          expect({ estimates: read.estimates, notEstimated: read.notEstimated }).toEqual({ estimates: [{ model: 'claude-opus-5-7', pricedAs: 'claude-opus-5-6', family: 'opus' }], notEstimated: [] })
        })

        it('says nothing when the line recorded a cost, or when a price exists for the exact version: it is priced', () => {
          const kept = reprice([priced(stop(OPUS_ON_SONNET), '0.77000000')]).runs[0]
          expect({ cost: kept.countedCost, notEstimated: kept.notEstimated }).toEqual({ cost: { amount: '0.77000000', currency: 'USD' }, notEstimated: [] })
          const own = reprice([stop(OPUS_ON_SONNET)], { prices: { 'claude-opus-5-7': { input: '1.00', output: '1.00' } } }).runs[0]
          expect({ cost: own.countedCost, estimates: own.estimates, notEstimated: own.notEstimated }).toEqual({ cost: { amount: '0.12000000', currency: 'USD' }, estimates: [], notEstimated: [] })
        })

        it('is carried by the last stop of a resumed agent, with the cost unknown as one stop cannot be priced', () => {
          const one = stop({ model: 'claude-sonnet-5-5' })
          const next = buildRunRecord(run({ eventKey: `claude-code:${AGENT}:250`, agentId: AGENT, segment: { from: 100, to: 250 }, continues: one.id, at: at(30), ...OPUS_ON_SONNET }))
          const [, last] = reprice([one, next]).runs
          expect({ cost: last.countedCost, notEstimated: last.notEstimated }).toEqual({ cost: null, notEstimated: [REFUSAL] })
        })
      })

      // The stop of an agent that did nothing: an estimate of 0.00 would be a priced run that never ran
      it('is not a priced run at 0.00 when it has no token at all', () => {
        const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        for (const durationMs of [60_000, null]) {
          const read = reprice([stop({ model: NEW_VERSION, tokens: zero, durationMs })]).runs[0]
          expect({ durationMs, cost: read.countedCost, estimates: read.estimates }).toEqual({ durationMs, cost: null, estimates: [] })
        }
      })

      it('does not price a version whose price has a long-prompt rate from totals, an estimate included', () => {
        for (const model of ['claude-haiku-5-5', 'claude-haiku-5-6']) {
          const read = reprice([stop({ tier: 'edit', model })]).runs[0]
          expect({ model, cost: read.countedCost, estimates: read.estimates }).toEqual({ model, cost: null, estimates: [] })
        }
      })
    })

    describe('an agent resumed over several stops', () => {
      const next = (continues: string, overrides: Partial<RunInput> = {}) =>
        buildRunRecord(
          run({
            eventKey: `claude-code:${AGENT}:250`,
            agentId: AGENT,
            segment: { from: 100, to: 250 },
            continues,
            at: at(30),
            tokens: { input: 200_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
            ...overrides
          })
        )

      it('sums the stops on the last one, and is an estimate when one of them is', () => {
        const one = stop({ model: 'claude-sonnet-5-5' })
        const [, last] = reprice([one, next(one.id, { model: NEW_VERSION })]).runs
        // 0.40 for the first stop, 200K x 2.00 + 10K x 10.00 = 0.50 for the second
        expect(last.countedCost).toEqual({ amount: '0.90000000', currency: 'USD' })
        expect(last.estimates).toEqual([ESTIMATE])
      })

      it('cannot price the chain when one stop cannot be priced, as before', () => {
        const one = stop({ model: 'claude-sonnet-5-5' })
        expect(reprice([one, next(one.id, { model: 'sonnet' })]).runs[1].countedCost).toBeNull()
      })

      it('keeps the cost the lines recorded, summed, apart', () => {
        const one = stop({ model: 'claude-sonnet-5-5' })
        const [, last] = reprice([one, next(one.id, { model: NEW_VERSION })]).runs
        expect(last.recordedCost).toBeNull()
        const both = reprice([one, next(one.id)]).runs[1]
        expect(both.recordedCost).toEqual(both.countedCost)
      })
    })

    it('returns a copy and leaves the state it was given as the fold made it', () => {
      const state = foldLedger([stop({ model: NEW_VERSION })])
      const read = repriceLedger(state)
      expect(read.runs[0]).not.toBe(state.runs[0])
      expect(state.runs[0]).toMatchObject({ countedCost: null, estimates: [] })
      expect(read.runs[0]).toMatchObject({ countedCost: SONNET_COST })
    })

    it('reads the costs as the lines recorded them when no price is asked for: the fold alone is the older reading', async () => {
      await appendRun(dir, stop({ model: NEW_VERSION }))
      expect((await readLedger(dir)).runs[0]).toMatchObject({ countedCost: null, estimates: [] })
    })
  })

  describe('concurrent writers (one worktree and one hook per delegated ticket)', () => {
    it('keeps every line whole when many appends race', async () => {
      const records = Array.from({ length: 30 }, (_, index) => buildRunRecord(run({ eventKey: `host:${index}`, at: at(index) })))
      const results = await Promise.all(records.map((record) => appendRun(dir, record)))
      // A writer that waits more than 5 s for the lock leaves its line in the spool, by design. Idle, all 30 get the
      // lock; on a loaded machine some do not (#1205: 23 of 30 in the file). Either way no line is lost or torn.
      expect(results.every((result) => result.status === 'appended' || result.status === 'spooled')).toBe(true)
      const spooledCount = results.filter((result) => result.status === 'spooled').length
      // A writer still waiting for the lock drains what an earlier one spooled, so the spool ends with at most the
      // lines spooled after the last drain (#1240: 3 spooled, all 30 already in the file). Every writer is done here:
      // each line is in exactly one of the two places.
      const lines = (await readFile(join(dir, 'delegations.jsonl'), 'utf8')).trim().split('\n')
      const left = await readdir(join(dir, 'delegations.spool')).catch(() => [] as string[])
      expect(left.length).toBeLessThanOrEqual(spooledCount)
      expect(lines.length + left.length).toBe(30)
      expect(lines.every((line) => JSON.parse(line).type === 'run')).toBe(true)
      expect((await readLedger(dir)).runs).toHaveLength(30)

      // The next writer merges the spool: the file then holds every line, whole.
      await appendRun(dir, buildRunRecord(run({ eventKey: 'host:drain', at: at(30) })))
      const merged = (await readFile(join(dir, 'delegations.jsonl'), 'utf8')).trim().split('\n')
      expect(merged).toHaveLength(31)
      expect(new Set(merged.map((line) => JSON.parse(line).id)).size).toBe(31)
      expect((await readLedger(dir)).runs).toHaveLength(31)
    })

    it('breaks a lock whose holder is gone, and releases its own lock', async () => {
      await mkdir(dir, { recursive: true })
      const lock = join(dir, 'delegations.lock')
      await writeFile(lock, `${2 ** 22 + 12345}:dead-token`)
      await appendRun(dir, buildRunRecord(run()))
      await expect(stat(lock)).rejects.toThrow()
      expect((await readLedger(dir)).runs).toHaveLength(1)
    })

    it('does not break a lock whose holder is alive, and keeps the record in a spool the next writer merges', async () => {
      await mkdir(dir, { recursive: true })
      const lock = join(dir, 'delegations.lock')
      await writeFile(lock, `${process.pid}:live-token`)
      const record = buildRunRecord(run({ eventKey: 'spooled' }))
      expect(await appendRun(dir, record, { waitMs: 60 })).toMatchObject({ status: 'spooled', id: record.id })
      expect(await readFile(lock, 'utf8')).toBe(`${process.pid}:live-token`)
      // Everyone reads it meanwhile.
      expect((await readLedger(dir)).runs.map((entry) => entry.id)).toEqual([record.id])
      expect(await readdir(join(dir, 'delegations.spool'))).toHaveLength(1)
      await rm(lock)
      await appendRun(dir, buildRunRecord(run({ eventKey: 'next', at: at(1) })))
      expect(await readdir(join(dir, 'delegations.spool'))).toHaveLength(0)
      const lines = (await readFile(join(dir, 'delegations.jsonl'), 'utf8')).trim().split('\n')
      expect(lines).toHaveLength(2)
      expect((await readLedger(dir)).runs).toHaveLength(2)
    })

    it('keeps the facts a spooled second sighting adds once the next writer drains the spool (#1240)', async () => {
      const stop = buildRunRecord(run({ eventKey: 'claude-code:late', durationMs: null, tokens: null, outcome: undefined }))
      await appendRun(dir, stop)
      const lock = join(dir, 'delegations.lock')
      await writeFile(lock, `${process.pid}:live-token`)
      const enriched = buildRunRecord(run({ eventKey: 'claude-code:late', durationMs: 90_000, outcome: 'pass' }))
      expect(await appendRun(dir, enriched, { waitMs: 60 })).toMatchObject({ status: 'spooled', id: stop.id })
      expect((await readLedger(dir)).runs[0]).toMatchObject({ durationMs: 90_000, outcome: 'success' })
      await rm(lock)
      await appendRun(dir, buildRunRecord(run({ eventKey: 'next', at: at(1) })))
      expect(await readdir(join(dir, 'delegations.spool'))).toHaveLength(0)
      // The drain used to drop it on its id, because the file already held that run: the facts were gone.
      expect((await readLedger(dir)).runs.find((entry) => entry.id === stop.id)).toMatchObject({ durationMs: 90_000, outcome: 'success' })
    })

    it('spools through a name readers ignore, and never deletes a spool file it could not read whole (#1240)', async () => {
      await mkdir(join(dir, 'delegations.spool'), { recursive: true })
      // A writer of an older CLI between the creation of its spool file and its write.
      const inFlight = join(dir, 'delegations.spool', '0-run-in-flight.json')
      await writeFile(inFlight, '')
      const lock = join(dir, 'delegations.lock')
      await writeFile(lock, `${process.pid}:live-token`)
      await appendRun(dir, buildRunRecord(run({ eventKey: 'spooled' })), { waitMs: 60 })
      const names = await readdir(join(dir, 'delegations.spool'))
      expect(names).toHaveLength(2)
      expect(names.every((name) => name.endsWith('.json'))).toBe(true)
      await rm(lock)
      await appendRun(dir, buildRunRecord(run({ eventKey: 'next', at: at(1) })))
      expect(await readdir(join(dir, 'delegations.spool'))).toEqual(['0-run-in-flight.json'])
      expect((await readLedger(dir)).runs).toHaveLength(2)
    })

    it('counts once a line a reader finds both in the spool and in the file (a drain between its two reads)', async () => {
      const record = buildRunRecord(run())
      await appendRun(dir, record)
      const signal = buildSignalRecord({ target: { run: record.id }, signal: 'rework', at: at(5) })
      await appendSignal(dir, signal)
      await mkdir(join(dir, 'delegations.spool'), { recursive: true })
      await writeFile(join(dir, 'delegations.spool', `0-signal-${signal.id}.json`), JSON.stringify(signal))
      expect((await readLedger(dir)).runs[0].signals).toHaveLength(1)
    })

    it('breaks a lock that is far too old even when its pid looks alive (the pid may have been reused)', async () => {
      await mkdir(dir, { recursive: true })
      const lock = join(dir, 'delegations.lock')
      await writeFile(lock, `${process.pid}:ancient`)
      const old = new Date(Date.now() - 3_600_000)
      await utimes(lock, old, old)
      await appendRun(dir, buildRunRecord(run()))
      expect((await readLedger(dir)).runs).toHaveLength(1)
    })

    describe('a lock that is not a held lock (#1420)', () => {
      const lockOf = () => join(dir, 'delegations.lock')
      const aMomentAgo = async (path: string, seconds: number) => {
        const old = new Date(Date.now() - seconds * 1000)
        await utimes(path, old, old)
      }
      const caught = async (waitMs: number) => {
        const started = Date.now()
        const { result: error, delays } = await delaysOf(() =>
          withLock(dir, async () => 'ran', undefined, waitMs).then(
            () => undefined,
            (thrown: Error) => thrown
          )
        )
        return { error, elapsedMs: Date.now() - started, delays }
      }

      it('clears an empty lock that is older than a few seconds: its holder was killed before it wrote its token', async () => {
        await mkdir(dir, { recursive: true })
        await writeFile(lockOf(), '')
        await aMomentAgo(lockOf(), 60)
        const { result, delays } = await delaysOf(() => appendRun(dir, buildRunRecord(run()), { waitMs: 2000 }))
        expect(result).toMatchObject({ status: 'appended' })
        expect(delays).toEqual([])
        expect((await readLedger(dir)).runs).toHaveLength(1)
        await expect(stat(lockOf())).rejects.toMatchObject({ code: 'ENOENT' })
      })

      it('waits for an empty lock that is a moment old: its holder may be between the creation of the file and the write of its token', async () => {
        await mkdir(dir, { recursive: true })
        await writeFile(lockOf(), '')
        const { error, elapsedMs, delays } = await caught(200)
        expect(error).toBeInstanceOf(LedgerLockTimeout)
        expect(error?.name).toBe('LedgerLockTimeout')
        expect(elapsedMs).toBeGreaterThanOrEqual(190)
        expect(delays).not.toEqual([])
        expect(await readFile(lockOf(), 'utf8')).toBe('')
      })

      it('still waits for a lock a live process holds, and breaks nothing', async () => {
        await mkdir(dir, { recursive: true })
        await writeFile(lockOf(), `${process.pid}:live-holder`)
        const { error, elapsedMs } = await caught(200)
        expect(error).toBeInstanceOf(LedgerLockTimeout)
        expect(error?.name).toBe('LedgerLockTimeout')
        expect(elapsedMs).toBeGreaterThanOrEqual(190)
        expect(await readFile(lockOf(), 'utf8')).toBe(`${process.pid}:live-holder`)
      })

      it('says at once that a lock which is a directory is not a lock file, and what to do, without waiting and without touching it', async () => {
        await mkdir(lockOf(), { recursive: true })
        await writeFile(join(lockOf(), 'keep.txt'), 'somebody')
        const { error, delays } = await caught(5000)
        expect(error?.name).toBe('LedgerLockNotAFile')
        expect(error).toBeInstanceOf(LedgerLockTimeout)
        expect(error?.message).toMatch(/delegations\.lock is not a lock file/)
        expect(error?.message).toMatch(/directory/)
        expect(error?.message).toMatch(/remove it/i)
        expect(delays).toEqual([])
        expect(await readFile(join(lockOf(), 'keep.txt'), 'utf8')).toBe('somebody')
      })

      it('says the same of a link that points nowhere, and leaves the link as it is', async () => {
        await mkdir(dir, { recursive: true })
        await symlink(join(dir, 'nowhere'), lockOf())
        const { error, delays } = await caught(5000)
        expect(error?.name).toBe('LedgerLockNotAFile')
        expect(error?.message).toMatch(/delegations\.lock is not a lock file/)
        expect(error?.message).toMatch(/link/)
        expect(delays).toEqual([])
        await expect(stat(join(dir, 'nowhere'))).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await readlink(lockOf())).toBe(join(dir, 'nowhere'))
      })

      it('does not follow a link to a lock that looks held either: a lock is a file, never a link', async () => {
        await mkdir(dir, { recursive: true })
        const target = join(dir, 'elsewhere.lock')
        await writeFile(target, `${2 ** 22 + 12345}:dead`)
        await symlink(target, lockOf())
        const { error } = await caught(5000)
        expect(error?.name).toBe('LedgerLockNotAFile')
        expect(await readFile(target, 'utf8')).toBe(`${2 ** 22 + 12345}:dead`)
      })

      it('spools the line of a ledger writer at once when the lock is not a lock file: nothing is lost, and the writer does not wait for nothing', async () => {
        await mkdir(lockOf(), { recursive: true })
        const record = buildRunRecord(run())
        const { result, delays } = await delaysOf(() => appendRun(dir, record))
        expect(result).toMatchObject({ status: 'spooled', id: record.id })
        expect(delays).toEqual([])
        expect((await readLedger(dir)).runs.map((entry) => entry.id)).toEqual([record.id])
      })
    })

    it('never frees a lock another writer took after the holder was done', async () => {
      await mkdir(dir, { recursive: true })
      const lock = join(dir, 'delegations.lock')
      await withLock(dir, async () => {
        // Somebody else took the lock (this writer was deemed dead): the late release must leave it alone.
        await rm(lock)
        await writeFile(lock, `${process.pid}:someone-else`)
      })
      expect(await readFile(lock, 'utf8')).toBe(`${process.pid}:someone-else`)
    })
  })

  describe('later signals', () => {
    it('counts a success the session had to rework as a failure, without editing the run', async () => {
      const record = buildRunRecord(run({ at: at(0) }))
      await appendRun(dir, record)
      await appendSignal(dir, buildSignalRecord({ target: { run: record.id }, signal: 'rework', note: 'wrong file set', at: at(5) }))
      const [folded] = (await readLedger(dir)).runs
      expect(folded.outcome).toBe('success')
      expect(folded.effectiveOutcome).toBe('validation-failed')
      expect(folded.signals).toEqual([{ signal: 'rework', at: at(5), note: 'wrong file set' }])
    })

    it('lands the signal of a ticket on the latest run of each task kind that was done by then', async () => {
      const feature = buildRunRecord(run({ at: at(0) }))
      const later = buildRunRecord(run({ at: at(10) }))
      const tests = buildRunRecord(run({ at: at(5), taskKind: 'tests' }))
      const afterwards = buildRunRecord(run({ at: at(60) }))
      for (const record of [feature, later, tests, afterwards]) await appendRun(dir, record)
      const result = await appendSignal(dir, buildSignalRecord({ target: { ticket: 1035, taskKind: null }, signal: 'human-defect', at: at(30) }))
      expect(result.matched).toBe(2)
      const byId = new Map((await readLedger(dir)).runs.map((entry) => [entry.id, entry]))
      expect(byId.get(feature.id)!.signals).toEqual([])
      expect(byId.get(later.id)!.effectiveOutcome).toBe('validation-failed')
      expect(byId.get(tests.id)!.effectiveOutcome).toBe('validation-failed')
      expect(byId.get(afterwards.id)!.effectiveOutcome).toBe('success')
    })

    it('lands the signal on the last stop of a resumed agent', async () => {
      const one = buildRunRecord(run({ eventKey: 'one', agentId: AGENT, segment: { from: 0, to: 10 }, at: at(0) }))
      const two = buildRunRecord(run({ eventKey: 'two', agentId: AGENT, segment: { from: 10, to: 20 }, continues: one.id, at: at(5) }))
      for (const record of [one, two]) await appendRun(dir, record)
      await appendSignal(dir, buildSignalRecord({ target: { run: one.id }, signal: 'rework', at: at(9) }))
      const byId = new Map((await readLedger(dir)).runs.map((entry) => [entry.id, entry]))
      expect(byId.get(two.id)).toMatchObject({ effectiveOutcome: 'validation-failed' })
      expect(byId.get(one.id)!.signals).toEqual([])
    })

    it('narrows a ticket signal to one task kind', async () => {
      await appendRun(dir, buildRunRecord(run({ at: at(0) })))
      await appendRun(dir, buildRunRecord(run({ at: at(1), taskKind: 'tests' })))
      const result = await appendSignal(dir, buildSignalRecord({ target: { ticket: 1035, taskKind: 'tests' }, signal: 'rework', at: at(2) }))
      expect(result.matched).toBe(1)
    })

    it('refuses a signal that matches no run instead of keeping it silently', async () => {
      await appendRun(dir, buildRunRecord(run()))
      await expect(appendSignal(dir, buildSignalRecord({ target: { ticket: 999, taskKind: null }, signal: 'rework' }))).rejects.toThrow('No delegation run is recorded for ticket #999')
      await expect(appendSignal(dir, buildSignalRecord({ target: { run: 'a'.repeat(20) }, signal: 'rework' }))).rejects.toThrow('No delegation run')
      expect((await readFile(join(dir, 'delegations.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1)
    })
  })

  describe('a retry on a higher tier', () => {
    const cheap = (overrides: Partial<RunInput> = {}) => buildRunRecord(run({ eventKey: 'cheap', at: at(0), tier: 'edit', model: 'claude-haiku-5-5', effort: 'high', ...overrides }))
    const strong = (overrides: Partial<RunInput> = {}) => buildRunRecord(run({ eventKey: 'strong', at: at(10), tier: 'fix', model: 'claude-opus-5-5', effort: 'medium', ...overrides }))

    it('says the first run did not do the job when the second one is linked to it', () => {
      const first = cheap()
      const { runs } = foldLedger([first, strong({ retryOf: first.id })])
      expect(runs.find((entry) => entry.tier === 'edit')).toMatchObject({ escalated: true, effectiveOutcome: 'validation-failed' })
      expect(runs.find((entry) => entry.tier === 'fix')).toMatchObject({ escalated: false, effectiveOutcome: 'success' })
    })

    it('follows a link made by the route id of the first delegation', () => {
      const first = cheap({ route: 'b'.repeat(20) })
      const { runs } = foldLedger([first, strong({ retryOf: 'b'.repeat(20) })])
      expect(runs.find((entry) => entry.tier === 'edit')?.escalated).toBe(true)
    })

    it('does not read a later run on a higher tier, linked to nothing, as a retry: a trial that succeeded stays a success', () => {
      const trial = cheap({ trial: true })
      const routed = strong()
      const { runs } = foldLedger([trial, routed])
      expect(runs.every((entry) => !entry.escalated && entry.effectiveOutcome === 'success')).toBe(true)
    })

    it('does not read a link to a lower or an equal tier as an escalation', () => {
      const first = buildRunRecord(run({ eventKey: 'first', at: at(0) }))
      const same = buildRunRecord(run({ eventKey: 'same', at: at(5), retryOf: first.id }))
      expect(foldLedger([first, same]).runs.every((entry) => !entry.escalated)).toBe(true)
    })
  })

  describe('what a rate may count', () => {
    it('censors a run without a task kind, an unknown outcome, a cancelled run and an unavailable candidate', () => {
      const records = [
        buildRunRecord(run({ at: at(0), taskKind: null })),
        buildRunRecord(run({ at: at(1), outcome: undefined })),
        buildRunRecord(run({ at: at(2), outcome: 'cancelled' })),
        buildRunRecord(run({ at: at(3), outcome: 'candidate-unavailable' })),
        buildRunRecord(run({ at: at(4), outcome: 'execution-failed' })),
        buildRunRecord(run({ at: at(5), outcome: 'pass' }))
      ]
      expect(foldLedger(records).runs.map((entry) => entry.censored)).toEqual([true, true, true, true, false, false])
    })

    it('keeps a run recorded by hand out of the decisions: rated for the report, never decisive', () => {
      const { runs } = foldLedger([buildRunRecord(run({ host: 'manual' })), buildRunRecord(run({ eventKey: 'hook', at: at(1) }))])
      expect(runs.map((entry) => [entry.censored, entry.decisive])).toEqual([
        [false, false],
        [false, true]
      ])
    })
  })

  describe('routes and statuses', () => {
    it('keeps the route records a delegation can echo, and says which run claimed each', () => {
      const route = buildRouteRecord({ taskKind: 'tests', provider: 'claude-code', tier: 'build', trial: false, ticket: 7, complexity: 'medium', now: new Date(T0) })
      const claimed = buildRunRecord(run({ route: route.id }))
      const state = foldLedger([route, claimed])
      expect(state.routes).toEqual([{ ...route, consumedBy: claimed.id }])
      expect(route.expiresAt).toBe(new Date(Date.parse(T0) + 7 * 24 * 3_600_000).toISOString())
    })

    it('finds a route and the agents that echoed it without folding the ledger', async () => {
      const route = buildRouteRecord({ taskKind: 'tests', provider: 'claude-code', tier: 'build', trial: true, ticket: 7, now: new Date(T0) })
      await writeFile(
        join(dir, 'delegations.jsonl'),
        `${[route, buildRunRecord(run({ route: route.id, agentId: AGENT, segment: { from: 0, to: 1 } }))].map((entry) => JSON.stringify(entry)).join('\n')}\n`
      )
      expect(await findRoute(dir, route.id)).toMatchObject({ id: route.id, trial: true, ticket: 7, users: [AGENT] })
      expect(await findRoute(dir, 'f'.repeat(20))).toBeUndefined()
    })

    it('keeps the status transitions of tickets, once each', async () => {
      const entry = buildStatusRecord({ ticket: 1067, status: 'In progress', at: at(0) })
      await appendEntry(dir, entry)
      await appendEntry(dir, entry)
      const state = await readLedger(dir)
      expect(state.statuses).toEqual([entry])
      expect(entry.status).toBe('in progress')
    })

    it('does not let a malformed route or status line into the history', () => {
      const entries: LedgerEntry[] = [buildStatusRecord({ ticket: 1, status: 'Done', at: at(0) })]
      expect(() => buildStatusRecord({ ticket: 0, status: 'Done' })).toThrow(LedgerValidationError)
      expect(() => buildRouteRecord({ taskKind: 'tests', provider: 'gemini-cli' as never, tier: 'build', trial: false })).toThrow('provider')
      expect(foldLedger(entries).statuses).toHaveLength(1)
    })
  })

  // FR-MAH-021: the provider list is the one the profiles declare, so a route and a run for Kimi Code are as valid as any other
  describe('Kimi Code, a routed agent with no capture hook', () => {
    const kimiRun = (overrides: Partial<RunInput> = {}) => run({ host: 'manual', provider: 'kimi', tier: 'build', model: 'k3.1-pro', effort: 'high', ...overrides })

    it('keeps a route record for kimi and the run that echoed it, and replays them', async () => {
      const route = buildRouteRecord({ taskKind: 'multi-file-feature', provider: 'kimi', tier: 'build', trial: false, ticket: 1286, complexity: 'medium', now: new Date(T0) })
      expect(route).toMatchObject({ provider: 'kimi', tier: 'build', ticket: 1286 })
      const claimed = buildRunRecord(kimiRun({ route: route.id }))
      await writeFile(join(dir, 'delegations.jsonl'), `${[route, claimed].map((entry) => JSON.stringify(entry)).join('\n')}\n`)
      const state = await readLedger(dir)
      expect(state.skipped).toBe(0)
      expect(state.routes).toEqual([{ ...route, consumedBy: claimed.id }])
      expect(state.runs[0]).toMatchObject({ provider: 'kimi', host: 'manual', tier: 'build', candidate: { model: 'k3.1-pro', effort: 'high' }, route: route.id })
      expect(await findRoute(dir, route.id)).toMatchObject({ id: route.id, provider: 'kimi' })
    })

    it('leaves a Kimi model without a cost, never a guess, until the project declares its rate', () => {
      expect(buildRunRecord(kimiRun()).cost).toBeNull()
      expect(buildRunRecord(kimiRun(), { prices: { 'k3.1-pro': { input: '1.00', output: '2.00' } } }).cost).toEqual({ amount: '0.14000000', currency: 'USD' })
    })

    it('has no capture hook, so no run names kimi as its host: the session records it by hand', () => {
      expect(() => buildRunRecord(kimiRun({ host: 'kimi' as never }))).toThrow('host must be claude-code, codex, manual')
      expect(buildRunRecord(kimiRun()).host).toBe('manual')
    })

    it('still refuses a provider that is not routed, and names the routed ones', () => {
      expect(() => buildRunRecord(kimiRun({ provider: 'kimi-code' }))).toThrow('provider must be a routed coding agent (claude-code, codex, kimi)')
      expect(() => buildRouteRecord({ taskKind: 'tests', provider: 'kimi-code' as never, tier: 'build', trial: false })).toThrow('provider must be a routed coding agent (claude-code, codex, kimi)')
    })
  })

  describe('where the ledger lives', () => {
    const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd, env: cleanEnv })).stdout.trim()

    it('resolves to the common Git directory from a linked worktree, so every ticket worktree shares one history', async () => {
      const repo = await realpath(dir)
      await git(repo, 'init', '-q', '-b', 'main')
      await git(repo, 'config', 'user.email', 'test@example.com')
      await git(repo, 'config', 'user.name', 'Test')
      await writeFile(join(repo, 'a.txt'), 'a')
      await git(repo, 'add', 'a.txt')
      await git(repo, 'commit', '-q', '-m', 'init')
      const linked = join(repo, '..', `${join(repo).split('/').pop()}-linked`)
      await git(repo, 'worktree', 'add', '-q', '-b', 'feature/x', linked)
      try {
        const fromPrimary = await resolveLedgerDir(repo)
        const fromLinked = await resolveLedgerDir(linked)
        expect(fromPrimary).toBe(join(repo, '.git', 'saasfoundry'))
        expect(fromLinked).toBe(fromPrimary)
        await appendRun(fromLinked!, buildRunRecord(run()))
        expect((await readLedger(fromPrimary!)).runs).toHaveLength(1)
      } finally {
        await rm(linked, { recursive: true, force: true })
      }
    })

    it('has no ledger outside a Git checkout', async () => {
      expect(await resolveLedgerDir(await mkdtemp(join(tmpdir(), 'sf-no-git-')))).toBeUndefined()
    })
  })
})
