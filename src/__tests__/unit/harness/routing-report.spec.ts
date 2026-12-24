import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { appendCaptureError } from '../../../harness/capture-errors'
import { CLAUDE_CAPTURE_HOOKS } from '../../../harness/delegation-hooks'
import { agentToken, buildRunRecord, buildStatusRecord, foldLedger, VERSION_UNKNOWN_REF, type LedgerRun } from '../../../harness/delegation-ledger'
import { resolveAdjustPolicy, type RoutingAdjustConfig } from '../../../harness/routing-adjust-config'
import type { RoutingOverrides } from '../../../harness/routing-grid'
import { emptyLocalRouting, type LocalRouting } from '../../../harness/routing-local'
import { buildRoutingReport, renderRoutingReport, REPORT_VERSION } from '../../../harness/routing-report'
import type { RoutingState } from '../../../harness/routing-runtime'
import { history, one, runs, sequence, T0, type RunSpec } from '../../helpers/ledger-runs'
import { PINNED } from '../../helpers/pinned-grid'

const NOW = new Date('2026-10-20T08:00:00.000Z')
const evidence = {
  rule: '3 failures in the last 10 rated runs (threshold 3 of 10)',
  from: { tier: 'build', candidate: 'a/b' },
  to: { tier: 'fix', candidate: 'c/d' },
  window: { rated: 10, successes: 7, failures: 3 },
  expectedFeatureCost: { from: '1.428572', to: null, currency: 'USD' as const },
  durationP95Ms: { from: null, to: null },
  runs: []
}

