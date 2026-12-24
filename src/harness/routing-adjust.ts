import { distinctEstimates, type LedgerRoute, type LedgerRun } from './delegation-ledger'
import { describeEstimate, type PriceEstimate } from './model-prices'
import type { AdjustPolicy } from './routing-adjust-config'
import { autoKindsFor, NEW_CANDIDATE_DAYS, withLogEntry, type AdjustmentAction, type AdjustmentEvidence, type LocalAdjustment, type LocalLadderEntry, type LocalRouting } from './routing-local'
import {
  isCandidateExcluded,
  resolveRoute,
  resolveTierCandidate,
  ROUTING_PROVIDERS,
  TASK_KINDS,
  TIER_LADDER,
  tierRank,
  type RoutingCandidate,
  type RoutingOverrides,
  type RoutingProvider,
  type TaskKind
} from './routing-grid'
import { candidateId, DECLARED_VERSIONS, notBefore, runCandidateId, sameLadderCandidate, versionResolverOf, type Takeover, type VersionResolver } from './routing-versions'
import { ExactRational, exactCostEvidence } from '../execution/exact-cost'

/**
 * The automatic adjustment (#1035, FR-AEX-014). A task kind moves **up** one tier after repeated failures
 * and moves **down** only after a cheaper tier, tried on a bounded sample, keeps succeeding. What decides
 * a descent is the **expected cost of delivering the work**, not the price of a call: a cheap tier that
 * fails often is expensive, because every failure triggers a retry on the next tier or a rework.
 *
 *   E(tier) = c + (1 - s) x E(next tier up)        top of the ladder, or a next tier never measured:  E = c / s
 *
 * with `c` the mean cost of a run of the tier and `s` its success rate. A failure is paid once: it costs
 * the run that failed (inside `c`) plus whatever delivers the work next. Duration breaks a tie between
 * tiers whose expected cost is within a band, and a tier whose p95 duration is over the declared ceiling is
 * not chosen when moving down. A candidate with no priced run has no expected cost: it can be moved away
 * from on reliability, never moved to on cost.
 *
 * Moving **up** after `escalate.failures` of the last `escalate.of` rated runs is not conditioned on cost:
 * the session's own rework of a failing tier is not metered, so the expected cost of staying is
 * underestimated and the rule would hold a kind on a failing tier. The expected costs of such a move are
 * still recorded in its evidence.
 *
 * A cost is what a run's tokens cost at the price of today, read when the ledger is read (#1518): a version the price table does not list is priced as
 * the newest listed version of its family and the cost is an **estimate**. An estimate takes part in the expected costs like any other cost, and a
 * decision whose evidence stands on one says so (`pricing`, and in its log line): nothing moves on a guessed price without the log saying it. The same
 * goes for a run priced at today's prices at an amount other than the cost its line recorded (a price the table corrected).
 *
 * Statistics are keyed by **candidate** (model and effort), not by tier name, so a grid bump keeps the
 * measured history of a candidate that did not change and starts a fresh window for one that did. A
 * candidate that first appears on a **neighbouring** rung is tried by itself, within the same share as
 * a cheaper tier, and adopted by the same expected-cost rule. A candidate that replaces another under the
 * same tier name takes that tier at once: a tier agent runs one candidate, so the previous one cannot stay.
 *
 * Only decisive runs count: rated, recorded by a host hook (a run recorded by hand asks nothing of the
 * routing), and, for a descent, only the runs the routing itself offered as a trial.
 *
 * A tier can name a **family alias** (`sonnet`) instead of a version (#1517, FR-AEX-017): the host runs the version of the family it resolves. A candidate is
 * then keyed by the **version in use** at its effort, which changes when the last three attributed runs are all of one other version (one or two
 * odd runs change nothing), so a version that takes over starts an empty window and escalation, de-escalation and trials read only the runs of
 * the version in use since it took over; the other versions' runs stay in the ledger and the reports. A run whose host reported no
 * version counts in no window. A run recorded under a pinned id is a run of that version of its family, so changing a tier from the pinned
 * id to its alias starts no window, no trial, no adoption and no move (`routing-versions.ts`).
 */

// --- statistics ---------------------------------------------------------------------------------------

export interface WindowStats {
  /** `model/effort`, the key the history follows. */
  candidate: string
  rated: number
  successes: number
  failures: number
  priced: number
  meanCost: ExactRational | null
  costMedian: ExactRational | null
  costP95: ExactRational | null
  durationMedianMs: number | null
  durationP95Ms: number | null
  /** The versions whose cost in this window is an estimate (#1518): a version the price table does not list, priced as its family's newest listed one. */
  estimates: PriceEstimate[]
  /** How many runs of the window are priced at today's prices at an amount other than the cost their lines recorded (a price the table corrected): #1518. */
  repriced: number
  /** Run ids behind the window, most recent last. */
  runIds: string[]
}

// The key a candidate's statistics follow, and the candidate a run belongs to, are in `routing-versions` (#1517): a tier that names a family
// alias is keyed by the version in use (the one the last three runs agree on), a run by the exact version it ran. For a tier that pins a model nothing differs.
export { candidateId, runCandidateId }

