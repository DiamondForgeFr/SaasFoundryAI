import { reportsNoVersion, type LedgerRun } from './delegation-ledger'
import { declaredVersionKey, familyOf, isFamilyAlias, mapReportedModel, versionKey } from './model-versions'
import { DEFAULT_ADJUST_POLICY } from './routing-adjust-config'
import { resolveTierCandidate, type RoutingOverrides, type RoutingProvider } from './routing-grid'

/**
 * Which version a statistic is about (#1517, FR-AEX-017, DS-AEX-014).
 *
 * The routing measures a **candidate** (a model at an effort) and keeps one window of runs for it. When a tier pins a model, the candidate is that
 * version and nothing here changes anything. When a tier names a **family alias** (`sonnet`), the host runs the latest release of the family, and
 * the version that ran is only known from the ledger. So:
 *
 * - a run is keyed by the exact version the host reported, at its effort: `claude-sonnet-5-6/xhigh`;
 * - a tier's candidate is keyed by the current version of its family at its effort (see `currentOf`: the newest version the ledger has seen,
 *   which one odd run of another version does not change). The first run of a newer version starts an empty window, and the older version's runs
 *   stay in the ledger and the reports;
 * - a run with no version (the host reported none, or an id that cannot be mapped) is counted in no window.
 *
 * **Continuity** (NFR-AEX-008) is the rule that matters most. A run recorded under a pinned id is a run of that version of its family, so the day
 * a tier that pinned `claude-sonnet-5-5` names `sonnet` instead, the only version the ledger has seen of that candidate is `claude-sonnet-5-5`: the
 * candidate has the key it had, the same window, the same decisions. Moving from a pinned id to its alias starts no window, no trial, no adoption
 * and no move.
 */

/**
 * The key the statistics of a candidate follow, as the grid names it: `<model>/<effort>`, a dated snapshot being the same model. A model that is
 * a cloud id is keyed as the Anthropic id the capture stores for the runs it records (`declaredVersionKey`).
 */
export const candidateId = (candidate: { model: string; effort: string }): string => `${declaredVersionKey(candidate.model)}/${candidate.effort}`

/**
 * The version a run ran, or undefined: `version unknown`, which is counted in no window. A run that carries no model falls back to the model of the
 * tier it ran on when that tier pins one (a run recorded by hand, a line written before models were recorded), as it always did; a tier that names a
 * family says nothing about what ran.
 *
 * A stored model that is a **cloud id** (`us.anthropic.claude-sonnet-5-5-v1:0`) is a line written before the capture mapped ids. Read with the same
 * function, it would be the Anthropic id it names, and every such line would at once fill the window of the pinned candidate that never counted
 * it, and of a tier that names its family: a move nobody asked for, made by an update of the CLI or by the switch of the grid. Those lines stay
 * in the ledger and in the report as `version unknown`, and no window counts them, under either grid.
 */
export function runVersion(run: Pick<LedgerRun, 'candidate' | 'evidenceRefs' | 'tier' | 'provider'>, shared: RoutingOverrides | undefined): string | undefined {
  if (reportsNoVersion(run)) return undefined
  if (run.candidate.model !== null) {
    const mapped = mapReportedModel(run.candidate.model)
    return mapped !== null && mapped === run.candidate.model ? versionKey(mapped) : undefined
  }
  const fallback = resolveTierCandidate(run.tier, run.provider, shared)
  return fallback && !isFamilyAlias(fallback.model) ? declaredVersionKey(fallback.model) : undefined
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
  currentVersion: (_provider, candidate) => (isFamilyAlias(candidate.model) ? undefined : declaredVersionKey(candidate.model)),
  candidateId: (_provider, candidate) => candidateId(candidate)
}

/** `ran` after `than`, by time and then by id: the order the ledger itself sorts in. */
const later = (ran: Pick<LedgerRun, 'at' | 'id'>, than: Pick<LedgerRun, 'at' | 'id'>): boolean => ran.at > than.at || (ran.at === than.at && ran.id.localeCompare(than.id) > 0)

