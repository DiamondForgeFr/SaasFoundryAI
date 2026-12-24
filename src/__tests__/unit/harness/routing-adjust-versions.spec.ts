import { VERSION_UNKNOWN_REF, type LedgerRun } from '../../../harness/delegation-ledger'
import type { ProjectRouting } from '../../../harness/project-routing'
import { resolveAdjustPolicy } from '../../../harness/routing-adjust-config'
import { adjustRouting, evaluateKind, isNewCandidate, ladderRungs, nextRung, reconcileLadders, selectTrial, type AdjustContext, type Decision } from '../../../harness/routing-adjust'
import { excludedBy, resolveRoute, ROUTING_PROVIDERS, TASK_KINDS, type RoutingOverrides } from '../../../harness/routing-grid'
import { autoKindsFor, emptyLocalRouting, type LocalLadderEntry, type LocalRouting } from '../../../harness/routing-local'
import { routeRetry, type RoutingState } from '../../../harness/routing-runtime'

import { history, one as runOn, pending, runs as runsOn, sequence as sequenceOn, type RunSpec } from '../../helpers/ledger-runs'
import { PINNED } from '../../helpers/pinned-grid'

// `ALIASES` and `PINNED` name Haiku on the edit tier, as the grid did up to #1520: an edit run of these specs is a Haiku one unless it says otherwise.
const onHaiku = (spec: RunSpec): RunSpec => (spec.tier === 'edit' ? { model: 'claude-haiku-5-5', ...spec } : spec)
const one = (spec: RunSpec = {}) => runOn(onHaiku(spec))
const runs = (count: number, spec: RunSpec = {}) => runsOn(count, onHaiku(spec))
const sequence = (pattern: string, spec: RunSpec = {}) => sequenceOn(pattern, onHaiku(spec))

