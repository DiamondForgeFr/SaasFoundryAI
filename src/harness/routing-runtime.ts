import { getAgentProfile } from './agent-registry'
import { buildRouteRecord, readLedger, repriceLedger, resolveLedgerDir, transact, type Complexity, type LedgerState, type Nature, type ReadPricing } from './delegation-ledger'
import { readProjectRouting, type ProjectRouting } from './project-routing'
import { adjustRouting, nextRung, selectTrial, type AdjustContext, type AdjustOutcome, type TrialOffer } from './routing-adjust'
import {
  appliedMove,
  autoKindsFor,
  emptyLocalRouting,
  readLocalRoutingWithSkipped,
  replacedCandidates,
  skippedLocalRoutingNotice,
  staleTierAgentPaths,
  updateLocalRouting,
  withLogEntry,
  type LocalAdjustment,
  type LocalRouting,
  type ReplacedCandidate
} from './routing-local'
import { resolveRoute, ROUTING_PROVIDERS, type ResolvedRoute, type RoutingProvider, type TaskKind } from './routing-grid'
import { isFamilyAlias } from './model-versions'
import type { TicketRef } from '../workflow/ticket-key'
import { lastRunVersion, versionResolverOf } from './routing-versions'
import { modelAlias } from './tier-agents'

/**
 * Everything one routing question needs, read once: the project's shared routing and policy, the clone's
 * ledger and its local layer. Outside a Git checkout there is no clone, hence no ledger and no local
 * layer: the shipped grid and the shared overrides answer alone.
 */
export interface RoutingState {
  root: string
  /** The clone-private directory; undefined outside a Git checkout. */
  dir: string | undefined
  project: ProjectRouting
  ledger: LedgerState
  local: LocalRouting
}

const emptyLedger = (): LedgerState => ({ runs: [], routes: [], statuses: [], skipped: 0, unmatchedSignals: 0 })

/**
 * What the cost of every run is read with (#1518): the prices and the tier overrides the **committed** working branch declares, as for every other
 * thing a decision rests on, so a manifest edited in a delegate's own worktree cannot change what a run cost.
 */
export const pricingOf = (project: ProjectRouting): ReadPricing => ({ prices: project.decision.policy.prices, shared: project.decision.routing })

export interface LoadOptions {
  project?: ProjectRouting
  /** The clone-private directory when the caller already resolved it (`undefined`: known to be outside a Git checkout). */
  dir?: string | undefined
  /** The folded ledger when the caller just wrote to it and has it: read nothing again. */
  ledger?: LedgerState
  onDamaged?: (message: string) => void
  /** Told, in one line, which entries of the local layer this CLI skipped because it does not know them (#1309). */
  onSkipped?: (notice: string) => void
}

/**
 * Read the routing state of the clone of `root`. The project's own routing fails closed (an unreadable
 * manifest or an invalid block is an error). A damaged ledger or local layer is an error too, unless the
 * caller can live without them (`onDamaged`): `sf agents route` must keep answering from the shared
 * routing, saying what it could not read.
 */
export async function loadRoutingState(root: string, options: LoadOptions = {}): Promise<RoutingState> {
  const project = options.project ?? (await readProjectRouting(root))
  const dir = 'dir' in options ? options.dir : await resolveLedgerDir(root)
  if (!dir) return { root, dir, project, ledger: emptyLedger(), local: emptyLocalRouting() }
  try {
    // The cost of every run is read from its tokens at the price of today (#1518), whether the ledger is read here or was just written by the caller.
    const ledger = options.ledger ? repriceLedger(options.ledger, pricingOf(project)) : await readLedger(dir, pricingOf(project))
    const { local, skipped } = await readLocalRoutingWithSkipped(dir)
    const notice = skippedLocalRoutingNotice(skipped)
    if (notice) options.onSkipped?.(notice)
    return { root, dir, project, ledger, local }
  } catch (error) {
    if (!options.onDamaged) throw error
    options.onDamaged(error instanceof Error ? error.message : String(error))
    return { root, dir, project, ledger: emptyLedger(), local: emptyLocalRouting() }
  }
}

/** The context a decision is taken in: the policy and the overrides of the committed working branch, never the worktree's own. */
export const contextOf = (state: RoutingState, now: Date = new Date()): AdjustContext => ({
  shared: state.project.decision.routing,
  local: state.local,
  policy: state.project.decision.policy,
  runs: state.ledger.runs,
  routes: state.ledger.routes,
  now
})

