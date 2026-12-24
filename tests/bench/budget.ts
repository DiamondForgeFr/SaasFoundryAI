import { add, compare, display, positiveDifference, scale, text, usd, zero, type Usd } from './money'

/**
 * The hard ceiling of a bench run (#934). `--budget` is checked before every run against that run's own cap, and the money
 * already spent counts what the host really reported, an overshoot included: the host compares spend with
 * `--max-budget-usd` after a response arrives, so one run can pass its cap by the cost of the response that reached it
 * ("Budget headroom" in the Claude Code documentation). The gate therefore keeps a reserve above the cap, a fraction of it,
 * so that a run which overshoots still lands inside the budget.
 */

export const DEFAULT_RESERVE = '0.25'

/**
 * The lowest overshoot reserve the gate accepts, a fraction of a run's cap. `--reserve 0` would let the sum of the caps reach the ceiling to the cent,
 * and the host checks a run's spend against its cap only after a response arrives, so one response can carry a run past it. `--reserve` can raise the
 * reserve and never lower it below this floor.
 */
export const MINIMUM_RESERVE = '0.10'

/**
 * The most the bench may ever spend on this computer for this ticket, in USD. It is written here, in the code: `--budget` can
 * lower it and never raise it. Raising it is an edit of this line, reviewed like any other.
 */
export const HARD_CEILING_USD = '40'

export interface BudgetDecision {
  ok: boolean
  /** What the run needs free: its cap plus the reserve. */
  required: string
  remaining: string
  reason?: string
}

export class BudgetGate {
  private spentUsd: Usd
  private readonly ceiling: Usd
  private readonly before: Usd

  /**
   * `alreadySpent` is the lifetime total of the bench on this computer, pilots included: the budget is a ceiling on
   * everything ever spent, not on this run alone.
   */
  constructor(
    budget: string,
    private readonly reserve: string = DEFAULT_RESERVE,
    alreadySpent: string = '0'
  ) {
    this.ceiling = usd(budget)
    this.before = usd(alreadySpent)
    this.spentUsd = this.before
    if (compare(this.ceiling, zero()) <= 0) throw new Error('The budget must be above zero.')
    if (compare(usd(reserve), usd(MINIMUM_RESERVE)) < 0)
      throw new Error(
        `The overshoot reserve ${reserve} is below the floor of ${MINIMUM_RESERVE} written in tests/bench/budget.ts: --reserve can raise it, never lower it under that. A response can carry a run past its cap, and the budget is a hard ceiling.`
      )
    if (compare(this.ceiling, usd(HARD_CEILING_USD)) > 0)
      throw new Error(`The budget ${display(this.ceiling)} is above the hard ceiling of ${display(usd(HARD_CEILING_USD))} written in tests/bench/budget.ts: --budget can lower it, never raise it.`)
  }

  /** What the bench had spent on this computer before this gate: the lifetime total it started from. */
  get startedFrom(): string {
    return text(this.before)
  }

  /** What this gate has counted since it started, the lifetime total excluded. */
  get spentSinceStart(): string {
    return text(positiveDifference(this.spentUsd, this.before))
  }

  get budgetUsd(): string {
    return text(this.ceiling)
  }

  get spent(): string {
    return text(this.spentUsd)
  }

  get remaining(): string {
    return text(positiveDifference(this.ceiling, this.spentUsd))
  }

  /** Whether a run with this cap may start: the spend so far, the cap and the overshoot reserve must fit in the budget. */
  check(cap: string): BudgetDecision {
    const capUsd = usd(cap)
    const required = add(capUsd, scale(capUsd, this.reserve))
    const remaining = positiveDifference(this.ceiling, this.spentUsd)
    const ok = compare(add(this.spentUsd, required), this.ceiling) <= 0
    return {
      ok,
      required: text(required),
      remaining: text(remaining),
      reason: ok ? undefined : `its cap ${display(capUsd)} plus the ${this.reserve} overshoot reserve needs ${display(required)}, and ${display(remaining)} of ${display(this.ceiling)} is left`
    }
  }

  /** Counts what a run really cost. Returns how far it went past its own cap. */
  record(cost: string, cap: string): { overshoot: string } {
    const costUsd = usd(cost)
    this.spentUsd = add(this.spentUsd, costUsd)
    return { overshoot: text(positiveDifference(costUsd, usd(cap))) }
  }
}
