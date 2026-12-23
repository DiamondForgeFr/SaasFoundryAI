import { VERSION_UNKNOWN_REF, type LedgerRun } from '../../../harness/delegation-ledger'
import type { ProjectRouting } from '../../../harness/project-routing'
import { resolveAdjustPolicy } from '../../../harness/routing-adjust-config'
import { adjustRouting, evaluateKind, isNewCandidate, ladderRungs, nextRung, reconcileLadders, selectTrial, type AdjustContext, type Decision } from '../../../harness/routing-adjust'
import { excludedBy, resolveRoute, ROUTING_PROVIDERS, TASK_KINDS, type RoutingOverrides } from '../../../harness/routing-grid'
import { autoKindsFor, emptyLocalRouting, type LocalLadderEntry, type LocalRouting } from '../../../harness/routing-local'
import { routeRetry, type RoutingState } from '../../../harness/routing-runtime'

import { history, one, runs, sequence, type RunSpec } from '../../helpers/ledger-runs'

/**
 * The shipped grid still pins exact versions (#1516 changes that). These specs inject what it will say once it names the family of each
 * tier, as a project's own tiers, and hold the two to one behaviour: nothing is measured twice, nothing starts over, nothing is tried
 * as new because a tier now says `sonnet` where it said `claude-sonnet-5-5` (NFR-AEX-008).
 */
const ALIASES: RoutingOverrides = {
  tiers: {
    light: { 'claude-code': { model: 'haiku', effort: 'medium' } },
    edit: { 'claude-code': { model: 'haiku', effort: 'high' } },
    build: { 'claude-code': { model: 'sonnet', effort: 'xhigh' } },
    fix: { 'claude-code': { model: 'opus', effort: 'medium' } },
    plan: { 'claude-code': { model: 'opus', effort: 'high' } },
    terminal: { 'claude-code': { model: 'opus', effort: 'xhigh' } }
  }
}

const NOW = new Date('2026-10-20T08:00:00.000Z')
const day = (offset: number): string => new Date(NOW.getTime() + offset * 86_400_000).toISOString()

function context(all: LedgerRun[], overrides: { shared?: RoutingOverrides; local?: LocalRouting; now?: Date; routes?: AdjustContext['routes'] } = {}): AdjustContext {
  return { shared: overrides.shared, local: overrides.local ?? emptyLocalRouting(), policy: resolveAdjustPolicy(undefined), runs: all, routes: overrides.routes ?? [], now: overrides.now ?? NOW }
}

/** The first look at the ladder has happened under the grid that pins exact versions: its memory names them. */
const known = (): LocalRouting => reconcileLadders(emptyLocalRouting(), undefined, new Date('2026-09-01T00:00:00.000Z'))

/** A run whose host named no version: it is stored under the alias, or the mark says nothing was reported. */
const unknown = (spec: RunSpec = {}): LedgerRun => {
  const run = one(spec)
  return { ...run, evidenceRefs: [...run.evidenceRefs, VERSION_UNKNOWN_REF] }
}

/** What a person reads of a decision, without the name of a rung nobody measured yet (it is the alias until a run resolves it). */
const shape = (decision: Decision) => ({
  kind: decision.kind,
  provider: decision.provider,
  action: decision.action,
  from: decision.from,
  to: decision.to,
  reason: decision.reason,
  hold: decision.hold,
  adopts: decision.adopts,
  window: decision.evidence?.window ?? null,
  routed: decision.evidence?.from ?? null,
  expectedFeatureCost: decision.evidence?.expectedFeatureCost ?? null
})

const moves = (local: LocalRouting): Record<string, Record<string, string>> =>
  Object.fromEntries(
    Object.entries(local.kinds).map(([kind, byProvider]) => [
      kind,
      Object.fromEntries(Object.entries(byProvider ?? {}).map(([provider, entry]) => [provider, `${entry!.from} -> ${entry!.tier} (${entry!.action})`]))
    ])
  )