export interface RoutedKind extends ResolvedRoute {
  /**
   * The model alias the call passes, for a host whose tier-agent file binds no model (its profile says `modelBinding: call-alias`,
   * Kimi Code). Absent for a host whose file carries the model, so its route reads as it always did.
   */
  alias?: string
  /**
   * For a candidate that names a family alias (`opus`), the version the last run of that family resolved to when this clone's ledger knows one
   * (#1516, FR-AEX-016): what the host ran, read from the ledger, never from the grid. Absent for a pinned model and for a family no run has resolved.
   */
  lastVersion?: string
  /** The route is a sample of another rung than the one the kind is routed to. */
  trial: boolean
  /** With a trial, the tier the kind is routed to. */
  effectiveTier: string | null
  /** The automatic move behind an `auto` route. */
  adjustment: (Pick<LocalAdjustment, 'action' | 'from' | 'at'> & { rule: string }) | null
  /** A move of this clone for the kind that is not applied because its tiers run other candidates now; absent when none lapsed. */
  lapsed?: { tier: string; at: string; replaced: ReplacedCandidate[] }
  /** The route is the retry of an earlier delegation, one tier above it: the id it retries and the tier it left. */
  retry: { of: string; from: string } | null
}

/** The alias a route names, from what the host's profile says about how its model is bound: no `kimi` here, the profile decides. */
const aliasOf = (route: ResolvedRoute): { alias?: string } => (getAgentProfile(route.provider).capabilities.tierAgents?.modelBinding === 'call-alias' ? { alias: modelAlias(route.candidate) } : {})

/** The version the last run of a route's family alias resolved to, when the candidate names a family and the ledger knows one. */
function versionOf(state: RoutingState, route: ResolvedRoute): { lastVersion?: string } {
  if (!isFamilyAlias(route.candidate.model)) return {}
  const version = lastRunVersion(state.ledger.runs, state.project.routing, route.provider, route.candidate.model)
  return version ? { lastVersion: version } : {}
}

/**
 * Resolve a kind for a provider the way the session must delegate it: the developer's override, then the
 * clone's automatic move, then the shipped grid; and, within the declared share of the kind's runs, the
 * cheaper tier below it (or a new stronger one) as a trial. Reading never writes: a trial is only counted
 * when its route is recorded or its run is.
 *
 * A worktree whose routing block differs from the committed one is routed by its own block for display, and
 * is offered no trial: a trial is evidence, and evidence rests on what the team committed.
 */
export function routeKind(state: RoutingState, kind: TaskKind, provider: RoutingProvider, options: { trial?: boolean; now?: Date } = {}): RoutedKind {
  const shared = state.project.routing
  const route = resolveRoute(kind, provider, shared, autoKindsFor(state.local, provider, shared))
  const entry = state.local.kinds[kind]?.[provider]
  // The move behind the route: the one in force, or the earlier one that applies when it lapsed
  const applied = appliedMove(state.local, kind, provider, shared)
  const adjustment = route.source === 'auto' && applied ? { action: applied.action, from: applied.from, at: applied.at, rule: applied.evidence.rule } : null
  const replaced = entry && !shared?.kinds?.[kind] ? replacedCandidates(entry, provider, shared) : []
  const lapsed = entry && replaced.length ? { lapsed: { tier: entry.tier, at: entry.at, replaced } } : {}
  const offer: TrialOffer | undefined = options.trial === false || state.project.decision.differs ? undefined : selectTrial(kind, provider, contextOf(state, options.now))
  if (!offer) return { ...route, ...aliasOf(route), ...versionOf(state, route), ...lapsed, trial: false, effectiveTier: null, adjustment, retry: null }
  const sample = resolveRoute(kind, provider, { ...shared, kinds: { ...shared?.kinds, [kind]: { tier: offer.tier } } })
  return { ...sample, ...aliasOf(sample), ...versionOf(state, sample), ...lapsed, source: route.source, trial: true, effectiveTier: offer.effectiveTier, adjustment, retry: null }
}

/** What a retry needs to know about the delegation it follows. */
interface Retried {
  id: string
  tier: string
  provider: RoutingProvider
  kind: TaskKind | null
}

function findRetried(ledger: LedgerState, id: string): Retried | undefined {
  const run = ledger.runs.find((entry) => entry.id === id)
  if (run) return { id, tier: run.tier, provider: run.provider, kind: run.taskKind }
  const route = ledger.routes.find((entry) => entry.id === id)
  return route ? { id, tier: route.tier, provider: route.provider, kind: route.taskKind } : undefined
}

/**
 * The route of a retry: **one rung above the tier of the delegation it retries**, never a trial. A delegation
 * that failed on a tier is retried on a stronger one (that link is what marks the first run as not having done
 * the job), whatever the tier the kind is routed to by now; answering the kind's usual tier would hand the retry
 * to the tier that just failed, or to a cheaper one as a trial.
 */