/** Nearest-rank percentile of an already sorted list. */
export function nearestRank<T>(sorted: readonly T[], quantile: number): T | null {
  if (!sorted.length) return null
  return sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)]
}

/** A rate counts what the agent cost over all its stops (`countedCost`) and the time it worked (`countedDurationMs`). */
export function windowStats(candidate: string, runs: readonly LedgerRun[]): WindowStats {
  const successes = runs.filter((run) => run.effectiveOutcome === 'success').length
  const costs = runs.flatMap((run) => (run.countedCost ? [ExactRational.decimal(run.countedCost.amount)] : [])).sort((left, right) => left.compare(right))
  const durations = runs.flatMap((run) => (run.countedDurationMs === null ? [] : [run.countedDurationMs])).sort((left, right) => left - right)
  return {
    candidate,
    rated: runs.length,
    successes,
    failures: runs.length - successes,
    priced: costs.length,
    meanCost: costs.length ? costs.reduce((sum, cost) => sum.add(cost), new ExactRational(0n)).divide(BigInt(costs.length)) : null,
    costMedian: nearestRank(costs, 0.5),
    costP95: nearestRank(costs, 0.95),
    durationMedianMs: nearestRank(durations, 0.5),
    durationP95Ms: nearestRank(durations, 0.95),
    estimates: distinctEstimates(runs.flatMap((run) => (run.countedCost ? (run.estimates ?? []) : []))),
    repriced: runs.filter((run) => run.recordedCost && run.countedCost && run.recordedCost.amount !== run.countedCost.amount).length,
    runIds: runs.map((run) => run.id)
  }
}

/**
 * Expected cost of delivering the work on a candidate. `next` is the expected cost of the tier a failure
 * triggers; without it a failure is retried on the same candidate, which makes the cost `c / s`. Null while
 * the candidate has no priced run, or no success and nothing above it to fall back on.
 */
export function expectedFeatureCost(stats: WindowStats, next?: ExactRational | null): ExactRational | null {
  if (!stats.meanCost || stats.rated === 0) return null
  if (!next) return stats.successes === 0 ? null : stats.meanCost.multiply(new ExactRational(BigInt(stats.rated), BigInt(stats.successes)))
  const failed = new ExactRational(BigInt(stats.rated - stats.successes), BigInt(stats.rated))
  return stats.meanCost.add(failed.multiply(next))
}

export const formatCost = (cost: ExactRational | null): string | null => (cost ? exactCostEvidence(cost, 'USD', 6).amount : null)

// --- the ladder ---------------------------------------------------------------------------------------

export interface Rung {
  tier: string
  /** The candidate the tier names: a pinned model, or a family alias. The grid's exclusions are judged on it. */
  candidate: RoutingCandidate
  /** The key its statistics follow: `<exact version>/<effort>`, the version a family alias resolved to being the version in use. */
  id: string
  /** Where its window starts when another version was in use before it: no statistic of the rung reads a run before it. Absent: all its own runs. */
  since?: Takeover
}

const rungOf = (tier: string, candidate: RoutingCandidate, provider: RoutingProvider, versions: VersionResolver): Rung => {
  const since = versions.since(provider, candidate)
  return { tier, candidate, id: versions.candidateId(provider, candidate), ...(since ? { since } : {}) }
}

/**
 * The next different candidate above or below a tier on the ladder. Tiers that share a candidate (the
 * Codex tiers mostly do) are one rung. Going down, the grid's exclusion for the kind is a hard floor:
 * the first different candidate being excluded ends the descent. Going up, an excluded candidate is skipped.
 * Two tiers whose candidates resolve to one version at one effort are one rung too, whether they pin it or name its family (#1517).
 */
export function nextRung(
  direction: 'up' | 'down',
  tier: string,
  kind: TaskKind,
  provider: RoutingProvider,
  shared: RoutingOverrides | undefined,
  versions: VersionResolver = DECLARED_VERSIONS
): Rung | undefined {
  const rank = tierRank(tier)
  const here = resolveTierCandidate(tier, provider, shared)
  if (rank < 0 || !here) return undefined
  const hereId = versions.candidateId(provider, here)
  for (let index = rank + (direction === 'up' ? 1 : -1); index >= 0 && index < TIER_LADDER.length; index += direction === 'up' ? 1 : -1) {
    const candidate = resolveTierCandidate(TIER_LADDER[index], provider, shared)
    if (!candidate || versions.candidateId(provider, candidate) === hereId) continue
    if (isCandidateExcluded(kind, provider, candidate)) {
      if (direction === 'down') return undefined
      continue
    }
    return rungOf(TIER_LADDER[index], candidate, provider, versions)
  }
  return undefined
}

/** Every different candidate of the ladder from the lightest to the strongest that the kind may use, one rung each. */
export function ladderRungs(kind: TaskKind, provider: RoutingProvider, shared: RoutingOverrides | undefined, versions: VersionResolver = DECLARED_VERSIONS): Rung[] {
  const rungs: Rung[] = []
  for (const tier of TIER_LADDER) {
    const candidate = resolveTierCandidate(tier, provider, shared)
    if (!candidate || isCandidateExcluded(kind, provider, candidate)) continue
    const rung = rungOf(tier, candidate, provider, versions)
    if (!rungs.some((seen) => seen.id === rung.id)) rungs.push(rung)
  }
  return rungs
}

