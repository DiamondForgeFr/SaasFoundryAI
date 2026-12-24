import type { LedgerRun } from '../../../harness/delegation-ledger'
import { resolveAdjustPolicy } from '../../../harness/routing-adjust-config'
import { adjustRouting, type AdjustContext } from '../../../harness/routing-adjust'
import { resolveRoute, type RoutingOverrides, type TaskKind } from '../../../harness/routing-grid'
import { autoKindsFor, describeReplaced, emptyLocalRouting, replacedCandidates, type LocalAdjustment, type LocalRouting } from '../../../harness/routing-local'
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
