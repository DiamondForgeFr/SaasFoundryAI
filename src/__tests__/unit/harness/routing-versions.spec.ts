import { buildRunRecord, foldLedger, VERSION_UNKNOWN_REF, type LedgerRun } from '../../../harness/delegation-ledger'
import type { RoutingOverrides } from '../../../harness/routing-grid'
import { candidateId, currentOf, DECLARED_VERSIONS, runCandidateId, runEffort, runVersion, sameLadderCandidate, versionResolverOf } from '../../../harness/routing-versions'

import { T0 } from '../../helpers/ledger-runs'

/** A grid whose Claude Code tiers name a family alias, injected as the project's own tiers: what the shipped grid will say once #1516 lands. */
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

interface Spec {
  tier?: string
  provider?: 'claude-code' | 'codex'
  host?: 'claude-code' | 'codex' | 'manual'
  kind?: 'multi-file-feature' | null
  model?: string | null
  effort?: string | null
  minute?: number
  refs?: string[]
  eventKey?: string
}

let counter = 0
function run(spec: Spec = {}): LedgerRun {
  const provider = spec.provider ?? 'claude-code'
  const record = buildRunRecord({
    host: spec.host ?? provider,
    eventKey: spec.eventKey ?? `versions-${counter++}`,
    provider,
    tier: spec.tier ?? 'build',
    taskKind: spec.kind === null ? null : 'multi-file-feature',
    model: spec.model === undefined ? 'claude-sonnet-5-5' : spec.model,
    effort: spec.effort === undefined ? 'xhigh' : spec.effort,
    at: new Date(T0 + (spec.minute ?? counter) * 60_000).toISOString(),
    durationMs: 60_000,
    outcome: 'pass',
    checks: ['type-check'],
    evidenceRefs: spec.refs ?? []
  })
  return foldLedger([record]).runs[0]
}

const SONNET = { model: 'sonnet', effort: 'xhigh' }

