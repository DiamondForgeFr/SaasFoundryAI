import { reportsNoVersion, type LedgerRun } from './delegation-ledger'
import { familyOf, isFamilyAlias, versionKey } from './model-versions'
import { resolveTierCandidate, type RoutingOverrides, type RoutingProvider } from './routing-grid'

/**
 * Which version a statistic is about (#1517, FR-AEX-017, DS-AEX-014).
 *
 * The routing measures a **candidate** (a model at an effort) and keeps one window of runs for it. When a tier pins a model, the candidate is that
 * version and nothing here changes anything. When a tier names a **family alias** (`sonnet`), the host runs the latest release of the family, and
 * the version that ran is only known from the ledger. So:
 *
 * - a run is keyed by the exact version the host reported, at its effort: `claude-sonnet-5-6/xhigh`;
 * - a tier's candidate is keyed by the version its latest attributed run resolved to, at its effort. The first run of a newer version starts an
 *   empty window, and the older version's runs stay in the ledger and the reports;
 * - a run with no version (the host reported none, or an id that cannot be mapped) is counted in no window.
 *
 * **Continuity** (NFR-AEX-008) is the rule that matters most. A run recorded under a pinned id is a run of that version of its family, so the day
 * a tier that pinned `claude-sonnet-5-5` names `sonnet` instead, the latest attributed run of that candidate resolved to `claude-sonnet-5-5`: the
 * candidate has the key it had, the same window, the same decisions. Moving from a pinned id to its alias starts no window, no trial, no adoption
 * and no move.
 */

/** The key the statistics of a candidate follow, as the grid names it: `<model>/<effort>`, a dated snapshot being the same model. */
export const candidateId = (candidate: { model: string; effort: string }): string => `${versionKey(candidate.model)}/${candidate.effort}`

/**
 * The version a run ran, or undefined: `version unknown`, which is counted in no window. A run that carries no model falls back to the model of the
 * tier it ran on when that tier pins one (a run recorded by hand, a line written before models were recorded), as it always did; a tier that names a
 * family says nothing about what ran.
 */
export function runVersion(run: Pick<LedgerRun, 'candidate' | 'evidenceRefs' | 'tier' | 'provider'>, shared: RoutingOverrides | undefined): string | undefined {
  if (reportsNoVersion(run)) return undefined
  const fallback = run.candidate.model === null ? resolveTierCandidate(run.tier, run.provider, shared) : undefined
  const model = run.candidate.model ?? (fallback && !isFamilyAlias(fallback.model) ? fallback.model : undefined)
  return model ? versionKey(model) : undefined
}

/** The effort a run ran at; one that recorded none falls back to what its tier runs. */
export function runEffort(run: Pick<LedgerRun, 'candidate' | 'tier' | 'provider'>, shared: RoutingOverrides | undefined): string | undefined {
  return run.candidate.effort ?? resolveTierCandidate(run.tier, run.provider, shared)?.effort
}

/** The candidate a run belongs to, `<exact version>/<effort>`; undefined for a run with no version, which no window holds. */
export function runCandidateId(run: Pick<LedgerRun, 'candidate' | 'evidenceRefs' | 'tier' | 'provider'>, shared: RoutingOverrides | undefined): string | undefined {
  const version = runVersion(run, shared)
  const effort = runEffort(run, shared)
  return version && effort ? `${version}/${effort}` : undefined
}

/** What a candidate is keyed by: the version it runs now, which a pinned candidate states and a family alias reads from the ledger. */
export interface VersionResolver {
  /** The version a tier's candidate runs now; undefined for a family alias no attributed run has resolved yet. */
  currentVersion(provider: RoutingProvider, candidate: { model: string; effort: string }): string | undefined
  /** `<version>/<effort>`, or `<alias>/<effort>` for an alias nothing has resolved: no run matches that key, so its window is empty. */
  candidateId(provider: RoutingProvider, candidate: { model: string; effort: string }): string
}

/** Resolves nothing: a candidate keeps the key the grid gives it. What every reader did before a tier could name a family. */
export const DECLARED_VERSIONS: VersionResolver = {
  currentVersion: (_provider, candidate) => (isFamilyAlias(candidate.model) ? undefined : versionKey(candidate.model)),
  candidateId: (_provider, candidate) => candidateId(candidate)
}