/**
 * The expected feature cost of each rung, from the top down: a rung's failures are paid at the rung above
 * it. `statsOf` is the measured window of a rung; a rung with nothing measured has no cost and the rung
 * below falls back to `c / s`.
 */
export function featureCosts(rungs: readonly Rung[], statsOf: (rung: Rung) => WindowStats): Map<string, ExactRational | null> {
  const costs = new Map<string, ExactRational | null>()
  let above: ExactRational | null = null
  for (let index = rungs.length - 1; index >= 0; index--) {
    const cost = expectedFeatureCost(statsOf(rungs[index]), above)
    costs.set(rungs[index].id, cost)
    above = cost
  }
  return costs
}

// --- the decision -------------------------------------------------------------------------------------

export type HoldReason =
  | 'disabled'
  | 'developer-override'
  | 'tier-not-on-ladder'
  | 'no-evidence'
  | 'healthy'
  | 'top-of-ladder'
  | 'floor'
  | 'trial-not-proven'
  | 'unpriced'
  | 'cheaper-tier-costs-more'
  | 'tie-not-faster'
  | 'over-duration-ceiling'

/** What a person reads next to a hold in the log and in `sf status`. */
export const HOLD_TEXT: Record<HoldReason, string> = {
  disabled: 'the automatic adjustment is off (modules.harness.routing.adjust.enabled)',
  'developer-override': 'modules.harness.routing pins this kind: the developer decides',
  'tier-not-on-ladder': 'the routed tier is not on the shipped ladder, so it cannot be moved',
  'no-evidence': 'no rated run of the routed tier since the evidence started',
  healthy: 'the routed tier is not failing and no cheaper tier is being proven',
  'top-of-ladder': 'the routed tier keeps failing and there is no stronger tier to move to',
  floor: 'no cheaper tier is allowed for this kind',
  'trial-not-proven': 'the cheaper tier has not yet kept succeeding on its trial runs',
  unpriced: 'a cost needed to compare the tiers is unknown (a model without a price)',
  'cheaper-tier-costs-more': 'the cheaper tier proved reliable but costs more in expectation',
  'tie-not-faster': 'the cheaper tier costs about the same and is not faster',
  'over-duration-ceiling': 'the cheaper tier runs longer than modules.harness.routing.adjust.maxDurationMs'
}

export interface Decision {
  kind: TaskKind
  provider: RoutingProvider
  action: AdjustmentAction | 'hold'
  /** The tier the kind is routed to now. */
  from: string
  /** The tier it moves to; null for a hold. */
  to: string | null
  reason: string
  /** For a hold, its machine reason. */
  hold: HoldReason | null
  evidence: AdjustmentEvidence | null
  /** The decision adopts a candidate that was new on the ladder: it is accepted from now on. */
  adopts: boolean
  /**
   * What the costs this decision stands on were priced with, when it is not a plain listed price (#1518): the versions whose price is an **estimate**,
   * and the runs priced at today's prices at an amount other than the one their lines recorded (**repriced**). Both are said in its log line, so that
   * nothing moves on a guessed or a corrected price without the log saying it. `restsOnCost` tells a decision that compares costs (a descent, an
   * adoption, a hold on the comparison) from an escalation on failures, which only shows them. Absent when every cost is a listed price the lines recorded.
   */
  pricing?: { estimated: PriceEstimate[]; repriced: number; restsOnCost: boolean }
}

/** The sentence a log line carries when a decision stands on an estimated or a repriced cost: which versions, and how many runs. Empty when none does. */
export function pricingNote(decision: Pick<Decision, 'pricing'>): string {
  const pricing = decision.pricing
  if (!pricing || (!pricing.estimated.length && !pricing.repriced)) return ''
  const parts: string[] = []
  if (pricing.estimated.length)
    parts.push(`${pricing.restsOnCost ? 'Rests on' : 'The expected costs in its evidence include'} an estimated price, not a listed one: ${pricing.estimated.map(describeEstimate).join('; ')}`)
  if (pricing.repriced)
    parts.push(
      `${pricing.repriced} run${pricing.repriced === 1 ? '' : 's'} of the costs ${pricing.restsOnCost ? 'it rests on are' : 'in its evidence are'} priced at today's prices, which differ from the cost their lines recorded`
    )
  return `${parts.join('; ')}${pricing.restsOnCost ? '' : '; the escalation itself does not depend on cost'}.`
}

const withPricing = (basis: { estimated: PriceEstimate[]; repriced: number }, restsOnCost: boolean): Pick<Decision, 'pricing'> =>
  basis.estimated.length || basis.repriced ? { pricing: { ...basis, restsOnCost } } : {}

export interface AdjustContext {
  /** The overrides decisions rest on: the committed working branch's routing block. */
  shared: RoutingOverrides | undefined
  local: LocalRouting
  policy: AdjustPolicy
  runs: readonly LedgerRun[]
  /** Routes issued and not yet echoed by a run: a pending trial holds its share. */
  routes?: readonly LedgerRoute[]
  now: Date
}