export function routeRetry(state: RoutingState, kind: TaskKind, provider: RoutingProvider, retried: Retried): RoutedKind {
  if (retried.provider !== provider) throw new Error(`--retry-of ${retried.id} is a delegation to ${retried.provider}, and this route is for ${provider}: a retry stays with the same coding agent.`)
  if (retried.kind !== null && retried.kind !== kind) throw new Error(`--retry-of ${retried.id} is a ${retried.kind} delegation, and this route is for ${kind}: a retry has the same task kind.`)
  const shared = state.project.routing
  const base = resolveRoute(kind, provider, shared, autoKindsFor(state.local, provider, shared))
  const up = nextRung('up', retried.tier, kind, provider, shared, versionResolverOf(state.ledger.runs, shared))
  if (!up) {
    throw new Error(
      `--retry-of ${retried.id} ran on ${retried.tier}, and no stronger tier of ${provider} is left for ${kind} (or ${retried.tier} is not on the shipped ladder): there is nothing to retry it on, hand the work back to the session.`
    )
  }
  const stronger = resolveRoute(kind, provider, { ...shared, kinds: { ...shared?.kinds, [kind]: { tier: up.tier } } })
  return { ...stronger, ...aliasOf(stronger), ...versionOf(state, stronger), source: base.source, trial: false, effectiveTier: null, adjustment: null, retry: { of: retried.id, from: retried.tier } }
}

export interface RouteRequest {
  /** Issue a route record (an id the delegate echoes, which also reserves a trial). Without it the route is only read. */
  record: boolean
  trial: boolean
  ticket?: TicketRef | null
  complexity?: Complexity | null
  nature?: Nature | null
  /** The earlier route or run this one retries on a stronger tier. */
  retryOf?: string | null
  now?: Date
}

export interface IssuedRoute extends RoutedKind {
  /** The id the delegate echoes in its SF-DELEGATION line; null when the route was only read. */
  routeId: string | null
  expiresAt: string | null
}

/**
 * Route a kind for each provider and, when asked, record each route in the ledger under its lock: the
 * trial decision and the reservation are one step, so two routes issued together cannot both take the
 * last place of the trial share. A route record is the only thing that tells a capture which kind, tier,
 * ticket and trial a delegation was, so what a delegate says about itself never has to be believed.
 */
export async function issueRoutes(state: RoutingState, kind: TaskKind, providers: readonly RoutingProvider[], request: RouteRequest): Promise<IssuedRoute[]> {
  const now = request.now ?? new Date()
  if (!request.record) return providers.map((provider) => ({ ...routeKind(state, kind, provider, { trial: request.trial, now }), routeId: null, expiresAt: null }))
  if (!state.dir) throw new Error('A route id is kept in the ledger of the clone: run this from a Git checkout, or read the route without --record.')
  const { result } = await transact(state.dir, ({ state: ledger, append }) => {
    const current: RoutingState = { ...state, ledger }
    const retried = request.retryOf ? findRetried(ledger, request.retryOf) : undefined
    if (request.retryOf && !retried) throw new Error(`--retry-of ${request.retryOf} names no route or run of this clone's ledger.`)
    return providers.map((provider): IssuedRoute => {
      const routed = retried ? routeRetry(current, kind, provider, retried) : routeKind(current, kind, provider, { trial: request.trial, now })
      const record = buildRouteRecord({
        taskKind: kind,
        provider,
        tier: routed.tier,
        trial: routed.trial,
        ticket: request.ticket,
        complexity: request.complexity,
        nature: request.nature,
        retryOf: request.retryOf,
        now
      })
      append(record)
      return { ...routed, routeId: record.id, expiresAt: record.expiresAt }
    })
  })
  return result
}

export interface ResetResult {
  kind: TaskKind
  /** The automatic moves that were undone, with the tier the kind is routed to again; `lapsed` marks one that routed nothing any more. */
  reset: { provider: RoutingProvider; from: string; restoredTo: string; lapsed?: true }[]
  /** The tier the developer's shared override pins the kind to; it is never changed by a reset. */
  sharedOverride: string | null
}

/**
 * Undo the automatic moves of a kind (#1035, AC-6): the kind returns to the shared routing, or to the
 * shipped grid. The evidence restarts from now, so the same runs do not move it again at the next
 * capture. Clearing a move that had lapsed changes nothing a run goes through, so its evidence boundary
 * stays: what was measured since still counts. What the developer wrote in the manifest is not an
 * automatic move and stays as it is.
 */
