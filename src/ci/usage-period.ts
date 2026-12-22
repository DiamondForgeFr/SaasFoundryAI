import { CiPlacementError } from './placement-record'
import { printable } from './usage-text'

/**
 * The month `sf ci report` reads (#1424, FR-CIP-009). A month is a calendar month in **UTC**: the forge stamps its jobs in UTC, and a report
 * that moved with the time zone of the computer that asked would give two answers for the same month. The machines' own windows are in their
 * local time (`ci.resources.machines[].commitment.windows`), which this report does not read: it counts hours, it does not check them.
 */

export interface UsagePeriod {
  /** `YYYY-MM`. */
  month: string
  /** The first instant of the month. */
  from: Date
  /** The first instant of the next month: the month ends before it. */
  to: Date
  /** `in-progress` when the month has not ended yet: the report is a month to date, and a later run gives more. */
  state: 'complete' | 'in-progress'
}

const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/

/** GitHub Actions did not exist before it: an older month is a typo, not a question. */
const FIRST_YEAR = 2008

/**
 * The period of `--month [YYYY-MM]`: the month given, or the current one when the flag has no value or is absent. A month that has not started has
 * nothing to read, and a value that is not `YYYY-MM` is a bad argument: both are refused (exit 1) and never read as another month.
 */
export function usagePeriod(value: string | boolean | undefined, now: Date): UsagePeriod {
  let year = now.getUTCFullYear()
  let monthIndex = now.getUTCMonth()
  if (typeof value === 'string') {
    const match = MONTH_PATTERN.exec(value)
    if (match === null || Number(match[1]) < FIRST_YEAR) {
      throw new CiPlacementError(
        `--month takes a month as YYYY-MM (2008-01 or later), not ${JSON.stringify(printable(value, 40))}.`,
        1,
        'Give the month as in --month 2026-12, or leave the value out for the current month.'
      )
    }
    year = Number(match[1])
    monthIndex = Number(match[2]) - 1
  }
  const from = new Date(Date.UTC(year, monthIndex, 1))
  const to = new Date(Date.UTC(year, monthIndex + 1, 1))
  if (from.getTime() > now.getTime()) {
    throw new CiPlacementError(`${from.toISOString().slice(0, 7)} has not started: there is nothing to read.`, 1, 'Give a month that has started, or leave the value out for the current month.')
  }
  return { month: from.toISOString().slice(0, 7), from, to, state: now.getTime() < to.getTime() ? 'in-progress' : 'complete' }
}

/**
 * The seconds of `[startMs, endMs]` that fall inside the month. A job that runs across midnight of the last day counts for what ran before it in
 * that month and for what ran after it in the next: two reports never add up to more than the job ran.
 */
export function overlapSeconds(startMs: number, endMs: number, period: Pick<UsagePeriod, 'from' | 'to'>): number {
  const start = Math.max(startMs, period.from.getTime())
  const end = Math.min(endMs, period.to.getTime())
  return end > start ? Math.round((end - start) / 1000) : 0
}

/** Whether an instant falls in the month. */
export function inPeriod(ms: number, period: Pick<UsagePeriod, 'from' | 'to'>): boolean {
  return ms >= period.from.getTime() && ms < period.to.getTime()
}