const DAY_MS = 24 * 60 * 60 * 1000
const indexes = new WeakMap<readonly LedgerRun[], Map<string, LedgerRun[]>>()

/** The runs of one kind and provider, oldest first; indexed once per ledger state. */
function kindRuns(ctx: AdjustContext, kind: TaskKind, provider: RoutingProvider): readonly LedgerRun[] {
  let index = indexes.get(ctx.runs)
  if (!index) {
    index = new Map()
    for (const run of ctx.runs) {
      if (run.taskKind === null) continue
      const key = `${run.taskKind}/${run.provider}`
      const list = index.get(key)
      if (list) list.push(run)
      else index.set(key, [run])
    }
    indexes.set(ctx.runs, index)
  }
  return index.get(`${kind}/${provider}`) ?? []
}

interface WindowOptions {
  /** Only the runs after the evidence boundary of the kind. */
  fresh: boolean
  limit?: number
  /** Only the runs the routing offered as a trial. */
  trialOnly?: boolean
}

/**
 * The decisive runs of one candidate for a kind: the last `limit`, after the evidence boundary of the kind when `fresh`, and never from before
 * the takeover of the version in use (`rung.since`), whichever of the two is later.
 */
function ratedWindow(ctx: AdjustContext, kind: TaskKind, provider: RoutingProvider, rung: Pick<Rung, 'id' | 'since'>, options: WindowOptions): LedgerRun[] {
  const boundary = options.fresh ? ctx.local.boundaries[kind]?.[provider] : undefined
  const window = kindRuns(ctx, kind, provider).filter(
    (run) => run.decisive && (boundary === undefined || run.at > boundary) && notBefore(run, rung.since) && (!options.trialOnly || run.trial) && runCandidateId(run, ctx.shared) === rung.id
  )
  return window.slice(-(options.limit ?? ctx.policy.window))
}

const stats = (ctx: AdjustContext, kind: TaskKind, provider: RoutingProvider, rung: Pick<Rung, 'id' | 'since'>, options: WindowOptions): WindowStats =>
  windowStats(rung.id, ratedWindow(ctx, kind, provider, rung, options))

function hold(kind: TaskKind, provider: RoutingProvider, from: string, reason: HoldReason, evidence: AdjustmentEvidence | null = null): Decision {
  // A hold that carries evidence is a verdict of the cost comparison.
  return {
    kind,
    provider,
    action: 'hold',
    from,
    to: null,
    reason: HOLD_TEXT[reason],
    hold: reason,
    evidence,
    adopts: false,
    ...withPricing({ estimated: evidence?.estimatedCosts ?? [], repriced: evidence?.repricedRuns ?? 0 }, true)
  }
}

function evidenceOf(
  rule: string,
  from: Rung,
  to: Rung,
  window: WindowStats,
  ex: ExactRational | null,
  et: ExactRational | null,
  fromStats: WindowStats,
  toStats: WindowStats,
  basis: { estimated: readonly PriceEstimate[]; repriced: number } = { estimated: [], repriced: 0 }
): AdjustmentEvidence {
  return {
    rule,
    from: { tier: from.tier, candidate: from.id },
    to: { tier: to.tier, candidate: to.id },
    window: { rated: window.rated, successes: window.successes, failures: window.failures },
    expectedFeatureCost: { from: formatCost(ex), to: formatCost(et), currency: 'USD' },
    durationP95Ms: { from: fromStats.durationP95Ms, to: toStats.durationP95Ms },
    ...(basis.estimated.length ? { estimatedCosts: [...basis.estimated] } : {}),
    ...(basis.repriced ? { repricedRuns: basis.repriced } : {}),
    runs: window.runIds.slice(-30)
  }
}

/**
 * Whether a tier's candidate appeared after the adjustment first looked at the ladder and has not been adopted yet. The memory compares
 * candidates the way `sameLadderCandidate` does: a tier that pinned a version and now names its family runs the candidate it ran (#1517).
 */
export function isNewCandidate(local: LocalRouting, provider: RoutingProvider, tier: string, shared: RoutingOverrides | undefined, now: Date): boolean {
  const entry = local.ladders[provider]?.[tier]
  const candidate = resolveTierCandidate(tier, provider, shared)
  if (!entry || entry.status !== 'new' || !candidate || !sameLadderCandidate(entry.candidate, candidate)) return false
  return now.getTime() - Date.parse(entry.since) < NEW_CANDIDATE_DAYS * DAY_MS
}

/** A tier of a recorded move that runs another candidate now than when the move was made. */
export interface ReplacedCandidate {
  tier: string
  was: string
  now: string
}

/**
 * The tiers of a move that no longer run what they ran when it was made, after a grid change or a project change (FR-AEX-020): the move stays,
 * and the failures or successes behind it are not those of the candidate there now, so whoever reads it is told. A tier that now names the
 * family of the version it pinned runs the same candidate. Empty when nothing was replaced, or when the move recorded no candidate to compare.
 */
