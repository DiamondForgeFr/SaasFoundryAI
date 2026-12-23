import { CAPTURE_ERROR_WINDOW_DAYS, captureErrorWindowStart, readCaptureErrors, type CaptureErrorSummary } from './capture-errors'
import { captureState, type CaptureProbe, type CaptureState } from './delegation-hooks'
import { isLeftoverHandBack, reportsNoVersion, type Complexity, type LedgerRun, type Nature, type TicketStatusRecord } from './delegation-ledger'
import type { AdjustPolicy } from './routing-adjust-config'
import { featureCosts, formatCost, HOLD_TEXT, ladderRungs, nearestRank, windowStats, type HoldReason } from './routing-adjust'
import { resolveRoute, resolveTierCandidate, ROUTING_PROVIDERS, TASK_KINDS, tierRank, type RoutingProvider, type TaskKind } from './routing-grid'
import { autoKindsFor, listLocalAdjustments, listLocalHolds, staleTierAgentPaths, type LocalAdjustment } from './routing-local'
import type { RoutingState } from './routing-runtime'
import { notBefore, runCandidateId, runVersion, versionResolverOf, type Takeover, type VersionResolver } from './routing-versions'
import { ExactRational } from '../execution/exact-cost'

/**
 * `sf agents routing report` (#1035, AC-3): what the routed delegations of this clone cost and whether they did
 * the job, per task kind and tier, and per ticket by complexity. It reads the ledger and the local layer and
 * writes nothing.
 *
 * What it cannot see is said, not hidden: the session's own orchestration (the tokens it spends planning,
 * talking and reviewing) is not metered by any host hook, so a ticket's cost here is the cost of its
 * delegations; a model without a price has runs but no cost; and a ticket's duration comes from the status
 * transitions the workflow CLI recorded, which a clone that never ran it has not.
 */
export const REPORT_VERSION = 3
const PER_TICKET_LIMIT = 50

/** What a group of runs counted and cost: the figures of a tier row and of a version row alike. */
interface RunFigures {
  /** Delegations: an agent resumed after a hand-back is one delegation with several stops. */
  runs: number
  /** Runs a rate may count: an outcome that judges the tier. */
  rated: number
  /** Runs kept and shown but never counted as a success or a failure: no usable outcome, or an unavailable candidate. */
  censored: number
  successes: number
  failures: number
  successRate: number | null
  trialRuns: number
  cost: { priced: number; mean: string | null; median: string | null; p95: string | null }
  durationMs: { median: number | null; p95: number | null }
}

/**
 * The runs of a tier that ran one version (#1517). `version` is the exact one the host reported, or null for the runs whose host reported none (or
 * an id that cannot be mapped): they are listed apart because no window counts them.
 */
export interface VersionRow extends RunFigures {
  version: string | null
  /** The version in use at the tier's effort: the one the last three runs agree on, which one or two odd runs of another version do not change. */
  current: boolean
  /** When the latest of these runs stopped. */
  lastAt: string
  /** For the version in use that took over from another one: when its window starts (the first run of the series that put it in use). Null otherwise. */
  windowSince: string | null
}

export interface TierRow extends RunFigures {
  kind: TaskKind
  provider: RoutingProvider
  tier: string
  /** The candidate most of the runs recorded. */
  candidate: { model: string | null; effort: string | null }
  /** The version the tier's candidate runs now (a pinned model, or the version in use of a family alias); null while nothing resolved it. */
  currentVersion: string | null
  /** The runs by version, in the order the versions first appeared, and the runs with no version last. Escalation, de-escalation and trials read the window of the current one only. */
  versions: VersionRow[]
  /** What delivering the work costs on this tier, failures included: c + (1 - s) x the cost of the next tier up. */
  expectedFeatureCost: string | null
}

export interface KindRow {
  kind: TaskKind
  provider: RoutingProvider
  routedTier: string
  source: 'shipped' | 'project' | 'auto'
  tiers: TierRow[]
}