describe('statistics by version (#1517, FR-AEX-017)', () => {
  describe('a new version starts a fresh window (TC-AEX-016)', () => {
    const failing = (): LedgerRun[] => sequence('sssssssfff')

    it('holds a tier that failed on the version before: its failures were another version', () => {
      const old = failing()
      expect(evaluateKind('multi-file-feature', 'claude-code', context(old, { shared: ALIASES }))).toMatchObject({ action: 'escalate', from: 'build', to: 'fix' })
      const next = history(old, [one({ model: 'claude-sonnet-5-6' })])
      const decision = evaluateKind('multi-file-feature', 'claude-code', context(next, { shared: ALIASES }))
      expect(decision).toMatchObject({ action: 'hold', hold: 'trial-not-proven', from: 'build' })
      expect(adjustRouting(context(next, { shared: ALIASES })).moved).toBe(false)
    })

    it('counts the runs of the new version alone, and names the version in the evidence', () => {
      const next = history(runs(10, { model: 'claude-sonnet-5-5' }), sequence('sfff', { model: 'claude-sonnet-5-6' }))
      const decision = evaluateKind('multi-file-feature', 'claude-code', context(next, { shared: ALIASES }))
      expect(decision).toMatchObject({ action: 'escalate', from: 'build', to: 'fix' })
      // The 4 runs of 5.6, not the 14 of the two versions: the figures other clones will compare use the exact version
      expect(decision.evidence).toMatchObject({ from: { tier: 'build', candidate: 'claude-sonnet-5-6/xhigh' }, window: { rated: 4, successes: 1, failures: 3 } })
    })

    it('keeps measuring the version it was on while a tier pins it: a pinned id is its own candidate, as it was', () => {
      const next = history(failing(), [one({ model: 'claude-sonnet-5-6' })])
      expect(evaluateKind('multi-file-feature', 'claude-code', context(next))).toMatchObject({ action: 'escalate' })
    })

    // The ticket said "the version its latest attributed run ran": that flipped every decision of a family on one odd run (#1538 review)
    it('does not come back to the old window on one run of the old version: the failures of the version in use stay seen', () => {
      const next = history(failing(), [one({ model: 'claude-sonnet-5-6' })], [one({ model: 'claude-sonnet-5-5' })])
      expect(evaluateKind('multi-file-feature', 'claude-code', context(next, { shared: ALIASES }))).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
    })

    it('goes back to the old window when a full window of runs ran the old version again', () => {
      const back = history(failing(), [one({ model: 'claude-sonnet-5-6' })], runs(20, { model: 'claude-sonnet-5-5', outcome: 'fail' }))
      expect(evaluateKind('multi-file-feature', 'claude-code', context(back, { shared: ALIASES }))).toMatchObject({ action: 'escalate', evidence: { from: { candidate: 'claude-sonnet-5-5/xhigh' } } })
      const short = history(failing(), [one({ model: 'claude-sonnet-5-6' })], runs(19, { model: 'claude-sonnet-5-5', outcome: 'fail' }))
      expect(evaluateKind('multi-file-feature', 'claude-code', context(short, { shared: ALIASES }))).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
    })

    it('reads a trial of the cheaper tier on its current version only: eight successes of the version before prove nothing about the next', () => {
      const routed = runs(10, { tier: 'build', cost: '2.00000000', durationMs: 100_000 })
      const trials = runs(8, { tier: 'edit', trial: true, cost: '0.30000000', durationMs: 80_000 })
      expect(evaluateKind('multi-file-feature', 'claude-code', context(history(routed, trials), { shared: ALIASES }))).toMatchObject({ action: 'deescalate', to: 'edit' })
      const later = history(routed, trials, [one({ tier: 'edit', model: 'claude-haiku-5-6', cost: '0.30000000' })])
      expect(evaluateKind('multi-file-feature', 'claude-code', context(later, { shared: ALIASES }))).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
    })

    it('leaves the cooldown of a failed trial with the version it failed on', () => {
      const failed = one({ tier: 'edit', trial: true, outcome: 'fail', at: day(-3) })
      const base = history(runs(30), [failed])
      expect(selectTrial('multi-file-feature', 'claude-code', context(base, { shared: ALIASES }))).toBeUndefined()
      // A newer version of the family has run since: the failure was another model's, and it deserves its own try
      const newer = history(base, [one({ tier: 'edit', model: 'claude-haiku-5-6', at: day(-1) })])
      expect(selectTrial('multi-file-feature', 'claude-code', context(newer, { shared: ALIASES }))).toMatchObject({ tier: 'edit', direction: 'down' })
    })
  })

  // One run of another version, in either direction, must not hide a failure of the version in use, offer a trial while it fails, or move a kind twice
  describe('one odd run of another version changes nothing (the current version is the newest seen, not the latest run)', () => {
    const A = { model: 'claude-sonnet-5-5' }
    const B = { model: 'claude-sonnet-5-6' }
    const failingOnB = (): LedgerRun[] => history(runs(10, A), sequence('sssssssfff', B))
    const decide = (all: LedgerRun[], overrides: Parameters<typeof context>[1] = { shared: ALIASES }) => evaluateKind('multi-file-feature', 'claude-code', context(all, overrides))

    it('escalates on the failures of the version in use, with the same figures, after one run of the older version', () => {
      const ledger = failingOnB()
      const alone = decide(ledger)
      expect(alone).toMatchObject({ action: 'escalate', from: 'build', to: 'fix', evidence: { from: { candidate: 'claude-sonnet-5-6/xhigh' }, window: { rated: 10, successes: 7, failures: 3 } } })
      const odd = decide(history(ledger, [one(A)]))
      expect(odd).toMatchObject({ action: 'escalate', from: 'build', to: 'fix' })
      expect(odd.evidence).toEqual(alone.evidence)
    })

    it('offers no trial of the cheaper tier while the version in use fails, whatever ran last', () => {
      const trial = (all: LedgerRun[]) => selectTrial('multi-file-feature', 'claude-code', context(all, { shared: ALIASES }))
      // Twenty runs of the older version, then ten of the newer one that fails three times, then one run of the older one
      expect(trial(history(runs(20, A), sequence('sssssssfff', B), [one(A)]))).toBeUndefined()
      // The same ledger with a healthy newer version is offered one: it is the failures that stop it, not the odd run
      expect(trial(history(runs(20, A), sequence('ssssssssss', B), [one(A)]))).toMatchObject({ tier: 'edit', direction: 'down' })
    })

    it('is not moved by a run of another kind, a cancelled run or a run of another family after it either', () => {
      const others = [one({ ...A, kind: 'tests' }), one({ ...A, outcome: 'cancelled' }), one({ tier: 'fix', model: 'claude-opus-5-5' })]
      expect(decide(history(failingOnB(), others))).toMatchObject({ action: 'escalate', from: 'build', evidence: { from: { candidate: 'claude-sonnet-5-6/xhigh' } } })
    })

    it('does not move a kind back and forth when two versions alternate: the decision is the same run after run', () => {
      // The newer version succeeds and the older one fails, run by run: read by the latest run, the decision escalated, held, escalated, held...
      const alternating = Array.from({ length: 16 }, (_, index) => one({ ...(index % 2 ? A : B), outcome: index % 2 ? 'fail' : 'success' }))
      const seen = alternating.map((_, index) => {
        const decision = decide(alternating.slice(0, index + 1))
        return `${decision.action}:${decision.evidence?.from?.candidate ?? '-'}`
      })
      expect(new Set(seen.slice(7))).toEqual(new Set(['escalate:claude-sonnet-5-5/xhigh']))
    })

    it('holds both ways: after a return, one run of the version left behind changes nothing either', () => {
      const returned = history(failingOnB(), runs(20, { ...A, outcome: 'fail' }))
      const before = decide(returned)
      expect(before).toMatchObject({ action: 'escalate', evidence: { from: { candidate: 'claude-sonnet-5-5/xhigh' } } })
      expect(decide(history(returned, [one({ ...B, outcome: 'success' })])).evidence).toEqual(before.evidence)
    })

    it('counts the window the project sets: a smaller one goes back sooner', () => {
      const small = { ...context(history(failingOnB(), runs(5, { ...A, outcome: 'fail' })), { shared: ALIASES }), policy: resolveAdjustPolicy({ window: 5 }) }
      expect(evaluateKind('multi-file-feature', 'claude-code', small).evidence).toMatchObject({ from: { candidate: 'claude-sonnet-5-5/xhigh' } })
      const short = { ...context(history(failingOnB(), runs(4, { ...A, outcome: 'fail' })), { shared: ALIASES }), policy: resolveAdjustPolicy({ window: 5 }) }
      expect(evaluateKind('multi-file-feature', 'claude-code', short).evidence).toMatchObject({ from: { candidate: 'claude-sonnet-5-6/xhigh' } })
    })

    it('waits for the window of a version it has never seen: nothing escalates or descends on the first run of it, whatever the version before did', () => {
      const first = history(failingOnB(), [one({ model: 'claude-sonnet-5-7' })])
      expect(decide(first)).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
      expect(adjustRouting(context(first, { shared: ALIASES })).moved).toBe(false)
    })
  })

  describe('a run with no version is counted in no window (AC-1)', () => {
    it('does not let ten failures of a run that never said its version escalate the tier', () => {
      const unnamed = Array.from({ length: 10 }, () => unknown({ model: 'sonnet', outcome: 'fail' }))
      expect(evaluateKind('multi-file-feature', 'claude-code', context(unnamed, { shared: ALIASES }))).toMatchObject({ action: 'hold', hold: 'no-evidence' })
    })

    it('does not count a marked run under the pinned id it was stored with either', () => {
      const marked = Array.from({ length: 10 }, () => unknown({ outcome: 'fail' }))
      expect(evaluateKind('multi-file-feature', 'claude-code', context(marked))).toMatchObject({ action: 'hold', hold: 'no-evidence' })
      expect(evaluateKind('multi-file-feature', 'claude-code', context(marked, { shared: ALIASES }))).toMatchObject({ action: 'hold', hold: 'no-evidence' })
    })

    // Lines written before the capture mapped cloud ids hold the raw form: an update of the CLI, or the switch of the grid, must not move a kind by itself
    describe('a line that holds a raw cloud id is read as version unknown, under both grids', () => {
      const raw = { model: 'us.anthropic.claude-sonnet-5-5-v1:0' }
      const both = (all: LedgerRun[]) => [evaluateKind('multi-file-feature', 'claude-code', context(all)), evaluateKind('multi-file-feature', 'claude-code', context(all, { shared: ALIASES }))]

      it('moves nothing on ten failures of it, whether the tier pins an id or names its family', () => {
        for (const decision of both(sequence('sssssssfff', raw))) expect(decision).toMatchObject({ action: 'hold', hold: 'no-evidence' })
      })

      it('counts only the runs stored with the Anthropic id next to them, as a window of its own', () => {
        const mixed = history(sequence('sssssssfff', raw), [one({ model: 'claude-sonnet-5-5' })])
        for (const decision of both(mixed)) expect(decision).toMatchObject({ action: 'hold', evidence: null })
      })

      it('counts the dated snapshots the host reports, as before', () => {
        for (const decision of both(sequence('sssssssfff', { model: 'claude-sonnet-5-5-20261001' }))) expect(decision).toMatchObject({ action: 'escalate', from: 'build', to: 'fix' })
      })
    })

    it('counts the runs that named a version next to the ones that did not', () => {
      const mixed = history(
        Array.from({ length: 5 }, () => unknown({ model: 'sonnet', outcome: 'fail' })),
        sequence('sssssssfff')
      )
      expect(evaluateKind('multi-file-feature', 'claude-code', context(mixed, { shared: ALIASES }))).toMatchObject({ action: 'escalate', evidence: { window: { rated: 10 } } })
    })
  })

  // NFR-AEX-008, the most important rule: moving a tier from a pinned id to its alias changes nothing
  describe('continuity: a tier moves from a pinned id to its family alias (NFR-AEX-008, TC-AEX-017)', () => {
    const x = () => runs(10, { tier: 'build', cost: '2.00000000', durationMs: 100_000 })
    const y = (count: number) => runs(count, { tier: 'edit', trial: true, cost: '0.30000000', durationMs: 80_000 })
    const scenarios: Array<[string, () => LedgerRun[]]> = [
      ['a tier that is not failing', () => runs(10)],
      ['a tier that keeps failing', () => sequence('sssssssfff')],
      ['a tier that keeps failing at the top of the ladder', () => sequence('sssssssfff', { tier: 'terminal', kind: 'terminal-ci' })],
      ['a bug fix on the opus tier', () => sequence('sssssssfff', { tier: 'fix', kind: 'bug-fix' })],
      ['a cheaper tier that proved itself on its trials', () => history(x(), y(8))],
      ['a cheaper tier still being tried', () => history(x(), y(5))],
      ['a kind with nothing yet', () => runs(2)]
    ]

    it.each(scenarios)('decides what it decided with the pinned ids: %s', (_, build) => {
      const all = build()
      const pinned = adjustRouting(context(all, { local: known() }))
      const alias = adjustRouting(context(all, { shared: ALIASES, local: known() }))
      expect(alias.decisions.map(shape)).toEqual(pinned.decisions.map(shape))
      expect(alias.moved).toBe(pinned.moved)
      expect(moves(alias.local)).toEqual(moves(pinned.local))
      expect(alias.local.log.map((entry) => [entry.action, entry.kind, entry.from, entry.to])).toEqual(pinned.local.log.map((entry) => [entry.action, entry.kind, entry.from, entry.to]))
      // No candidate was adopted: the alias is no new candidate
      expect(alias.local.log.map((entry) => entry.action)).not.toContain('adopt')
      expect(alias.decisions.every((decision) => !decision.adopts)).toBe(true)
    })

    it('decides the same on a second pass: the adjustment run twice changes nothing more', () => {
      const all = runs(10)
      const first = adjustRouting(context(all, { shared: ALIASES, local: known() }))
      const second = adjustRouting({ ...context(all, { shared: ALIASES, local: first.local }), now: new Date(NOW.getTime() + 60_000) })
      expect(second.decisions.map(shape)).toEqual(first.decisions.map(shape))
      expect(second.changed).toBe(false)
      expect(second.local).toBe(first.local)
      expect(second.local.log.map((entry) => entry.action)).toEqual(first.local.log.map((entry) => entry.action))
    })

    it('moves a kind once, as it did: the second pass finds the kind on its new tier and moves nothing', () => {
      const all = history(x(), y(8))
      const pass = (shared?: RoutingOverrides) => {
        const first = adjustRouting(context(all, { shared, local: known() }))
        return { first, second: adjustRouting({ ...context(all, { shared, local: first.local }), now: new Date(NOW.getTime() + 60_000) }) }
      }
      const pinned = pass(undefined)
      const alias = pass(ALIASES)
      expect(alias.first.decisions[0]).toMatchObject({ action: 'deescalate', from: 'build', to: 'edit' })
      expect(alias.second.moved).toBe(false)
      expect(alias.second.decisions.map(shape)).toEqual(pinned.second.decisions.map(shape))
      expect(moves(alias.second.local)).toEqual(moves(pinned.second.local))
      expect(alias.second.local.log.map((entry) => entry.action)).toEqual(['deescalate', 'hold'])
    })

    it('starts no window: the runs recorded under the pinned id fill the window of the alias', () => {
      const decision = evaluateKind('multi-file-feature', 'claude-code', context(sequence('sssssssfff'), { shared: ALIASES, local: known() }))
      expect(decision).toMatchObject({ action: 'escalate', from: 'build', to: 'fix', evidence: { from: { candidate: 'claude-sonnet-5-5/xhigh' }, window: { rated: 10, failures: 3 } } })
    })

    it('reserves no trial: the family name is no new candidate to try', () => {
      const offer = (shared?: RoutingOverrides, local = known()) => selectTrial('multi-file-feature', 'claude-code', context(runs(9), { shared, local }))
      expect(offer(undefined)).toMatchObject({ tier: 'edit', effectiveTier: 'build', direction: 'down' })
      expect(offer(ALIASES)).toMatchObject({ tier: 'edit', effectiveTier: 'build', direction: 'down' })
      // Nor once the adjustment looked at the ladder under the aliases
      expect(offer(ALIASES, reconcileLadders(known(), ALIASES, NOW))).toMatchObject({ tier: 'edit', effectiveTier: 'build', direction: 'down' })
      // The same share applies: eight runs are too few for a trial, as ever
      expect(selectTrial('multi-file-feature', 'claude-code', context(runs(8), { shared: ALIASES, local: known() }))).toBeUndefined()
    })

    it('rewrites nothing of the memory of the ladder, and flags no tier as new', () => {
      const first = known()
      expect(reconcileLadders(first, ALIASES, NOW)).toBe(first)
      for (const tier of Object.keys(first.ladders['claude-code']!)) expect(isNewCandidate(first, 'claude-code', tier, ALIASES, NOW)).toBe(false)
      const outcome = adjustRouting(context(runs(10), { shared: ALIASES, local: first }))
      expect(outcome.local.ladders).toBe(first.ladders)
    })

    it('keeps a tier new that was new when it said the pinned id: the memory means what it meant', () => {
      const base = known()
      const entry: LocalLadderEntry = { candidate: 'claude-opus-5-5/medium', since: '2026-10-15T00:00:00.000Z', status: 'new' }
      const local: LocalRouting = { ...base, ladders: { ...base.ladders, 'claude-code': { ...base.ladders['claude-code'], fix: entry } } }
      expect(reconcileLadders(local, ALIASES, NOW)).toBe(local)
      expect(isNewCandidate(local, 'claude-code', 'fix', ALIASES, NOW)).toBe(true)
      expect(selectTrial('multi-file-feature', 'claude-code', context(runs(9), { shared: ALIASES, local }))).toMatchObject({ tier: 'fix', direction: 'up' })
    })

    it('still treats a candidate that really changed as new: another family under a tier, and another effort', () => {
      const first = known()
      const sonnetOnFix: RoutingOverrides = { tiers: { fix: { 'claude-code': { model: 'sonnet', effort: 'medium' } } } }
      expect(reconcileLadders(first, sonnetOnFix, NOW).ladders['claude-code']!.fix).toEqual({ candidate: 'sonnet/medium', since: NOW.toISOString(), status: 'new' })
      const anotherEffort: RoutingOverrides = { tiers: { fix: { 'claude-code': { model: 'opus', effort: 'high' } } } }
      expect(reconcileLadders(first, anotherEffort, NOW).ladders['claude-code']!.fix.status).toBe('new')
    })

    it('honours a move recorded before the alias, and its boundary of evidence', () => {
      const moved = adjustRouting(context(sequence('sssssssfff')))
      expect(resolveRoute('multi-file-feature', 'claude-code', ALIASES, autoKindsFor(moved.local, 'claude-code'))).toMatchObject({ tier: 'fix' })
      // The three runs after the move are fewer than a trial needs: the history before the boundary counts for nothing
      const after = { ...context(runs(3), { shared: ALIASES, local: moved.local }), now: new Date(NOW.getTime() + 86_400_000) }
      expect(selectTrial('multi-file-feature', 'claude-code', after)).toBeUndefined()
      // And the kind goes back down as it did, once the version that failed has been replaced by eight good trials of the cheaper tier
      const later = new Date(NOW.getTime() + 3_600_000)
      const at = (index: number): string => new Date(NOW.getTime() + (index + 1) * 60_000).toISOString()
      const onFix = Array.from({ length: 10 }, (_, index) => one({ tier: 'fix', cost: '4.00000000', at: at(index) }))
      const onBuild = Array.from({ length: 8 }, (_, index) => one({ tier: 'build', trial: true, cost: '0.50000000', at: at(20 + index) }))
      const down = (shared?: RoutingOverrides) => adjustRouting({ ...context(history(sequence('sssssssfff'), onFix, onBuild), { shared, local: moved.local }), now: later })
      expect(down(ALIASES).decisions.map(shape)).toEqual(down(undefined).decisions.map(shape))
      expect(down(ALIASES).decisions[0]).toMatchObject({ action: 'deescalate', from: 'fix', to: 'build' })
      expect(moves(down(ALIASES).local)).toEqual({})
    })

    it('retries on the stronger tier of the same ladder', () => {
      const state = (shared?: RoutingOverrides): RoutingState => ({
        root: '/project',
        dir: undefined,
        project: { routing: shared, decision: { routing: shared, policy: resolveAdjustPolicy(undefined) } } as unknown as ProjectRouting,
        ledger: { runs: sequence('sssssssfff'), routes: [], statuses: [], skipped: 0, unmatchedSignals: 0 },
        local: emptyLocalRouting()
      })
      const retried = { id: 'earlier', tier: 'build', provider: 'claude-code' as const, kind: 'multi-file-feature' as const }
      const pinned = routeRetry(state(undefined), 'multi-file-feature', 'claude-code', retried)
      const alias = routeRetry(state(ALIASES), 'multi-file-feature', 'claude-code', retried)
      expect(alias).toMatchObject({ tier: 'fix', trial: false, retry: { of: 'earlier', from: 'build' } })
      expect(alias.tier).toBe(pinned.tier)
      expect(alias.candidate.effort).toBe(pinned.candidate.effort)
    })
  })

  describe('a floor holds across versions (TC-AEX-015)', () => {
    it('keeps the rungs of every kind and agent the grid kept when a tier names its family', () => {
      for (const kind of TASK_KINDS) {
        for (const provider of ROUTING_PROVIDERS) {
          const pinned = ladderRungs(kind, provider, undefined).map((rung) => rung.tier)
          expect({ kind, provider, tiers: ladderRungs(kind, provider, ALIASES).map((rung) => rung.tier) }).toEqual({ kind, provider, tiers: pinned })
        }
      }
    })

    it('never crosses to Haiku for terminal and CI work, by its alias as by its id', () => {
      expect(ladderRungs('terminal-ci', 'claude-code', ALIASES).map((rung) => rung.tier)).toEqual(['build', 'fix', 'plan', 'terminal'])
      expect(nextRung('down', 'build', 'terminal-ci', 'claude-code', ALIASES)).toBeUndefined()
      // A kind routed to the tier right above the floor finds nothing below it, whatever its figures say
      const moved: LocalRouting = {
        ...emptyLocalRouting(),
        kinds: { 'terminal-ci': { 'claude-code': { tier: 'build', from: 'terminal', action: 'deescalate', at: day(-1), evidence: {} as never } } }
      }
      const onBuild = runs(30, { kind: 'terminal-ci', tier: 'build' })
      expect(evaluateKind('terminal-ci', 'claude-code', context(onBuild, { shared: ALIASES, local: moved }))).toMatchObject({ action: 'hold', hold: 'floor' })
      expect(selectTrial('terminal-ci', 'claude-code', context(onBuild, { shared: ALIASES, local: moved }))).toBeUndefined()
    })

    it('keeps the efforts a rule names: the Haiku alias is excluded where the model was, and only there', () => {
      // multi-file-feature excludes Haiku at low and medium, so the `edit` tier (high) stays a rung and `light` (medium) does not
      expect(ladderRungs('multi-file-feature', 'claude-code', ALIASES).map((rung) => rung.tier)).toEqual(['edit', 'build', 'fix', 'plan', 'terminal'])
      expect(nextRung('down', 'build', 'multi-file-feature', 'claude-code', ALIASES)).toMatchObject({ tier: 'edit' })
    })

    it('matches a rule to the family of the candidate: a version the catalogue lists, an alias, never another family', () => {
      const rule = [{ provider: 'claude-code' as const, model: 'claude-haiku-5-5' }]
      expect(excludedBy(rule, 'claude-code', { model: 'claude-haiku-5-5', effort: 'high' })).toBe(true)
      expect(excludedBy(rule, 'claude-code', { model: 'claude-haiku-5-5-20261001', effort: 'high' })).toBe(true)
      expect(excludedBy(rule, 'claude-code', { model: 'haiku', effort: 'high' })).toBe(true)
      expect(excludedBy(rule, 'claude-code', { model: 'sonnet', effort: 'high' })).toBe(false)
      expect(excludedBy(rule, 'claude-code', { model: 'claude-sonnet-5-5', effort: 'high' })).toBe(false)
      expect(excludedBy(rule, 'codex', { model: 'haiku', effort: 'high' })).toBe(false)
      // A model nobody listed is kept off too when its name plainly says it is of the family (a floor only ever excludes), a cloud form of it included
      for (const model of ['claude-haiku-9-9', 'us.anthropic.claude-haiku-5-6-v1:0', 'claude-haiku-5-6@20261201']) expect(excludedBy(rule, 'claude-code', { model, effort: 'high' })).toBe(true)
      expect(excludedBy(rule, 'claude-code', { model: 'claude-sonnet-9-9', effort: 'high' })).toBe(false)
      expect(excludedBy(rule, 'claude-code', { model: 'claude-haiku-9-9', effort: 'high' })).toBe(true)
      expect(excludedBy([{ provider: 'claude-code', model: 'claude-haiku-9-9' }], 'claude-code', { model: 'claude-haiku-9-9', effort: 'high' })).toBe(true)
      const limited = [{ provider: 'claude-code' as const, model: 'claude-haiku-5-5', efforts: ['low' as const, 'medium' as const] }]
      expect([excludedBy(limited, 'claude-code', { model: 'haiku', effort: 'low' }), excludedBy(limited, 'claude-code', { model: 'haiku', effort: 'high' })]).toEqual([true, false])
    })
  })
})