export function replacedCandidates(entry: LocalAdjustment, provider: RoutingProvider, shared: RoutingOverrides | undefined): ReplacedCandidate[] {
  return [entry.evidence.from, entry.evidence.to].flatMap((side) => {
    if (typeof side?.tier !== 'string' || typeof side.candidate !== 'string') return []
    const current = resolveTierCandidate(side.tier, provider, shared)
    return current && !sameLadderCandidate(side.candidate, current) ? [{ tier: side.tier, was: side.candidate, now: candidateId(current) }] : []
  })
}

/** `edit ran claude-haiku-5-5/high then and runs sonnet/high now`, for each tier of a move that was given another candidate. */
export const describeReplaced = (replaced: readonly ReplacedCandidate[]): string => replaced.map((entry) => `${entry.tier} ran ${entry.was} then and runs ${entry.now} now`).join(', ')

type Comparison = 'cheaper' | 'tie-faster' | 'tie-not-faster' | 'costs-more' | 'unknown'

/** The candidate against the incumbent on expected feature cost; inside the band, the faster p95 wins. */
function compare(policy: AdjustPolicy, candidate: ExactRational | null, incumbent: ExactRational | null, candidateStats: WindowStats, incumbentStats: WindowStats): Comparison {
  if (!candidate || !incumbent) return 'unknown'
  const band = ExactRational.decimal(policy.costBand.toFixed(6))
  const one = new ExactRational(1n)
  if (candidate.compare(incumbent.multiply(one.subtract(band))) < 0) return 'cheaper'
  if (candidate.compare(incumbent.multiply(one.add(band))) > 0) return 'costs-more'
  return candidateStats.durationP95Ms !== null && incumbentStats.durationP95Ms !== null && candidateStats.durationP95Ms < incumbentStats.durationP95Ms ? 'tie-faster' : 'tie-not-faster'
}

const proven = (policy: AdjustPolicy, trial: WindowStats): boolean => trial.successes >= policy.deescalateSuccesses && trial.failures <= policy.deescalateFailures

