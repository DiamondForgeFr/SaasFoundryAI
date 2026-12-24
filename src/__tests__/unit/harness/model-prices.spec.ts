import {
  catalogueFamilies,
  costOfTokens,
  costOfUsage,
  getModelPriceCatalogue,
  modelPriceIssues,
  newerListedVersion,
  priceOverrideIssues,
  resolveModelPrice,
  successionIssues
} from '../../../harness/model-prices'
import { getRoutingGrid } from '../../../harness/routing-grid'

const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite })

describe('model prices (#1035)', () => {
  // #1516: the shipped grid names a family for Claude Code, and the catalogue prices versions: every family the grid names has versions listed,
  // each with a dated source. A run is priced once the host says which version answered (the version of a run no host named is not priced).
  it('lists a priced version, with a dated source, for every Claude Code family the shipped grid routes to', () => {
    const grid = getRoutingGrid()
    const claudeModels = new Set(Object.values(grid.tiers).map((tier) => tier['claude-code'].model))
    expect([...claudeModels].sort()).toEqual(['haiku', 'opus', 'sonnet'])
    for (const family of claudeModels) {
      expect(catalogueFamilies()).toContain(family)
      const versions = Object.entries(getModelPriceCatalogue().models).filter(([, price]) => price.family === family)
      expect(versions.length).toBeGreaterThan(0)
      for (const [, price] of versions) {
        expect(price.url).toMatch(/^https:\/\//)
        expect(price.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      }
    }
  })

  describe('which listed version follows another (#1516)', () => {
    it('names the newest listed version after an older one of its family, a dated snapshot read as the version it is of', () => {
      expect(newerListedVersion('claude-opus-5-5')).toBe('claude-opus-5-6')
      expect(newerListedVersion('claude-sonnet-5-5')).toBe('claude-sonnet-5-6')
      expect(newerListedVersion('claude-opus-5-5-20261001')).toBe('claude-opus-5-6')
    })

    it('names nothing for the newest version, for a family with one version, and for a model nobody lists', () => {
      for (const model of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-9-9', 'gpt-6.1-sol', 'opus', '', null, undefined]) {
        expect({ model, newer: newerListedVersion(model) }).toEqual({ model, newer: undefined })
      }
    })

    it('declares the order in the catalogue, never reads it from the numbers of an id', () => {
      const models = getModelPriceCatalogue().models
      expect(Object.entries(models).flatMap(([id, price]) => (price.succeeds ? [[id, price.succeeds]] : []))).toEqual([
        ['claude-sonnet-5-6', 'claude-sonnet-5-5'],
        ['claude-opus-5-6', 'claude-opus-5-5']
      ])
      for (const [id, price] of Object.entries(models)) if (price.succeeds) expect(models[price.succeeds].family).toBe(models[id].family)
    })

    it('refuses a succession that is no identifier, and the price of a project may not declare one', () => {
      const price = (extra: Record<string, unknown>) => ({ input: '1.00', output: '2.00', source: 's', url: 'https://example.com', date: '2026-12-24', note: 'n', ...extra })
      expect(modelPriceIssues(price({ family: 'opus', succeeds: 'claude-opus-5-5' }), 'm', true)).toEqual([])
      expect(modelPriceIssues(price({ family: 'opus', succeeds: 'not a model' }), 'm', true)).toEqual(['m.succeeds must be the identifier of the version it follows'])
      expect(modelPriceIssues({ input: '1.00', output: '2.00', succeeds: 'claude-opus-5-5' }, 'm')).toEqual(['m.succeeds is not a price field'])
    })

    it('refuses a succession that names no listed version, another family, a second successor or a loop', () => {
      const entry = (family: string, succeeds?: string) => ({ family, ...(succeeds ? { succeeds } : {}) })
      expect(successionIssues({ a: entry('opus'), b: entry('opus', 'a') })).toEqual([])
      expect(successionIssues({ b: entry('opus', 'a') })).toEqual(['models.b.succeeds must name another version the catalogue lists'])
      expect(successionIssues({ a: entry('opus', 'a') })).toEqual(['models.a.succeeds must name another version the catalogue lists'])
      expect(successionIssues({ a: entry('opus'), b: entry('sonnet', 'a') })).toEqual(['models.b.succeeds must name a version of its own family'])
      expect(successionIssues({ a: entry('opus'), b: entry('opus', 'a'), c: entry('opus', 'a') })).toEqual(['models.a is followed by both b and c'])
      expect(successionIssues({ a: entry('opus', 'b'), b: entry('opus', 'a') })).toEqual([
        'models.b is part of a loop of versions that follow one another',
        'models.a is part of a loop of versions that follow one another'
      ])
    })
  })

  it('does not price an alias: a family says no version, so a run that names no version has no cost until the host reports one', () => {
    for (const alias of ['opus', 'sonnet', 'haiku']) {
      expect(resolveModelPrice(alias)).toBeUndefined()
      expect(costOfTokens(alias, usage(1_000_000, 1_000_000))).toBeNull()
    }
  })

  describe('the Claude versions the table lists (#1519)', () => {
    const PRICING_PAGE = 'https://platform.claude.com/docs/en/about-claude/pricing'
    // What the pricing page lists, in USD per million tokens: base input, output, cache hit, 5-minute cache write.
    // A price read again on the page changes these values and the entry's date in the same commit.
    const listed = [
      ['claude-opus-5-6', '4.00', '20.00', '0.20', '5.00', '2026-12-23'],
      ['claude-opus-5-5', '4.00', '20.00', '0.20', '5.00', '2026-10-06'],
      ['claude-sonnet-5-6', '2.00', '10.00', '0.10', '2.50', '2026-12-23'],
      ['claude-sonnet-5-5', '2.00', '10.00', '0.10', '2.50', '2026-12-23']
    ] as const

    it.each(listed)('holds %s at the listed price, with the pricing page and the date it was read', (model, input, output, cacheRead, cacheWrite, date) => {
      const price = getModelPriceCatalogue().models[model]
      expect(price).toBeDefined()
      expect([price.input, price.output, price.cacheRead]).toEqual([input, output, cacheRead])
      expect(price.url).toBe(PRICING_PAGE)
      expect(price.date).toBe(date)
      const million = (call: ReturnType<typeof usage>) => costOfTokens(model, call)
      expect(million(usage(1_000_000, 0))).toEqual({ amount: `${input}000000`, currency: 'USD' })
      expect(million(usage(0, 1_000_000))).toEqual({ amount: `${output}000000`, currency: 'USD' })
      expect(million(usage(0, 0, 1_000_000, 0))).toEqual({ amount: `${cacheRead}000000`, currency: 'USD' })
      expect(million(usage(0, 0, 0, 1_000_000))).toEqual({ amount: `${cacheWrite}000000`, currency: 'USD' })
    })

    it('reads a cache hit of Sonnet 5.5 at 0.10, half of what the table held before, and leaves its input and output alone', () => {
      expect(costOfTokens('claude-sonnet-5-5', usage(0, 0, 2_000_000, 0))).toEqual({ amount: '0.20000000', currency: 'USD' })
      expect(costOfTokens('claude-sonnet-5-5', usage(1_000_000, 1_000_000))).toEqual({ amount: '12.00000000', currency: 'USD' })
    })

    it('prices a dated snapshot of a new version as that version', () => {
      expect(costOfTokens('claude-opus-5-6-20261201', usage(1_000_000, 0))).toEqual({ amount: '4.00000000', currency: 'USD' })
      expect(costOfTokens('claude-sonnet-5-6-20261201', usage(0, 1_000_000))).toEqual({ amount: '10.00000000', currency: 'USD' })
    })
  })

  it('does not invent a price for a model it has no public source for', () => {
    expect(resolveModelPrice('gpt-6.1-sol')).toBeUndefined()
    expect(costOfTokens('gpt-6.1-sol', usage(1, 1))).toBeNull()
    expect(costOfTokens(null, usage(1, 1))).toBeNull()
  })

  it('lets the project declare the price of a model, which wins over the catalogue', () => {
    expect(resolveModelPrice('claude-opus-5-5', { 'claude-opus-5-5': { input: '1', output: '2' } })).toEqual({ input: '1', output: '2' })
  })

  it('treats a dated snapshot of a priced model as that model', () => {
    expect(costOfTokens('claude-opus-5-5-20261001', usage(1_000_000, 0))).toEqual({ amount: '4.00000000', currency: 'USD' })
  })

  it('derives the cache rates from the input rate when the source does not give them', () => {
    // Sonnet 5.5 declares its cache-read rate ($0.10) and not a cache-write rate: 1.25 times its $2 input
    expect(costOfTokens('claude-sonnet-5-5', usage(0, 0, 0, 1_000_000))).toEqual({ amount: '2.50000000', currency: 'USD' })
    expect(costOfTokens('claude-opus-5-5', usage(0, 0, 1_000_000, 0))).toEqual({ amount: '0.20000000', currency: 'USD' })
    // Haiku 5.5 declares neither: a tenth of its $0.10 input rate to read, 1.25 times it to write
    expect(costOfUsage('claude-haiku-5-5', { tokens: usage(0, 0, 50_000, 50_000), calls: [usage(0, 0, 50_000, 50_000)] }).cost).toEqual({ amount: '0.00675000', currency: 'USD' })
  })

  it('rounds up once at 1e-8 and never goes through a float', () => {
    const one = (call: ReturnType<typeof usage>) => costOfUsage('claude-haiku-5-5', { tokens: call, calls: [call] }).cost
    expect(one(usage(1, 0))).toEqual({ amount: '0.00000010', currency: 'USD' })
    expect(one(usage(0, 3))).toEqual({ amount: '0.00000150', currency: 'USD' })
  })

  describe('a model that charges more for a long prompt', () => {
    it('prices each call by the size of its own prompt: input, cache read and cache write together, strictly over the threshold', () => {
      const atThreshold = usage(60_000, 1_000, 30_000, 10_000)
      const over = usage(60_000, 1_000, 30_000, 10_001)
      const rate = (call: ReturnType<typeof usage>) => costOfUsage('claude-haiku-5-5', { tokens: call, calls: [call] }).cost?.amount
      expect(rate(atThreshold)).toBe('0.00805000')
      // The same call one token longer is priced at the long-prompt rates: input 0.50, output 2.50, cache read 0.05, cache write 0.625
      expect(rate(over)).toBe('0.04025063')
    })

    it('cannot price a run it only has the totals of: partial, no cost, never a number that could be low', () => {
      expect(costOfUsage('claude-haiku-5-5', { tokens: usage(500_000, 1_000) })).toEqual({ cost: null, partial: true })
      expect(costOfTokens('claude-haiku-5-5', usage(500_000, 1_000))).toBeNull()
    })

    it('leaves a model with one rate priced from its totals', () => {
      expect(costOfUsage('claude-sonnet-5-5', { tokens: usage(1_000_000, 0) })).toEqual({ cost: { amount: '2.00000000', currency: 'USD' }, partial: false })
    })
  })

  it.each([
    ['a price as a number', { input: 0.3, output: '1' }, 'input must be a decimal string above zero'],
    ['a missing output rate', { input: '1' }, 'output must be a decimal string above zero'],
    ['a negative rate', { input: '-1', output: '1' }, 'input must be a decimal string above zero'],
    ['a rate of zero: a model that costs nothing is not a price', { input: '0', output: '1' }, 'input must be a decimal string above zero'],
    ['a rate of zero written as a decimal', { input: '1', output: '0.00' }, 'output must be a decimal string above zero'],
    ['a zero cache rate', { input: '1', output: '1', cacheRead: '0' }, 'cacheRead must be a decimal string above zero'],
    ['an unknown rate', { input: '1', output: '1', bonus: '1' }, 'bonus is not a price field'],
    ['a long-prompt block without its threshold', { input: '1', output: '1', longPrompt: { input: '2', output: '2' } }, 'longPrompt.abovePromptTokens must be a positive integer'],
    ['a long-prompt block with a zero rate', { input: '1', output: '1', longPrompt: { abovePromptTokens: 100, input: '0', output: '2' } }, 'longPrompt.input must be a decimal string above zero']
  ])('refuses %s', (_, price, message) => {
    expect(modelPriceIssues(price, 'price').join('\n')).toContain(message)
  })

  it('accepts a long-prompt block the project declares for its own model', () => {
    expect(modelPriceIssues({ input: '1', output: '2', longPrompt: { abovePromptTokens: 200_000, input: '2', output: '4' } }, 'price')).toEqual([])
  })

  it('refuses a price block that is not keyed by model identifier', () => {
    expect(priceOverrideIssues({ 'bad id': { input: '1', output: '1' } }).join('\n')).toContain('is not a model identifier')
    expect(priceOverrideIssues({ ['x'.repeat(200)]: { input: '1', output: '1' } }).join('\n')).toContain('is not a model identifier')
    expect(priceOverrideIssues([])).toEqual(['routing.adjust.prices must be an object keyed by model identifier'])
    expect(priceOverrideIssues(undefined)).toEqual([])
  })
})