export interface Spread {
  median: number | null
  p95: number | null
}

export interface CostSpread {
  tickets: number
  median: string | null
  p95: string | null
}

export interface TicketAggregate {
  tickets: number
  /** Tickets whose delegations were all priced: the only ones the cost medians are made of. */
  withCost: number
  cost: CostSpread
  /** Tickets with a delegation that has no cost: their figure is a lower bound, kept apart from the medians. */
  incompleteCost: CostSpread
  /** Active time of the delegations, summed per ticket (the idle time between a stop and a resume left out). */
  delegationMs: Spread
  /** From the first In progress to the first Human testing (In review for a ticket that skips it), from the recorded status transitions. */
  ticketMs: Spread
  runs: Spread
}

export interface TicketRow {
  ticket: number
  complexity: Complexity | null
  nature: Nature | null
  runs: number
  failures: number
  escalated: number
  cost: string | null
  /** False when a delegation of the ticket has no cost: the figure is a lower bound. */
  costComplete: boolean
  /** Active time of the delegations. */
  delegationMs: number | null
  /** First In progress to first Human testing (or In review); null without the recorded transitions. */
  ticketMs: number | null
  lastAt: string
}

export interface ComplexityRow extends TicketAggregate {
  complexity: Complexity | null
  byNature: ({ nature: Nature | null } & TicketAggregate)[]
}

export interface RoutingReport {
  reportVersion: typeof REPORT_VERSION
  generatedAt: string
  /**
   * `interim`: delegations whose latest stop was interim (#1241), censored until their final stop. `leftover`: those of
   * them whose latest stop handed back `pass` or `fail` while background work the agent launched still ran (#1449).
   */
  ledger: {
    runs: number
    stops: number
    rated: number
    censored: number
    interim: number
    leftover: number
    manual: number
    unattributed: number
    /** Delegations whose host reported no usable version (#1517): kept, and counted in no version's window. */
    versionUnknown: number
    skippedLines: number
    unmatchedSignals: number
  }
  policy: Omit<AdjustPolicy, 'prices'> & { declaredPrices: string[] }
  /** Models that ran with a token count but have no price: their runs count for reliability, never for cost. Declare them in routing.adjust.prices. */
  unpricedModels: string[]
  capture: { agent: string; state: CaptureState }[]
  /** The failures the capture hooks logged in the last 7 days (#1105): delegations a failed hook could not record are missing above. */
  captureErrors: CaptureErrorSummary
  kinds: KindRow[]
  tickets: { byComplexity: ComplexityRow[]; perTicket: TicketRow[] }
  localAdjustments: {
    kind: TaskKind
    provider: RoutingProvider
    tier: string
    from: string
    action: LocalAdjustment['action']
    at: string
    rule: string
    expectedFeatureCost: { from: string | null; to: string | null }
  }[]
  /** Kinds the adjustment looked at and left where they are, with the reason, since when. */
  holds: { kind: TaskKind; provider: RoutingProvider; reason: string; text: string; since: string }[]
  staleTierAgents: string[]
}

const rate = (successes: number, rated: number): number | null => (rated ? Math.round((successes / rated) * 10_000) / 10_000 : null)

function mostCommon(values: (string | null)[]): string | null {
  const counts = new Map<string, number>()
  for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1)
  return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0]?.[0] ?? null
}

function group<T>(items: readonly T[], key: (item: T) => string | null): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const name = key(item)
    if (name === null) continue
    const list = groups.get(name)
    if (list) list.push(item)
    else groups.set(name, [item])
  }
  return groups
}