/** What the adjustment would do for one kind and provider, from the ledger and the local layer. Pure: nothing is written. */
export function evaluateKind(kind: TaskKind, provider: RoutingProvider, ctx: AdjustContext): Decision {
  const route = resolveRoute(kind, provider, ctx.shared, autoKindsFor(ctx.local, provider))
  const tier = route.tier
  // The developer's choice is never changed automatically, and an automatic move never hides it.
  if (ctx.shared?.kinds?.[kind]) return hold(kind, provider, tier, 'developer-override')
  if (!ctx.policy.enabled) return hold(kind, provider, tier, 'disabled')
  if (tierRank(tier) < 0) return hold(kind, provider, tier, 'tier-not-on-ladder')
  // The tier's current version is the version in use at its effort (`currentOf`): its window holds that version's own runs only.
  const versions = versionResolverOf(ctx.runs, ctx.shared)
  const here = rungOf(tier, route.candidate, provider, versions)
  const policy = ctx.policy
  const rungs = ladderRungs(kind, provider, ctx.shared, versions)
  const hereWindow = stats(ctx, kind, provider, here, { fresh: true })
  // The expected costs of every rung, the routed one over its own window since the evidence started.
  const windows = new Map<string, WindowStats>()
  const costs = featureCosts(rungs, (rung) => {
    const window = rung.id === here.id ? hereWindow : stats(ctx, kind, provider, rung, { fresh: false })
    windows.set(rung.id, window)
    return window
  })
  // What the expected cost of the routed tier stands on that is not a listed price the lines recorded (#1518): the versions priced by estimate, and the runs
  // priced again at today's prices. Its own window counts, and every rung above it, where its failures are paid. `extra` is the window of the candidate it is
  // compared with, when that one is not one of them.
  const costsBehind = (...extra: WindowStats[]): { estimated: PriceEstimate[]; repriced: number } => {
    const at = rungs.findIndex((rung) => rung.id === here.id)
    const behind = [...(at < 0 ? [hereWindow] : rungs.slice(at).map((rung) => windows.get(rung.id)!)), ...extra]
    return { estimated: distinctEstimates(behind.flatMap((window) => window.estimates)), repriced: behind.reduce((sum, window) => sum + window.repriced, 0) }
  }

  // Escalate: the failures of the candidate the kind runs on since the evidence started. One rung, whatever the cost.
  const recent = stats(ctx, kind, provider, here, { fresh: true, limit: policy.escalateOf })
  if (recent.failures >= policy.escalateFailures) {
    const up = nextRung('up', tier, kind, provider, ctx.shared, versions)
    if (!up) return hold(kind, provider, tier, 'top-of-ladder')
    const upHistory = stats(ctx, kind, provider, up, { fresh: false })
    const slow = policy.maxDurationMs !== null && upHistory.durationP95Ms !== null && upHistory.durationP95Ms > policy.maxDurationMs
    const rule = `${recent.failures} failures in the last ${recent.rated} rated runs (threshold ${policy.escalateFailures} of ${policy.escalateOf})${slow ? `; the stronger tier's p95 duration is over the ${policy.maxDurationMs} ms ceiling, and a failing tier is left anyway` : ''}`
    const basis = costsBehind(upHistory)
    return {
      kind,
      provider,
      action: 'escalate',
      from: tier,
      to: up.tier,
      reason: rule,
      hold: null,
      evidence: evidenceOf(rule, here, up, recent, costs.get(here.id) ?? null, costs.get(up.id) ?? null, hereWindow, upHistory, basis),
      adopts: isNewCandidate(ctx.local, provider, up.tier, ctx.shared, ctx.now),
      ...withPricing(basis, false)
    }
  }

  // De-escalate: the cheaper tier, tried on a bounded sample the routing offered, has kept succeeding.
  const down = nextRung('down', tier, kind, provider, ctx.shared, versions)
  if (down) {
    const trial = stats(ctx, kind, provider, down, { fresh: true, trialOnly: true })
    if (trial.rated > 0 && proven(policy, trial)) {
      if (policy.maxDurationMs !== null && trial.durationP95Ms !== null && trial.durationP95Ms > policy.maxDurationMs) return hold(kind, provider, tier, 'over-duration-ceiling')
      if (!hereWindow.rated) return hold(kind, provider, tier, 'no-evidence')
      // A failure of the trial is paid at the routed tier, which is where the work would go.
      const ex = costs.get(here.id) ?? null
      const et = expectedFeatureCost(trial, ex)
      const basis = costsBehind(trial)
      const evidence = evidenceOf('', here, down, trial, ex, et, hereWindow, trial, basis)
      const verdict = compare(policy, et, ex, trial, hereWindow)
      if (verdict === 'unknown') return hold(kind, provider, tier, 'unpriced', { ...evidence, rule: 'expected feature cost unknown' })
      if (verdict === 'costs-more') return hold(kind, provider, tier, 'cheaper-tier-costs-more', { ...evidence, rule: 'cheaper tier costs more in expectation' })
      if (verdict === 'tie-not-faster') return hold(kind, provider, tier, 'tie-not-faster', { ...evidence, rule: 'tied on cost, not faster' })
      const rule = `${trial.successes} trial successes and ${trial.failures} failures of the cheaper tier (threshold ${policy.deescalateSuccesses} and ${policy.deescalateFailures})${verdict === 'tie-faster' ? ', tied within the cost band and faster' : ''}`
      return {
        kind,
        provider,
        action: 'deescalate',
        from: tier,
        to: down.tier,
        reason: rule,
        hold: null,
        evidence: { ...evidence, rule },
        adopts: isNewCandidate(ctx.local, provider, down.tier, ctx.shared, ctx.now),
        ...withPricing(basis, true)
      }
    }
  }

  // Adopt a new stronger candidate: it was tried within the share and delivers the work for less, failures included.
  const up = nextRung('up', tier, kind, provider, ctx.shared, versions)
  if (up && isNewCandidate(ctx.local, provider, up.tier, ctx.shared, ctx.now)) {
    const trial = stats(ctx, kind, provider, up, { fresh: true, trialOnly: true })
    if (trial.rated > 0 && proven(policy, trial) && hereWindow.rated) {
      const above = nextRung('up', up.tier, kind, provider, ctx.shared, versions)
      const aboveCost = above ? (costs.get(above.id) ?? null) : null
      const ex = costs.get(here.id) ?? null
      const eu = expectedFeatureCost(trial, aboveCost)
      const verdict = compare(policy, eu, ex, trial, hereWindow)
      if (verdict === 'cheaper' || verdict === 'tie-faster') {
        const rule = `${trial.successes} trial successes and ${trial.failures} failures of the new stronger candidate; it delivers the work for less in expectation${verdict === 'tie-faster' ? ' (tied within the cost band and faster)' : ''}`
        const basis = costsBehind(trial)
        // An adoption is a move that rests on cost, whatever its action says: its note is the one of a descent, not of an escalation that ignores cost.
        return {
          kind,
          provider,
          action: 'escalate',
          from: tier,
          to: up.tier,
          reason: rule,
          hold: null,
          evidence: evidenceOf(rule, here, up, trial, ex, eu, hereWindow, trial, basis),
          adopts: true,
          ...withPricing(basis, true)
        }
      }
    }
  }

  if (!down) return hold(kind, provider, tier, 'floor')
  const trial = stats(ctx, kind, provider, down, { fresh: true, trialOnly: true })
  if (trial.rated === 0) return hold(kind, provider, tier, hereWindow.rated ? 'trial-not-proven' : 'no-evidence')
  return hold(kind, provider, tier, 'trial-not-proven')
}

// --- trials -------------------------------------------------------------------------------------------

export interface TrialOffer {
  tier: string
  candidate: RoutingCandidate
  /** The tier the kind is routed to; the offer is a sample of the rung below it (or of a new one above it). */
  effectiveTier: string
  direction: 'down' | 'up'
}

/**
 * Routes issued for a kind and not echoed by a run yet: each will become a run, and a trial among them holds its share until it expires,
 * **whatever version is in use** (#1516). A route issued before a version took over is still pending, and the run that echoes it will happen
 * after the takeover, in the window of the version then in use: leaving it out of the share would offer one more trial than the cap for each
 * takeover. Only the runs from before a takeover are left out of the share, as they are left out of every statistic of the new version.
 */
