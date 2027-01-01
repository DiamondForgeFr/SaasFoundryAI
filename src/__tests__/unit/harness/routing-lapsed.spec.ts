import type { LedgerRun } from '../../../harness/delegation-ledger'
import { resolveAdjustPolicy } from '../../../harness/routing-adjust-config'
import { adjustRouting, type AdjustContext } from '../../../harness/routing-adjust'
import { resolveRoute, type RoutingOverrides, type TaskKind } from '../../../harness/routing-grid'
import { autoKindsFor, describeReplaced, emptyLocalRouting, replacedCandidates, type LocalAdjustment, type LocalLogEntry, type LocalRouting } from '../../../harness/routing-local'
import { buildRoutingReport, renderRoutingReport } from '../../../harness/routing-report'
import { routeKind, type RoutingState } from '../../../harness/routing-runtime'

import { history, sequence } from '../../helpers/ledger-runs'

/** Before the runs of the helper, which start on 2026-10-01: they are evidence gathered since the move. */
const MOVED = '2026-09-15T00:00:00.000Z'
const NOW = new Date('2026-10-20T08:00:00.000Z')

const move = (tier: string, candidate: string, from: string, fromCandidate: string): LocalAdjustment => ({
  tier,
  from,
  action: 'escalate',
  at: MOVED,
  evidence: {
    rule: '3 failures in the last 10 rated runs (threshold 3 of 10)',
    from: { tier: from, candidate: fromCandidate },
    to: { tier, candidate },
    window: { rated: 10, successes: 7, failures: 3 },
    expectedFeatureCost: { from: null, to: null, currency: 'USD' },
    durationP95Ms: { from: null, to: null },
    runs: []
  }
})

const layer = (kind: TaskKind, entry: LocalAdjustment): LocalRouting => ({
  ...emptyLocalRouting(),
  kinds: { [kind]: { 'claude-code': entry } },
  boundaries: { [kind]: { 'claude-code': entry.at } }
})

const state = (local: LocalRouting, runs: LedgerRun[] = [], shared?: RoutingOverrides): RoutingState => {
  const policy = resolveAdjustPolicy(undefined)
  return {
    root: '.',
    dir: undefined,
    project: { agents: ['claude-code'], routing: shared, policy, decision: { routing: shared, policy, source: 'shipped', branch: null, invalid: null, differs: false } },
    ledger: { runs, routes: [], statuses: [], skipped: 0, unmatchedSignals: 0 },
    local
  }
}

// What a clone recorded on the allocation of before #1520: edit ran haiku at high effort, build ran sonnet at xhigh
const former = move('build', 'claude-sonnet-5-5/xhigh', 'edit', 'claude-haiku-5-5/high')
// And a move between two tiers the change left on their family and their effort
const kept = move('plan', 'opus/high', 'fix', 'claude-opus-5-5/medium')

