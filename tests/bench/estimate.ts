import { BudgetGate } from './budget'
import { add, display, usd, zero } from './money'
import { candidateId, type Candidate } from './types'

export interface Guarantee {
  /** Tasks whose every candidate the budget is sure to pay, runs made in the order of the plan, each at its cap. */
  completeTasks: number
  /** Runs of the next task the budget would still hold before it stops (0 when the plan fits whole). */
  partialRuns: number
  tasks: number
  /** What the runs counted above add up to at their caps, the probe included. */
  spentAtCapsUsd: string
  /** Whether the budget holds the whole plan. */
  holdsAll: boolean
}

/**
 * How many complete tasks the budget is SURE to pay: the gate of the runner, replayed on the plan with every run (the probe first)
 * costing exactly its cap, which is the most a run is charged. Each run needs its cap plus the overshoot reserve free, so a stop
 * can come before the budget is spent. The order is one task on every candidate before the next, so a stop leaves complete rows.
 */
export function guaranteedTasks(options: { candidates: readonly Candidate[]; tasks: number; budget: string; reserve?: string; alreadySpent?: string; probeCapUsd?: string }): Guarantee {
  const gate = new BudgetGate(options.budget, options.reserve, options.alreadySpent)
  let stopped = false
  if (options.probeCapUsd) {
    if (gate.check(options.probeCapUsd).ok) gate.record(options.probeCapUsd, options.probeCapUsd)
    else stopped = true
  }
  let completeTasks = 0
  let partialRuns = 0
  for (let task = 0; task < options.tasks && !stopped; task += 1) {
    let made = 0
    for (const candidate of options.candidates) {
      if (!gate.check(candidate.capUsd).ok) {
        stopped = true
        break
      }
      gate.record(candidate.capUsd, candidate.capUsd)
      made += 1
    }
    if (made === options.candidates.length) completeTasks += 1
    else partialRuns = made
  }
  return { completeTasks, partialRuns, tasks: options.tasks, spentAtCapsUsd: gate.spentSinceStart, holdsAll: completeTasks === options.tasks }
}

/**
 * What a plan is expected to cost (#934). Before any real run there is NO estimate: the only figures are the caps, which are
 * the most a run may spend and say nothing about what it will spend. Once a pilot has run, the estimate is the mean REAL cost
 * of each candidate, from the lifetime ledger, times the runs of the plan, and it says how many real runs it stands on.
 */

export interface RealCosts {
  runs: number
  totalUsd: number
}

export interface CandidateEstimate {
  candidate: string
  plannedRuns: number
  capUsd: string
  /** Real runs behind the mean; 0 when the candidate has never run. */
  realRuns: number
  meanUsd: number | null
  /** Mean times planned runs, or null without a real run. */
  expectedUsd: number | null
}

export interface PlanEstimate {
  candidates: CandidateEstimate[]
  /** Every cap of the plan added: the most it could spend, not what it will. */
  capsTotal: string
  /** Sum of the expected costs, only when every candidate has at least one real run; otherwise null. */
  expectedTotalUsd: number | null
  lines: string[]
}

export function estimatePlan(candidates: readonly Candidate[], tasks: number, real: ReadonlyMap<string, RealCosts>): PlanEstimate {
  const estimates = candidates.map((candidate): CandidateEstimate => {
    const id = candidateId(candidate)
    const measured = real.get(id)
    const meanUsd = measured && measured.runs > 0 ? measured.totalUsd / measured.runs : null
    return { candidate: id, plannedRuns: tasks, capUsd: candidate.capUsd, realRuns: measured?.runs ?? 0, meanUsd, expectedUsd: meanUsd === null ? null : meanUsd * tasks }
  })
  let caps = zero()
  for (const entry of estimates) for (let run = 0; run < entry.plannedRuns; run += 1) caps = add(caps, usd(entry.capUsd))
  const measuredAll = estimates.every((entry) => entry.expectedUsd !== null)
  const expectedTotalUsd = measuredAll ? estimates.reduce((sum, entry) => sum + (entry.expectedUsd ?? 0), 0) : null
  const lines: string[] = []
  if (estimates.every((entry) => entry.realRuns === 0)) {
    lines.push(
      `No real cost is known yet: no estimate is given. The caps add up to ${display(caps)}, which is the most the plan could spend and says nothing about what it will. Run a pilot (--tasks 890,903) first, then plan again.`
    )
  } else {
    for (const entry of estimates) {
      lines.push(
        entry.meanUsd === null
          ? `  ${entry.candidate}: no real run yet (cap $${entry.capUsd} x ${entry.plannedRuns})`
          : `  ${entry.candidate}: mean $${entry.meanUsd.toFixed(2)} over ${entry.realRuns} real run(s) x ${entry.plannedRuns} planned = about $${(entry.expectedUsd ?? 0).toFixed(2)}`
      )
    }
    lines.push(
      expectedTotalUsd === null
        ? 'Some candidates have no real run yet: the total cannot be estimated.'
        : `Expected total of the plan from real costs: about $${expectedTotalUsd.toFixed(2)} (a mean of few runs: read it as an order of magnitude, not a promise).`
    )
  }
  return { candidates: estimates, capsTotal: display(caps), expectedTotalUsd, lines }
}