function pendingRoutes(ctx: AdjustContext, kind: TaskKind, provider: RoutingProvider): LedgerRoute[] {
  const boundary = ctx.local.boundaries[kind]?.[provider]
  const now = ctx.now.toISOString()
  return (ctx.routes ?? []).filter(
    (route) => route.taskKind === kind && route.provider === provider && route.consumedBy === null && route.expiresAt > now && (boundary === undefined || route.at > boundary)
  )
}

/**
 * The tier `sf agents route` may answer instead of the routed one, on a bounded sample: the rung below it,
 * or a candidate that is new on the rung above it. Decided from the ledger alone, so the same history gives
 * the same answer:
 *
 * - the share of the kind's rated runs since the evidence started that were trials stays at or under the
 *   declared share, counting the run being offered and the routes already issued and not yet recorded
 *   (`(trials + 1) <= share x (runs + 1)`);
 * - never below a floor of the grid, never over the duration ceiling, never while the routed tier is itself failing;
 * - not again for the cooldown after a trial of that tier failed, and not once it has proven itself (the
 *   adjustment moves the kind then).
 *
 * The evidence of a version in use starts where it took over (#1517): the routed tier's window, the trials of the rung and the share of trials
 * ignore the runs before the takeover of the version they are about, as they ignore the runs before the evidence boundary of a move. Two things
 * do not start there (#1516): the **cooldown** of a failed trial follows the version that failed, however its window was cut since, and a **route
 * issued and not yet recorded** holds its share until it expires, across a takeover.
 */
export function selectTrial(kind: TaskKind, provider: RoutingProvider, ctx: AdjustContext): TrialOffer | undefined {
  const route = resolveRoute(kind, provider, ctx.shared, autoKindsFor(ctx.local, provider))
  const policy = ctx.policy
  if (!policy.enabled || ctx.shared?.kinds?.[kind] || tierRank(route.tier) < 0) return undefined
  const versions = versionResolverOf(ctx.runs, ctx.shared)
  const here = rungOf(route.tier, route.candidate, provider, versions)
  if (stats(ctx, kind, provider, here, { fresh: true, limit: policy.escalateOf }).failures >= policy.escalateFailures) return undefined
  const cutoff = ctx.now.getTime() - policy.trialCooldownDays * DAY_MS
  const eligible = (rung: Rung, direction: 'down' | 'up'): boolean => {
    if (direction === 'down' && policy.maxDurationMs !== null) {
      const history = stats(ctx, kind, provider, rung, { fresh: false })
      if (history.durationP95Ms !== null && history.durationP95Ms > policy.maxDurationMs) return false
    }
    // The cooldown follows the version that failed, not the window (#1516): a version that left and came back is still the one that failed, and
    // the 14 days run from its failure whatever happened to the version in use in between. It is the candidate that is read (`rung.id`: this
    // version at this effort), so a failure of another version never holds this one back.
    const failedRecently = kindRuns(ctx, kind, provider).some(
      (run) => run.decisive && run.trial && run.effectiveOutcome !== 'success' && Date.parse(run.at) >= cutoff && runCandidateId(run, ctx.shared) === rung.id
    )
    if (failedRecently) return false
    return !proven(policy, stats(ctx, kind, provider, rung, { fresh: true, trialOnly: true }))
  }
  const up = nextRung('up', route.tier, kind, provider, ctx.shared, versions)
  const down = nextRung('down', route.tier, kind, provider, ctx.shared, versions)
  // A new stronger candidate is tried first: it is the one nobody has measured.
  const pick: { rung: Rung; direction: 'down' | 'up' } | undefined =
    up && isNewCandidate(ctx.local, provider, up.tier, ctx.shared, ctx.now) && eligible(up, 'up')
      ? { rung: up, direction: 'up' }
      : down && eligible(down, 'down')
        ? { rung: down, direction: 'down' }
        : undefined
  if (!pick) return undefined
  const boundary = ctx.local.boundaries[kind]?.[provider]
  const takeovers = [here.since, pick.rung.since]
  const since = kindRuns(ctx, kind, provider).filter((run) => run.decisive && (boundary === undefined || run.at > boundary) && takeovers.every((start) => notBefore(run, start)))
  const pending = pendingRoutes(ctx, kind, provider)
  const trials = since.filter((run) => run.trial).length + pending.filter((entry) => entry.trial).length
  const total = since.length + pending.length
  // Whole numbers on both sides: a share that is exactly reached must not be refused by a rounding error.
  if ((trials + 1) * 1_000_000 > Math.round(policy.trialShare * 1_000_000) * (total + 1)) return undefined
  return { tier: pick.rung.tier, candidate: pick.rung.candidate, effectiveTier: route.tier, direction: pick.direction }
}

// --- applying -----------------------------------------------------------------------------------------