function figures(runs: readonly LedgerRun[]): RunFigures {
  const rated = runs.filter((run) => !run.censored)
  const stats = windowStats('group', rated)
  return {
    runs: runs.length,
    rated: rated.length,
    censored: runs.length - rated.length,
    successes: stats.successes,
    failures: stats.failures,
    successRate: rate(stats.successes, rated.length),
    trialRuns: runs.filter((run) => run.trial).length,
    cost: { priced: stats.priced, mean: formatCost(stats.meanCost), median: formatCost(stats.costMedian), p95: formatCost(stats.costP95) },
    durationMs: { median: stats.durationMedianMs, p95: stats.durationP95Ms }
  }
}

const latestAt = (runs: readonly LedgerRun[]): string => runs.reduce((latest, run) => (run.at > latest ? run.at : latest), '')

const earliestAt = (runs: readonly LedgerRun[]): string => runs.reduce((earliest, run) => (earliest === '' || run.at < earliest ? run.at : earliest), '')

/**
 * The runs of a tier by the exact version they ran, in the order the versions first appeared; the runs with no version come last, apart.
 */
function versionRows(runs: readonly LedgerRun[], shared: RoutingState['project']['routing'], current: string | undefined, since: Takeover | undefined): VersionRow[] {
  const byVersion = group(runs, (run) => runVersion(run, shared) ?? '')
  const first = new Map([...byVersion].map(([version, members]) => [version, earliestAt(members)]))
  const rows = [...byVersion.entries()].map(([version, members]) => {
    const inUse = version !== '' && version === current
    return { version: version || null, current: inUse, windowSince: inUse && since ? since.at : null, ...figures(members), lastAt: latestAt(members) }
  })
  const appeared = (row: VersionRow): string => first.get(row.version ?? '') ?? ''
  return rows.sort(
    (left, right) =>
      (left.version === null ? 1 : 0) - (right.version === null ? 1 : 0) ||
      (appeared(left) < appeared(right) ? -1 : appeared(left) > appeared(right) ? 1 : 0) ||
      (left.version ?? '').localeCompare(right.version ?? '')
  )
}

function tierRow(
  kind: TaskKind,
  provider: RoutingProvider,
  tier: string,
  runs: LedgerRun[],
  expected: ExactRational | null,
  shared: RoutingState['project']['routing'],
  versions: VersionResolver
): TierRow {
  const candidate = resolveTierCandidate(tier, provider, shared)
  const current = candidate ? versions.currentVersion(provider, candidate) : undefined
  return {
    kind,
    provider,
    tier,
    candidate: { model: mostCommon(runs.map((run) => run.candidate.model)), effort: mostCommon(runs.map((run) => run.candidate.effort)) },
    ...figures(runs),
    currentVersion: current ?? null,
    versions: versionRows(runs, shared, current, candidate ? versions.since(provider, candidate) : undefined),
    expectedFeatureCost: formatCost(expected)
  }
}

function kindRows(state: RoutingState): KindRow[] {
  const shared = state.project.routing
  const versions = versionResolverOf(state.ledger.runs, shared)
  // A stop that a later stop of the same agent supersedes is part of that delegation: the final stop stands for it.
  const delegations = state.ledger.runs.filter((run) => !run.superseded && run.taskKind !== null)
  const byKind = group(delegations, (run) => `${run.taskKind}/${run.provider}`)
  const rows: KindRow[] = []
  for (const kind of TASK_KINDS) {
    for (const provider of ROUTING_PROVIDERS) {
      const runs = byKind.get(`${kind}/${provider}`)
      if (!runs?.length) continue
      const route = resolveRoute(kind, provider, shared, autoKindsFor(state.local, provider))
      const byTier = group(runs, (run) => run.tier)
      // The statistics follow the exact version: a run with no version belongs to no candidate.
      const byCandidate = group(
        runs.filter((run) => !run.censored),
        (run) => runCandidateId(run, shared) ?? null
      )
      // What delivering the work costs on each rung: a failure is paid at the rung above, once.
      // The window of the version in use starts where it took over: the runs of the version before it are not part of it.
      const costs = featureCosts(ladderRungs(kind, provider, shared, versions), (rung) =>
        windowStats(
          rung.id,
          (byCandidate.get(rung.id) ?? []).filter((run) => notBefore(run, rung.since))
        )
      )
      const tiers = [...byTier.keys()].sort((left, right) => tierRank(left) - tierRank(right) || left.localeCompare(right))
      rows.push({
        kind,
        provider,
        routedTier: route.tier,
        source: route.source,
        tiers: tiers.map((tier) => {
          const candidate = resolveTierCandidate(tier, provider, shared)
          return tierRow(kind, provider, tier, byTier.get(tier)!, (candidate ? costs.get(versions.candidateId(provider, candidate)) : null) ?? null, shared, versions)
        })
      })
    }
  }
  return rows
}