export async function resetLocalRouting(root: string, kind: TaskKind, options: { provider?: RoutingProvider; now?: Date } = {}): Promise<ResetResult> {
  const project = await readProjectRouting(root)
  const dir = await resolveLedgerDir(root)
  if (!dir) throw new Error('The local routing is kept in the Git directory of the clone: run this from a Git checkout.')
  const at = (options.now ?? new Date()).toISOString()
  const sharedOverride = project.routing?.kinds?.[kind]?.tier ?? null
  return updateLocalRouting(dir, (local) => {
    const entries = ROUTING_PROVIDERS.flatMap((provider) =>
      local.kinds[kind]?.[provider] && (!options.provider || options.provider === provider) ? [{ provider, entry: local.kinds[kind]![provider]! }] : []
    )
    if (!entries.length) return { result: { kind, reset: [], sharedOverride } }
    const remaining = { ...local.kinds[kind] }
    const holds = { ...local.holds[kind] }
    let next: LocalRouting = local
    const reset: ResetResult['reset'] = []
    for (const { provider, entry } of entries) {
      delete remaining[provider]
      delete holds[provider]
      const applied = appliedMove(local, kind, provider, project.routing)
      const from = (applied ?? entry).tier
      const restoredTo = resolveRoute(kind, provider, project.routing).tier
      reset.push({ provider, from, restoredTo, ...(applied ? {} : { lapsed: true as const }) })
      const note = applied ? 'automatic move undone by sf agents routing reset' : 'lapsed move cleared by sf agents routing reset'
      next = withLogEntry(next, { at, action: 'reset', kind, provider, from, to: restoredTo, evidence: (applied ?? entry).evidence, note })
    }
    const kinds = { ...local.kinds, [kind]: remaining }
    if (!Object.keys(remaining).length) delete kinds[kind]
    const allHolds = { ...local.holds, [kind]: holds }
    if (!Object.keys(holds).length) delete allHolds[kind]
    const restarted = reset.filter((entry) => !entry.lapsed).map(({ provider }) => [provider, at] as const)
    const boundaries = restarted.length ? { ...local.boundaries, [kind]: { ...(local.boundaries[kind] ?? {}), ...Object.fromEntries(restarted) } } : local.boundaries
    return { next: { ...next, kinds, holds: allHolds, boundaries }, result: { kind, reset, sharedOverride } }
  })
}

export interface AdjustmentReport extends AdjustOutcome {
  dryRun: boolean
  /** Tier agents whose text differs from what the effective routing would render: refreshed once a move is promoted. */
  staleTierAgents: string[]
  /** Why nothing was decided: the routing block of this worktree is not the committed one. */
  refused: string | null
}

/**
 * Run the automatic adjustment for the clone of `root`: read the ledger, decide, and write the decisions to
 * the local layer under its lock. `dryRun` decides without writing. Does nothing outside a Git checkout,
 * and nothing while the worktree's routing block differs from the one committed on the working branch.
 * A caller that just appended to the ledger passes the state it got back, so nothing is folded twice.
 */
export async function runAdjustment(
  root: string,
  options: { dryRun?: boolean; now?: Date; state?: RoutingState; ledger?: LedgerState; dir?: string | undefined; project?: ProjectRouting } = {}
): Promise<AdjustmentReport> {
  const state = options.state ?? (await loadRoutingState(root, { project: options.project, ...('dir' in options ? { dir: options.dir } : {}), ...(options.ledger ? { ledger: options.ledger } : {}) }))
  const now = options.now ?? new Date()
  const none = { decisions: [], local: state.local, moved: false, changed: false, dryRun: options.dryRun === true, staleTierAgents: [] }
  if (!state.dir) return { ...none, refused: null }
  if (state.project.decision.invalid) return { ...none, refused: state.project.decision.invalid }
  if (state.project.decision.differs) {
    return {
      ...none,
      refused: `modules.harness.routing of this worktree differs from the one committed on ${state.project.decision.branch}: commit it, or run from a tree that matches`
    }
  }
  const stale = (local: LocalRouting) => staleTierAgentPaths(state.project.agents, state.project.routing, local)
  if (options.dryRun) {
    const outcome = adjustRouting(contextOf(state, now))
    return { ...outcome, dryRun: true, staleTierAgents: stale(outcome.local), refused: null }
  }
  // The ledger was read before the lock: a run appended meanwhile is evaluated by the next capture.
  const outcome = await updateLocalRouting(state.dir, (local) => {
    const result = adjustRouting({ ...contextOf(state, now), local })
    return { next: result.changed ? result.local : undefined, result }
  })
  return { ...outcome, dryRun: false, staleTierAgents: stale(outcome.local), refused: null }
}