export interface AdjustOutcome {
  decisions: Decision[]
  /** The layer after the decisions; the same object when nothing changed. */
  local: LocalRouting
  /** A kind moved to another tier. */
  moved: boolean
  /** The layer differs (a move, a hold that changed, a new candidate seen): it has to be written. */
  changed: boolean
}

/**
 * Note the candidate each tier of the ladder runs. The first look records them all as accepted; after it,
 * a tier whose candidate changed or that appeared is `new` until a decision adopts it.
 */
export function reconcileLadders(local: LocalRouting, shared: RoutingOverrides | undefined, now: Date): LocalRouting {
  const at = now.toISOString()
  let ladders = local.ladders
  for (const provider of ROUTING_PROVIDERS) {
    const known = ladders[provider]
    const next: Record<string, LocalLadderEntry> = { ...(known ?? {}) }
    let changed = !known
    for (const tier of TIER_LADDER) {
      const candidate = resolveTierCandidate(tier, provider, shared)
      if (!candidate) continue
      const entry = known?.[tier]
      // The memory is left as it is when the tier runs the candidate it ran, however it is spelled now (#1517): a tier that pinned a version and
      // names its family was not given a new candidate, and nothing is rewritten, so the entry (its status and its date) keeps meaning what it did.
      if (entry && sameLadderCandidate(entry.candidate, candidate)) continue
      next[tier] = { candidate: candidateId(candidate), since: at, status: known ? 'new' : 'accepted' }
      changed = true
    }
    if (changed) ladders = { ...ladders, [provider]: next }
  }
  return ladders === local.ladders ? local : { ...local, ladders }
}

/**
 * Evaluate every kind and provider the ledger has runs for, and apply the decisions to the local layer:
 * a move (the entry, the evidence boundary, the log), a hold whose reason changed (the log), a new
 * candidate adopted. A kind that returns to its shipped candidate loses its entry instead of keeping one
 * that says nothing. Nothing is applied while `ctx.policy` is disabled for a kind, which holds it.
 */
export function adjustRouting(ctx: AdjustContext): AdjustOutcome {
  const decisions: Decision[] = []
  const at = ctx.now.toISOString()
  let local = reconcileLadders(ctx.local, ctx.shared, ctx.now)
  let moved = false
  for (const kind of TASK_KINDS) {
    for (const provider of ROUTING_PROVIDERS) {
      if (!kindRuns(ctx, kind, provider).length) continue
      const decision = evaluateKind(kind, provider, { ...ctx, local })
      decisions.push(decision)
      if (decision.action === 'hold' || decision.to === null || !decision.evidence) {
        const previous = local.holds[kind]?.[provider]
        if (previous?.reason === decision.hold || decision.hold === null) continue
        local = withLogEntry(
          { ...local, holds: { ...local.holds, [kind]: { ...(local.holds[kind] ?? {}), [provider]: { reason: decision.hold!, since: at } } } },
          {
            at,
            action: 'hold',
            kind,
            provider,
            from: decision.from,
            to: decision.from,
            evidence: decision.evidence,
            note: `${decision.hold}: ${decision.reason}${pricingNote(decision) ? `. ${pricingNote(decision)}` : ''}`
          }
        )
        continue
      }
      moved = true
      // Back on the shipped candidate, the entry goes: the tier name may differ from the shipped one when tiers share a candidate.
      const shipped = resolveRoute(kind, provider, undefined)
      const target = resolveTierCandidate(decision.to, provider, ctx.shared)
      const backToShipped = decision.to === shipped.tier || (target !== undefined && candidateId(target) === candidateId(shipped.candidate))
      const entry: LocalAdjustment = { tier: decision.to, from: decision.from, action: decision.action, at, evidence: decision.evidence }
      const providers = { ...(local.kinds[kind] ?? {}) }
      if (backToShipped) delete providers[provider]
      else providers[provider] = entry
      const kinds = { ...local.kinds, [kind]: providers }
      if (!Object.keys(providers).length) delete kinds[kind]
      const holds = { ...local.holds, [kind]: { ...(local.holds[kind] ?? {}) } }
      delete holds[kind]![provider]
      if (!Object.keys(holds[kind]!).length) delete holds[kind]
      local = withLogEntry(
        { ...local, kinds, holds, boundaries: { ...local.boundaries, [kind]: { ...(local.boundaries[kind] ?? {}), [provider]: at } } },
        { at, action: decision.action, kind, provider, from: decision.from, to: decision.to, evidence: decision.evidence, note: pricingNote(decision) || null }
      )
      if (decision.adopts) {
        const entryOf = local.ladders[provider]?.[decision.to]
        if (entryOf?.status === 'new') {
          local = withLogEntry(
            { ...local, ladders: { ...local.ladders, [provider]: { ...local.ladders[provider], [decision.to]: { ...entryOf, status: 'accepted' } } } },
            {
              at,
              action: 'adopt',
              kind,
              provider,
              from: decision.from,
              to: decision.to,
              evidence: decision.evidence,
              note: `the new ${decision.to} candidate (${entryOf.candidate}) is accepted${pricingNote(decision) ? `. ${pricingNote(decision)}` : ''}`
            }
          )
        }
      }
    }
  }
  return { decisions, local, moved, changed: local !== ctx.local }
}
