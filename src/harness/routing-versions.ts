import { reportsNoVersion, type LedgerRun } from './delegation-ledger'
import { catalogueFamilies } from './model-prices'
import { declaredVersionKey, familyOf, isFamilyAlias, mapReportedModel, plainlyOfFamily, versionKey } from './model-versions'
import { resolveTierCandidate, type RoutingOverrides, type RoutingProvider } from './routing-grid'

/**
 * Which version a statistic is about (#1517, FR-AEX-017, DS-AEX-014).
 *
 * The routing measures a **candidate** (a model at an effort) and keeps one window of runs for it. When a tier pins a model, the candidate is that
 * version and nothing here changes anything. When a tier names a **family alias** (`sonnet`), the host runs the version of the family it resolves, and
 * the version that ran is only known from the ledger. So:
 *
 * - a run is keyed by the exact version the host reported, at its effort: `claude-sonnet-5-6/xhigh`;
 * - a tier's candidate is keyed by the version in use of its family at its effort (see `currentOf`: it changes when the last three runs are all of
 *   one other version, which one or two odd runs do not do). A version that was never in use starts an empty window, and the runs of the other
 *   versions stay in the ledger and the reports;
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

/**
 * Where the window of a version in use starts: the first of the runs that put it in use. A run before it, whatever version it ran, is not read by
 * any statistic of that version: not the window of an escalation, not a trial, not the share of trials. Two readings do not start here (#1516): the
 * cooldown of a failed trial follows the version that failed, and a route issued and not yet recorded holds its share until it expires.
 */
export interface Takeover {
  at: string
  id: string
}

/** What a candidate is keyed by: the version it runs now, which a pinned candidate states and a family alias reads from the ledger. */
export interface VersionResolver {
  /** The version a tier's candidate runs now; undefined for a family alias no attributed run has resolved yet. */
  currentVersion(provider: RoutingProvider, candidate: { model: string; effort: string }): string | undefined
  /** `<version>/<effort>`, or `<alias>/<effort>` for an alias nothing has resolved: no run matches that key, so its window is empty. */
  candidateId(provider: RoutingProvider, candidate: { model: string; effort: string }): string
  /**
   * Where the window of the candidate starts, when another version was in use before it: the runs of the first version a ledger saw are all its
   * own, so it has no start, and neither has a model a tier pins.
   */
  since(provider: RoutingProvider, candidate: { model: string; effort: string }): Takeover | undefined
}

/** Resolves nothing: a candidate keeps the key the grid gives it. What every reader did before a tier could name a family. */
export const DECLARED_VERSIONS: VersionResolver = {
  currentVersion: (_provider, candidate) => (isFamilyAlias(candidate.model) ? undefined : declaredVersionKey(candidate.model)),
  candidateId: (_provider, candidate) => candidateId(candidate),
  since: () => undefined
}

/** Whether a run is inside the window that starts at `since`: not before it, by time and then by id, the order the ledger itself sorts in. */
export const notBefore = (run: Pick<LedgerRun, 'at' | 'id'>, since: Takeover | undefined): boolean =>
  since === undefined || run.at > since.at || (run.at === since.at && run.id.localeCompare(since.id) >= 0)

/** `ran` after `than`, by time and then by id: the order the ledger itself sorts in. */
const later = (ran: Pick<LedgerRun, 'at' | 'id'>, than: Pick<LedgerRun, 'at' | 'id'>): boolean => ran.at > than.at || (ran.at === than.at && ran.id.localeCompare(than.id) > 0)

/**
 * How many attributed runs in a row of one other version change the version in use. Not a setting of the manifest, and not tied to the window of
 * the adjustment: it says how fast the routing notices that the host runs another version, which is a fact about hosts and not a tuning of the
 * routing. One or two runs of another version are noise (a session on an older default, a fast mode); three in a row are what the host runs now.
 */
export const VERSION_SWITCH_RUNS = 3

/**
 * The version in use of a family at an effort, from the versions its attributed runs ran, oldest run first.
 *
 * The first version seen is in use from its first run. After that the version in use changes when the **last `VERSION_SWITCH_RUNS` runs** are all
 * of one other version: the same rule in both directions, with no order between versions (a family is never read from the shape of an id, so
 * nothing says which of two versions is the newer) and no date. A run with no version never reaches this function: it neither counts nor breaks
 * a series.
 *
 * - One or two runs of another version change nothing, whether that version is new or already seen, older or newer, so they hide no failure of
 *   the version in use and offer no trial while it fails. Strictly alternating versions leave the version in use where it was.
 * - A version takes over at its third run in a row, and its window holds **its own runs since it took over**, counted from the first of those
 *   three: a version with no run before has an empty window of its own (AC-3), and a version coming back finds the failures that made it come
 *   back, the ones of the series itself, and not the ones of a spell that ended long ago. The runs of the first version are all its own: before
 *   any change, nothing starts anywhere, so the history a ledger has always had keeps its window.
 * - Two versions used in turn change the version in use from time to time, and each change starts a new window: such a kind mostly holds, and the
 *   version that is not in use is shown in the report and decides nothing.
 *
 * Returns the version in use and the position (in `versions`) of the first run of its window; 0 means the version has been in use from the start.
 */