describe('which version a statistic is about (#1517, FR-AEX-017)', () => {
  describe('the version a run ran', () => {
    it('is the exact version the host reported, a dated snapshot being the same version', () => {
      expect(runVersion(run({ model: 'claude-sonnet-5-6' }), undefined)).toBe('claude-sonnet-5-6')
      expect(runVersion(run({ model: 'claude-sonnet-5-6-20261201' }), undefined)).toBe('claude-sonnet-5-6')
      expect(runCandidateId(run({ model: 'claude-sonnet-5-6-20261201' }), undefined)).toBe('claude-sonnet-5-6/xhigh')
    })

    it('is unknown for a run that stores the alias of its tier, or carries the mark: no candidate holds it', () => {
      expect(runVersion(run({ model: 'sonnet' }), undefined)).toBeUndefined()
      expect(runCandidateId(run({ model: 'sonnet' }), undefined)).toBeUndefined()
      // The mark wins over the model next to it: a tier that pins a version still ran no version the host named
      const marked = run({ model: 'claude-sonnet-5-5', refs: [VERSION_UNKNOWN_REF] })
      expect(runVersion(marked, undefined)).toBeUndefined()
      expect(runCandidateId(marked, undefined)).toBeUndefined()
    })

    it('falls back to the model of its tier only when that tier pins one, as a run with no model always did', () => {
      const noModel = run({ model: null })
      expect(runVersion(noModel, undefined)).toBe('claude-sonnet-5-5')
      expect(runCandidateId(noModel, undefined)).toBe('claude-sonnet-5-5/xhigh')
      // A tier that names a family says nothing about what ran
      expect(runVersion(noModel, ALIASES)).toBeUndefined()
      expect(runCandidateId(noModel, ALIASES)).toBeUndefined()
    })

    // A line written before the capture mapped cloud ids: read as the Anthropic id it names, it would fill the window of a candidate that never counted it
    it('is unknown for a stored cloud id, whatever the grid says: those lines stay in the ledger, and no window counts them', () => {
      for (const model of ['us.anthropic.claude-sonnet-5-5-v1:0', 'global.anthropic.claude-sonnet-5-5-20261001-v1:0', 'anthropic.claude-sonnet-5-5-v1:0']) {
        expect(runVersion(run({ model }), undefined)).toBeUndefined()
        expect(runVersion(run({ model }), ALIASES)).toBeUndefined()
        expect(runCandidateId(run({ model }), ALIASES)).toBeUndefined()
      }
      // The Anthropic id the capture stores now is a version as any other
      expect(runVersion(run({ model: 'claude-sonnet-5-5' }), ALIASES)).toBe('claude-sonnet-5-5')
    })

    it('reads the model of a tier that pins a cloud id as the id its runs are stored under, a fallback included', () => {
      const pinned: RoutingOverrides = { tiers: { build: { 'claude-code': { model: 'us.anthropic.claude-sonnet-5-5-v1:0', effort: 'xhigh' } } } }
      expect(runVersion(run({ model: null }), pinned)).toBe('claude-sonnet-5-5')
      expect(runVersion(run({ model: 'claude-sonnet-5-5' }), pinned)).toBe('claude-sonnet-5-5')
      expect(versionResolverOf([], pinned).candidateId('claude-code', { model: 'us.anthropic.claude-sonnet-5-5-v1:0', effort: 'xhigh' })).toBe('claude-sonnet-5-5/xhigh')
    })

    it('falls back to the effort of its tier when it recorded none', () => {
      expect(runEffort(run({ effort: null }), undefined)).toBe('xhigh')
      expect(runEffort(run({ effort: null }), { tiers: { build: { 'claude-code': { model: 'sonnet', effort: 'high' } } } })).toBe('high')
      expect(runEffort(run({ effort: 'low' }), undefined)).toBe('low')
    })
  })

  describe('the key a candidate is measured under', () => {
    it('is the model and the effort for a candidate that pins a version: nothing is resolved from the ledger', () => {
      const pinned = { model: 'claude-sonnet-5-5', effort: 'xhigh' }
      const versions = versionResolverOf([run({ model: 'claude-sonnet-5-6' })], undefined)
      expect(versions.currentVersion('claude-code', pinned)).toBe('claude-sonnet-5-5')
      expect(versions.candidateId('claude-code', pinned)).toBe('claude-sonnet-5-5/xhigh')
      expect(candidateId({ model: 'claude-sonnet-5-5-20261001', effort: 'xhigh' })).toBe('claude-sonnet-5-5/xhigh')
    })

    it('is the newest version the ledger has seen for the family, at the effort of the candidate: a version never seen before is current from its first run', () => {
      const all = [run({ model: 'claude-sonnet-5-5', minute: 1 }), run({ model: 'claude-sonnet-5-5', minute: 2 }), run({ model: 'claude-sonnet-5-6', minute: 3 })]
      const versions = versionResolverOf(all, ALIASES)
      expect(versions.currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-6')
      expect(versions.candidateId('claude-code', SONNET)).toBe('claude-sonnet-5-6/xhigh')
    })

    // The ticket said "the version its latest attributed run ran": one run of the older version after the newer one flipped every decision of the family
    describe('one run of another version does not change the version in use', () => {
      const A = 'claude-sonnet-5-5'
      const B = 'claude-sonnet-5-6'
      const ran = (models: string[]): LedgerRun[] => models.map((model, index) => run({ model, minute: index + 1 }))
      const current = (models: string[], window?: number) => versionResolverOf(ran(models), ALIASES, window).currentVersion('claude-code', SONNET)
      const many = (model: string, count: number) => Array.from({ length: count }, () => model)

      it('keeps the newest version when one run of the older one comes after it, and when several do, as long as they are not a full window', () => {
        expect(current([A, A, A, B, B, B, A])).toBe(B)
        expect(current([A, A, A, B, B, B, ...many(A, 19)])).toBe(B)
        expect(current([A, A, A, B, B, B, ...many(A, 10), B, ...many(A, 12)])).toBe(B)
      })

      it('does not oscillate when two versions alternate: the one that appeared last stays, run after run', () => {
        const alternating = Array.from({ length: 12 }, (_, index) => (index % 2 ? A : B))
        const seen = alternating.map((_, index) => current(alternating.slice(0, index + 1)))
        expect(seen).toEqual([B, A, A, A, A, A, A, A, A, A, A, A])
      })

      it('goes back to a version it already saw on sustained evidence only: its runs are the last full window, and nothing else is between them', () => {
        expect(current([A, B, ...many(A, 20)])).toBe(A)
        expect(current([A, B, ...many(A, 19)])).toBe(B)
        expect(current([A, B, ...many(A, 10), B, ...many(A, 19)])).toBe(B)
        expect(current([A, B, ...many(A, 10), B, ...many(A, 20)])).toBe(A)
      })

      it('counts the window the adjustment declares, not a number of its own', () => {
        expect(current([A, B, ...many(A, 5)], 5)).toBe(A)
        expect(current([A, B, ...many(A, 4)], 5)).toBe(B)
        expect(current([A, B, ...many(A, 20)], 100)).toBe(B)
        // Two resolvers of one ledger with two windows are two answers, each memoized apart
        const all = ran([A, B, ...many(A, 5)])
        expect([5, 20].map((window) => versionResolverOf(all, ALIASES, window).currentVersion('claude-code', SONNET))).toEqual([A, B])
      })

      it('holds both ways: after a return, one run of the version left behind changes nothing either', () => {
        expect(current([A, B, ...many(A, 20), B])).toBe(A)
        expect(current([A, B, ...many(A, 20), B, A, B, B, B])).toBe(A)
        // ...and a version never seen before starts its window at once, whatever came before
        expect(current([A, B, ...many(A, 20), 'claude-sonnet-5-7'])).toBe('claude-sonnet-5-7')
      })

      it('goes forward again on sustained evidence too: the version a rollback left is current when a full window of it has run', () => {
        expect(current([A, B, ...many(A, 20), ...many(B, 20)])).toBe(B)
        expect(current([A, B, ...many(A, 20), ...many(B, 19)])).toBe(A)
      })

      it('is the same whatever order the ledger hands the runs in', () => {
        const all = ran([A, A, B, B, A, B])
        expect(versionResolverOf([...all].reverse(), ALIASES).currentVersion('claude-code', SONNET)).toBe(B)
      })
    })

    it('says the current version of a list of versions, oldest run first, with the window a return needs', () => {
      expect(currentOf([], 20)).toBeUndefined()
      expect(currentOf(['a'], 20)).toBe('a')
      expect(currentOf(['a', 'b', 'a'], 20)).toBe('b')
      expect(currentOf(['a', 'b', 'a', 'a'], 2)).toBe('a')
      expect(currentOf(['a', 'b', 'c', 'b', 'a', 'b'], 20)).toBe('c')
    })

    it('has no version for a family nothing resolved yet: the key is the alias, and no run matches it', () => {
      const versions = versionResolverOf([run({ model: 'claude-opus-5-5', tier: 'fix', effort: 'medium' })], ALIASES)
      expect(versions.currentVersion('claude-code', SONNET)).toBeUndefined()
      expect(versions.candidateId('claude-code', SONNET)).toBe('sonnet/xhigh')
      expect(runCandidateId(run({ model: 'claude-sonnet-5-5' }), ALIASES)).not.toBe('sonnet/xhigh')
    })

    it('reads each effort of a family apart: a version resolved at one effort says nothing about another', () => {
      const all = [run({ model: 'claude-opus-5-5', tier: 'fix', effort: 'medium', minute: 1 }), run({ model: 'claude-opus-5-6', tier: 'plan', effort: 'high', minute: 2 })]
      const versions = versionResolverOf(all, ALIASES)
      expect(versions.currentVersion('claude-code', { model: 'opus', effort: 'medium' })).toBe('claude-opus-5-5')
      expect(versions.currentVersion('claude-code', { model: 'opus', effort: 'high' })).toBe('claude-opus-5-6')
      expect(versions.currentVersion('claude-code', { model: 'opus', effort: 'xhigh' })).toBeUndefined()
    })

    it('reads each coding agent apart', () => {
      const all = [run({ model: 'gpt-6-luna', provider: 'codex', tier: 'build', minute: 1 })]
      expect(versionResolverOf(all, ALIASES).currentVersion('claude-code', SONNET)).toBeUndefined()
    })

    it.each([
      ['a run recorded by hand: a person claims it, no host saw it', { host: 'manual' as const, model: 'claude-sonnet-5-6' }],
      ['a run no route attributed', { kind: null, model: 'claude-sonnet-5-6' }],
      ['a run whose host reported no version', { model: 'sonnet' }],
      ['a run whose host reported an id that cannot be mapped', { model: 'claude-sonnet-5-6', refs: [VERSION_UNKNOWN_REF] }],
      ['a run at another effort', { model: 'claude-sonnet-5-6', effort: 'high' }]
    ])('does not let %s decide the version', (_, spec) => {
      const older = run({ model: 'claude-sonnet-5-5', minute: 1 })
      const decided = run({ ...spec, minute: 2 })
      expect(versionResolverOf([older, decided], ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-5')
    })

    it('lets a run that was cancelled or never rated decide: it ran a version all the same', () => {
      const unrated = foldLedger([
        buildRunRecord({
          host: 'claude-code',
          provider: 'claude-code',
          tier: 'build',
          taskKind: 'multi-file-feature',
          model: 'claude-sonnet-5-6',
          effort: 'xhigh',
          eventKey: 'unrated',
          at: new Date(T0 + 99 * 60_000).toISOString()
        })
      ]).runs[0]
      expect(unrated.censored).toBe(true)
      expect(versionResolverOf([run({ model: 'claude-sonnet-5-5', minute: 1 }), unrated], ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-6')
    })

    it('puts a version nobody listed in the family of the tier it ran on, the alias of the route, and never reads the id', () => {
      // claude-sonnet-9-9 is in no catalogue: its family is the one its tier names
      const all = [run({ model: 'claude-sonnet-5-5', minute: 1 }), run({ model: 'claude-sonnet-9-9', minute: 2 })]
      expect(versionResolverOf(all, ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-9-9')
      // The same run on a tier that names another family is not a run of this one, whatever its id looks like
      const elsewhere = [run({ model: 'claude-sonnet-5-5', minute: 1 }), run({ model: 'claude-sonnet-9-9', tier: 'fix', effort: 'xhigh', minute: 2 })]
      expect(versionResolverOf(elsewhere, ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-5')
    })

    it('puts a listed version in the family the catalogue says, whatever tier it ran on', () => {
      // A haiku the tier `build` ran (a project rerouted it): the catalogue says haiku, so it is no sonnet
      const all = [run({ model: 'claude-sonnet-5-5', minute: 1 }), run({ model: 'claude-haiku-5-5', minute: 2 })]
      expect(versionResolverOf(all, ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-5')
    })

    it('answers the same for the same ledger, and a ledger of the same runs in another order', () => {
      const a = run({ model: 'claude-sonnet-5-5', minute: 1 })
      const b = run({ model: 'claude-sonnet-5-6', minute: 2 })
      expect(versionResolverOf([a, b], ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-6')
      expect(versionResolverOf([b, a], ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-6')
    })

    it('resolves nothing without a ledger to read: a candidate keeps the key the grid gives it', () => {
      expect(DECLARED_VERSIONS.candidateId('claude-code', SONNET)).toBe('sonnet/xhigh')
      expect(DECLARED_VERSIONS.currentVersion('claude-code', SONNET)).toBeUndefined()
      expect(DECLARED_VERSIONS.candidateId('claude-code', { model: 'claude-sonnet-5-5', effort: 'xhigh' })).toBe('claude-sonnet-5-5/xhigh')
    })
  })

  // NFR-AEX-008: a run recorded under a pinned id is a run of that version of its family
  describe('continuity: a tier that pinned a version and now names its family keeps its key (NFR-AEX-008)', () => {
    it('measures the alias under the key the pinned id had, from the runs that were recorded under the pinned id', () => {
      const history = Array.from({ length: 6 }, (_, index) => run({ model: 'claude-sonnet-5-5', minute: index }))
      const pinned = versionResolverOf(history, undefined).candidateId('claude-code', { model: 'claude-sonnet-5-5', effort: 'xhigh' })
      const alias = versionResolverOf(history, ALIASES).candidateId('claude-code', SONNET)
      expect(alias).toBe(pinned)
      for (const entry of history) expect(runCandidateId(entry, ALIASES)).toBe(alias)
    })

    it('keeps the key of a tier whose pinned version is not in the catalogue: the tier it ran on names the family', () => {
      const history = [run({ model: 'claude-sonnet-5-4', minute: 1 })]
      expect(versionResolverOf(history, ALIASES).candidateId('claude-code', SONNET)).toBe('claude-sonnet-5-4/xhigh')
    })
  })

  describe('the memory of the ladder', () => {
    it('knows a candidate by its key', () => {
      expect(sameLadderCandidate('claude-sonnet-5-5/xhigh', { model: 'claude-sonnet-5-5', effort: 'xhigh' })).toBe(true)
      expect(sameLadderCandidate('claude-sonnet-5-5/xhigh', { model: 'claude-sonnet-5-5-20261001', effort: 'xhigh' })).toBe(true)
      expect(sameLadderCandidate('sonnet/xhigh', SONNET)).toBe(true)
    })

    it('reads a stored cloud id as the Anthropic id it names: the same candidate, and the family of it', () => {
      expect(sameLadderCandidate('us.anthropic.claude-sonnet-5-5-v1:0/xhigh', { model: 'claude-sonnet-5-5', effort: 'xhigh' })).toBe(true)
      expect(sameLadderCandidate('us.anthropic.claude-sonnet-5-5-v1:0/xhigh', SONNET)).toBe(true)
      expect(sameLadderCandidate('us.anthropic.claude-sonnet-5-5-v1:0/xhigh', { model: 'us.anthropic.claude-sonnet-5-5-v1:0', effort: 'xhigh' })).toBe(true)
      expect(sameLadderCandidate('us.anthropic.claude-sonnet-5-5-v1:0/xhigh', { model: 'opus', effort: 'xhigh' })).toBe(false)
    })

    it('knows a family alias for the version it replaced, at the same effort', () => {
      expect(sameLadderCandidate('claude-sonnet-5-5/xhigh', SONNET)).toBe(true)
      expect(sameLadderCandidate('claude-sonnet-5-5-20261001/xhigh', SONNET)).toBe(true)
      expect(sameLadderCandidate('claude-sonnet-5-5/high', SONNET)).toBe(false)
    })

    it('does not know another family, or a version nobody listed, for the alias', () => {
      expect(sameLadderCandidate('claude-opus-5-5/xhigh', SONNET)).toBe(false)
      expect(sameLadderCandidate('claude-haiku-5-5/xhigh', SONNET)).toBe(false)
      expect(sameLadderCandidate('claude-sonnet-9-9/xhigh', SONNET)).toBe(false)
      expect(sameLadderCandidate('no-effort', SONNET)).toBe(false)
    })

    it('still takes a version for another version when a tier that pins one is given another: that is a new candidate, as it always was', () => {
      expect(sameLadderCandidate('claude-sonnet-5-5/xhigh', { model: 'claude-sonnet-5-6', effort: 'xhigh' })).toBe(false)
      expect(sameLadderCandidate('sonnet/xhigh', { model: 'claude-sonnet-5-5', effort: 'xhigh' })).toBe(false)
    })
  })
})
