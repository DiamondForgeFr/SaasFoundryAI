import { add, display, usd, zero } from './money'
import { candidateId, type Candidate } from './types'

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