/**
 * The current version of a family at an effort, from the versions its attributed runs ran, oldest run first.
 *
 * The version in use is the **newest one the ledger has seen**, by first appearance, and one run of another version does not change it:
 *
 * - a version never seen before is the new current version at its first run. That run starts its window (AC-3): the failures of the version
 *   before are not counted against it, and until its own window holds enough runs nothing escalates or de-escalates on it (three failures of
 *   its own are needed to escalate, eight trial successes to descend). The ledger cannot tell a newer version from an older one that appears
 *   late, because a family is never read from the shape of an id: a version first seen is taken for the newer;
 * - a version already seen, which is not the current one, becomes current again only on **sustained evidence**: its runs are the last `window`
 *   runs of the family at that effort, a full window and nothing else between them. One run of it, or several mixed with the current version's,
 *   do not hide the failures of the version in use, do not offer a trial while it fails and do not make the version oscillate. The same holds
 *   after a return: one run of the version left behind changes nothing.
 *
 * The alias being rolled back, or a host that still serves an older version on some runs, is therefore noticed after a window, not on a run.
 */
export function currentOf(versions: readonly string[], window: number): string | undefined {
  const seen = new Set<string>()
  let current: string | undefined
  let streakOf: string | undefined
  let streak = 0
  for (const version of versions) {
    streak = version === streakOf ? streak + 1 : 1
    streakOf = version
    if (!seen.has(version)) {
      seen.add(version)
      current = version
    } else if (version !== current && streak >= window) current = version
  }
  return current
}

class LedgerVersions implements VersionResolver {
  private latest: Map<string, string> | undefined

  constructor(
    private readonly runs: readonly LedgerRun[],
    private readonly shared: RoutingOverrides | undefined,
    private readonly window: number
  ) {}

  currentVersion(provider: RoutingProvider, candidate: { model: string; effort: string }): string | undefined {
    if (!isFamilyAlias(candidate.model)) return declaredVersionKey(candidate.model)
    return this.index().get(this.key(provider, candidate.model, candidate.effort))
  }

  candidateId(provider: RoutingProvider, candidate: { model: string; effort: string }): string {
    return `${this.currentVersion(provider, candidate) ?? candidate.model}/${candidate.effort}`
  }

  private key = (provider: string, family: string, effort: string): string => `${provider}\u0000${family}\u0000${effort}`

  /**
   * The current version of each family at each effort, per coding agent (`currentOf` says how). Attributed: a route says which kind of work it
   * was, and a host hook recorded it (a run recorded by hand is a person's claim, not what ran). Not required to be rated: a cancelled run ran a
   * version all the same. A run belongs to a family by the catalogue's word for its version or, for a version nobody listed, by the family its
   * tier names (the alias of the route): never by reading the id.
   */
  private index(): Map<string, string> {
    if (this.latest) return this.latest
    const sequences = new Map<string, Array<{ run: LedgerRun; version: string }>>()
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
      const sequence = sequences.get(key)
      if (sequence) sequence.push({ run, version })
      else sequences.set(key, [{ run, version }])
    }
    this.latest = new Map()
    for (const [key, sequence] of sequences) {
      sequence.sort((left, right) => (later(left.run, right.run) ? 1 : -1))
      const current = currentOf(
        sequence.map((entry) => entry.version),
        this.window
      )
      if (current) this.latest.set(key, current)
    }
    return this.latest
  }
}

const resolvers = new WeakMap<readonly LedgerRun[], WeakMap<object, Map<number, VersionResolver>>>()
const NO_OVERRIDES = {}

/**
 * The resolver of a ledger state under a routing and a window: built once per state, like the other indexes of the adjustment. A caller that
 * changes the array in place gets a stale answer; the ledger hands out a new array whenever it changes. `window` is the size of the window of the
 * adjustment (`modules.harness.routing.adjust.window`, 20 by default): the number of runs an older version needs to become current again.
 */
export function versionResolverOf(runs: readonly LedgerRun[], shared: RoutingOverrides | undefined, window: number = DEFAULT_ADJUST_POLICY.window): VersionResolver {
  let bySharing = resolvers.get(runs)
  if (!bySharing) {
    bySharing = new WeakMap()
    resolvers.set(runs, bySharing)
  }
  const key = shared ?? NO_OVERRIDES
  let byWindow = bySharing.get(key)
  if (!byWindow) {
    byWindow = new Map()
    bySharing.set(key, byWindow)
  }
  let resolver = byWindow.get(window)
  if (!resolver) {
    resolver = new LedgerVersions(runs, shared, window)
    byWindow.set(window, resolver)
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
  const split = stored.lastIndexOf('/')
  if (split < 0 || stored.slice(split + 1) !== candidate.effort) return false
  // The stored model is read as a tier's model is keyed: a cloud id the memory kept is the Anthropic id it names.
  const model = declaredVersionKey(stored.slice(0, split))
  if (`${model}/${candidate.effort}` === candidateId(candidate)) return true
  return isFamilyAlias(candidate.model) && familyOf(model) === candidate.model
}
