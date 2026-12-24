import { buildRunRecord, foldLedger, VERSION_UNKNOWN_REF, type LedgerRun } from '../../../harness/delegation-ledger'
import type { RoutingOverrides } from '../../../harness/routing-grid'
import {
  candidateId,
  currentOf,
  DECLARED_VERSIONS,
  estimatedPrices,
  lastRunVersion,
  notBefore,
  notEstimatedPrices,
  runCandidateId,
  runEffort,
  runVersion,
  sameLadderCandidate,
  VERSION_SWITCH_RUNS,
  versionlessRuns,
  versionResolverOf
} from '../../../harness/routing-versions'

import { T0 } from '../../helpers/ledger-runs'
import { PINNED } from '../../helpers/pinned-grid'

// The grid these specs were written on, whatever the shipped allocation is now (frozen-grid.ts)
jest.mock('../../../harness/routing-grid.json', () => jest.requireActual('../../helpers/frozen-grid').frozenGrid())

/** A grid whose Claude Code tiers name a family alias, injected as the project's own tiers: what the shipped grid says since #1516, spelled out. */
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
      expect(runVersion(noModel, PINNED)).toBe('claude-sonnet-5-5')
      expect(runCandidateId(noModel, PINNED)).toBe('claude-sonnet-5-5/xhigh')
      // A tier that names a family says nothing about what ran, and the shipped grid names one for every Claude Code tier (#1516)
      for (const shared of [undefined, ALIASES]) {
        expect(runVersion(noModel, shared)).toBeUndefined()
        expect(runCandidateId(noModel, shared)).toBeUndefined()
      }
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

    // The ticket said "the version its latest attributed run ran": one odd run flipped every decision of a family. The version in use now changes
    // after three attributed runs in a row of one other version, in both directions, with no order between versions and no date.
    describe('the version in use changes after three runs in a row of one other version', () => {
      const A = 'claude-sonnet-5-5'
      const B = 'claude-sonnet-5-6'
      const C = 'claude-sonnet-5-7'
      const ran = (models: string[]): LedgerRun[] => models.map((model, index) => run({ model, minute: index + 1 }))
      const current = (models: string[]) => versionResolverOf(ran(models), ALIASES).currentVersion('claude-code', SONNET)
      const many = (model: string, count: number) => Array.from({ length: count }, () => model)

      it('is the first version seen from its first run, and a new one from its third run in a row', () => {
        expect([[A], [A, B], [A, B, B], [A, B, B, B], [A, A, A, B, B, B, B]].map(current)).toEqual([A, A, A, B, B])
      })

      it('changes nothing for one or two odd runs, a version never seen before or not, older or newer, whatever comes after them', () => {
        for (const odd of [[B], [B, B], [B, A, B], [B, B, A, B, B, A]]) expect(current([...many(A, 5), ...odd])).toBe(A)
        // A version already in use, whose run comes back once or twice
        expect(current([...many(A, 5), ...many(B, 10), A, A])).toBe(B)
        expect(current([...many(A, 5), ...many(B, 10), A, B, A, A, B])).toBe(B)
        // A third version, once or twice, between two series of the same one
        expect(current([...many(A, 5), C, C, ...many(A, 5)])).toBe(A)
      })

      it('does not oscillate when two versions alternate strictly: the version in use stays what it was, run after run', () => {
        const alternating = Array.from({ length: 12 }, (_, index) => (index % 2 ? A : B))
        expect(alternating.map((_, index) => current(alternating.slice(0, index + 1)))).toEqual(many(B, 12))
        const other = Array.from({ length: 12 }, (_, index) => (index % 2 ? B : A))
        expect(other.map((_, index) => current(other.slice(0, index + 1)))).toEqual(many(A, 12))
      })

      it('goes back to a version it already saw on three runs in a row too: no order between versions', () => {
        expect(current([...many(A, 5), ...many(B, 10), A, A, A])).toBe(A)
        expect(current([...many(A, 5), ...many(B, 10), A, A, B, A])).toBe(B)
        // ...and the newer one comes back the same way
        expect(current([...many(A, 5), ...many(B, 10), ...many(A, 3), ...many(B, 3)])).toBe(B)
      })

      it('lets a run with no version neither count nor break a series', () => {
        const unknown = (minute: number) => run({ model: 'sonnet', minute })
        const marked = (minute: number) => run({ model: B, refs: [VERSION_UNKNOWN_REF], minute })
        const all = [run({ model: A, minute: 1 }), run({ model: B, minute: 2 }), unknown(3), run({ model: B, minute: 4 }), marked(5), run({ model: B, minute: 6 })]
        expect(versionResolverOf(all, ALIASES).currentVersion('claude-code', SONNET)).toBe(B)
        // The same two runs of B with nothing else do not take over, and unknown runs next to them do not count for three
        const two = [run({ model: A, minute: 1 }), run({ model: B, minute: 2 }), unknown(3), marked(4), run({ model: B, minute: 5 })]
        expect(versionResolverOf(two, ALIASES).currentVersion('claude-code', SONNET)).toBe(A)
      })

      it('is the same whatever order the ledger hands the runs in', () => {
        const all = ran([A, A, B, B, A, B, B, B])
        expect(versionResolverOf([...all].reverse(), ALIASES).currentVersion('claude-code', SONNET)).toBe(B)
      })

      describe('the window of the version in use starts where it took over', () => {
        const since = (models: string[]) => {
          const all = ran(models)
          return { all, since: versionResolverOf(all, ALIASES).since('claude-code', SONNET) }
        }

        it('has no start for the first version: every run it ever had is its own, whatever came in between', () => {
          expect(since(many(A, 5)).since).toBeUndefined()
          expect(since([A, B, A, A, B, A]).since).toBeUndefined()
        })

        it('is the first of the three runs that put a version in use, and not the third', () => {
          const { all, since: start } = since([...many(A, 5), B, B, B, B])
          expect(start).toEqual({ at: all[5].at, id: all[5].id })
        })

        it('is the first of the three runs of a version that comes back, and the earlier runs of that version stay out of its window', () => {
          const { all, since: start } = since([...many(A, 5), ...many(B, 10), ...many(A, 4)])
          expect(start).toEqual({ at: all[15].at, id: all[15].id })
          expect(versionResolverOf(all, ALIASES).currentVersion('claude-code', SONNET)).toBe(A)
        })

        it('is the first run of the last series when a version goes in and out of use', () => {
          const { all, since: start } = since([A, A, B, B, B, A, A, A, B, B, B, B])
          expect(start).toEqual({ at: all[8].at, id: all[8].id })
        })

        it('has none for a model a tier pins, and none for a tier whose family nothing resolved', () => {
          const versions = versionResolverOf(ran([...many(A, 3), ...many(B, 3)]), ALIASES)
          expect(versions.since('claude-code', { model: A, effort: 'xhigh' })).toBeUndefined()
          expect(versions.since('claude-code', { model: 'opus', effort: 'medium' })).toBeUndefined()
          expect(DECLARED_VERSIONS.since('claude-code', SONNET)).toBeUndefined()
        })

        it('tells a run inside the window from one before it, by time and then by id', () => {
          const [first, second] = ran([A, A])
          expect([notBefore(first, { at: first.at, id: first.id }), notBefore(second, { at: first.at, id: first.id }), notBefore(first, { at: second.at, id: second.id })]).toEqual([true, true, false])
          expect(notBefore(first, undefined)).toBe(true)
        })
      })
    })

    it('says the version in use of a list of versions, oldest run first, and where its window starts', () => {
      expect(VERSION_SWITCH_RUNS).toBe(3)
      expect(currentOf([])).toBeUndefined()
      expect(currentOf(['a'])).toEqual({ version: 'a', from: 0 })
      expect(currentOf(['a', 'b', 'a'])).toEqual({ version: 'a', from: 0 })
      expect(currentOf(['a', 'b', 'b'])).toEqual({ version: 'a', from: 0 })
      expect(currentOf(['a', 'b', 'b', 'b'])).toEqual({ version: 'b', from: 1 })
      expect(currentOf(['a', 'b', 'b', 'a', 'b', 'b', 'b', 'b'])).toEqual({ version: 'b', from: 4 })
      expect(currentOf(['a', 'b', 'b', 'b', 'a', 'a', 'a'])).toEqual({ version: 'a', from: 4 })
      expect(currentOf(['a', 'b', 'c', 'c', 'c'])).toEqual({ version: 'c', from: 2 })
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
      // Three of them in a row, which would put another version in use if they counted
      const decided = [2, 3, 4].map((minute) => run({ ...spec, minute }))
      expect(versionResolverOf([older, ...decided], ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-5')
    })

    it('lets runs that were cancelled or never rated decide: they ran a version all the same', () => {
      const unrated = [2, 3, 4].map(
        (minute) =>
          foldLedger([
            buildRunRecord({
              host: 'claude-code',
              provider: 'claude-code',
              tier: 'build',
              taskKind: 'multi-file-feature',
              model: 'claude-sonnet-5-6',
              effort: 'xhigh',
              eventKey: `unrated-${minute}`,
              at: new Date(T0 + minute * 60_000).toISOString()
            })
          ]).runs[0]
      )
      expect(unrated.every((entry) => entry.censored)).toBe(true)
      expect(versionResolverOf([run({ model: 'claude-sonnet-5-5', minute: 1 }), ...unrated], ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-6')
    })

    it('puts a version nobody listed in the family of the tier it ran on, the alias of the route, and never reads the id', () => {
      // claude-sonnet-9-9 is in no catalogue: its family is the one its tier names
      const unlisted = (overrides: Spec) => [2, 3, 4].map((minute) => run({ model: 'claude-sonnet-9-9', minute, ...overrides }))
      const all = [run({ model: 'claude-sonnet-5-5', minute: 1 }), ...unlisted({})]
      expect(versionResolverOf(all, ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-9-9')
      // The same runs on a tier that names another family are not runs of this one, whatever their id looks like
      const elsewhere = [run({ model: 'claude-sonnet-5-5', minute: 1 }), ...unlisted({ tier: 'fix', effort: 'xhigh' })]
      expect(versionResolverOf(elsewhere, ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-5')
    })

    it('puts a listed version in the family the catalogue says, whatever tier it ran on', () => {
      // A haiku the tier `build` ran (a project rerouted it): the catalogue says haiku, so it is no sonnet
      const all = [run({ model: 'claude-sonnet-5-5', minute: 1 }), ...[2, 3, 4].map((minute) => run({ model: 'claude-haiku-5-5', minute }))]
      expect(versionResolverOf(all, ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-5')
    })

    it('answers the same for the same ledger, and a ledger of the same runs in another order', () => {
      const all = [run({ model: 'claude-sonnet-5-5', minute: 1 }), ...[2, 3, 4].map((minute) => run({ model: 'claude-sonnet-5-6', minute }))]
      expect(versionResolverOf(all, ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-6')
      expect(versionResolverOf([...all].reverse(), ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-6')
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
      const pinned = versionResolverOf(history, PINNED).candidateId('claude-code', { model: 'claude-sonnet-5-5', effort: 'xhigh' })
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

  // #1516 AC-5: `sf agents route` says next to the alias which version its last run resolved to, from the clone's ledger alone
  describe('the version the last run of a family resolved to (#1516)', () => {
    it('is the version of the latest run of the family, whichever tier that names the alias it ran on, and at whatever effort', () => {
      const alsoSonnet: RoutingOverrides = { tiers: { edit: { 'claude-code': { model: 'sonnet', effort: 'high' } } } }
      const all = [run({ model: 'claude-sonnet-5-5', minute: 1 }), run({ model: 'claude-sonnet-5-6', minute: 2, tier: 'edit', effort: 'high' })]
      expect(lastRunVersion(all, alsoSonnet, 'claude-code', 'sonnet')).toBe('claude-sonnet-5-6')
      expect(lastRunVersion([...all].reverse(), alsoSonnet, 'claude-code', 'sonnet')).toBe('claude-sonnet-5-6')
      // A tier that names another family's alias is no run of this one, whatever version its run reported
      expect(lastRunVersion(all, undefined, 'claude-code', 'sonnet')).toBe('claude-sonnet-5-5')
    })

    it('is not the version in use: it follows the last run, not the three that take a version over', () => {
      const all = [...[1, 2, 3].map((minute) => run({ model: 'claude-sonnet-5-5', minute })), run({ model: 'claude-sonnet-5-6', minute: 4 })]
      expect(versionResolverOf(all, ALIASES).currentVersion('claude-code', SONNET)).toBe('claude-sonnet-5-5')
      expect(lastRunVersion(all, ALIASES, 'claude-code', 'sonnet')).toBe('claude-sonnet-5-6')
    })

    it('says nothing without a run of the family, and nothing of a run of another family', () => {
      expect(lastRunVersion([], undefined, 'claude-code', 'sonnet')).toBeUndefined()
      const opus = [run({ model: 'claude-opus-5-5', tier: 'fix', effort: 'medium', minute: 1 })]
      expect(lastRunVersion(opus, undefined, 'claude-code', 'sonnet')).toBeUndefined()
      expect(lastRunVersion(opus, undefined, 'claude-code', 'opus')).toBe('claude-opus-5-5')
    })

    it('puts a version nobody listed in the family of the tier it ran on, as the windows do', () => {
      const all = [run({ model: 'claude-sonnet-9-9', minute: 1 })]
      expect(lastRunVersion(all, undefined, 'claude-code', 'sonnet')).toBe('claude-sonnet-9-9')
      expect(lastRunVersion(all, undefined, 'claude-code', 'opus')).toBeUndefined()
    })

    it.each([
      ['a run whose host reported no version', { model: 'sonnet' }],
      ['a run that carries the mark', { model: 'claude-sonnet-5-6', refs: [VERSION_UNKNOWN_REF] }],
      ['a stored cloud id', { model: 'us.anthropic.claude-sonnet-5-6-v1:0' }],
      ['a run recorded by hand', { host: 'manual' as const, model: 'claude-sonnet-5-6' }]
    ])('does not name the version of %s', (_, spec) => {
      const all = [run({ model: 'claude-sonnet-5-5', minute: 1 }), run({ ...spec, minute: 2 })]
      expect(lastRunVersion(all, undefined, 'claude-code', 'sonnet')).toBe('claude-sonnet-5-5')
    })

    it('reads each coding agent apart', () => {
      const all = [run({ model: 'gpt-6.1-sol', provider: 'codex', tier: 'build', minute: 1 })]
      expect(lastRunVersion(all, undefined, 'claude-code', 'sonnet')).toBeUndefined()
    })

    it('counts a run no route attributed: it ran that version all the same', () => {
      expect(lastRunVersion([run({ model: 'claude-sonnet-5-6', kind: null, minute: 1 })], undefined, 'claude-code', 'sonnet')).toBe('claude-sonnet-5-6')
    })

    // A tier the project pinned to a version of the family runs that version whatever the alias resolves to: its runs say nothing of the alias
    describe('comes from a tier that names the alias, never from a pinned tier of the same family', () => {
      const PLAN_PINNED: RoutingOverrides = { tiers: { plan: { 'claude-code': { model: 'claude-opus-5-5', effort: 'high' } } } }

      it('does not read the later run of a pinned tier of the family', () => {
        const all = [run({ model: 'claude-opus-5-6', tier: 'fix', effort: 'medium', minute: 1 }), run({ model: 'claude-opus-5-5', tier: 'plan', effort: 'high', minute: 2 })]
        expect(lastRunVersion(all, PLAN_PINNED, 'claude-code', 'opus')).toBe('claude-opus-5-6')
        // Without the pin the same two runs are both runs of the alias, and the later one is read
        expect(lastRunVersion(all, undefined, 'claude-code', 'opus')).toBe('claude-opus-5-5')
      })

      it('says nothing when the only runs of the family are those of a pinned tier', () => {
        const all = [run({ model: 'claude-opus-5-5', tier: 'plan', effort: 'high', minute: 1 }), run({ model: null, tier: 'plan', effort: 'high', minute: 2 })]
        expect(lastRunVersion(all, PLAN_PINNED, 'claude-code', 'opus')).toBeUndefined()
      })
    })
  })

  // #1516 point 5: `sf status` says when a coding agent's recent runs carry no version, since the routing learns nothing from them
  describe('the recent runs that carry no version (#1516)', () => {
    const SINCE = new Date(T0)

    it('counts them per coding agent, out of the recent runs recorded by a host', () => {
      const all = [
        run({ model: 'claude-sonnet-5-6', minute: 1 }),
        run({ model: 'sonnet', minute: 2 }),
        run({ model: 'claude-sonnet-5-6', refs: [VERSION_UNKNOWN_REF], minute: 3 }),
        run({ model: 'us.anthropic.claude-sonnet-5-6-v1:0', minute: 4 })
      ]
      expect(versionlessRuns(all, ALIASES, SINCE)).toEqual([{ provider: 'claude-code', runs: 4, unversioned: 3 }])
    })

    it('says nothing when every recent run names its version', () => {
      expect(versionlessRuns([run({ model: 'claude-sonnet-5-6', minute: 1 }), run({ model: 'claude-opus-5-5', tier: 'fix', effort: 'medium', minute: 2 })], ALIASES, SINCE)).toEqual([])
      expect(versionlessRuns([], ALIASES, SINCE)).toEqual([])
    })

    it('leaves out a run before the window, a run recorded by hand and a run a later stop of its agent replaced', () => {
      const all = [run({ model: 'sonnet', minute: -60 }), run({ model: 'sonnet', host: 'manual', minute: 2 }), run({ model: 'claude-sonnet-5-6', minute: 3 })]
      expect(versionlessRuns(all, ALIASES, SINCE)).toEqual([])
      expect(versionlessRuns([{ ...run({ model: 'sonnet', minute: 4 }), superseded: true }], ALIASES, SINCE)).toEqual([])
    })

    it('does not count a run that carries no model on a tier that pins one: it ran that version', () => {
      expect(versionlessRuns([run({ model: null, tier: 'plan', effort: 'high', minute: 1 })], PINNED, SINCE)).toEqual([])
      // On a tier that names its family the same run says nothing about the version
      expect(versionlessRuns([run({ model: null, tier: 'plan', effort: 'high', minute: 1 })], ALIASES, SINCE)).toEqual([{ provider: 'claude-code', runs: 1, unversioned: 1 }])
    })

    it('reads each coding agent apart and lists the ones that have some, in order', () => {
      const all = [run({ model: 'claude-sonnet-5-6', minute: 1 }), run({ model: null, provider: 'codex', tier: 'build', effort: 'medium', minute: 2 }), run({ model: 'sonnet', minute: 3 })]
      // Codex's tier pins a model, so a run with none falls back to it and is not versionless
      expect(versionlessRuns(all, ALIASES, SINCE)).toEqual([{ provider: 'claude-code', runs: 2, unversioned: 1 }])
    })
  })

  describe('the recent runs priced as another version (#1518)', () => {
    const SINCE = new Date(T0)
    const E = { model: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet' }
    const priced = (minute: number, estimates = [E]): LedgerRun => ({ ...run({ model: E.model, minute }), countedCost: { amount: '0.30000000', currency: 'USD' }, estimates })

    it('counts the runs of a version priced as another one, and names both', () => {
      expect(estimatedPrices([priced(1), priced(2), run({ model: 'claude-sonnet-5-6', minute: 3 })], SINCE)).toEqual([{ version: E.model, pricedAs: E.pricedAs, family: 'sonnet', runs: 2 }])
    })

    it('says nothing when no recent run is an estimate, which is every run of a ledger that was only folded', () => {
      expect(estimatedPrices([run({ model: 'claude-sonnet-5-6', minute: 1 }), run({ model: E.model, minute: 2 })], SINCE)).toEqual([])
      expect(estimatedPrices([], SINCE)).toEqual([])
    })

    it('leaves out a run before the window, a run a later stop of its agent replaced and a run with no cost', () => {
      expect(estimatedPrices([priced(-60)], SINCE)).toEqual([])
      expect(estimatedPrices([{ ...priced(1), superseded: true }], SINCE)).toEqual([])
      expect(estimatedPrices([{ ...priced(1), countedCost: null }], SINCE)).toEqual([])
    })

    it('lists the versions in order, and a version once per version it is priced as', () => {
      const other = { model: 'claude-opus-5-7', pricedAs: 'claude-opus-5-6', family: 'opus' }
      expect(estimatedPrices([priced(1, [other]), priced(2), priced(3, [E, other])], SINCE)).toEqual([
        { version: other.model, pricedAs: other.pricedAs, family: 'opus', runs: 2 },
        { version: E.model, pricedAs: E.pricedAs, family: 'sonnet', runs: 2 }
      ])
    })
  })

  // The Agent tool's `model` parameter, or a forced variable, runs another family than the tier's: left unpriced, and said
  describe('the recent runs left unpriced because of the family their name says (#1518)', () => {
    const SINCE = new Date(T0)
    const R = { model: 'claude-opus-5-7', family: 'sonnet', ofFamily: 'opus' }
    const refused = (minute: number, notEstimated = [R]): LedgerRun => ({ ...run({ model: R.model, minute }), countedCost: null, notEstimated })

    it('counts the runs of a version left unpriced, with the family of the tier and the family of the version', () => {
      expect(notEstimatedPrices([refused(1), refused(2), run({ model: 'claude-sonnet-5-6', minute: 3 })], SINCE)).toEqual([{ version: R.model, family: 'sonnet', ofFamily: 'opus', runs: 2 }])
    })

    it('says nothing when no recent run was refused an estimate, and leaves out a run before the window or one a later stop replaced', () => {
      expect(notEstimatedPrices([run({ model: 'claude-sonnet-5-7', minute: 1 })], SINCE)).toEqual([])
      expect(notEstimatedPrices([refused(-60)], SINCE)).toEqual([])
      expect(notEstimatedPrices([{ ...refused(1), superseded: true }], SINCE)).toEqual([])
      expect(notEstimatedPrices([], SINCE)).toEqual([])
    })
  })
})
