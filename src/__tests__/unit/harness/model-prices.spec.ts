import {
  catalogueFamilies,
  costAtRead,
  costOfTokens,
  costOfUsage,
  describeEstimate,
  familyInTable,
  getModelPriceCatalogue,
  modelPriceIssues,
  newerListedVersion,
  newestListedOf,
  priceOverrideIssues,
  readPrice,
  resolveModelPrice,
  successionIssues,
  type CataloguedModelPrice,
  type PriceTable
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

  // FR-AEX-018 (AC-1, AC-2, AC-3): a version the table does not list is priced as the newest listed version of its family, and says so
  describe('the price of a version the table does not list (#1518)', () => {
    const entry = (extra: Partial<CataloguedModelPrice> = {}): CataloguedModelPrice => ({
      input: '2.00',
      output: '10.00',
      source: 'a spec',
      url: 'https://example.com/prices',
      date: '2026-12-24',
      note: 'a spec',
      ...extra
    })
    // Two families: sonnet lists 5-5 then 5-6 (the order is declared), and the gpt family lists two versions that nothing orders
    const TABLE: PriceTable = {
      'claude-sonnet-5-5': entry({ family: 'sonnet', cacheRead: '0.10' }),
      'claude-sonnet-5-6': entry({ family: 'sonnet', succeeds: 'claude-sonnet-5-5', input: '3.00', output: '15.00', cacheRead: '0.30', cacheWrite: '3.75' }),
      'gpt-6.1-sol': entry({ family: 'gpt', input: '1.00', output: '4.00' }),
      'gpt-6-luna': entry({ family: 'gpt', input: '0.50', output: '2.00' }),
      'claude-haiku-5-5': entry({ family: 'haiku', input: '0.10', output: '0.50', longPrompt: { abovePromptTokens: 100_000, input: '0.50', output: '2.50' } })
    }
    const tokens = usage(1_000_000, 100_000, 2_000_000, 500_000)

    describe('the family and the newest listed version', () => {
      it('names the family of an alias as itself, of a listed version as the table says it, and of a version nobody lists as nothing', () => {
        expect(familyInTable(TABLE, 'sonnet')).toBe('sonnet')
        expect(familyInTable(TABLE, 'claude-sonnet-5-6')).toBe('sonnet')
        expect(familyInTable(TABLE, 'claude-sonnet-5-6-20261224')).toBe('sonnet')
        expect(familyInTable(TABLE, 'claude-sonnet-5-7')).toBeUndefined()
        expect(familyInTable(TABLE, null)).toBeUndefined()
      })

      it('takes the version no other one follows, never the one with the biggest numbers', () => {
        expect(newestListedOf('sonnet', TABLE)).toBe('claude-sonnet-5-6')
        // The order is the declared one: reversing the declaration reverses the answer, the ids are not looked at
        const reversed: PriceTable = { ...TABLE, 'claude-sonnet-5-5': entry({ family: 'sonnet', succeeds: 'claude-sonnet-5-6' }), 'claude-sonnet-5-6': entry({ family: 'sonnet' }) }
        expect(newestListedOf('sonnet', reversed)).toBe('claude-sonnet-5-5')
        expect(newestListedOf('haiku', TABLE)).toBe('claude-haiku-5-5')
        expect(newestListedOf('opus', getModelPriceCatalogue().models)).toBe('claude-opus-5-6')
        expect(newestListedOf('sonnet')).toBe('claude-sonnet-5-6')
      })

      it('names none when the table lists no version of the family, or several that nothing orders: it does not choose between them', () => {
        expect(newestListedOf('kimi', TABLE)).toBeUndefined()
        expect(newestListedOf('gpt', TABLE)).toBeUndefined()
      })
    })

    describe('readPrice', () => {
      it('reads the exact version first: the project price, then the table, a dated snapshot being the version it is of, and none of them is an estimate', () => {
        const own = { input: '9.00', output: '9.00' }
        expect(readPrice('claude-sonnet-5-5', { table: TABLE, family: 'sonnet' })).toEqual({ price: TABLE['claude-sonnet-5-5'] })
        expect(readPrice('claude-sonnet-5-5-20261224', { table: TABLE })).toEqual({ price: TABLE['claude-sonnet-5-5'] })
        expect(readPrice('claude-sonnet-5-5', { table: TABLE, overrides: { 'claude-sonnet-5-5': own } })).toEqual({ price: own })
        // A project price for a version the table does not list is the price of that version, not an estimate
        expect(readPrice('claude-sonnet-5-7', { table: TABLE, family: 'sonnet', overrides: { 'claude-sonnet-5-7': own } })).toEqual({ price: own })
      })

      it('prices a version nobody lists as the newest listed one of its family, and names both', () => {
        const read = readPrice('claude-sonnet-5-7', { table: TABLE, family: 'sonnet' })
        expect(read?.price).toBe(TABLE['claude-sonnet-5-6'])
        expect(read?.estimate).toEqual({ model: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet' })
        expect(describeEstimate(read!.estimate!)).toBe('claude-sonnet-5-7 priced as claude-sonnet-5-6 (sonnet)')
      })

      it('uses the price the project declared for the version it estimates from, as it would for that version itself', () => {
        const own = { input: '7.00', output: '7.00' }
        expect(readPrice('claude-sonnet-5-7', { table: TABLE, family: 'sonnet', overrides: { 'claude-sonnet-5-6': own } })?.price).toBe(own)
      })

      it('leaves a version unpriced when nothing gives its family: no family, a family the table does not list, a family it cannot order', () => {
        expect(readPrice('claude-sonnet-5-7', { table: TABLE })).toBeUndefined()
        expect(readPrice('claude-sonnet-5-7', { table: TABLE, family: 'kimi' })).toBeUndefined()
        expect(readPrice('gpt-6.2', { table: TABLE, family: 'gpt' })).toBeUndefined()
        expect(readPrice(null, { table: TABLE, family: 'sonnet' })).toBeUndefined()
        expect(readPrice('', { table: TABLE, family: 'sonnet' })).toBeUndefined()
      })

      it('never reads the family from the id: a version that looks like a listed family is unpriced without the family its tier names', () => {
        expect(readPrice('claude-sonnet-9-9', { table: TABLE })).toBeUndefined()
        expect(readPrice('sonnet-next', { table: TABLE })).toBeUndefined()
      })

      it('reads the shipped catalogue unless a table is given', () => {
        expect(readPrice('claude-opus-5-7', { family: 'opus' })?.estimate).toEqual({ model: 'claude-opus-5-7', pricedAs: 'claude-opus-5-6', family: 'opus' })
        expect(readPrice('claude-opus-5-6')?.estimate).toBeUndefined()
      })

      // The Agent tool's `model` parameter, or a forced variable, can run another family than the one the tier names: an Opus a `sonnet` tier ran is no Sonnet
      describe('a version plainly of another family than its tier names (the Agent tool model parameter, a forced variable)', () => {
        it('stays unpriced: an Opus on a Sonnet tier is not given the price of the newest Sonnet, whatever the case or the snapshot date of its id', () => {
          for (const model of ['claude-opus-5-7', 'claude-opus-5-7-20261224', 'CLAUDE-OPUS-5-7']) expect(readPrice(model, { family: 'sonnet' })).toBeUndefined()
          // The other way, and the older names: the family is the one the id plainly says
          expect(readPrice('claude-sonnet-5-7', { family: 'opus' })).toBeUndefined()
          expect(readPrice('claude-3-5-haiku-20241022', { family: 'sonnet' })).toBeUndefined()
          expect(readPrice('claude-haiku-5-6', { family: 'opus' })).toBeUndefined()
        })

        it('still prices the version of the tier family, and a version whose name says nothing, from the alias of its tier', () => {
          expect(readPrice('claude-sonnet-5-7', { family: 'sonnet' })?.estimate).toEqual({ model: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet' })
          expect(readPrice('claude-sonnet-5-7-20261224', { family: 'sonnet' })?.estimate?.model).toBe('claude-sonnet-5-7')
          expect(readPrice('claude-nova-1', { family: 'sonnet' })?.estimate).toEqual({ model: 'claude-nova-1', pricedAs: 'claude-sonnet-5-6', family: 'sonnet' })
        })

        it('is a guard of the price itself, so no caller prices an ARN, an alias or a cloud id: they are no version the table could be asked about', () => {
          for (const model of ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/abc', 'sonnet', 'us.anthropic.claude-sonnet-5-7-v1:0', 'claude-sonnet-5-7@20261201', '<synthetic>'])
            expect(readPrice(model, { table: TABLE, family: 'sonnet' })).toBeUndefined()
          // Without the guard the same ids would have been priced as the newest listed Sonnet: the decoration is all that differs
          expect(readPrice('claude-sonnet-5-7-20261201', { table: TABLE, family: 'sonnet' })?.estimate?.pricedAs).toBe('claude-sonnet-5-6')
        })

        it('is said by costAtRead, with the family of the tier and the family the name is of, and never when a price exists or an id is no version', () => {
          expect(costAtRead('claude-opus-5-7-20261224', tokens, { family: 'sonnet' })).toEqual({
            found: false,
            cost: null,
            partial: false,
            refusal: { model: 'claude-opus-5-7', family: 'sonnet', ofFamily: 'opus' }
          })
          // A price the project declares for the exact version is a price: the family of the id is no concern of it
          expect(costAtRead('claude-opus-5-7', tokens, { family: 'sonnet', overrides: { 'claude-opus-5-7': { input: '5.00', output: '25.00' } } })).toMatchObject({ found: true, partial: false })
          expect(costAtRead('us.anthropic.claude-opus-5-7-v1:0', tokens, { family: 'sonnet' })).toEqual({ found: false, cost: null, partial: false })
          expect(costAtRead('claude-opus-5-7', tokens, {})).toEqual({ found: false, cost: null, partial: false })
        })
      })
    })

    describe('costAtRead', () => {
      it('prices every rate of a run, the cache reads and the cache writes included, from the one version the estimate stands on', () => {
        const read = costAtRead('claude-sonnet-5-7', tokens, { table: TABLE, family: 'sonnet' })
        // 5-6: 1M x 3.00 + 100K x 15.00 + 2M x 0.30 + 500K x 3.75
        expect(read).toEqual({
          found: true,
          partial: false,
          cost: { amount: '6.97500000', currency: 'USD' },
          estimate: { model: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet' }
        })
        // The same tokens at the exact price of 5-6 are the same amount, and no estimate: the real price of a later CLI is this one
        expect(costAtRead('claude-sonnet-5-6', tokens, { table: TABLE })).toEqual({ found: true, partial: false, cost: { amount: '6.97500000', currency: 'USD' } })
        // 5-5 has its own cache rates: they are never mixed with the ones of 5-6 (1M x 2.00 + 100K x 10.00 + 2M x 0.10 + 500K x 2.50)
        expect(costAtRead('claude-sonnet-5-5', tokens, { table: TABLE })).toMatchObject({ cost: { amount: '4.45000000', currency: 'USD' } })
      })

      it('finds no price for a version nothing prices', () => {
        expect(costAtRead('claude-sonnet-5-7', tokens, { table: TABLE })).toEqual({ found: false, cost: null, partial: false })
      })

      it('cannot price from the totals a version whose price has a long-prompt rate, an estimate included, and says so', () => {
        expect(costAtRead('claude-haiku-5-5', tokens, { table: TABLE })).toEqual({ found: true, cost: null, partial: true })
        expect(costAtRead('claude-haiku-5-6', tokens, { table: TABLE, family: 'haiku' })).toMatchObject({
          found: true,
          cost: null,
          partial: true,
          estimate: { model: 'claude-haiku-5-6', pricedAs: 'claude-haiku-5-5' }
        })
      })

      it('reads the cost of a Codex or a Kimi version by the same rule, where a family is listed, and leaves it unpriced where there is none', () => {
        const table: PriceTable = { 'k3.1-pro': entry({ family: 'k3', input: '1.20', output: '4.80' }) }
        expect(costAtRead('k3.2-pro', usage(1_000_000, 1_000_000), { table, family: 'k3' })).toMatchObject({
          cost: { amount: '6.00000000', currency: 'USD' },
          estimate: { model: 'k3.2-pro', pricedAs: 'k3.1-pro', family: 'k3' }
        })
        expect(costAtRead('gpt-6.2-sol', usage(1_000_000, 1_000_000), { table, family: 'gpt' })).toEqual({ found: false, cost: null, partial: false })
        expect(costAtRead('gpt-6.2-sol', usage(1_000_000, 1_000_000), { table })).toEqual({ found: false, cost: null, partial: false })
      })
    })
  })
})