describe('a local move whose tiers run other candidates now (FR-AEX-014, #1520)', () => {
  const resolved = (kind: TaskKind, local: LocalRouting, shared?: RoutingOverrides) => resolveRoute(kind, 'claude-code', shared, autoKindsFor(local, 'claude-code', shared))

  it('lapses: the kind runs on the tier the grid gives it', () => {
    const local = layer('scoped-edit', former)
    expect(replacedCandidates(former, 'claude-code', undefined)).toEqual([
      { tier: 'edit', was: 'claude-haiku-5-5/high', now: 'sonnet/medium' },
      { tier: 'build', was: 'claude-sonnet-5-5/xhigh', now: 'opus/low' }
    ])
    expect(describeReplaced(replacedCandidates(former, 'claude-code', undefined))).toBe(
      'edit ran claude-haiku-5-5/high then and runs sonnet/medium now, build ran claude-sonnet-5-5/xhigh then and runs opus/low now'
    )
    expect(autoKindsFor(local, 'claude-code', undefined)).toEqual({})
    expect(resolved('scoped-edit', local)).toMatchObject({ tier: 'edit', source: 'shipped', candidate: { model: 'sonnet', effort: 'medium' } })
  })

  it('holds when both tiers still run what they ran, a later version of a family being the same candidate', () => {
    expect(replacedCandidates(kept, 'claude-code', undefined)).toEqual([])
    expect(resolved('bug-fix', layer('bug-fix', kept))).toMatchObject({ tier: 'plan', source: 'auto' })
  })

  it('lapses when one side alone changed, an effort of the same family included', () => {
    const effortChanged = move('terminal', 'opus/xhigh', 'fix', 'opus/medium')
    expect(replacedCandidates(effortChanged, 'claude-code', undefined)).toEqual([{ tier: 'terminal', was: 'opus/xhigh', now: 'opus/high' }])
  })

  it('applies again wherever its tiers run what they ran, as under a project that keeps them: nothing was written', () => {
    const local = layer('scoped-edit', former)
    const keptTiers: RoutingOverrides = { tiers: { edit: { 'claude-code': { model: 'haiku', effort: 'high' } }, build: { 'claude-code': { model: 'sonnet', effort: 'xhigh' } } } }
    expect(replacedCandidates(former, 'claude-code', keptTiers)).toEqual([])
    expect(autoKindsFor(local, 'claude-code', keptTiers)).toEqual({ 'scoped-edit': { tier: 'build' } })
    expect(resolved('scoped-edit', local, keptTiers)).toMatchObject({ tier: 'build', candidate: { model: 'sonnet', effort: 'xhigh' } })
    expect(local.kinds['scoped-edit']).toEqual({ 'claude-code': former })
  })

  it('is said by the route, which claims no adjustment for it', () => {
    const route = routeKind(state(layer('scoped-edit', former)), 'scoped-edit', 'claude-code', { now: NOW, trial: false })
    expect(route).toMatchObject({ tier: 'edit', source: 'shipped', adjustment: null, lapsed: { tier: 'build', at: MOVED } })
    expect(route.lapsed!.replaced).toHaveLength(2)
    expect(routeKind(state(layer('bug-fix', kept)), 'bug-fix', 'claude-code', { now: NOW, trial: false })).not.toHaveProperty('lapsed')
  })

  // A release the price table does not list yet, or an older one a cloud still serves: the ledger files it under the family the tier names, and so does a move
  describe('a version the price table does not list', () => {
    it.each([
      ['fix', 'opus/medium', 'build', 'claude-opus-5-7/low'],
      ['edit', 'sonnet/medium', 'light', 'claude-haiku-4-5/medium']
    ])('is of the family its tier names: a move to %s holds (%s, from %s on %s)', (tier, candidate, from, fromCandidate) => {
      expect(replacedCandidates(move(tier, candidate, from, fromCandidate), 'claude-code', undefined)).toEqual([])
    })

    it('still lapses when its name is plainly of another family than the tier now names, or its effort differs', () => {
      expect(replacedCandidates(move('fix', 'opus/medium', 'build', 'claude-sonnet-5-7/low'), 'claude-code', undefined)).toEqual([{ tier: 'build', was: 'claude-sonnet-5-7/low', now: 'opus/low' }])
      expect(replacedCandidates(move('fix', 'opus/medium', 'build', 'claude-opus-5-7/high'), 'claude-code', undefined)).toEqual([{ tier: 'build', was: 'claude-opus-5-7/high', now: 'opus/low' }])
    })

    it('applies as soon as the adjustment writes it', () => {
      const runs = history(sequence('sssssssfff', { tier: 'build', kind: 'multi-file-feature', model: 'claude-opus-5-7', effort: 'low' }))
      const context: AdjustContext = { shared: undefined, local: emptyLocalRouting(), policy: resolveAdjustPolicy(undefined), runs, routes: [], now: NOW }
      const outcome = adjustRouting(context)
      expect(outcome.local.kinds['multi-file-feature']!['claude-code']).toMatchObject({ tier: 'fix', evidence: { from: { candidate: 'claude-opus-5-7/low' } } })
      expect(autoKindsFor(outcome.local, 'claude-code', undefined)).toEqual({ 'multi-file-feature': { tier: 'fix' } })
    })
  })

  describe('a kind that moved twice', () => {
    // fix failed and the kind went to plan; plan failed and it went to terminal, which ran at xhigh then and runs the candidate of plan now
    const first: LocalAdjustment = { ...move('plan', 'opus/high', 'fix', 'opus/medium'), at: '2026-09-10T00:00:00.000Z' }
    const second = move('terminal', 'opus/xhigh', 'plan', 'opus/high')
    const line = (entry: LocalAdjustment): LocalLogEntry => ({
      at: entry.at,
      action: entry.action,
      kind: 'bug-fix',
      provider: 'claude-code',
      from: entry.from,
      to: entry.tier,
      evidence: entry.evidence,
      note: null
    })
    const twice = (...between: LocalLogEntry[]): LocalRouting => ({ ...layer('bug-fix', second), log: [line(first), ...between, line(second)] })
    const marker = (action: 'reset' | 'promote'): LocalLogEntry => ({
      at: '2026-09-12T00:00:00.000Z',
      action,
      kind: 'bug-fix',
      provider: 'claude-code',
      from: 'plan',
      to: 'fix',
      evidence: null,
      note: null
    })

    it('falls back to the last earlier move whose tiers run what they ran', () => {
      expect(autoKindsFor(twice(), 'claude-code', undefined)).toEqual({ 'bug-fix': { tier: 'plan' } })
      expect(routeKind(state(twice()), 'bug-fix', 'claude-code', { now: NOW, trial: false })).toMatchObject({
        tier: 'plan',
        source: 'auto',
        adjustment: { action: 'escalate', from: 'fix', at: first.at },
        lapsed: { tier: 'terminal', at: MOVED }
      })
    })

    it('is said by the report, with the earlier move that applies', async () => {
      const report = await buildRoutingReport(state(twice()), NOW)
      expect(report.localAdjustments).toMatchObject([{ kind: 'bug-fix', tier: 'terminal', fallback: 'plan', lapsed: [{ tier: 'terminal' }] }])
      expect(renderRoutingReport(report)).toContain('Lapsed, not applied: terminal ran opus/xhigh then and runs opus/high now; the earlier move to plan applies.')
    })

    it.each([
      ['a reset', marker('reset')],
      ['a promotion', marker('promote')],
      ['a move back to the shipped tier', line({ ...move('fix', 'opus/medium', 'plan', 'opus/high'), action: 'deescalate', at: '2026-09-12T00:00:00.000Z' })]
    ])('does not reach past %s', (_what, between) => {
      expect(autoKindsFor(twice(between), 'claude-code', undefined)).toEqual({})
    })

    it('is never its own fallback: the entry, not its log line, says what the move in force was made on', () => {
      const logged = line({ ...second, evidence: { ...second.evidence, to: { tier: 'terminal', candidate: 'opus/high' } } })
      expect(autoKindsFor({ ...layer('bug-fix', second), log: [logged] }, 'claude-code', undefined)).toEqual({})
    })

    it('does not reach past a move back to the shipped candidate under another tier name', () => {
      // The project gives the build tier the candidate bug-fix ships with: the move to it left no move in force
      const shared: RoutingOverrides = { tiers: { build: { 'claude-code': { model: 'opus', effort: 'medium' } } } }
      const back = line({ ...move('build', 'opus/medium', 'plan', 'opus/high'), action: 'deescalate', at: '2026-09-12T00:00:00.000Z' })
      expect(autoKindsFor(twice(back), 'claude-code', shared)).toEqual({})
    })
  })

  it('gives way to the next move, decided on the runs of the candidate the kind runs now', () => {
    const runs = history(sequence('sssssssfff', { tier: 'edit', kind: 'scoped-edit', model: 'claude-sonnet-5-6', effort: 'medium' }))
    const context: AdjustContext = { shared: undefined, local: layer('scoped-edit', former), policy: resolveAdjustPolicy(undefined), runs, routes: [], now: NOW }
    const outcome = adjustRouting(context)
    expect(outcome.decisions).toEqual([expect.objectContaining({ kind: 'scoped-edit', action: 'escalate', from: 'edit', to: 'build' })])
    const next = outcome.local.kinds['scoped-edit']!['claude-code']!
    expect(next.at).toBe(NOW.toISOString())
    expect(replacedCandidates(next, 'claude-code', undefined)).toEqual([])
    expect(resolved('scoped-edit', outcome.local)).toMatchObject({ tier: 'build', source: 'auto' })
  })
})