export function currentOf(versions: readonly string[]): { version: string; from: number } | undefined {
  let current: { version: string; from: number } | undefined
  let streakOf: string | undefined
  let streakFrom = 0
  versions.forEach((version, index) => {
    if (version !== streakOf) {
      streakOf = version
      streakFrom = index
    }
    if (current === undefined) current = { version, from: 0 }
    else if (version !== current.version && index - streakFrom + 1 >= VERSION_SWITCH_RUNS) current = { version, from: streakFrom }
  })
  return current
}

class LedgerVersions implements VersionResolver {
  private latest: Map<string, { version: string; since: Takeover | undefined }> | undefined

  constructor(
    private readonly runs: readonly LedgerRun[],
    private readonly shared: RoutingOverrides | undefined
  ) {}

  currentVersion(provider: RoutingProvider, candidate: { model: string; effort: string }): string | undefined {
    if (!isFamilyAlias(candidate.model)) return declaredVersionKey(candidate.model)
    return this.inUse(provider, candidate)?.version
  }

  candidateId(provider: RoutingProvider, candidate: { model: string; effort: string }): string {
    return `${this.currentVersion(provider, candidate) ?? candidate.model}/${candidate.effort}`
  }

  since(provider: RoutingProvider, candidate: { model: string; effort: string }): Takeover | undefined {
    return isFamilyAlias(candidate.model) ? this.inUse(provider, candidate)?.since : undefined
  }

  private inUse = (provider: RoutingProvider, candidate: { model: string; effort: string }) => this.index().get(this.key(provider, candidate.model, candidate.effort))

  private key = (provider: string, family: string, effort: string): string => `${provider}\u0000${family}\u0000${effort}`

  /**
   * The version in use of each family at each effort, per coding agent, and where its window starts (`currentOf` says how). Attributed: a route
   * says which kind of work it was, and a host hook recorded it (a run recorded by hand is a person's claim, not what ran). Not required to be
   * rated: a cancelled run ran a version all the same. A run belongs to a family by the catalogue's word for its version or, for a version
   * nobody listed, by the family its tier names (the alias of the route): never by reading the id.
   */
  private index(): Map<string, { version: string; since: Takeover | undefined }> {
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
      const current = currentOf(sequence.map((entry) => entry.version))
      if (!current) continue
      const first = sequence[current.from].run
      this.latest.set(key, { version: current.version, since: current.from === 0 ? undefined : { at: first.at, id: first.id } })
    }
    return this.latest
  }
}

/**
 * The version the last run of a family alias resolved to, for what `sf agents route` says next to the alias (#1516): the run recorded by a host
 * hook that came last, of a coding agent, on a tier that **names the alias** (`opus`), whose version the host reported and the catalogue puts in
 * the family. A run of a tier the project pinned to a version of the same family (`claude-opus-5-5`) says what that pin ran, not what the alias
 * resolved to, so it is not read. It is information, never a statistic: it is not the version in use (that one changes after three runs in a row,
 * `currentOf`), and a run with no version, recorded by hand or replaced by a later stop of its agent does not count. Undefined when the ledger knows none.
 */
export function lastRunVersion(runs: readonly LedgerRun[], shared: RoutingOverrides | undefined, provider: RoutingProvider, family: string): string | undefined {
  const namesAlias = new Map<string, boolean>()
  let last: { run: LedgerRun; version: string } | undefined
  for (const run of runs) {
    if (run.provider !== provider || run.host === 'manual' || run.superseded) continue
    const version = runVersion(run, shared)
    // A version nobody lists has no family to compare: the alias its tier names says which family it is of.
    if (!version || (familyOf(version) ?? family) !== family) continue
    if (!namesAlias.has(run.tier)) namesAlias.set(run.tier, resolveTierCandidate(run.tier, run.provider, shared)?.model === family)
    if (!namesAlias.get(run.tier)) continue
    if (!last || later(run, last.run)) last = { run, version }
  }
  return last?.version
}

/** What `sf status` says about the recent runs of a coding agent that carry no version (#1516): how many, out of how many. */
export interface VersionlessRuns {
  provider: RoutingProvider
  runs: number
  unversioned: number
}

/**
 * The coding agents with a recent run (a host hook recorded it, no later stop of its agent replaced it, `at` is not before `since`) that carries no
 * version: the host reported none, or an id that cannot be mapped. Such a run is kept and counted in no window, so when they are most of what an
 * agent records the routing learns nothing from it, and `sf status` says so. An agent whose recent runs all carry a version is not listed.
 */