/** `ran` after `than`, by time and then by id: the order the ledger itself sorts in. */
const later = (ran: Pick<LedgerRun, 'at' | 'id'>, than: Pick<LedgerRun, 'at' | 'id'>): boolean => ran.at > than.at || (ran.at === than.at && ran.id.localeCompare(than.id) > 0)

class LedgerVersions implements VersionResolver {
  private latest: Map<string, string> | undefined

  constructor(
    private readonly runs: readonly LedgerRun[],
    private readonly shared: RoutingOverrides | undefined
  ) {}

  currentVersion(provider: RoutingProvider, candidate: { model: string; effort: string }): string | undefined {
    if (!isFamilyAlias(candidate.model)) return versionKey(candidate.model)
    return this.index().get(this.key(provider, candidate.model, candidate.effort))
  }

  candidateId(provider: RoutingProvider, candidate: { model: string; effort: string }): string {
    return `${this.currentVersion(provider, candidate) ?? candidate.model}/${candidate.effort}`
  }

  private key = (provider: string, family: string, effort: string): string => `${provider}\u0000${family}\u0000${effort}`

  /**
   * The version of the latest attributed run of each family at each effort, per coding agent. Attributed: a route says which kind of work it was,
   * and a host hook recorded it (a run recorded by hand is a person's claim, not what ran). Not required to be rated: a cancelled run ran a version
   * all the same. A run belongs to a family by the catalogue's word for its version or, for a version nobody listed, by the family its tier names
   * (the alias of the route): never by reading the id.
   */
  private index(): Map<string, string> {
    if (this.latest) return this.latest
    const newest = new Map<string, LedgerRun>()
    const tierFamilies = new Map<string, string | undefined>()
    for (const run of this.runs) {
      if (run.taskKind === null || run.host === 'manual' || run.superseded) continue
      const version = runVersion(run, this.shared)
      const effort = runEffort(run, this.shared)
      if (!version || !effort) continue
      const tierKey = `${run.provider}\u0000${run.tier}`
      if (!tierFamilies.has(tierKey)) tierFamilies.set(tierKey, familyOf(resolveTierCandidate(run.tier, run.provider, this.shared)?.model))
      const family = familyOf(version) ?? tierFamilies.get(tierKey)
      if (!family) continue
      const key = this.key(run.provider, family, effort)
      const seen = newest.get(key)
      if (!seen || later(run, seen)) newest.set(key, run)
    }
    this.latest = new Map([...newest].map(([key, run]) => [key, runVersion(run, this.shared)!]))
    return this.latest
  }
}

const resolvers = new WeakMap<readonly LedgerRun[], WeakMap<object, VersionResolver>>()
const NO_OVERRIDES = {}

/**
 * The resolver of a ledger state under a routing: built once per state, like the other indexes of the adjustment. A caller that changes the
 * array in place gets a stale answer; the ledger hands out a new array whenever it changes.
 */
export function versionResolverOf(runs: readonly LedgerRun[], shared: RoutingOverrides | undefined): VersionResolver {
  let bySharing = resolvers.get(runs)
  if (!bySharing) {
    bySharing = new WeakMap()
    resolvers.set(runs, bySharing)
  }
  const key = shared ?? NO_OVERRIDES
  let resolver = bySharing.get(key)
  if (!resolver) {
    resolver = new LedgerVersions(runs, shared)
    bySharing.set(key, resolver)
  }
  return resolver
}

// --- the memory of the ladder -------------------------------------------------------------------------

/**
 * Whether the candidate a tier ran when the adjustment last looked at the ladder (`stored`, `<model>/<effort>`) is the candidate the tier runs now.
 * The same key is. So is a family alias at the same effort whose family the stored model belongs to: the tier that pinned `claude-sonnet-5-5` and
 * now names `sonnet` runs the candidate it ran, not a new one, and no trial or adoption follows from a change of how it is spelled. A version that
 * replaces another version of a pinned tier is still a different candidate, as it always was.
 */
export function sameLadderCandidate(stored: string, candidate: { model: string; effort: string }): boolean {
  if (stored === candidateId(candidate)) return true
  if (!isFamilyAlias(candidate.model)) return false
  const split = stored.lastIndexOf('/')
  if (split < 0 || stored.slice(split + 1) !== candidate.effort) return false
  return familyOf(stored.slice(0, split)) === candidate.model
}