const spread = (values: number[]): Spread => {
  const sorted = [...values].sort((left, right) => left - right)
  return { median: nearestRank(sorted, 0.5), p95: nearestRank(sorted, 0.95) }
}

function costSpread(rows: TicketRow[]): CostSpread {
  const costs = rows.flatMap((row) => (row.cost === null ? [] : [ExactRational.decimal(row.cost)])).sort((left, right) => left.compare(right))
  return { tickets: costs.length, median: formatCost(nearestRank(costs, 0.5)), p95: formatCost(nearestRank(costs, 0.95)) }
}

function aggregate(rows: TicketRow[]): TicketAggregate {
  const complete = rows.filter((row) => row.costComplete)
  return {
    tickets: rows.length,
    withCost: complete.filter((row) => row.cost !== null).length,
    cost: costSpread(complete),
    incompleteCost: costSpread(rows.filter((row) => !row.costComplete)),
    delegationMs: spread(rows.flatMap((row) => (row.delegationMs === null ? [] : [row.delegationMs]))),
    ticketMs: spread(rows.flatMap((row) => (row.ticketMs === null ? [] : [row.ticketMs]))),
    runs: spread(rows.map((row) => row.runs))
  }
}

/** First In progress to first Human testing, or to first In review when the ticket never went through Human testing. */
function ticketDuration(statuses: readonly TicketStatusRecord[]): number | null {
  const first = (name: string): number | undefined => {
    const times = statuses.filter((entry) => entry.status === name).map((entry) => Date.parse(entry.at))
    return times.length ? Math.min(...times) : undefined
  }
  const start = first('in progress')
  const end = first('human testing') ?? first('in review')
  return start !== undefined && end !== undefined && end >= start ? end - start : null
}

function ticketRows(runs: readonly LedgerRun[], statuses: readonly TicketStatusRecord[]): TicketRow[] {
  const byTicket = new Map<number, LedgerRun[]>()
  for (const run of runs) {
    if (run.ticket === null || run.superseded) continue
    const list = byTicket.get(run.ticket)
    if (list) list.push(run)
    else byTicket.set(run.ticket, [run])
  }
  const statusesOf = new Map<number, TicketStatusRecord[]>()
  for (const entry of statuses) {
    const list = statusesOf.get(entry.ticket)
    if (list) list.push(entry)
    else statusesOf.set(entry.ticket, [entry])
  }
  return [...byTicket.entries()].map(([ticket, group]) => {
    const priced = group.filter((run) => run.countedCost !== null)
    const durations = group.filter((run) => run.countedDurationMs !== null)
    const total = priced.reduce((sum, run) => sum.add(ExactRational.decimal(run.countedCost!.amount)), new ExactRational(0n))
    return {
      ticket,
      complexity: group.find((run) => run.complexity !== null)?.complexity ?? null,
      nature: group.find((run) => run.nature !== null)?.nature ?? null,
      runs: group.length,
      failures: group.filter((run) => !run.censored && run.effectiveOutcome !== 'success').length,
      escalated: group.filter((run) => run.escalated).length,
      cost: priced.length ? formatCost(total) : null,
      costComplete: priced.length === group.length,
      delegationMs: durations.length ? durations.reduce((sum, run) => sum + run.countedDurationMs!, 0) : null,
      ticketMs: ticketDuration(statusesOf.get(ticket) ?? []),
      lastAt: group[group.length - 1].at
    }
  })
}

