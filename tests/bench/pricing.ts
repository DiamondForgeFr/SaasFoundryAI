import { resolveModelPrice } from '../../src/harness/model-prices'
import type { ModelUsageRow } from './adapters/types'

/**
 * A reported cost is checked against the tokens that come with it (#934). The budget stands on `total_cost_usd`; a host
 * that reports 0 for a run that used tokens, or a figure no price table can produce from them, cannot enforce a ceiling. Such
 * a run is charged at its cap instead.
 *
 * The check is a band, not an equality: the cache-write price depends on the cache lifetime (1.25 times the input price for five
 * minutes, 2 times for an hour) and a long prompt may be charged at a higher rate. A figure inside the band is plausible; one outside it is not.
 */

export interface CostVerdict {
  ok: boolean
  /** Why the cost cannot be trusted, in one sentence each. Empty when it can. */
  problems: string[]
}

const PER_MILLION = 1_000_000

interface Rates {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

const rates = (input: string, output: string, cacheRead: string | undefined, cacheWrite: string | undefined, writeMultiplier: number): Rates => ({
  input: Number(input),
  output: Number(output),
  cacheRead: cacheRead !== undefined ? Number(cacheRead) : Number(input) * 0.1,
  cacheWrite: cacheWrite !== undefined ? Number(cacheWrite) : Number(input) * writeMultiplier
})

const cost = (row: ModelUsageRow, rate: Rates): number => (row.input * rate.input + row.output * rate.output + row.cacheRead * rate.cacheRead + row.cacheWrite * rate.cacheWrite) / PER_MILLION

/** The lowest and highest cost the catalogue allows for a model's tokens, or null when the model has no price. */
export function priceBand(model: string, row: ModelUsageRow): { low: number; high: number } | null {
  const price = resolveModelPrice(model.replace(/\[[^\]]*\]$/, ''))
  if (!price) return null
  const base = rates(price.input, price.output, price.cacheRead, price.cacheWrite, 1.25)
  const long = price.longPrompt ? rates(price.longPrompt.input, price.longPrompt.output, price.longPrompt.cacheRead, price.longPrompt.cacheWrite, 1.25) : base
  const hourWrite = rates(price.input, price.output, price.cacheRead, price.cacheWrite, 2)
  const highRates: Rates = {
    input: Math.max(base.input, long.input),
    output: Math.max(base.output, long.output),
    cacheRead: Math.max(base.cacheRead, long.cacheRead),
    cacheWrite: Math.max(base.cacheWrite, long.cacheWrite, hourWrite.cacheWrite)
  }
  return { low: cost(row, base), high: cost(row, highRates) }
}

const tokens = (row: ModelUsageRow): number => row.input + row.output + row.cacheRead + row.cacheWrite

/** Whether a run's reported cost can be believed. `isError` is the host's own flag on the result. */
export function checkReportedCost(totalCostUsd: number | null, usage: Record<string, ModelUsageRow>, isError: boolean): CostVerdict {
  const problems: string[] = []
  if (totalCostUsd === null) return { ok: false, problems: ['the host reported no cost'] }
  const rows = Object.entries(usage)
  const used = rows.reduce((sum, [, row]) => sum + tokens(row), 0)
  if (totalCostUsd <= 0 && (isError || used > 0 || rows.length === 0))
    problems.push(`the host reported a cost of 0 for a ${isError ? 'run that ended in error' : used > 0 ? 'run that used tokens' : 'run that reported no model usage'}`)
  if (rows.length === 0 && totalCostUsd > 0) problems.push(`the host reported a cost of ${totalCostUsd} and no token count to check it against`)

  let low = 0
  let high = 0
  for (const [model, row] of rows) {
    const band = priceBand(model, row)
    if (!band) {
      problems.push(`${model} is not in the price catalogue: its cost cannot be checked against its tokens`)
      continue
    }
    low += band.low
    high += band.high
  }
  const known = rows.every(([model, row]) => priceBand(model, row) !== null)
  if (known && rows.length > 0 && totalCostUsd > 0) {
    if (totalCostUsd < low * 0.85 - 0.005) problems.push(`the reported cost ${totalCostUsd} is below what the reported tokens cost at list price (at least ${low.toFixed(4)})`)
    if (totalCostUsd > high * 1.15 + 0.01) problems.push(`the reported cost ${totalCostUsd} is above what the reported tokens cost at list price (at most ${high.toFixed(4)})`)
  }
  const perModel = rows.reduce((sum, [, row]) => sum + row.costUsd, 0)
  if (rows.length > 0 && perModel > 0 && Math.abs(perModel - totalCostUsd) > Math.max(0.005, totalCostUsd * 0.02))
    problems.push(`the per-model costs add up to ${perModel.toFixed(4)}, not the reported ${totalCostUsd}`)
  return { ok: problems.length === 0, problems }
}

/** Models of a plan that the catalogue cannot price: a cost that cannot be checked is a cost that cannot enforce a budget. */
export function unpricedModels(models: readonly string[]): string[] {
  return models.filter((model) => resolveModelPrice(model.replace(/\[[^\]]*\]$/, '')) === undefined)
}