export function versionlessRuns(runs: readonly LedgerRun[], shared: RoutingOverrides | undefined, since: Date): VersionlessRuns[] {
  const from = since.toISOString()
  const counts = new Map<RoutingProvider, VersionlessRuns>()
  for (const run of runs) {
    if (run.host === 'manual' || run.superseded || run.at < from) continue
    const entry = counts.get(run.provider) ?? { provider: run.provider, runs: 0, unversioned: 0 }
    entry.runs += 1
    if (runVersion(run, shared) === undefined) entry.unversioned += 1
    counts.set(run.provider, entry)
  }
  return [...counts.values()].filter((entry) => entry.unversioned > 0).sort((left, right) => left.provider.localeCompare(right.provider))
}

/** A version the price table does not list that recent runs ran, and the version whose price stood in for it (#1518). */
export interface EstimatedPrice {
  version: string
  pricedAs: string
  family: string
  runs: number
}

/**
 * The versions with a recent run (no later stop of its agent replaced it, `at` is not before `since`) whose cost is **priced as another version of its
 * family** (#1518): the price table of this CLI does not list them. `sf status` names them, because an estimate is never to be read as a price, and
 * says no more once a CLI lists the version or the project declares its price. The runs must have been read with `repriceLedger`; a ledger only folded
 * has no estimate.
 */
export function estimatedPrices(runs: readonly LedgerRun[], since: Date): EstimatedPrice[] {
  const from = since.toISOString()
  const found = new Map<string, EstimatedPrice>()
  for (const run of runs) {
    if (run.superseded || run.at < from || run.countedCost === null) continue
    for (const estimate of run.estimates ?? []) {
      const key = `${estimate.model}\u0000${estimate.pricedAs}`
      const entry = found.get(key) ?? { version: estimate.model, pricedAs: estimate.pricedAs, family: estimate.family, runs: 0 }
      entry.runs += 1
      found.set(key, entry)
    }
  }
  return [...found.values()].sort((left, right) => left.version.localeCompare(right.version) || left.pricedAs.localeCompare(right.pricedAs))
}

/** A version the price table does not list that recent runs ran on a tier of another family, and so was not priced (#1518). */
export interface NotEstimatedPrice {
  version: string
  /** The family the tier names. */
  family: string
  /** The family the name of the version is plainly of. */
  ofFamily: string
  runs: number
}

/**
 * The versions with a recent run that were **left unpriced** because their name is plainly of another family than the one their tier names: an Opus a `sonnet` tier ran,
 * through the Agent tool's `model` parameter or a forced variable. `sf status` says so, so that nobody reads "no cost" as a version nobody asked about. Read
 * from a ledger that went through `repriceLedger`, like `estimatedPrices`.
 */
export function notEstimatedPrices(runs: readonly LedgerRun[], since: Date): NotEstimatedPrice[] {
  const from = since.toISOString()
  const found = new Map<string, NotEstimatedPrice>()
  for (const run of runs) {
    if (run.superseded || run.at < from) continue
    for (const refusal of run.notEstimated ?? []) {
      const key = `${refusal.model}\u0000${refusal.family}`
      const entry = found.get(key) ?? { version: refusal.model, family: refusal.family, ofFamily: refusal.ofFamily, runs: 0 }
      entry.runs += 1
      found.set(key, entry)
    }
  }
  return [...found.values()].sort((left, right) => left.version.localeCompare(right.version) || left.family.localeCompare(right.family))
}

const resolvers = new WeakMap<readonly LedgerRun[], WeakMap<object, VersionResolver>>()
const NO_OVERRIDES = {}

/**
 * The resolver of a ledger state under a routing: built once per state, like the other indexes of the adjustment. A caller that changes the array
 * in place gets a stale answer; the ledger hands out a new array whenever it changes.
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
  const split = stored.lastIndexOf('/')
  if (split < 0 || stored.slice(split + 1) !== candidate.effort) return false
  // The stored model is read as a tier's model is keyed: a cloud id the memory kept is the Anthropic id it names.
  const model = declaredVersionKey(stored.slice(0, split))
  if (`${model}/${candidate.effort}` === candidateId(candidate)) return true
  return isFamilyAlias(candidate.model) && familyOf(model) === candidate.model
}

/**
 * Whether what a move was made on (`stored`, `<version>/<effort>`, the version that ran) is still what the tier runs: `sameLadderCandidate`, and one
 * case more. A version the price table does not list is of the family its tier names, as the ledger files it (`LedgerVersions`), unless its name is
 * plainly of another listed family. Without it a release the table does not list yet, or an older one a cloud still serves, would lapse every move
 * made on it as soon as it is written.
 */
export function sameMovedCandidate(stored: string, candidate: { model: string; effort: string }): boolean {
  if (sameLadderCandidate(stored, candidate)) return true
  const split = stored.lastIndexOf('/')
  if (split < 0 || stored.slice(split + 1) !== candidate.effort || !isFamilyAlias(candidate.model)) return false
  const model = declaredVersionKey(stored.slice(0, split))
  return familyOf(model) === undefined && !catalogueFamilies().some((family) => family !== candidate.model && plainlyOfFamily(family, model))
}
