import { CiPlacementError } from './placement-record'

/**
 * What the modules of `sf ci report` (#1424, FR-CIP-009) share: the month they read, and the words about what other people wrote.
 *
 * ## The month
 *
 * A month is a calendar month in **UTC**: the forge stamps its jobs in UTC, and a report that moved with the time zone of the computer that asked
 * would give two answers for the same month. The machines' own windows are in their local time (`ci.resources.machines[].commitment.windows`),
 * which this report does not read: it counts hours, it does not check them.
 *
 * ## The words
 *
 * A job name comes from a workflow file that anyone who can open a pull request can edit, a site label and a commitment from a journal a program
 * wrote. None of them reaches a terminal as it came (the same rule as `plainText` of `src/lines/render.ts`, with the characters that rule leaves in).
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

/**
 * A character that a terminal acts on, or that changes what a reader sees, rather than shows: the C0 and C1 controls and DEL, the soft hyphen, the
 * Arabic letter mark, the zero-width and directional marks (U+200B to U+200F), the line and paragraph separators and the embeddings and overrides
 * (U+2028 to U+202E), the word joiner and the isolates (U+2060 to U+2069), the byte order mark, the tag characters, and a lone surrogate. Written as
 * code points, so that this file holds none of them.
 */
export const isUnsafe = (code: number): boolean =>
  code <= 0x1f ||
  (code >= 0x7f && code <= 0x9f) ||
  code === 0xad ||
  code === 0x61c ||
  (code >= 0x200b && code <= 0x200f) ||
  (code >= 0x2028 && code <= 0x202e) ||
  (code >= 0x2060 && code <= 0x2069) ||
  code === 0xfeff ||
  (code >= 0xd800 && code <= 0xdfff) ||
  (code >= 0xe0000 && code <= 0xe007f)

/**
 * A name as it is printed: every character a terminal would act on, rather than show, replaced by `?` (so that it is plain that something was
 * there), and cut to `max` characters with `...` so that a pasted blob does not flood the output.
 */
export function printable(text: string, max = 80): string {
  const chars = Array.from(text, (char) => (isUnsafe(char.codePointAt(0) ?? 0) ? '?' : char))
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 3)).join('')}...` : chars.join('')
}

/** `1 job`, `2 jobs`; `many` is the plural of a noun that does not take an `s` (`1 breach`, `2 breaches`). */
export const plural = (n: number, noun: string, many = `${noun}s`): string => `${n} ${n === 1 ? noun : many}`

/** Seconds as a person reads them: `45 s`, `12 min`, `14 h`, `14 h 12 min`. A job is timed to the second, a month of them to the minute. */
export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}