describe('sf agents routing report (#1035, AC-3)', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-report-'))
  })
  afterEach(async () => rm(root, { recursive: true, force: true }))

  const state = (
    all: LedgerRun[],
    extra: { local?: LocalRouting; shared?: RoutingOverrides; agents?: RoutingState['project']['agents']; adjust?: RoutingAdjustConfig; statuses?: RoutingState['ledger']['statuses'] } = {}
  ): RoutingState => {
    const policy = resolveAdjustPolicy(extra.adjust)
    return {
      root,
      dir: undefined,
      project: { agents: extra.agents ?? ['claude-code'], routing: extra.shared, policy, decision: { routing: extra.shared, policy, source: 'shipped', branch: null, invalid: null, differs: false } },
      ledger: { runs: all, routes: [], statuses: extra.statuses ?? [], skipped: 0, unmatchedSignals: 0 },
      local: extra.local ?? emptyLocalRouting()
    }
  }
  const probe = (runnable: boolean) => async () => runnable

  it('has a stable, versioned envelope', async () => {
    const report = await buildRoutingReport(state([]), NOW, { probe: probe(true) })
    expect(REPORT_VERSION).toBe(3)
    expect(Object.keys(report)).toEqual([
      'reportVersion',
      'generatedAt',
      'ledger',
      'policy',
      'unpricedModels',
      'costs',
      'capture',
      'captureErrors',
      'kinds',
      'tickets',
      'localAdjustments',
      'holds',
      'staleTierAgents'
    ])
    expect(report).toMatchObject({
      reportVersion: 3,
      generatedAt: NOW.toISOString(),
      ledger: { runs: 0, stops: 0, rated: 0, censored: 0, interim: 0, leftover: 0, manual: 0, unattributed: 0, versionUnknown: 0, skippedLines: 0, unmatchedSignals: 0 },
      costs: { estimated: [], repriced: { runs: 0, recorded: null, read: null } },
      kinds: [],
      tickets: { byComplexity: [], perTicket: [] },
      localAdjustments: [],
      holds: [],
      staleTierAgents: []
    })
    // The policy in force is shown without the prices, which are listed by model name
    expect(Object.keys(report.policy).sort()).toEqual([
      'costBand',
      'declaredPrices',
      'deescalateFailures',
      'deescalateSuccesses',
      'enabled',
      'escalateFailures',
      'escalateOf',
      'maxDurationMs',
      'trialCooldownDays',
      'trialShare',
      'window'
    ])
  })

  describe('per task kind and tier', () => {
    const costs = Array.from({ length: 20 }, (_, index) => index + 1)

    it('counts the runs, the success rate and the p95 cost and duration of each tier', async () => {
      const build = costs.map((cost, index) => one({ tier: 'build', cost: `${cost}.00000000`, durationMs: (index + 1) * 1000, outcome: index < 15 ? 'success' : 'fail' }))
      const trial = runs(4, { tier: 'edit', trial: true, cost: '0.20000000', durationMs: 30_000 })
      const report = await buildRoutingReport(state(history(build, trial)), NOW, { probe: probe(true) })
      expect(report.kinds).toHaveLength(1)
      const [kind] = report.kinds
      expect(kind).toMatchObject({ kind: 'multi-file-feature', provider: 'claude-code', routedTier: 'build', source: 'shipped' })
      expect(kind.tiers.map((row) => row.tier)).toEqual(['edit', 'build'])
      expect(kind.tiers[1]).toMatchObject({
        tier: 'build',
        candidate: { model: 'claude-sonnet-5-5', effort: 'xhigh' },
        runs: 20,
        rated: 20,
        censored: 0,
        successes: 15,
        failures: 5,
        successRate: 0.75,
        trialRuns: 0,
        // nearest-rank p95 of twenty values is the nineteenth
        cost: { priced: 20, mean: '10.500000', median: '10.000000', p95: '19.000000' },
        durationMs: { median: 10_000, p95: 19_000 }
      })
      expect(kind.tiers[0]).toMatchObject({ tier: 'edit', runs: 4, successRate: 1, trialRuns: 4, cost: { p95: '0.200000' } })
    })

    it('shows the expected feature cost of a tier, failures included, with the next tier up as what a failure triggers', async () => {
      const report = await buildRoutingReport(state(history(sequence('sssssssfff', { tier: 'build', cost: '1.00000000' }), runs(5, { tier: 'fix', cost: '4.00000000' }))), NOW, { probe: probe(true) })
      const rows = Object.fromEntries(report.kinds[0].tiers.map((row) => [row.tier, row]))
      // 1 + 0.3 x 4 = 2.2: a failure is paid once, at the tier above; the fix tier always succeeds at $4
      expect(rows.build.expectedFeatureCost).toBe('2.200000')
      expect(rows.fix.expectedFeatureCost).toBe('4.000000')
    })

    it('keeps a run that has no verdict out of the rates and shows it as censored', async () => {
      const all = history(runs(4), runs(3, { outcome: 'outcome-unknown' }), runs(1, { outcome: 'cancelled' }), runs(1, { outcome: 'candidate-unavailable' }))
      const report = await buildRoutingReport(state(all), NOW, { probe: probe(true) })
      expect(report.kinds[0].tiers[0]).toMatchObject({ runs: 9, rated: 4, censored: 5, successRate: 1 })
      expect(report.ledger).toMatchObject({ runs: 9, rated: 4, censored: 5 })
    })

    it('counts a run without a task kind in the ledger totals and in no row', async () => {
      const report = await buildRoutingReport(state(history(runs(3), runs(2, { kind: null }))), NOW, { probe: probe(true) })
      expect(report.ledger).toMatchObject({ runs: 5, unattributed: 2, censored: 2 })
      expect(report.kinds).toHaveLength(1)
      expect(report.kinds[0].tiers[0].runs).toBe(3)
    })

    it('keeps the two coding agents apart and orders the rows by kind, agent and ladder', async () => {
      const all = history(runs(2, { kind: 'tests', provider: 'codex' }), runs(2, { kind: 'bug-fix', tier: 'fix' }), runs(2, { kind: 'tests' }))
      const report = await buildRoutingReport(state(all, { agents: ['claude-code', 'codex'] }), NOW, { probe: probe(true) })
      expect(report.kinds.map((row) => [row.kind, row.provider])).toEqual([
        ['bug-fix', 'claude-code'],
        ['tests', 'claude-code'],
        ['tests', 'codex']
      ])
    })

    // FR-MAH-021: a run recorded by hand for Kimi Code is a row of its own, on the Kimi tier, never mixed into another agent's
    it('lists the runs recorded for kimi as their own rows, with the tier Kimi is routed to', async () => {
      // Kimi has no price in the catalogue: its runs carry no cost, and the report says which model ran unpriced
      const kimi = { provider: 'kimi', host: 'manual', model: 'k3.1-pro', effort: 'high', cost: null } as const
      const all = history(runs(2, { kind: 'tests', ...kimi }), runs(2, { kind: 'tests' }))
      const report = await buildRoutingReport(state(all, { agents: ['claude-code', 'kimi'] }), NOW, { probe: probe(true) })
      expect(report.kinds.map((row) => [row.kind, row.provider, row.routedTier, row.source])).toEqual([
        ['tests', 'claude-code', 'build', 'shipped'],
        ['tests', 'kimi', 'build', 'shipped']
      ])
      expect(report.kinds[0].tiers).toMatchObject([{ tier: 'build', candidate: { model: 'claude-sonnet-5-5', effort: 'xhigh' }, runs: 2, rated: 2 }])
      expect(report.kinds[1].tiers).toMatchObject([{ tier: 'build', candidate: { model: 'k3.1-pro', effort: 'high' }, runs: 2, rated: 2, cost: { priced: 0 } }])
      expect(report.unpricedModels).toEqual(['k3.1-pro'])
    })

    it('says which tier the kind is routed to and where that choice comes from', async () => {
      const local: LocalRouting = { ...emptyLocalRouting(), kinds: { 'multi-file-feature': { 'claude-code': { tier: 'fix', from: 'build', action: 'escalate', at: NOW.toISOString(), evidence } } } }
      const report = await buildRoutingReport(state(history(runs(2, { tier: 'build' }), runs(2, { tier: 'fix' })), { local }), NOW, { probe: probe(true) })
      expect(report.kinds[0]).toMatchObject({ routedTier: 'fix', source: 'auto' })
      expect(report.kinds[0].tiers.map((row) => row.tier)).toEqual(['build', 'fix'])
    })

    it('counts a resumed agent once: its stops are one delegation, whose cost is theirs together', async () => {
      const agent = agentToken('a1')
      const stop = (eventKey: string, from: number, to: number, minutes: number, extra: Partial<Parameters<typeof buildRunRecord>[0]> = {}) =>
        buildRunRecord({
          host: 'claude-code',
          provider: 'claude-code',
          tier: 'build',
          taskKind: 'multi-file-feature',
          model: 'claude-sonnet-5-5',
          effort: 'xhigh',
          eventKey,
          agentId: agent,
          segment: { from, to },
          at: new Date(NOW.getTime() + minutes * 60_000).toISOString(),
          durationMs: 10_000,
          tokens: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
          outcome: 'pass',
          checks: ['type-check'],
          ...extra
        })
      const fold = foldLedger([stop('one', 0, 10, 0), stop('two', 10, 20, 30)])
      const report = await buildRoutingReport({ ...state(fold.runs), ledger: fold }, NOW, { probe: probe(true) })
      expect(report.ledger).toMatchObject({ runs: 1, stops: 2, rated: 1 })
      expect(report.kinds[0].tiers[0]).toMatchObject({ runs: 1, cost: { priced: 1, mean: '4.000000' }, durationMs: { median: 20_000, p95: 20_000 } })
      expect(renderRoutingReport(report)).toContain('1 further stop of resumed agents are counted in their delegation.')
    })

    // The report and the adjustment read the same fold: an agent whose latest stop is interim is a failure in neither (#1241)
    it('counts a delegation whose latest stop is interim as censored, never as the verdict an earlier stop gave', async () => {
      const agent = agentToken('a2')
      const stop = (eventKey: string, from: number, to: number, minutes: number, extra: Partial<Parameters<typeof buildRunRecord>[0]> = {}) =>
        buildRunRecord({
          host: 'claude-code',
          provider: 'claude-code',
          tier: 'fix',
          taskKind: 'bug-fix',
          model: 'claude-opus-5-5',
          effort: 'medium',
          eventKey,
          agentId: agent,
          segment: { from, to },
          at: new Date(NOW.getTime() + minutes * 60_000).toISOString(),
          durationMs: 10_000,
          tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
          ...extra
        })
      const fold = foldLedger([stop('one', 0, 10, 0, { outcome: 'fail', checks: ['type-check'] }), stop('two', 10, 20, 5, { evidenceRefs: ['interim-stop'] })])
      const report = await buildRoutingReport({ ...state(fold.runs), ledger: fold }, NOW, { probe: probe(true) })
      expect(report.ledger).toMatchObject({ runs: 1, stops: 2, rated: 0, censored: 1, interim: 1, leftover: 0 })
      expect(renderRoutingReport(report)).toContain('1 delegation is still at an interim stop')
      expect(renderRoutingReport(report)).not.toContain('handed back pass or fail')
    })

    // #1449: a hand-back sent with a monitor still armed kept the agent alive; the report says so rather than staying silent
    it('counts a pass or fail handed back while background work of the agent still ran, apart from the other interim stops', async () => {
      const stop = (agent: string, evidenceRefs: string[]) =>
        buildRunRecord({
          host: 'claude-code',
          provider: 'claude-code',
          tier: 'fix',
          taskKind: 'bug-fix',
          model: 'claude-opus-5-5',
          effort: 'medium',
          eventKey: `stop-${agent}`,
          agentId: agentToken(agent),
          segment: { from: 0, to: 10 },
          at: NOW.toISOString(),
          evidenceRefs
        })
      const fold = foldLedger([
        stop('left-pass', ['interim-stop', 'background-work-running', 'interim-verdict-pass']),
        stop('left-fail', ['interim-stop', 'background-work-running', 'interim-verdict-fail']),
        // still waiting, and said so: not a leftover
        stop('pending', ['interim-stop', 'background-work-running']),
        // a verdict on a host that lists no tasks cannot be judged a leftover
        stop('no-list', ['interim-stop', 'interim-verdict-pass'])
      ])
      const report = await buildRoutingReport({ ...state(fold.runs), ledger: fold }, NOW, { probe: probe(true) })
      expect(report.ledger).toMatchObject({ runs: 4, interim: 4, leftover: 2, rated: 0 })
      const text = renderRoutingReport(report)
      expect(text).toContain('2 of them handed back pass or fail while background work of its own still ran')
      expect(text).toContain('the session stops the task of an agent that did not (Claude Code: TaskStop)')
    })
  })

  // #1524: a failure a shared blocker caused is censored, and the report says how many, and how many claims did not hold
  describe('the failures a shared blocker caused', () => {
    const run = (agent: string, evidenceRefs: string[], outcome: string | null) =>
      buildRunRecord({
        host: 'claude-code',
        provider: 'claude-code',
        tier: 'build',
        taskKind: 'multi-file-feature',
        model: 'claude-sonnet-5-5',
        effort: 'xhigh',
        eventKey: `blocked-${agent}`,
        agentId: agentToken(agent),
        segment: { from: 0, to: 10 },
        at: NOW.toISOString(),
        outcome,
        evidenceRefs
      })

    it('counts them apart from the claims that did not hold, which stay failures', async () => {
      const fold = foldLedger([
        run('excused', ['shared-blocker:41'], null),
        run('excused-too', ['shared-blocker:41'], null),
        run('claimed', ['shared-blocker-unverified:42:not-filed'], 'fail'),
        run('plain', [], 'fail')
      ])
      const report = await buildRoutingReport({ ...state(fold.runs), ledger: fold }, NOW, { probe: probe(true) })
      expect(report.ledger).toMatchObject({ rated: 2, censored: 2, blockerExcused: 2, blockerUnverified: 1 })
      const text = renderRoutingReport(report)
      expect(text).toContain('2 delegations blocked by a shared blocker are censored, not failed')
      expect(text).toContain('1 claim of a shared blocker did not hold against what this clone filed, and stays a failure')
    })

    it('counts a delegation once, and not at all once it went past the blocker', async () => {
      const stops = (agent: string, ...each: { evidenceRefs: string[]; outcome: string | null }[]) =>
        each.map(({ evidenceRefs, outcome }, index) => ({
          ...run(`${agent}-${index}`, evidenceRefs, outcome),
          agentId: agentToken(agent),
          segment: { from: index * 10, to: (index + 1) * 10 }
        }))
      const excused = { evidenceRefs: ['shared-blocker:41'], outcome: null }
      const refused = { evidenceRefs: ['shared-blocker-unverified:41:not-filed'], outcome: 'validation-failed' }
      const passed = { evidenceRefs: [], outcome: 'success' }
      const fold = foldLedger([...stops('twice', excused, excused), ...stops('resumed', excused, passed), ...stops('early', refused, passed), ...stops('proven', refused, excused)])
      const report = await buildRoutingReport({ ...state(fold.runs), ledger: fold }, NOW, { probe: probe(true) })
      expect(report.ledger).toMatchObject({ blockerExcused: 2, blockerUnverified: 0 })
    })

    it('says nothing of them when there are none', async () => {
      const report = await buildRoutingReport(state([]), NOW, { probe: probe(true) })
      expect(report.ledger).toMatchObject({ blockerExcused: 0, blockerUnverified: 0 })
      expect(renderRoutingReport(report)).not.toContain('shared blocker')
    })
  })

  describe('per ticket, by complexity', () => {
    const ticket = (number: number, complexity: 'bug' | 'low' | 'medium' | 'complex', costs: (string | null)[], extra: RunSpec = {}) =>
      costs.map((cost, index) => one({ ticket: number, complexity, cost, durationMs: 60_000, at: new Date(T0 + (number * 1000 + index) * 60_000).toISOString(), ...extra }))

    it('gives the median and p95 of the cost and the active time of the delegations of each ticket', async () => {
      const all = history(ticket(1, 'bug', ['0.50000000']), ticket(2, 'medium', ['1.00000000', '1.00000000']), ticket(3, 'medium', ['5.00000000']), ticket(4, 'complex', ['2.00000000', '3.00000000']))
      const report = await buildRoutingReport(state(all), NOW, { probe: probe(true) })
      expect(report.tickets.byComplexity.map((row) => [row.complexity, row.tickets])).toEqual([
        ['bug', 1],
        ['medium', 2],
        ['complex', 1]
      ])
      const medium = report.tickets.byComplexity.find((row) => row.complexity === 'medium')!
      expect(medium).toMatchObject({
        tickets: 2,
        withCost: 2,
        cost: { tickets: 2, median: '2.000000', p95: '5.000000' },
        incompleteCost: { tickets: 0, median: null },
        // delegations of 60 s each: two for one ticket, one for the other
        delegationMs: { median: 60_000, p95: 120_000 },
        runs: { median: 1, p95: 2 }
      })
      expect(report.tickets.byComplexity.find((row) => row.complexity === 'complex')).toMatchObject({ cost: { median: '5.000000', p95: '5.000000' } })
    })

    it('keeps a ticket with an unpriced delegation out of the medians and shows it apart, as a lower bound', async () => {
      const all = history(ticket(1, 'complex', ['2.00000000']), ticket(2, 'complex', ['4.00000000']), ticket(7, 'complex', ['9.00000000', null], { nature: 'user-facing' }))
      const report = await buildRoutingReport(state(all), NOW, { probe: probe(true) })
      const complex = report.tickets.byComplexity[0]
      expect(complex).toMatchObject({ tickets: 3, withCost: 2, cost: { tickets: 2, median: '2.000000', p95: '4.000000' }, incompleteCost: { tickets: 1, median: '9.000000' } })
      expect(report.tickets.perTicket.find((row) => row.ticket === 7)).toMatchObject({ runs: 2, cost: '9.000000', costComplete: false, failures: 0 })
      expect(renderRoutingReport(report)).toContain('(+1 with an unpriced delegation, from $9)')
    })

    it('shows how long a ticket took from the recorded status transitions: first In progress to first Human testing, In review when it skips testing', async () => {
      const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000).toISOString()
      const statuses = [
        buildStatusRecord({ ticket: 1, status: 'In progress', at: at(0) }),
        buildStatusRecord({ ticket: 1, status: 'AI testing', at: at(2) }),
        buildStatusRecord({ ticket: 1, status: 'Human testing', at: at(3) }),
        buildStatusRecord({ ticket: 1, status: 'In progress', at: at(5) }),
        buildStatusRecord({ ticket: 2, status: 'In progress', at: at(10) }),
        buildStatusRecord({ ticket: 2, status: 'In review', at: at(11) }),
        buildStatusRecord({ ticket: 3, status: 'In progress', at: at(1) })
      ]
      const all = history(ticket(1, 'medium', ['1.00000000']), ticket(2, 'medium', ['1.00000000']), ticket(3, 'medium', ['1.00000000']), ticket(4, 'medium', ['1.00000000']))
      const report = await buildRoutingReport(state(all, { statuses }), NOW, { probe: probe(true) })
      const byTicket = Object.fromEntries(report.tickets.perTicket.map((row) => [row.ticket, row.ticketMs]))
      expect(byTicket).toEqual({ 1: 3 * 3_600_000, 2: 3_600_000, 3: null, 4: null })
      expect(report.tickets.byComplexity[0].ticketMs).toEqual({ median: 3_600_000, p95: 3 * 3_600_000 })
    })

    it('counts a resumed agent once and its stops together', async () => {
      const agent = agentToken('a2')
      const stop = (eventKey: string, from: number, to: number, minutes: number) =>
        buildRunRecord({
          host: 'claude-code',
          provider: 'claude-code',
          tier: 'build',
          taskKind: 'multi-file-feature',
          ticket: 8,
          complexity: 'low',
          model: 'claude-sonnet-5-5',
          effort: 'xhigh',
          eventKey,
          agentId: agent,
          segment: { from, to },
          at: new Date(NOW.getTime() + minutes * 60_000).toISOString(),
          durationMs: 30_000,
          tokens: { input: 500_000, output: 0, cacheRead: 0, cacheWrite: 0 },
          outcome: 'pass',
          checks: ['type-check']
        })
      const fold = foldLedger([stop('a', 0, 5, 0), stop('b', 5, 9, 90)])
      const report = await buildRoutingReport({ ...state(fold.runs), ledger: fold }, NOW, { probe: probe(true) })
      expect(report.tickets.perTicket).toEqual([expect.objectContaining({ ticket: 8, runs: 1, cost: '2.000000', costComplete: true, delegationMs: 60_000 })])
    })

    it('reports the last tickets first', async () => {
      const first = one({ ticket: 1, complexity: 'low', durationMs: 60_000, at: '2026-10-02T10:01:00.000Z' })
      const second = one({ ticket: 1, complexity: 'low', durationMs: 60_000, at: '2026-10-02T10:11:00.000Z' })
      const other = one({ ticket: 2, complexity: 'low', at: '2026-10-03T10:00:00.000Z' })
      const report = await buildRoutingReport(state(history([first, second, other])), NOW, { probe: probe(true) })
      expect(report.tickets.perTicket.map((row) => row.ticket)).toEqual([2, 1])
      expect(report.tickets.perTicket[1]).toMatchObject({ delegationMs: 120_000 })
    })

    it('puts a ticket whose complexity nobody said under unknown', async () => {
      const report = await buildRoutingReport(state([one({ ticket: 9 })]), NOW, { probe: probe(true) })
      expect(report.tickets.byComplexity).toEqual([expect.objectContaining({ complexity: null, tickets: 1 })])
    })
  })

  describe('what it says it cannot know', () => {
    it('lists the models that ran without a price, whose runs have no cost', async () => {
      const report = await buildRoutingReport(state(history(runs(2, { provider: 'codex', tier: 'build', model: 'gpt-6.1-sol', cost: null }), runs(2))), NOW, { probe: probe(true) })
      expect(report.unpricedModels).toEqual(['gpt-6.1-sol'])
      expect(renderRoutingReport(report)).toContain('Unpriced: gpt-6.1-sol')
    })

    it('says whether the hooks that capture the delegations are declared and can run for each declared agent', async () => {
      await mkdir(join(root, '.claude'), { recursive: true })
      await writeFile(join(root, '.claude', 'settings.json'), JSON.stringify({ hooks: CLAUDE_CAPTURE_HOOKS }))
      const agents = ['claude-code', 'codex', 'gemini-cli'] as RoutingState['project']['agents']
      expect((await buildRoutingReport(state([], { agents }), NOW, { probe: probe(true) })).capture).toEqual([
        { agent: 'claude-code', state: 'enforced' },
        { agent: 'codex', state: 'missing' },
        { agent: 'gemini-cli', state: 'not-enforced' }
      ])
      expect((await buildRoutingReport(state([], { agents }), NOW, { probe: probe(false) })).capture[0]).toEqual({ agent: 'claude-code', state: 'declared-not-runnable' })
    })

    // #1105 — a hook that fails leaves no other trace: the report says how many delegations it may have lost
    it('counts the capture errors of the last 7 days, names the last one, and says none when the log is empty', async () => {
      const dir = join(root, 'saasfoundry')
      const withDir = { ...state([]), dir }
      const empty = await buildRoutingReport(withDir, NOW, { probe: probe(true) })
      expect(empty.captureErrors).toEqual({ count: 0, since: '2026-10-13T08:00:00.000Z' })
      expect(renderRoutingReport(empty)).toContain('Capture errors: none in 7 days.')

      const day = 86_400_000
      await appendCaptureError(dir, { host: 'claude-code', event: 'SubagentStop', stage: 'payload', message: 'old' }, () => new Date(NOW.getTime() - 9 * day))
      await appendCaptureError(dir, { host: 'claude-code', event: 'SubagentStop', stage: 'ledger', message: 'the ledger is locked by another process' }, () => new Date(NOW.getTime() - 2 * day))
      await appendCaptureError(dir, { host: 'codex', event: 'SubagentStop', stage: 'adjustment', message: 'the routing adjustment was skipped' }, () => new Date(NOW.getTime() - day))
      const report = await buildRoutingReport(withDir, NOW, { probe: probe(true) })
      expect(report.captureErrors).toMatchObject({ count: 2, last: { stage: 'adjustment', message: 'the routing adjustment was skipped' } })
      expect(renderRoutingReport(report)).toContain('Capture errors: 2 in 7 days (last 2026-10-19, adjustment: the routing adjustment was skipped).')
    })

    it('reports no capture error outside a Git checkout, which has no log to read', async () => {
      const report = await buildRoutingReport(state([]), NOW, { probe: probe(true) })
      expect(report.captureErrors).toEqual({ count: 0, since: '2026-10-13T08:00:00.000Z' })
    })

    it('lists the local moves nobody promoted yet, with the figure that justified each and the tier agents that fell behind', async () => {
      const local: LocalRouting = { ...emptyLocalRouting(), kinds: { 'multi-file-feature': { 'claude-code': { tier: 'fix', from: 'build', action: 'escalate', at: NOW.toISOString(), evidence } } } }
      const report = await buildRoutingReport(state(runs(3), { local }), NOW, { probe: probe(true) })
      expect(report.localAdjustments).toEqual([
        {
          kind: 'multi-file-feature',
          provider: 'claude-code',
          tier: 'fix',
          from: 'build',
          action: 'escalate',
          at: NOW.toISOString(),
          rule: evidence.rule,
          expectedFeatureCost: { from: '1.428572', to: null },
          estimatedCosts: [],
          // The recorded candidates are not the ones the tiers run now (FR-AEX-020): the report says so
          replaced: [
            { tier: 'build', was: 'a/b', now: 'sonnet/xhigh' },
            { tier: 'fix', was: 'c/d', now: 'opus/medium' }
          ]
        }
      ])
      expect(renderRoutingReport(report)).toContain('Made on other candidates: build ran a/b then and runs sonnet/xhigh now, fix ran c/d then and runs opus/medium now.')
      expect(report.staleTierAgents).toHaveLength(6)
    })

    it('lists the kinds the adjustment looked at and left where they are, with the reason', async () => {
      const local: LocalRouting = { ...emptyLocalRouting(), holds: { 'multi-file-feature': { 'claude-code': { reason: 'top-of-ladder', since: NOW.toISOString() } } } }
      const report = await buildRoutingReport(state(runs(3), { local }), NOW, { probe: probe(true) })
      expect(report.holds).toEqual([expect.objectContaining({ kind: 'multi-file-feature', provider: 'claude-code', reason: 'top-of-ladder', since: NOW.toISOString() })])
      expect(renderRoutingReport(report)).toContain('multi-file-feature (claude-code): top-of-ladder since 2026-10-20')
    })
  })

  // FR-AEX-017 (AC-5): the figures are about a version, and the report says which one a tier runs now
  describe('by version (#1517)', () => {
    const ALIASES: RoutingOverrides = { tiers: { build: { 'claude-code': { model: 'sonnet', effort: 'xhigh' } } } }
    const unknown = (spec: RunSpec = {}): LedgerRun => {
      const run = one(spec)
      return { ...run, evidenceRefs: [...run.evidenceRefs, VERSION_UNKNOWN_REF] }
    }
    const buildRow = async (all: LedgerRun[], shared?: RoutingOverrides) => {
      const report = await buildRoutingReport(state(all, { shared }), NOW, { probe: probe(true) })
      return { report, row: report.kinds[0].tiers.find((entry) => entry.tier === 'build')! }
    }
    // TC-AEX-016: ten runs of 5.5 with three failures, then three passing runs of 5.6, which take the version over
    const afterAnUpdate = () => history(sequence('sssssssfff', { cost: '1.00000000' }), runs(3, { model: 'claude-sonnet-5-6', cost: '2.00000000' }))

    it('groups the runs of a tier by the exact version, in the order they first ran, and names the one in use', async () => {
      const { row } = await buildRow(afterAnUpdate(), ALIASES)
      expect(row).toMatchObject({ tier: 'build', runs: 13, currentVersion: 'claude-sonnet-5-6' })
      expect(row.versions.map((entry) => [entry.version, entry.current, entry.runs, entry.successes, entry.failures])).toEqual([
        ['claude-sonnet-5-5', false, 10, 7, 3],
        ['claude-sonnet-5-6', true, 3, 3, 0]
      ])
      expect(row.versions[1]).toMatchObject({ successRate: 1, cost: { priced: 3, p95: '2.000000' } })
    })

    it('names the pinned model as the current version while a tier pins one, and still lists the others apart', async () => {
      const { row } = await buildRow(afterAnUpdate(), PINNED)
      expect(row.currentVersion).toBe('claude-sonnet-5-5')
      expect(row.versions.map((entry) => [entry.version, entry.current])).toEqual([
        ['claude-sonnet-5-5', true],
        ['claude-sonnet-5-6', false]
      ])
      // A pinned tier has no takeover: the model it names is its window, as it always was
      expect(row.versions.map((entry) => entry.windowSince)).toEqual([null, null])
    })

    it('keeps the newer version in use when one or two runs of the older version come after it, and says where its window starts', async () => {
      for (const odd of [1, 2]) {
        const { row } = await buildRow(history(afterAnUpdate(), runs(odd, { model: 'claude-sonnet-5-5', cost: '1.00000000' })), ALIASES)
        expect(row.currentVersion).toBe('claude-sonnet-5-6')
        expect(row.versions.map((entry) => [entry.version, entry.current, entry.runs])).toEqual([
          ['claude-sonnet-5-5', false, 10 + odd],
          ['claude-sonnet-5-6', true, 3]
        ])
      }
    })

    it('says since when the version in use holds the window: the first of the three runs that took it over, and nothing for the first version', async () => {
      const all = afterAnUpdate()
      const { row } = await buildRow(all, ALIASES)
      expect(row.versions.map((entry) => entry.windowSince)).toEqual([null, all[10].at])
      // Back to the older version on three runs in a row: it is the one in use, from the first of them, and the other one is listed as it was
      const back = history(all, runs(3, { model: 'claude-sonnet-5-5', cost: '1.00000000' }))
      const returned = await buildRow(back, ALIASES)
      expect(returned.row.currentVersion).toBe('claude-sonnet-5-5')
      expect(returned.row.versions.map((entry) => [entry.version, entry.current, entry.windowSince])).toEqual([
        ['claude-sonnet-5-5', true, back[13].at],
        ['claude-sonnet-5-6', false, null]
      ])
    })

    it('lists the versions by the run they first appeared at, not by their name: a version never seen before an older one is last', async () => {
      const all = history(runs(3, { model: 'claude-sonnet-5-6', cost: '1.00000000' }), runs(3, { model: 'claude-sonnet-5-5', cost: '1.00000000' }))
      const { row } = await buildRow(all, ALIASES)
      expect(row.versions.map((entry) => [entry.version, entry.current])).toEqual([
        ['claude-sonnet-5-6', false],
        ['claude-sonnet-5-5', true]
      ])
    })

    it('lists a line that holds a raw cloud id as a version nobody can name, under either grid', async () => {
      const all = history(runs(3, { cost: '1.00000000' }), runs(2, { model: 'us.anthropic.claude-sonnet-5-5-v1:0', cost: '1.00000000' }))
      for (const shared of [undefined, ALIASES]) {
        const { report, row } = await buildRow(all, shared)
        expect(report.ledger).toMatchObject({ runs: 5, versionUnknown: 2 })
        expect(row.versions.map((entry) => [entry.version, entry.runs])).toEqual([
          ['claude-sonnet-5-5', 3],
          [null, 2]
        ])
      }
    })

    it('measures the feature cost of the version in use over its own runs since it took over: a new version starts with nothing behind it', async () => {
      const { row } = await buildRow(afterAnUpdate(), ALIASES)
      // Three runs at $2 that succeeded: c / s = 2, not the blend of the two versions
      expect(row.expectedFeatureCost).toBe('2.000000')
      // A return to the older version: its three runs since it took over, not the ten before it left
      const back = history(afterAnUpdate(), runs(3, { model: 'claude-sonnet-5-5', cost: '4.00000000' }))
      expect((await buildRow(back, ALIASES)).row.expectedFeatureCost).toBe('4.000000')
      const pinned = await buildRow(afterAnUpdate(), PINNED)
      // 1 + 0.3 x (what the next tier up costs, never measured: c / s of the same window)
      expect(pinned.row.expectedFeatureCost).not.toBe('2.000000')
    })

    it('lists the runs that reported no version apart, last, and counts them in the ledger', async () => {
      const all = history(runs(3, { cost: '1.00000000' }), [unknown({ model: 'sonnet', cost: '1.00000000' }), unknown({ cost: null })])
      const { report, row } = await buildRow(all, ALIASES)
      expect(report.ledger).toMatchObject({ runs: 5, versionUnknown: 2 })
      expect(row.versions.map((entry) => [entry.version, entry.current, entry.runs])).toEqual([
        ['claude-sonnet-5-5', true, 3],
        [null, false, 2]
      ])
      // They are kept: their outcome is in the figures of the tier, and in no version's window
      expect(row.runs).toBe(5)
      expect(row.currentVersion).toBe('claude-sonnet-5-5')
    })

    it('does not call a family alias an unpriced model: a run that ran no known version has no model to put a price on', async () => {
      const all = history(runs(2), [unknown({ model: 'sonnet', cost: null }), unknown({ model: 'claude-sonnet-5-5', cost: null })])
      const { report } = await buildRow(all, ALIASES)
      expect(report.unpricedModels).toEqual([])
      const priced = await buildRoutingReport(state(history(runs(2), runs(2, { model: 'claude-sonnet-5-6', cost: null }))), NOW, { probe: probe(true) })
      expect(priced.unpricedModels).toEqual(['claude-sonnet-5-6'])
    })

    it('has no current version for a tier whose family nothing resolved yet, and lists what ran', async () => {
      const { row } = await buildRow([unknown({ model: 'sonnet' }), unknown({ model: 'sonnet' })], ALIASES)
      expect(row.currentVersion).toBeNull()
      expect(row.versions).toMatchObject([{ version: null, current: false, runs: 2 }])
    })

    it('shows the versions in the text a person reads, the current one marked and the unknown one named', async () => {
      const all = history(afterAnUpdate(), [unknown({ model: 'sonnet', cost: '1.00000000' })])
      const text = renderRoutingReport((await buildRow(all, ALIASES)).report)
      expect(text).toContain('Per version')
      expect(text).toMatch(/multi-file-feature\s+claude-code\s+build\s+claude-sonnet-5-5\s+10\s+70% of 10/)
      // The version that took over says since when its window runs; the first version of a tier has nothing to say (every run is its own)
      expect(text).toMatch(/multi-file-feature\s+claude-code\s+build\s+claude-sonnet-5-6 \(current, window since 2026-10-01\)\s+3\s+100% of 3/)
      const first = renderRoutingReport((await buildRow(history(runs(3, { cost: '1.00000000' })), ALIASES)).report)
      expect(first).toMatch(/build\s+claude-sonnet-5-5 \(current\)\s+3/)
      expect(first).not.toContain('window since')
      expect(text).toMatch(/multi-file-feature\s+claude-code\s+build\s+version unknown\s+1/)
      expect(text).toContain('1 delegation ran a version the host did not report')
      // Nothing to say when every run named its version
      expect(renderRoutingReport((await buildRow(afterAnUpdate(), ALIASES)).report)).not.toContain('did not report')
    })

    it('keeps the JSON a plain value: the fields are added inside the rows, and the order of the envelope is the same', async () => {
      const { report } = await buildRow(afterAnUpdate(), ALIASES)
      expect(JSON.parse(JSON.stringify(report))).toEqual(report)
      expect(Object.keys(report.kinds[0].tiers[0])).toEqual(expect.arrayContaining(['currentVersion', 'versions', 'runs', 'rated', 'expectedFeatureCost']))
      expect(Object.keys(report.kinds[0].tiers[0].versions[0])).toEqual(expect.arrayContaining(['version', 'current', 'windowSince']))
    })
  })

  // FR-AEX-018 (AC-3): an estimated cost is shown apart and names the version that was priced as another, in the text and in the JSON
  describe('a cost priced as another version (#1518)', () => {
    const E = { model: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet' }
    // A run of a version the table does not list: the line recorded no cost, the price read from its tokens is the one of the version it is priced as
    const guessed = (amount: string, spec: RunSpec = {}): LedgerRun => {
      const run = one({ ...spec, model: E.model, cost: null })
      const cost = { amount, currency: 'USD' as const }
      return { ...run, countedCost: cost, readCost: cost, estimates: [E] }
    }
    const row = async (all: LedgerRun[]) => {
      const report = await buildRoutingReport(state(all), NOW, { probe: probe(true) })
      return { report, row: report.kinds[0].tiers.find((entry) => entry.tier === 'build')! }
    }

    // Three runs of the version nobody lists take the tier over (the version in use is the one the last three runs agree on): its window is made of them
    const takeOver = (): LedgerRun[] => history(runs(3, { cost: '1.00000000' }), [guessed('3.00000000'), guessed('5.00000000'), guessed('4.00000000')])

    it('keeps the estimated costs apart from the real ones in the figures of a tier, and names the versions behind them', async () => {
      const { row: build } = await row(takeOver())
      expect(build).toMatchObject({ runs: 6, currentVersion: E.model })
      // The figures of the runs priced for their own version are what they were without the estimates
      expect(build.cost).toMatchObject({ priced: 3, mean: '1.000000', median: '1.000000', p95: '1.000000' })
      expect(build.cost.estimated).toEqual({ priced: 3, mean: '4.000000', median: '4.000000', p95: '5.000000', versions: [E] })
      // The expected feature cost of the tier stands on the version in use, which is the estimated one
      expect(build.expectedFeatureCost).toBe('4.000000')
      expect(build.expectedFeatureCostEstimates).toEqual([E])
    })

    it('does not name an estimate the feature cost of a tier does not stand on: the version in use is a listed one', async () => {
      const { row: build } = await row(history(runs(3, { cost: '1.00000000' }), [guessed('3.00000000')]))
      expect(build.cost.estimated).toMatchObject({ priced: 1, versions: [E] })
      expect(build).toMatchObject({ currentVersion: 'claude-sonnet-5-5', expectedFeatureCost: '1.000000', expectedFeatureCostEstimates: [] })
    })

    it('has no estimated figure and no estimate when every cost is a real price', async () => {
      const { report, row: build } = await row(runs(4, { cost: '1.00000000' }))
      expect(build.cost.estimated).toBeNull()
      expect(build.expectedFeatureCostEstimates).toEqual([])
      expect(report.costs.estimated).toEqual([])
    })

    it('lists each version priced as another one with its runs and what they cost, and no longer calls it unpriced', async () => {
      const { report } = await row(history(runs(2, { cost: '1.00000000' }), [guessed('3.00000000'), guessed('1.50000000')]))
      expect(report.costs.estimated).toEqual([{ version: E.model, pricedAs: E.pricedAs, family: E.family, runs: 2, cost: '4.500000' }])
      expect(report.unpricedModels).toEqual([])
      // Without the estimate the same runs are unpriced, as before: the model is listed
      const unpriced = await buildRoutingReport(state(history(runs(2, { cost: '1.00000000' }), runs(2, { model: E.model, cost: null }))), NOW, { probe: probe(true) })
      expect(unpriced.unpricedModels).toEqual([E.model])
      expect(unpriced.costs.estimated).toEqual([])
    })

    // The Agent tool's `model` parameter, or a forced variable, runs another family than the tier's: such a version stays unpriced, and the report says why
    it('names a version left unpriced because it is of another family than its tier, with its runs, in the text and in the JSON', async () => {
      const R = { model: 'claude-opus-5-7', family: 'sonnet', ofFamily: 'opus' }
      const refused = (spec: RunSpec = {}): LedgerRun => ({ ...one({ ...spec, model: R.model, cost: null }), notEstimated: [R] })
      const { report } = await row(history(runs(2, { cost: '1.00000000' }), [refused(), refused()]))
      expect(report.costs.notEstimated).toEqual([{ version: R.model, family: 'sonnet', ofFamily: 'opus', runs: 2 }])
      expect(report.costs.estimated).toEqual([])
      expect(report.unpricedModels).toEqual([R.model])
      expect(JSON.parse(JSON.stringify(report)).costs.notEstimated).toEqual(report.costs.notEstimated)
      const text = renderRoutingReport(report)
      expect(text).toContain('Not estimated: claude-opus-5-7, 2 runs of a tier that names the sonnet family.')
      expect(text).toContain('its name is of the opus family, not the sonnet one')
      expect(text).toContain('it is not priced as the newest sonnet version, so its runs stay unpriced')
      // Nothing to say when no version was left unpriced for that reason
      const none = await row(runs(2, { cost: '1.00000000' }))
      expect(none.report.costs.notEstimated).toEqual([])
      expect(renderRoutingReport(none.report)).not.toContain('Not estimated')
    })

    it('names it in the list of the unpriced models even when its stop measured no duration', async () => {
      const refused = { ...one({ model: 'claude-opus-5-7', cost: null, durationMs: null }), notEstimated: [{ model: 'claude-opus-5-7', family: 'sonnet', ofFamily: 'opus' }] }
      expect(refused.metering).toBe('partial')
      expect((await row([refused])).report.unpricedModels).toEqual(['claude-opus-5-7'])
    })

    it('says in the text which version is priced as which, shows the figure apart and marks it with a tilde', async () => {
      const text = renderRoutingReport((await row(takeOver())).report)
      expect(text).toContain('Estimated: claude-sonnet-5-7 priced as claude-sonnet-5-6 (sonnet), 3 runs, ~$12.')
      expect(text).toContain('The price table of this CLI does not list claude-sonnet-5-7')
      expect(text).toMatch(/multi-file-feature\s+claude-code\s+build \(shipped\)\s+6\s+100% of 6\s+0\s+\$1 \+ ~\$5 est\.\s+60s\s+~\$4\n/)
      expect(text).toMatch(/claude-sonnet-5-7 \(current[^)]*\)\s+3\s+100% of 3\s+0\s+~\$5 est\./)
      // A tier that is estimated all through has no real figure to show beside it
      const alone = renderRoutingReport((await row([guessed('3.00000000'), guessed('5.00000000'), guessed('4.00000000')])).report)
      expect(alone).toMatch(/build \(shipped\)\s+3\s+100% of 3\s+0\s+~\$5 est\.\s+60s\s+~\$4\n/)
    })

    it('keeps a ticket that stands on an estimate out of the medians, and counts it apart', async () => {
      const all = history(runs(2, { cost: '1.00000000', ticket: 1, complexity: 'medium' }), [guessed('6.00000000', { ticket: 2, complexity: 'medium' })])
      const { report } = await row(all)
      const [medium] = report.tickets.byComplexity
      expect(report.tickets.perTicket.map((entry) => [entry.ticket, entry.costEstimated])).toEqual([
        [2, true],
        [1, false]
      ])
      expect(medium).toMatchObject({ tickets: 2, withCost: 1, cost: { median: '2.000000' }, estimatedCost: { tickets: 1, median: '6.000000' } })
      expect(renderRoutingReport(report)).toContain('(+1 with an estimated price, ~$6 / ~$6)')
    })

    it('says so on a local move whose expected costs stand on an estimate', async () => {
      const local: LocalRouting = {
        ...emptyLocalRouting(),
        kinds: { 'multi-file-feature': { 'claude-code': { tier: 'fix', from: 'build', action: 'escalate', at: NOW.toISOString(), evidence: { ...evidence, estimatedCosts: [E] } } } }
      }
      const report = await buildRoutingReport(state(runs(3), { local }), NOW, { probe: probe(true) })
      expect(report.localAdjustments[0].estimatedCosts).toEqual([E])
      expect(renderRoutingReport(report)).toContain('Its expected costs stand on an estimated price (claude-sonnet-5-7 priced as claude-sonnet-5-6 (sonnet)).')
    })

    it('says how many delegations the prices of this CLI priced again, and what they cost before and after', async () => {
      const again = (list: LedgerRun[]) => list.map((run) => ({ ...run, recordedCost: { amount: '3.00000000', currency: 'USD' as const } }))
      const { report } = await row(history(again(runs(2, { cost: '2.00000000' })), runs(3, { cost: '1.00000000' })))
      expect(report.costs.repriced).toEqual({ runs: 2, recorded: '6.000000', read: '4.000000' })
      expect(renderRoutingReport(report)).toContain('Repriced: 2 delegations cost $6 in the lines that recorded them and $4 at the prices of this CLI.')
      // Nothing to say when the lines say what the prices say
      const same = await row(runs(3, { cost: '1.00000000' }))
      expect(same.report.costs.repriced).toEqual({ runs: 0, recorded: null, read: null })
      expect(renderRoutingReport(same.report)).not.toContain('Repriced')
    })

    it('adds its fields without changing the envelope, so a reader of the older report still reads it', async () => {
      const { report } = await row(history(runs(2, { cost: '1.00000000' }), [guessed('3.00000000')]))
      expect(JSON.parse(JSON.stringify(report))).toEqual(report)
      expect(report.reportVersion).toBe(3)
      expect(report.kinds[0].tiers[0].cost).toEqual(expect.objectContaining({ priced: expect.any(Number), mean: expect.anything(), median: expect.anything(), p95: expect.anything() }))
    })
  })

  describe('the text a person reads', () => {
    it('shows the tables, the censored count and the way to promote or undo a move', async () => {
      const local: LocalRouting = { ...emptyLocalRouting(), kinds: { 'multi-file-feature': { 'claude-code': { tier: 'fix', from: 'build', action: 'escalate', at: NOW.toISOString(), evidence } } } }
      const all = history(sequence('sssssssfff', { cost: '1.00000000', ticket: 5, complexity: 'complex' }), runs(2, { outcome: 'outcome-unknown' }))
      const text = renderRoutingReport(await buildRoutingReport(state(all, { local }), NOW, { probe: probe(true) }))
      expect(text).toContain('Delegations recorded: 12 (10 rated, 2 censored)')
      expect(text).toMatch(/kind\s+agent\s+tier\s+runs\s+success\s+censored\s+p95 cost\s+p95 time\s+feature cost/)
      expect(text).toMatch(/multi-file-feature\s+claude-code\s+build\s+12\s+70% of 10\s+2\s+\$1\s+60s/)
      expect(text).toContain('Per ticket, by complexity')
      expect(text).toContain('delegated active time')
      expect(text).toContain('Local adjustments, not promoted')
      expect(text).toContain('multi-file-feature (claude-code): build → fix, escalate on 2026-10-20.')
      expect(text).toContain('sf agents routing reset <kind>')
    })

    it('says so when nothing is recorded', async () => {
      const text = renderRoutingReport(await buildRoutingReport(state([]), NOW, { probe: probe(true) }))
      expect(text).toContain('No delegation with a route is recorded yet.')
      expect(text).toContain('No local adjustment: the routing is the shared one.')
    })

    it('says how many delegations were recorded by hand and never move the routing', async () => {
      const text = renderRoutingReport(await buildRoutingReport(state(history(runs(2), runs(2, { host: 'manual' }))), NOW, { probe: probe(true) }))
      expect(text).toContain('2 recorded by hand and never moving the routing')
    })
  })
})