function complexityRows(rows: TicketRow[]): ComplexityRow[] {
  const order: (Complexity | null)[] = ['bug', 'low', 'medium', 'complex', null]
  return order.flatMap((complexity) => {
    const part = rows.filter((row) => row.complexity === complexity)
    if (!part.length) return []
    const natures = (['user-facing', 'internal', 'bundled-pr', null] as (Nature | null)[]).flatMap((nature) => {
      const sub = part.filter((row) => row.nature === nature)
      return sub.length ? [{ nature, ...aggregate(sub) }] : []
    })
    return [{ complexity, ...aggregate(part), byNature: natures }]
  })
}

export async function buildRoutingReport(state: RoutingState, now: Date = new Date(), options: { probe?: CaptureProbe } = {}): Promise<RoutingReport> {
  const all = state.ledger.runs
  const runs = all.filter((run) => !run.superseded)
  const { prices, ...policy } = state.project.decision.policy
  const tickets = ticketRows(all, state.ledger.statuses)
  const perTicket = [...tickets].sort((left, right) => (left.lastAt < right.lastAt ? 1 : left.lastAt > right.lastAt ? -1 : 0)).slice(0, PER_TICKET_LIMIT)
  return {
    reportVersion: REPORT_VERSION,
    generatedAt: now.toISOString(),
    ledger: {
      runs: runs.length,
      stops: all.length,
      rated: runs.filter((run) => !run.censored).length,
      censored: runs.filter((run) => run.censored).length,
      interim: runs.filter((run) => run.interim).length,
      leftover: runs.filter((run) => run.interim && isLeftoverHandBack(run)).length,
      manual: runs.filter((run) => run.host === 'manual').length,
      unattributed: runs.filter((run) => run.taskKind === null).length,
      versionUnknown: runs.filter((run) => run.taskKind !== null && runVersion(run, state.project.routing) === undefined).length,
      skippedLines: state.ledger.skipped,
      unmatchedSignals: state.ledger.unmatchedSignals
    },
    policy: { ...policy, declaredPrices: Object.keys(prices).sort() },
    // A family alias is not a model to put a price on: a run that ran a version nobody reported is `version unknown`, not unpriced.
    unpricedModels: [
      ...new Set(all.flatMap((run) => (run.tokens !== null && run.cost === null && run.metering !== 'partial' && run.candidate.model && !reportsNoVersion(run) ? [run.candidate.model] : [])))
    ].sort(),
    capture: await Promise.all(state.project.agents.map(async (agent) => ({ agent, state: await captureState(state.root, agent, options.probe) }))),
    captureErrors: state.dir ? await readCaptureErrors(state.dir, { since: captureErrorWindowStart(now) }) : { count: 0, since: captureErrorWindowStart(now).toISOString() },
    kinds: kindRows(state),
    tickets: { byComplexity: complexityRows(tickets), perTicket },
    localAdjustments: listLocalAdjustments(state.local).map(({ kind, provider, adjustment }) => ({
      kind,
      provider,
      tier: adjustment.tier,
      from: adjustment.from,
      action: adjustment.action,
      at: adjustment.at,
      rule: adjustment.evidence.rule,
      expectedFeatureCost: { from: adjustment.evidence.expectedFeatureCost?.from ?? null, to: adjustment.evidence.expectedFeatureCost?.to ?? null }
    })),
    holds: listLocalHolds(state.local).map(({ kind, provider, hold }) => ({ kind, provider, reason: hold.reason, text: HOLD_TEXT[hold.reason as HoldReason] ?? hold.reason, since: hold.since })),
    staleTierAgents: staleTierAgentPaths(state.project.agents, state.project.routing, state.local)
  }
}

// --- the text a person reads --------------------------------------------------------------------------