/**
 * The shipped grid names the family of each Claude Code tier since #1516 (`ALIASES` below says it out loud, as a project's own tiers).
 * `PINNED` is what it named before, an exact version per tier. These specs hold the two to one behaviour: nothing is measured twice,
 * nothing starts over, nothing is tried as new because a tier now says `sonnet` where it said `claude-sonnet-5-5` (NFR-AEX-008).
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

/** The first look at the ladder has happened under the grid that pinned exact versions: its memory names them. */
const known = (): LocalRouting => reconcileLadders(emptyLocalRouting(), PINNED, new Date('2026-09-01T00:00:00.000Z'))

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
  const when = (offsetDays: number, minute = 0): string => new Date(NOW.getTime() + offsetDays * 86_400_000 + minute * 60_000).toISOString()
  /** Runs at known times (a success or a failure each, as the pattern says), one minute apart from `offsetDays` before now. */
  const timed = (pattern: string, spec: RunSpec, offsetDays: number): LedgerRun[] =>
    [...pattern].map((symbol, index) => one({ ...spec, outcome: symbol === 'f' ? 'fail' : 'success', at: when(offsetDays, index) }))
  const A = { model: 'claude-sonnet-5-5' }
  const B = { model: 'claude-sonnet-5-6' }
  const decide = (all: LedgerRun[], overrides: Parameters<typeof context>[1] = { shared: ALIASES }) => evaluateKind('multi-file-feature', 'claude-code', context(all, overrides))

  describe('a new version starts a window of its own (TC-AEX-016)', () => {
    const failing = (): LedgerRun[] => sequence('sssssssfff')

    it('holds a tier that failed on the version before once the new version is in use, at its third run: its failures were another version', () => {
      const old = failing()
      expect(decide(old)).toMatchObject({ action: 'escalate', from: 'build', to: 'fix' })
      // One or two runs of the new version do not put it in use: the version before still decides
      expect(decide(history(old, runs(2, B)))).toMatchObject({ action: 'escalate', from: 'build', to: 'fix', evidence: { from: { candidate: 'claude-sonnet-5-5/xhigh' } } })
      const next = history(old, runs(3, B))
      expect(decide(next)).toMatchObject({ action: 'hold', hold: 'trial-not-proven', from: 'build' })
      expect(adjustRouting(context(next, { shared: ALIASES })).moved).toBe(false)
    })

    it('counts the runs of the new version alone, and names the version in the evidence', () => {
      const next = history(runs(10, A), sequence('sfff', B))
      const decision = decide(next)
      expect(decision).toMatchObject({ action: 'escalate', from: 'build', to: 'fix' })
      // The 4 runs of 5.6, not the 14 of the two versions: the figures other clones will compare use the exact version
      expect(decision.evidence).toMatchObject({ from: { tier: 'build', candidate: 'claude-sonnet-5-6/xhigh' }, window: { rated: 4, successes: 1, failures: 3 } })
    })

    it('keeps measuring the version it was on while a tier pins it: a pinned id is its own candidate, as it was', () => {
      const next = history(failing(), runs(3, B))
      expect(evaluateKind('multi-file-feature', 'claude-code', context(next, { shared: PINNED }))).toMatchObject({ action: 'escalate' })
      // The same runs under the family alias: the new version took over, and its three healthy runs are all its window holds
      expect(evaluateKind('multi-file-feature', 'claude-code', context(next))).toMatchObject({ action: 'hold' })
    })

    it('does not come back to the old window on one or two runs of the old version: the failures of the version in use stay seen', () => {
      for (const odd of [1, 2]) {
        const next = history(failing(), runs(3, B), runs(odd, A))
        expect(decide(next)).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
      }
    })

    it('comes back to the old version on three runs in a row, and its window holds the runs since it took over, not the spell before', () => {
      // The old version failed three times of ten, a new one ran well, and the old one runs again: three healthy runs of it
      const back = history(failing(), runs(10, B), runs(3, A))
      expect(decide(back)).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
      expect(decide(back).evidence).toBeNull()
    })

    // S1 of the review: a month-old bad spell of the old version must not move a kind when it runs three times, healthy, one session
    it('does not escalate on the failures of an old bad spell when three healthy runs of that version come back long after', () => {
      const oldBad = sequence('ssfffffffs', A)
      const healthy = runs(40, B)
      expect(decide(history(oldBad, healthy))).toMatchObject({ action: 'hold' })
      expect(decide(history(oldBad, healthy, runs(2, A)))).toMatchObject({ action: 'hold' })
      const three = history(oldBad, healthy, runs(3, A))
      expect(decide(three)).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
      expect(adjustRouting(context(three, { shared: ALIASES })).moved).toBe(false)
    })

    it('finds the failures of a rollback that start after the return, once enough of them are in', () => {
      const returned = (pattern: string) => history(runs(5, A), runs(10, B), sequence(pattern, A))
      // Three runs bring the old version back: s, f, f is two failures, not three
      expect(decide(returned('sff'))).toMatchObject({ action: 'hold' })
      const decision = decide(returned('sfff'))
      expect(decision).toMatchObject({ action: 'escalate', from: 'build', to: 'fix' })
      expect(decision.evidence).toMatchObject({ from: { candidate: 'claude-sonnet-5-5/xhigh' }, window: { rated: 4, successes: 1, failures: 3 } })
    })

    it('escalates a rollback at its third run, with no trial and no descent while the version that runs fails', () => {
      // 5 runs of 5.5, 10 of 5.6, then 5.5 again and failing: at the third run of it, its failures are the ones of its own series
      const rolled = (failures: number) => history(runs(5, A), runs(10, B), runs(failures, { ...A, outcome: 'fail' }))
      expect(decide(rolled(2))).toMatchObject({ action: 'hold' })
      expect(decide(rolled(3))).toMatchObject({ action: 'escalate', from: 'build', evidence: { from: { candidate: 'claude-sonnet-5-5/xhigh' }, window: { rated: 3, successes: 0, failures: 3 } } })
      expect(decide(rolled(10))).toMatchObject({ action: 'escalate', evidence: { window: { rated: 10, failures: 10 } } })
      expect(selectTrial('multi-file-feature', 'claude-code', context(rolled(10), { shared: ALIASES }))).toBeUndefined()
      // Eight proven trials of the cheaper tier do not make it descend while the routed one fails
      const proven = history(rolled(10), runs(8, { tier: 'edit', trial: true, cost: '0.10000000' }))
      expect(decide(proven)).toMatchObject({ action: 'escalate' })
    })

    it('reads a trial of the cheaper tier on its own runs since it took over: eight successes of the version before prove nothing about the next', () => {
      const routed = runs(10, { tier: 'build', cost: '2.00000000', durationMs: 100_000 })
      const trials = runs(8, { tier: 'edit', trial: true, cost: '0.30000000', durationMs: 80_000 })
      expect(decide(history(routed, trials))).toMatchObject({ action: 'deescalate', to: 'edit' })
      const haiku = (count: number) => runs(count, { tier: 'edit', model: 'claude-haiku-5-6', cost: '0.30000000' })
      // Two runs of the new Haiku are odd runs: the proven one is still in use
      expect(decide(history(routed, trials, haiku(2)))).toMatchObject({ action: 'deescalate', to: 'edit' })
      expect(decide(history(routed, trials, haiku(3)))).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
    })

    it('does not give a version that comes back the trials it proved before it left', () => {
      const routed = runs(10, { tier: 'build', cost: '2.00000000', durationMs: 100_000 })
      const trials = runs(8, { tier: 'edit', trial: true, cost: '0.30000000', durationMs: 80_000 })
      const haiku = (count: number, model: string) => runs(count, { tier: 'edit', model, cost: '0.30000000' })
      const away = history(routed, trials, haiku(3, 'claude-haiku-5-6'))
      expect(decide(history(away, haiku(3, 'claude-haiku-5-5')))).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
    })

    it('leaves the cooldown of a failed trial with the version it failed on', () => {
      const failed = one({ tier: 'edit', trial: true, outcome: 'fail', at: day(-3) })
      const base = history(runs(30), [failed])
      expect(selectTrial('multi-file-feature', 'claude-code', context(base, { shared: ALIASES }))).toBeUndefined()
      // A newer version of the family took over since: the failure was another model's, and it deserves its own try. The share of trials is
      // read from the takeover too, so the routed tier has run enough since for one more trial to stay under it
      const newer = history(base, timed('sss', { tier: 'edit', model: 'claude-haiku-5-6' }, -1), timed('ssssssssss', {}, -0.5))
      expect(selectTrial('multi-file-feature', 'claude-code', context(newer, { shared: ALIASES }))).toMatchObject({ tier: 'edit', direction: 'down' })
    })

    // Ticket #1516, comment 2, point 2: the cooldown belongs to the version that failed, not to the window of the version in use
    it('keeps the cooldown of a trial a version failed with that version when it leaves and comes back', () => {
      const failed = timed('f', { tier: 'edit', trial: true, model: 'claude-haiku-5-5' }, -9)
      const gone = timed('sss', { tier: 'edit', model: 'claude-haiku-5-6' }, -6)
      const traffic = (offsetDays: number): LedgerRun[] => timed('ssssssssss', {}, offsetDays)
      const base = history(runs(60), failed, gone, traffic(-5))
      const trial = (all: LedgerRun[], now?: Date) => selectTrial('multi-file-feature', 'claude-code', context(all, { shared: ALIASES, now }))
      // While the other version is in use its own cooldown is the only one to read, and the old version is not the rung
      expect(trial(base)).toMatchObject({ tier: 'edit', direction: 'down' })
      // The version of the failure is back: the failure is nine days old, inside the 14 days, and it is still its failure
      const back = history(base, timed('sss', { tier: 'edit', model: 'claude-haiku-5-5' }, -1), traffic(-0.5))
      expect(trial(back)).toBeUndefined()
      // Fourteen days after the failure the cooldown is over, the share of the window being what it was
      expect(trial(back, new Date(day(6)))).toMatchObject({ tier: 'edit', direction: 'down' })
      // Without the takeover, the same failure still holds back the version that was never left: it was in use throughout
      const kept = history(runs(60), failed, timed('sss', { tier: 'edit', model: 'claude-haiku-5-5' }, -6), traffic(-5))
      expect(trial(kept)).toBeUndefined()
    })

    it('holds a version that failed a trial back for 14 days across a takeover that comes and goes, and never holds another version back for it', () => {
      const failed = timed('f', { tier: 'edit', trial: true, model: 'claude-haiku-5-5' }, -9)
      const traffic = (offsetDays: number): LedgerRun[] => timed('ssssssssss', {}, offsetDays)
      // Two round trips of the other version: each time the old one comes back, the cooldown it earned is still there
      const trips = history(
        runs(60),
        failed,
        timed('sss', { tier: 'edit', model: 'claude-haiku-5-6' }, -7),
        timed('sss', { tier: 'edit', model: 'claude-haiku-5-5' }, -5),
        timed('sss', { tier: 'edit', model: 'claude-haiku-5-6' }, -3),
        timed('sss', { tier: 'edit', model: 'claude-haiku-5-5' }, -1),
        traffic(-0.5)
      )
      expect(selectTrial('multi-file-feature', 'claude-code', context(trips, { shared: ALIASES }))).toBeUndefined()
      // The version that is in use meanwhile was never held back by it
      const away = history(runs(60), failed, timed('sss', { tier: 'edit', model: 'claude-haiku-5-6' }, -7), traffic(-5))
      expect(selectTrial('multi-file-feature', 'claude-code', context(away, { shared: ALIASES }))).toMatchObject({ tier: 'edit', direction: 'down' })
    })

    it('counts the share of trials from the takeover: a version that just took over has no traffic behind it yet', () => {
      const trial = (all: LedgerRun[]) => selectTrial('multi-file-feature', 'claude-code', context(all, { shared: ALIASES }))
      expect(trial(runs(30, A))).toMatchObject({ tier: 'edit', direction: 'down' })
      // After the takeover the share is read over the 3 runs of it, and one trial in four is above 10 %
      expect(trial(history(runs(30, A), runs(3, B)))).toBeUndefined()
      expect(trial(history(runs(30, A), runs(8, B)))).toBeUndefined()
      expect(trial(history(runs(30, A), runs(9, B)))).toMatchObject({ tier: 'edit', direction: 'down' })
    })

    // Ticket #1516, comment 2, point 1: a route nobody has recorded yet holds its place in the share until it expires, whatever version is in use
    it('keeps a trial route that is not echoed yet in the share until it expires, across a takeover of the version in use', () => {
      const ledger = history(runs(30, A), timed('sssssssss', B, -1))
      const trial = (routes: AdjustContext['routes']) => selectTrial('multi-file-feature', 'claude-code', context(ledger, { shared: ALIASES, routes }))
      expect(trial([])).toMatchObject({ tier: 'edit', direction: 'down' })
      // Reserved before the version took over: the run that echoes it will be a run of the version then in use, so it holds its place
      expect(trial([pending({ trial: true, now: new Date(day(-3)) })])).toBeUndefined()
      // Reserved since: the same
      expect(trial([pending({ trial: true, now: new Date(day(-0.5)) })])).toBeUndefined()
      // It stops holding it when it expires: seven days after it was issued, so one issued eight days ago holds nothing
      expect(trial([pending({ trial: true, now: new Date(day(-8)) })])).toMatchObject({ tier: 'edit', direction: 'down' })
      // And when a run has recorded it: it is a run of the window, no longer a reservation
      expect(trial([{ ...pending({ trial: true, now: new Date(day(-3)) }), consumedBy: 'a-run' }])).toMatchObject({ tier: 'edit', direction: 'down' })
    })

    it('reads the later of the evidence boundary of a move and the takeover, never a run before either', () => {
      const boundary = (offsetDays: number): LocalRouting => ({ ...emptyLocalRouting(), boundaries: { 'multi-file-feature': { 'claude-code': day(offsetDays) } } })
      // Three failures of the version in use, then three runs of it that pass
      const failedThenOk = (): LedgerRun[] => history(timed('ss', A, -9), timed('fff', B, -4), timed('sss', B, -1))
      expect(decide(failedThenOk(), { shared: ALIASES })).toMatchObject({ action: 'escalate' })
      // A move recorded at day -2 hides the failures of day -4
      expect(decide(failedThenOk(), { shared: ALIASES, local: boundary(-2) })).toMatchObject({ action: 'hold' })
      // The old version fails before it leaves, and comes back healthy: the boundary is long before both, the takeover is what bounds the window
      const returned = history(timed('fff', A, -8), timed('sssssssssss', B, -6), timed('sss', A, -1))
      expect(decide(returned, { shared: ALIASES, local: boundary(-9) })).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
      expect(decide(returned, { shared: ALIASES, local: boundary(-9) }).evidence).toBeNull()
    })

    it('waits for the window of a version it has never seen: nothing escalates or descends on it before its third run, and then on its own failures only', () => {
      const failingOnB = (): LedgerRun[] => history(runs(10, A), sequence('sssssssfff', B))
      expect(decide(failingOnB())).toMatchObject({ action: 'escalate' })
      expect(decide(history(failingOnB(), runs(2, { model: 'claude-sonnet-5-7' })))).toMatchObject({ action: 'escalate', evidence: { from: { candidate: 'claude-sonnet-5-6/xhigh' } } })
      const first = history(failingOnB(), runs(3, { model: 'claude-sonnet-5-7' }))
      expect(decide(first)).toMatchObject({ action: 'hold', hold: 'trial-not-proven' })
      expect(adjustRouting(context(first, { shared: ALIASES })).moved).toBe(false)
    })
  })

  // One or two runs of another version, in either direction, must not hide a failure of the version in use, offer a trial while it fails, or move a kind twice
  describe('one or two odd runs of another version change nothing (the version in use changes at three runs in a row)', () => {
    const failingOnB = (): LedgerRun[] => history(runs(10, A), sequence('sssssssfff', B))

    it('escalates on the failures of the version in use, with the same figures, after one or two runs of another version, seen before or not', () => {
      const ledger = failingOnB()
      const alone = decide(ledger)
      expect(alone).toMatchObject({ action: 'escalate', from: 'build', to: 'fix', evidence: { from: { candidate: 'claude-sonnet-5-6/xhigh' }, window: { rated: 10, successes: 7, failures: 3 } } })
      for (const odd of [[A], [A, A], [A, { model: 'claude-sonnet-5-7' }], [{ model: 'claude-sonnet-5-4' }]]) {
        const decision = decide(
          history(
            ledger,
            odd.map((spec) => one(spec))
          )
        )
        expect(decision).toMatchObject({ action: 'escalate', from: 'build', to: 'fix' })
        expect(decision.evidence).toEqual(alone.evidence)
      }
    })

    it('offers no trial of the cheaper tier while the version in use fails, whatever ran last', () => {
      const trial = (all: LedgerRun[]) => selectTrial('multi-file-feature', 'claude-code', context(all, { shared: ALIASES }))
      // Twenty runs of the older version, then ten of the newer one that fails three times, then one or two runs of the older one
      for (const odd of [1, 2]) expect(trial(history(runs(20, A), sequence('sssssssfff', B), runs(odd, A)))).toBeUndefined()
      // The same ledger with a healthy newer version is offered one: it is the failures that stop it, not the odd run
      expect(trial(history(runs(20, A), sequence('ssssssssss', B), runs(2, A)))).toMatchObject({ tier: 'edit', direction: 'down' })
    })

    it('is not moved by a run of another kind, a cancelled run or a run of another family after it either', () => {
      const others = [one({ ...A, kind: 'tests' }), one({ ...A, outcome: 'cancelled' }), one({ tier: 'fix', model: 'claude-opus-5-5' })]
      expect(decide(history(failingOnB(), others))).toMatchObject({ action: 'escalate', from: 'build', evidence: { from: { candidate: 'claude-sonnet-5-6/xhigh' } } })
    })

    it('does not move a kind back and forth when two versions alternate: the version in use stays what it was, and so does the decision', () => {
      // The first version to run stays in use: it runs every other run, and the other one in between, 16 runs in all
      const alternating = (firstFails: boolean) => Array.from({ length: 16 }, (_, index) => one({ ...(index % 2 ? B : A), outcome: (index % 2 === 0) === firstFails ? 'fail' : 'success' }))
      const seen = (all: LedgerRun[]) =>
        all.map((_, index) => {
          const decision = decide(all.slice(0, index + 1))
          return `${decision.action}:${decision.evidence?.from?.candidate ?? '-'}`
        })
      // The version in use fails: it escalates on its own failures, run after run, the other version's successes hiding nothing
      expect(new Set(seen(alternating(true)).slice(5))).toEqual(new Set(['escalate:claude-sonnet-5-5/xhigh']))
      // The version that is not in use fails: the kind holds, run after run, and never reads the version it does not run
      const held = new Set(seen(alternating(false)).slice(5))
      expect([...held].map((entry) => entry.split(':')[0])).toEqual(['hold'])
      expect([...held].join()).not.toContain('claude-sonnet-5-6')
    })

    it('holds both ways: after a return, one or two runs of the version left behind change nothing either', () => {
      const returned = history(failingOnB(), runs(20, { ...A, outcome: 'fail' }))
      const before = decide(returned)
      expect(before).toMatchObject({ action: 'escalate', evidence: { from: { candidate: 'claude-sonnet-5-5/xhigh' } } })
      for (const odd of [1, 2]) expect(decide(history(returned, runs(odd, { ...B, outcome: 'success' }))).evidence).toEqual(before.evidence)
    })

    it('does not depend on the window of the adjustment: 5, 20 and 500 runs put the same version in use', () => {
      const rolled = history(runs(5, A), runs(10, B), sequence('fffff', A), runs(2, B))
      const evidenceOf = (window: number) => evaluateKind('multi-file-feature', 'claude-code', { ...context(rolled, { shared: ALIASES }), policy: resolveAdjustPolicy({ window }) }).evidence
      const small = evidenceOf(5)
      expect(small).toMatchObject({ from: { candidate: 'claude-sonnet-5-5/xhigh' }, window: { rated: 5, failures: 5 } })
      expect(evidenceOf(20)).toEqual(small)
      expect(evidenceOf(500)).toEqual(small)
      // The other direction: a new version in use at its third run under each of them
      const forward = history(runs(10, A), runs(3, B))
      for (const window of [5, 20, 500]) {
        expect(evaluateKind('multi-file-feature', 'claude-code', { ...context(forward, { shared: ALIASES }), policy: resolveAdjustPolicy({ window }) })).toMatchObject({
          action: 'hold',
          hold: 'trial-not-proven'
        })
      }
    })
  })

  describe('a run with no version is counted in no window (AC-1)', () => {
    it('does not let ten failures of a run that never said its version escalate the tier', () => {
      const unnamed = Array.from({ length: 10 }, () => unknown({ model: 'sonnet', outcome: 'fail' }))
      expect(evaluateKind('multi-file-feature', 'claude-code', context(unnamed, { shared: ALIASES }))).toMatchObject({ action: 'hold', hold: 'no-evidence' })
    })

    it('does not count a marked run under the pinned id it was stored with either', () => {
      const marked = Array.from({ length: 10 }, () => unknown({ outcome: 'fail' }))
      expect(evaluateKind('multi-file-feature', 'claude-code', context(marked, { shared: PINNED }))).toMatchObject({ action: 'hold', hold: 'no-evidence' })
      expect(evaluateKind('multi-file-feature', 'claude-code', context(marked, { shared: ALIASES }))).toMatchObject({ action: 'hold', hold: 'no-evidence' })
    })

    // Lines written before the capture mapped cloud ids hold the raw form: an update of the CLI, or the switch of the grid, must not move a kind by itself
    describe('a line that holds a raw cloud id is read as version unknown, under both grids', () => {
      const raw = { model: 'us.anthropic.claude-sonnet-5-5-v1:0' }
      const both = (all: LedgerRun[]) => [
        evaluateKind('multi-file-feature', 'claude-code', context(all, { shared: PINNED })),
        evaluateKind('multi-file-feature', 'claude-code', context(all, { shared: ALIASES }))
      ]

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
      const pinned = adjustRouting(context(all, { shared: PINNED, local: known() }))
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
      const pinned = pass(PINNED)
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
      expect(offer(PINNED)).toMatchObject({ tier: 'edit', effectiveTier: 'build', direction: 'down' })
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
      const moved = adjustRouting(context(sequence('sssssssfff'), { shared: PINNED }))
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
      expect(down(ALIASES).decisions.map(shape)).toEqual(down(PINNED).decisions.map(shape))
      expect(down(ALIASES).decisions[0]).toMatchObject({ action: 'deescalate', from: 'fix', to: 'build' })
      expect(moves(down(ALIASES).local)).toEqual({})
    })

    it('retries on the stronger tier of the same ladder', () => {
      const state = (shared?: RoutingOverrides): RoutingState => ({
        root: '/project',
        dir: undefined,
        project: { routing: shared } as ProjectRouting,
        ledger: { runs: sequence('sssssssfff'), routes: [], statuses: [], skipped: 0, unmatchedSignals: 0 },
        local: emptyLocalRouting()
      })
      const retried = { id: 'earlier', tier: 'build', provider: 'claude-code' as const, kind: 'multi-file-feature' as const }
      const pinned = routeRetry(state(PINNED), 'multi-file-feature', 'claude-code', retried)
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
          const pinned = ladderRungs(kind, provider, PINNED).map((rung) => rung.tier)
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
