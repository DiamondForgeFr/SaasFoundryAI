import { ExactRational, exactCostEvidence } from '../../src/execution/exact-cost'

/**
 * Money of the bench. Every amount is a decimal string in USD and every sum goes through `ExactRational`, so a float never
 * accumulates: `total_cost_usd` is read once, rounded up at 1e-8, and exact from there on.
 */

export type Usd = ExactRational

const SCALE = 8

export const zero = (): Usd => new ExactRational(0n)

/** An amount from the host (a JSON number) or from the command line (a decimal string); rounded up at 1e-8. */
export function usd(value: string | number): Usd {
  const text = typeof value === 'number' ? value.toFixed(12) : value.trim()
  if (typeof value === 'number' && (!Number.isFinite(value) || value < 0)) throw new Error(`Not an amount of money: ${String(value)}`)
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) throw new Error(`Not an amount of money: ${JSON.stringify(value)}`)
  return ExactRational.decimal(exactCostEvidence(ExactRational.decimal(text), 'USD', SCALE).amount)
}

/** The decimal string of an amount, rounded up at 1e-8, without trailing zeros (`0.35`, `40`). */
export const text = (value: Usd): string =>
  exactCostEvidence(value, 'USD', SCALE)
    .amount.replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '')

export const add = (left: Usd, right: Usd): Usd => left.add(right)

export const compare = (left: Usd, right: Usd): number => left.compare(right)

/** `value` times a decimal factor such as `1.25`. */
export const scale = (value: Usd, factor: string): Usd => value.multiply(ExactRational.decimal(factor))

export const positiveDifference = (left: Usd, right: Usd): Usd => (left.compare(right) > 0 ? left.subtract(right) : zero())

/** A display value for the report: dollars, two decimals when above a cent, else four. Never used for a comparison. */
export function display(value: Usd): string {
  const number = Number(text(value))
  return `$${number >= 0.01 ? number.toFixed(2) : number.toFixed(4)}`
}

/** A float for ratios in the report only (pass rates, per-pass cost): never used to decide a budget. */
export const approximate = (value: Usd): number => Number(text(value))