const usd = (amount: string | null): string => (amount === null ? '-' : `$${amount.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1')}`)
const seconds = (ms: number | null): string => (ms === null ? '-' : ms < 120_000 ? `${Math.round(ms / 1000)}s` : ms < 7_200_000 ? `${(ms / 60_000).toFixed(1)}min` : `${(ms / 3_600_000).toFixed(1)}h`)
const percent = (value: number | null): string => (value === null ? '-' : `${Math.round(value * 100)}%`)

function table(header: string[], rows: string[][]): string[] {
  const widths = header.map((cell, index) => Math.max(cell.length, ...rows.map((row) => row[index].length)))
  const line = (cells: string[]) => `  ${cells.map((cell, index) => cell.padEnd(widths[index])).join('  ')}`.trimEnd()
  return [line(header), ...rows.map(line)]
}

export function renderRoutingReport(report: RoutingReport): string {
  const lines: string[] = ['Delegation report (this clone, all its worktrees)', '']
  const { ledger } = report
  lines.push(
    `Delegations recorded: ${ledger.runs} (${ledger.rated} rated, ${ledger.censored} censored${ledger.unattributed ? `, ${ledger.unattributed} without a route` : ''}${ledger.manual ? `, ${ledger.manual} recorded by hand and never moving the routing` : ''}). A censored run has no usable outcome: it is kept, and never counts as a success.`
  )
  if (ledger.interim)
    lines.push(
      `${ledger.interim} delegation${ledger.interim === 1 ? ' is' : 's are'} still at an interim stop (background work of its own was running, or it wrote SF-DELEGATION: pending): censored until the final stop.`
    )
  if (ledger.leftover)
    lines.push(
      `${ledger.leftover} of them handed back pass or fail while background work of its own still ran: a delegate stops its own jobs and monitors before its verdict, and the session stops the task of an agent that did not (Claude Code: TaskStop).`
    )
  if (ledger.versionUnknown)
    lines.push(
      `${ledger.versionUnknown} delegation${ledger.versionUnknown === 1 ? '' : 's'} ran a version the host did not report (or reported as an id that cannot be mapped, an ARN for one): kept, and counted in no version's window.`
    )
  if (ledger.stops > ledger.runs) lines.push(`${ledger.stops - ledger.runs} further stop${ledger.stops - ledger.runs === 1 ? '' : 's'} of resumed agents are counted in their delegation.`)
  if (ledger.skippedLines) lines.push(`${ledger.skippedLines} ledger line${ledger.skippedLines === 1 ? ' was' : 's were'} not a valid record and skipped.`)
  lines.push(`Capture: ${report.capture.map((entry) => `${entry.agent} ${entry.state}`).join(', ') || 'no declared coding agent'}.`)
  const { captureErrors } = report
  lines.push(
    captureErrors.count === 0
      ? `Capture errors: none in ${CAPTURE_ERROR_WINDOW_DAYS} days.`
      : `Capture errors: ${captureErrors.count} in ${CAPTURE_ERROR_WINDOW_DAYS} days${captureErrors.last ? ` (last ${captureErrors.last.at.slice(0, 10)}, ${captureErrors.last.stage}: ${captureErrors.last.message})` : ''}. A delegation a failed hook could not record is missing from this report; the errors are in capture-errors.jsonl next to the ledger.`
  )
  lines.push(
    `Adjustment: ${report.policy.enabled ? 'on' : 'off'} (escalate ${report.policy.escalateFailures} failures in ${report.policy.escalateOf}, de-escalate ${report.policy.deescalateSuccesses} trial successes with at most ${report.policy.deescalateFailures} failures, trials at most ${Math.round(report.policy.trialShare * 100)}% of the runs).`
  )
  if (report.unpricedModels.length) lines.push(`Unpriced: ${report.unpricedModels.join(', ')}. Their runs have no cost; declare a price in modules.harness.routing.adjust.prices.`)
  lines.push('')
  if (report.kinds.length) {
    lines.push('Per task kind and tier')
    const rows = report.kinds.flatMap((kind) =>
      kind.tiers.map((row) => [
        row.kind,
        row.provider,
        `${row.tier}${row.tier === kind.routedTier ? ` (${kind.source})` : ''}`,
        String(row.runs),
        `${percent(row.successRate)} of ${row.rated}`,
        String(row.censored),
        usd(row.cost.p95),
        seconds(row.durationMs.p95),
        usd(row.expectedFeatureCost)
      ])
    )
    lines.push(...table(['kind', 'agent', 'tier', 'runs', 'success', 'censored', 'p95 cost', 'p95 time', 'feature cost'], rows))
    lines.push(
      'Feature cost: the cost of delivering the work on that tier, failures included (cost per run + failure rate x the feature cost of the next tier up; at the top, cost per run / success rate).'
    )
    lines.push('', 'Per version (the version in use is the one the last three runs agree on: only its window moves the routing, another version stays here as it was)')
    const versionRows = report.kinds.flatMap((kind) =>
      kind.tiers.flatMap((row) =>
        row.versions.map((entry) => [
          row.kind,
          row.provider,
          row.tier,
          entry.version === null ? 'version unknown' : `${entry.version}${entry.current ? (entry.windowSince ? ` (current, window since ${entry.windowSince.slice(0, 10)})` : ' (current)') : ''}`,
          String(entry.runs),
          `${percent(entry.successRate)} of ${entry.rated}`,
          String(entry.censored),
          usd(entry.cost.p95),
          seconds(entry.durationMs.p95)
        ])
      )
    )
    lines.push(...table(['kind', 'agent', 'tier', 'version', 'runs', 'success', 'censored', 'p95 cost', 'p95 time'], versionRows))
  } else lines.push('No delegation with a route is recorded yet.')
  lines.push('')
  if (report.tickets.byComplexity.length) {
    lines.push('Per ticket, by complexity (the cost and active time of its delegations; the session orchestration is not metered)')
    const rows = report.tickets.byComplexity.map((row) => [
      row.complexity ?? 'unknown',
      String(row.tickets),
      `${usd(row.cost.median)} / ${usd(row.cost.p95)}${row.incompleteCost.tickets ? ` (+${row.incompleteCost.tickets} with an unpriced delegation, from ${usd(row.incompleteCost.median)})` : ''}`,
      `${seconds(row.delegationMs.median)} / ${seconds(row.delegationMs.p95)}`,
      `${seconds(row.ticketMs.median)} / ${seconds(row.ticketMs.p95)}`
    ])
    lines.push(...table(['complexity', 'tickets', 'cost median / p95', 'delegated active time median / p95', 'in progress to testing median / p95'], rows))
    lines.push('')
  }
  if (report.localAdjustments.length) {
    lines.push('Local adjustments, not promoted (sf agents routing promote to share one, sf agents routing reset <kind> to undo it)')
    for (const entry of report.localAdjustments) lines.push(`  ${entry.kind} (${entry.provider}): ${entry.from} → ${entry.tier}, ${entry.action} on ${entry.at.slice(0, 10)}. ${entry.rule}.`)
    if (report.staleTierAgents.length)
      lines.push(
        `  ${report.staleTierAgents.length} tier agent file${report.staleTierAgents.length === 1 ? '' : 's'} differ from the effective routing until a move is promoted and the agents refreshed; sf agents route is authoritative.`
      )
  } else lines.push('No local adjustment: the routing is the shared one.')
  if (report.holds.length) {
    lines.push('', 'Held (looked at and left where it is)')
    for (const entry of report.holds) lines.push(`  ${entry.kind} (${entry.provider}): ${entry.reason} since ${entry.since.slice(0, 10)} — ${entry.text}.`)
  }
  return `${lines.join('\n')}\n`
}
