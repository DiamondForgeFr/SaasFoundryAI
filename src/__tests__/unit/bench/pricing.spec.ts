import type { ModelUsageRow } from '../../../../tests/bench/adapters/types'
import { checkReportedCost, priceBand, unpricedModels } from '../../../../tests/bench/pricing'
import { chargeFor } from '../../../../tests/bench/runner'
import type { ProviderRunOutcome } from '../../../../tests/bench/adapters/types'

// #934 — the budget stands on the cost the host reports, so a figure the tokens cannot explain is never taken at its word.

const SONNET = 'claude-sonnet-5-6'
const row = (overrides: Partial<ModelUsageRow> = {}): ModelUsageRow => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, priceBasis: 'list', ...overrides })

describe('the cost a model can have for its tokens', () => {
  it('is a band from the base rates to the dearest rates the catalogue allows (long prompt, one-hour cache write)', () => {
    // 1M output tokens of Sonnet 5.6 at 10 USD per million.
    expect(priceBand(SONNET, row({ output: 1_000_000 }))).toEqual({ low: 10, high: 10 })
    // A cache write is 1.25 times the input price for five minutes and 2 times for an hour: 2.00 per million.
    const band = priceBand(SONNET, row({ cacheWrite: 1_000_000 }))
    expect(band?.low).toBeCloseTo(2.5, 6)
    expect(band?.high).toBeCloseTo(4, 6)
  })

  it('has no band for a model the catalogue does not price', () => {
    expect(priceBand('claude-imaginary-9', row({ output: 1 }))).toBeNull()
    expect(unpricedModels([SONNET, 'claude-imaginary-9'])).toEqual(['claude-imaginary-9'])
  })

  it('prices a dated snapshot and a context suffix like the model they name', () => {
    expect(priceBand('claude-sonnet-5-6-20261201', row({ output: 1_000_000 }))?.low).toBe(10)
    expect(priceBand('claude-sonnet-5-6[1m]', row({ output: 1_000_000 }))?.low).toBe(10)
  })
})

describe('whether a reported cost can be believed', () => {
  const believable = { [SONNET]: row({ output: 40_000, costUsd: 0.4 }) }

  it('accepts a cost that the tokens explain', () => {
    expect(checkReportedCost(0.4, believable, false)).toEqual({ ok: true, problems: [] })
  })

  it('refuses a cost of 0 for a run that ended in error', () => {
    const verdict = checkReportedCost(0, { [SONNET]: row() }, true)
    expect(verdict.ok).toBe(false)
    expect(verdict.problems.join('\n')).toContain('a cost of 0 for a run that ended in error')
  })

  it('refuses a cost of 0 for a run that used tokens', () => {
    const verdict = checkReportedCost(0, { [SONNET]: row({ output: 5000 }) }, false)
    expect(verdict.problems.join('\n')).toContain('a cost of 0 for a run that used tokens')
  })

  it('refuses a cost far below, or far above, what the reported tokens cost at list price', () => {
    expect(checkReportedCost(0.01, believable, false).problems.join('\n')).toContain('below what the reported tokens cost')
    expect(checkReportedCost(9, { [SONNET]: row({ output: 40_000, costUsd: 9 }) }, false).problems.join('\n')).toContain('above what the reported tokens cost')
  })

  it('refuses a cost that is not the sum of the costs per model', () => {
    const verdict = checkReportedCost(0.4, { [SONNET]: row({ output: 40_000, costUsd: 0.1 }) }, false)
    expect(verdict.problems.join('\n')).toContain('add up to 0.1000, not the reported 0.4')
  })

  it('refuses a cost for a model it cannot price, and a cost with no token count at all', () => {
    expect(checkReportedCost(0.4, { 'claude-imaginary-9': row({ output: 40_000, costUsd: 0.4 }) }, false).problems.join('\n')).toContain('not in the price catalogue')
    expect(checkReportedCost(0.4, {}, false).problems.join('\n')).toContain('no token count')
    expect(checkReportedCost(null, believable, false).problems).toEqual(['the host reported no cost'])
  })
})

describe('what a run is charged', () => {
  const outcome = (overrides: Partial<ProviderRunOutcome>): ProviderRunOutcome => ({
    status: 'completed',
    totalCostUsd: 0.4,
    answeredModels: [SONNET],
    helperModels: [],
    usage: { [SONNET]: row({ output: 40_000, costUsd: 0.4 }) },
    wallClockMs: 1,
    apiDurationMs: null,
    numTurns: 1,
    subtype: 'success',
    isError: false,
    cliVersion: null,
    apiKeySource: null,
    transcript: '',
    notes: [],
    ...overrides
  })

  it('charges what the host reported when the tokens explain it', () => {
    expect(chargeFor(outcome({}), '2.00')).toMatchObject({ usd: '0.4', basis: 'reported', implausible: false })
  })

  it('charges the cap for an error result that reports a cost of 0', () => {
    const charge = chargeFor(outcome({ status: 'error', isError: true, totalCostUsd: 0, usage: { [SONNET]: row() } }), '2.00')
    expect(charge).toMatchObject({ usd: '2', basis: 'assumed-at-cap', implausible: true })
    expect(charge.notes.join('\n')).toContain('cannot be believed')
  })

  it('charges the cap for a cost the tokens do not match, and keeps a credible figure above the cap', () => {
    expect(chargeFor(outcome({ totalCostUsd: 0.01 }), '2.00')).toMatchObject({ usd: '2', basis: 'assumed-at-cap' })
    // Implausible and above the cap: the higher figure is what the host says was spent.
    expect(chargeFor(outcome({ totalCostUsd: 9, usage: { [SONNET]: row({ output: 40_000, costUsd: 9 }) } }), '2.00')).toMatchObject({ usd: '9', basis: 'assumed-at-cap' })
  })

  it('charges the cap when the host reports no cost, and nothing for an isolation failure found before any request', () => {
    expect(chargeFor(outcome({ status: 'error', totalCostUsd: null, usage: {} }), '2.00')).toMatchObject({ usd: '2', basis: 'assumed-at-cap' })
    expect(chargeFor(outcome({ status: 'isolation-failed', totalCostUsd: null, usage: {} }), '2.00')).toMatchObject({ usd: '0', basis: 'none' })
    expect(chargeFor(outcome({ status: 'isolation-failed', totalCostUsd: null, usage: {}, chargeAtCap: true }), '2.00')).toMatchObject({ usd: '2', basis: 'assumed-at-cap' })
  })

  it('charges the cap of a run the bench interrupted', () => {
    expect(chargeFor(outcome({ status: 'error', aborted: true, totalCostUsd: null, usage: {} }), '1.50')).toMatchObject({ usd: '1.5', basis: 'assumed-at-cap' })
  })
})
