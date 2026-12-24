import priceData from './model-prices.json'
import { ExactRational, exactCostEvidence } from '../execution/exact-cost'
import { mapReportedModel, plainlyOfFamily } from './model-ids'

/**
 * What a delegated run cost (#1035). The routing grid carries a cost per task from public benchmarks;
 * the ledger needs a cost per run, which is tokens times a price. The shipped catalogue lists the
 * models whose price is public and dated; any other model is **unpriced** (its cost is `null`, never
 * a guess) until the project declares a price in `modules.harness.routing.adjust.prices`.
 *
 * One exception, deliberate and always visible (#1518, FR-AEX-018): a version the catalogue does not list, of a family it does, is priced
 * **when the ledger is read** as the newest listed version of its family, and that cost is an **estimate**: it says so, and names the version
 * whose price stood in. The estimate is never stored (a line keeps the cost it had, `null` for such a version), so a CLI that lists the version
 * gives the real price to the same line, and a price the project declares for the exact version always wins and is no estimate.
 *
 * Money is exact: prices are decimal strings and the amount goes through `ExactRational`, so a float
 * never touches a cost. A price is always above zero: a model that costs nothing is not a price.
 */
export interface PriceRates {
  /** USD per million tokens, decimal strings above zero. */
  input: string
  output: string
  /** Defaults to a tenth of the input price (the documented read multiplier of the prompt cache). */
  cacheRead?: string
  /** Defaults to 1.25 times the input price (the documented 5-minute write multiplier). */
  cacheWrite?: string
}

export interface ModelPrice extends PriceRates {
  /**
   * A model that charges more for a long prompt (Haiku 5.5 above 100K tokens). It is applied per API call,
   * by the size of that call's own prompt (input, cache read and cache write tokens): a run's tokens summed
   * together would hide which calls were long, so a run without its calls cannot be priced and is partial.
   */
  longPrompt?: PriceRates & { abovePromptTokens: number }
}

export interface CataloguedModelPrice extends ModelPrice {
  /**
   * The family the version belongs to (`opus`, `sonnet`, `haiku`), which is also the alias a tier can name instead of a version (#1517).
   * It is declared here, never read from the shape of the id: a vendor can rename its models, and an entry without it simply has no family.
   */
  family?: string
  /**
   * The listed version of the same family that this one follows: `claude-opus-5-6` succeeds `claude-opus-5-5` (#1516). It is how the CLI knows a version
   * is older than another one the catalogue lists (`sf status` says so for a pinned tier). It is declared here, never worked out from the numbers of an id.
   */
  succeeds?: string
  source: string
  url: string
  date: string
  note: string
}

export interface ModelPriceCatalogue {
  catalogueVersion: 1
  updated: string
  currency: string
  per: number
  models: Record<string, CataloguedModelPrice>
}

export interface TokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface PricedCost {
  /** Decimal USD amount, rounded up once at 1e-8. */
  amount: string
  currency: string
}

export interface CostResult {
  cost: PricedCost | null
  /** The model is priced but this run cannot be (its long-prompt rate needs the usage of each call). */
  partial: boolean
}

/** The versions a price table lists, by identifier: the shipped catalogue, or the one a spec stands in for another CLI release with. */
export type PriceTable = Record<string, CataloguedModelPrice>

/**
 * A cost priced as another version (#1518): `model` is the version nobody listed, `pricedAs` the listed version of the same `family` whose price
 * stood in for it. The version is named in the output so that nobody reads the figure as a real price.
 */
export interface PriceEstimate {
  model: string
  pricedAs: string
  family: string
}

/**
 * A version left unpriced on purpose (#1518): the table does not list it and its tier names `family`, but **its name is plainly of another family the
 * table lists**, `ofFamily` (`claude-opus-5-7` run on a `sonnet` tier, through the Agent tool's `model` parameter or a forced variable). Pricing it as the
 * newest Sonnet would put a Sonnet's price on an Opus: it stays unpriced, and the output says so.
 */
export interface PriceRefusal {
  model: string
  family: string
  ofFamily: string
}

const POSITIVE_DECIMAL = /^(?:[1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*)$/
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const FAMILY = /^[a-z][a-z0-9-]{0,31}$/
const READ_MULTIPLIER = new ExactRational(1n, 10n)
const WRITE_MULTIPLIER = new ExactRational(5n, 4n)
const COST_SCALE = 8
const RATE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite']

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function rateIssues(value: Record<string, unknown>, label: string, extra: string[] = []): string[] {
  const issues: string[] = []
  for (const key of Object.keys(value)) if (![...RATE_KEYS, ...extra].includes(key)) issues.push(`${label}.${key} is not a price field`)
  for (const key of ['input', 'output'] as const) {
    if (typeof value[key] !== 'string' || !POSITIVE_DECIMAL.test(value[key])) issues.push(`${label}.${key} must be a decimal string above zero (USD per million tokens)`)
  }
  for (const key of ['cacheRead', 'cacheWrite'] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || !POSITIVE_DECIMAL.test(value[key]))) issues.push(`${label}.${key} must be a decimal string above zero when present`)
  }
  return issues
}

/** Issues of a price block, whether shipped or declared by the project; empty when valid. */
export function modelPriceIssues(value: unknown, label: string, catalogued = false): string[] {
  if (!isObject(value)) return [`${label} must be an object`]
  const { longPrompt, ...rates } = value
  const issues = rateIssues(rates, label, ['longPrompt', ...(catalogued ? ['family', 'succeeds', 'source', 'url', 'date', 'note'] : [])])
  if (longPrompt !== undefined) {
    if (!isObject(longPrompt)) issues.push(`${label}.longPrompt must be an object`)
    else {
      issues.push(...rateIssues(longPrompt, `${label}.longPrompt`, ['abovePromptTokens']))
      if (typeof longPrompt.abovePromptTokens !== 'number' || !Number.isSafeInteger(longPrompt.abovePromptTokens) || longPrompt.abovePromptTokens < 1)
        issues.push(`${label}.longPrompt.abovePromptTokens must be a positive integer`)
    }
  }
  if (catalogued) {
    if (value.family !== undefined && (typeof value.family !== 'string' || !FAMILY.test(value.family))) issues.push(`${label}.family must be a lowercase family name (opus, sonnet, haiku)`)
    if (value.succeeds !== undefined && (typeof value.succeeds !== 'string' || !MODEL_ID.test(value.succeeds))) issues.push(`${label}.succeeds must be the identifier of the version it follows`)
    for (const key of ['source', 'note'] as const) if (typeof value[key] !== 'string' || !value[key].trim()) issues.push(`${label}.${key} must say where the price comes from`)
    if (typeof value.url !== 'string' || !value.url.startsWith('https://')) issues.push(`${label}.url must be an https URL`)
    if (typeof value.date !== 'string' || !DATE.test(value.date)) issues.push(`${label}.date must be YYYY-MM-DD`)
  }
  return issues
}

/** Issues of the project's `adjust.prices` block. */
export function priceOverrideIssues(value: unknown, label = 'routing.adjust.prices'): string[] {
  if (value === undefined) return []
  if (!isObject(value)) return [`${label} must be an object keyed by model identifier`]
  const issues: string[] = []
  for (const [model, price] of Object.entries(value)) {
    if (!MODEL_ID.test(model)) issues.push(`${label}.${model} is not a model identifier`)
    issues.push(...modelPriceIssues(price, `${label}.${model}`))
  }
  return issues
}

function validateCatalogue(value: unknown): asserts value is ModelPriceCatalogue {
  const issues: string[] = []
  if (
    !isObject(value) ||
    value.catalogueVersion !== 1 ||
    value.currency !== 'USD' ||
    value.per !== 1_000_000 ||
    typeof value.updated !== 'string' ||
    !DATE.test(value.updated) ||
    !isObject(value.models)
  ) {
    throw new Error('Invalid model price catalogue: expected catalogueVersion 1, USD per million tokens, an updated date and models.')
  }
  for (const [model, price] of Object.entries(value.models)) {
    if (!MODEL_ID.test(model)) issues.push(`models.${model} is not a model identifier`)
    issues.push(...modelPriceIssues(price, `models.${model}`, true))
  }
  issues.push(...successionIssues(value.models))
  if (issues.length) throw new Error(`Invalid model price catalogue:\n- ${issues.join('\n- ')}`)
}

/**
 * The versions a catalogue says follow one another (#1516): a version follows a listed version of its own family, a version has one successor, and
 * no chain loops, so "the newest version after this one" has one answer.
 */
export function successionIssues(models: Record<string, unknown>): string[] {
  const issues: string[] = []
  const followers = new Map<string, string>()
  for (const [model, price] of Object.entries(models)) {
    if (!isObject(price) || typeof price.succeeds !== 'string') continue
    const before = models[price.succeeds]
    if (price.succeeds === model || !isObject(before)) issues.push(`models.${model}.succeeds must name another version the catalogue lists`)
    else if (typeof price.family !== 'string' || before.family !== price.family) issues.push(`models.${model}.succeeds must name a version of its own family`)
    else if (followers.has(price.succeeds)) issues.push(`models.${price.succeeds} is followed by both ${followers.get(price.succeeds)} and ${model}`)
    else followers.set(price.succeeds, model)
  }
  for (const start of followers.keys()) {
    const seen = new Set<string>([start])
    for (let next = followers.get(start); next !== undefined; next = followers.get(next)) {
      if (seen.has(next)) {
        issues.push(`models.${start} is part of a loop of versions that follow one another`)
        break
      }
      seen.add(next)
    }
  }
  return issues
}

validateCatalogue(priceData)
const catalogue: ModelPriceCatalogue = JSON.parse(JSON.stringify(priceData))

/** A deep copy of the shipped catalogue, for display and tests. */
export function getModelPriceCatalogue(): ModelPriceCatalogue {
  return JSON.parse(JSON.stringify(catalogue))
}

const has = (table: object, key: string): boolean => Object.prototype.hasOwnProperty.call(table, key)

/**
 * The project's declared price wins over the shipped one; undefined when the model is unpriced. A host
 * may report a dated snapshot of a priced model (`claude-opus-5-5-20261001`): the date does not change the price.
 */
export function resolveModelPrice(model: string | null | undefined, overrides?: Record<string, ModelPrice>): ModelPrice | undefined {
  if (!model) return undefined
  for (const key of [model, model.replace(/[-@]\d{8}$/, '')]) {
    if (overrides && has(overrides, key)) return overrides[key]
    if (has(catalogue.models, key)) return catalogue.models[key]
  }
  return undefined
}

/**
 * The family the catalogue gives a version (#1517): `opus` for `claude-opus-5-5`, whatever dated snapshot a host reports. Undefined for a model the
 * catalogue does not list, or lists without a family: a family is never worked out from the shape of an id.
 */
export function modelFamily(model: string | null | undefined): string | undefined {
  if (!model) return undefined
  for (const key of [model, model.replace(/[-@]\d{8}$/, '')]) if (has(catalogue.models, key)) return catalogue.models[key].family
  return undefined
}

/** The families the catalogue names: the aliases a tier can use in place of a version. */
export function catalogueFamilies(): string[] {
  return [...new Set(Object.values(catalogue.models).flatMap((price) => (price.family ? [price.family] : [])))].sort()
}

/**
 * The newest version the catalogue lists after a version of its family (#1516): `claude-opus-5-6` for `claude-opus-5-5`, a dated snapshot read as the
 * version it is a snapshot of. Undefined for a version nobody lists, and for the newest one: a version the catalogue does not know is never called old.
 */
export function newerListedVersion(model: string | null | undefined): string | undefined {
  if (!model) return undefined
  const start = [model, model.replace(/[-@]\d{8}$/, '')].find((key) => has(catalogue.models, key))
  if (!start) return undefined
  const followers = new Map(Object.entries(catalogue.models).flatMap(([id, price]) => (price.succeeds ? [[price.succeeds, id] as const] : [])))
  let newest = start
  for (let next = followers.get(newest); next !== undefined; next = followers.get(newest)) newest = next
  return newest === start ? undefined : newest
}

function usageCost(tokens: TokenUsage, rates: PriceRates): ExactRational {
  const input = ExactRational.decimal(rates.input)
  const lines = [
    [tokens.input, input],
    [tokens.output, ExactRational.decimal(rates.output)],
    [tokens.cacheRead, rates.cacheRead !== undefined ? ExactRational.decimal(rates.cacheRead) : input.multiply(READ_MULTIPLIER)],
    [tokens.cacheWrite, rates.cacheWrite !== undefined ? ExactRational.decimal(rates.cacheWrite) : input.multiply(WRITE_MULTIPLIER)]
  ] as const
  let total = new ExactRational(0n)
  for (const [count, rate] of lines) total = total.add(rate.multiply(new ExactRational(BigInt(count))).divide(BigInt(catalogue.per)))
  return total
}

const promptTokens = (call: TokenUsage): number => call.input + call.cacheRead + call.cacheWrite
const money = (total: ExactRational): PricedCost => ({ amount: exactCostEvidence(total, catalogue.currency, COST_SCALE).amount, currency: catalogue.currency })

/**
 * Exact cost of one run. A model with one rate is priced from the run's token totals. A model with a
 * long-prompt rate is priced call by call, each by the size of its own prompt; without the calls it is
 * `partial`: the run keeps its tokens and has no cost, so no comparison rests on a price that could be low.
 */
export function costOfUsage(model: string | null | undefined, usage: { tokens: TokenUsage | null; calls?: readonly TokenUsage[] | null }, overrides?: Record<string, ModelPrice>): CostResult {
  const price = resolveModelPrice(model, overrides)
  if (!price || !usage.tokens) return { cost: null, partial: false }
  if (!price.longPrompt) return { cost: money(usageCost(usage.tokens, price)), partial: false }
  if (!usage.calls?.length) return { cost: null, partial: true }
  let total = new ExactRational(0n)
  for (const call of usage.calls) total = total.add(usageCost(call, promptTokens(call) > price.longPrompt.abovePromptTokens ? price.longPrompt : price))
  return { cost: money(total), partial: false }
}

/** Exact cost of a run priced from its totals: the models with one rate. Null for an unpriced model or one that needs its calls. */
export function costOfTokens(model: string | null | undefined, tokens: TokenUsage | null, overrides?: Record<string, ModelPrice>): PricedCost | null {
  return costOfUsage(model, { tokens }, overrides).cost
}

// --- the price of a version the table may not list (#1518) --------------------------------------------

/** The family a model belongs to in a table: an alias names its own, a listed version says it. Undefined for a version the table does not list. */
export function familyInTable(table: PriceTable, model: string | null | undefined): string | undefined {
  if (!model) return undefined
  if (Object.values(table).some((price) => price.family === model)) return model
  for (const key of [model, model.replace(/[-@]\d{8}$/, '')]) if (has(table, key)) return table[key].family
  return undefined
}

/**
 * The version of a family the table lists last: the one no other version of the family follows (`succeeds`). It is the version an unlisted one
 * is priced as, because **a version the table does not list has no place in the order** (the CLI never reads one from the shape of an id, nor a
 * release date from the table: the date of an entry is the day its price was read). Undefined when the table lists no version of the family, or
 * lists several that nothing orders (two versions nobody follows): no version is then the newest, and a price is not guessed between them.
 */
export function newestListedOf(family: string, table: PriceTable = catalogue.models): string | undefined {
  const members = Object.entries(table).filter(([, price]) => price.family === family)
  const followed = new Set(members.flatMap(([, price]) => (price.succeeds ? [price.succeeds] : [])))
  const newest = members.map(([id]) => id).filter((id) => !followed.has(id))
  return newest.length === 1 ? newest[0] : undefined
}

export interface ReadPriceOptions {
  /** The project's prices (`routing.adjust.prices`): the price of the exact version, which wins over the table and is no estimate. */
  overrides?: Record<string, ModelPrice>
  /** The family the run belongs to when the table cannot say it (the alias its tier names): without one, an unlisted version stays unpriced. */
  family?: string
  /** The table to read: the shipped catalogue. A spec stands in for another CLI release with its own. */
  table?: PriceTable
}

export interface ReadPrice {
  price: ModelPrice
  /** Set when the version is not priced by anyone and the price is its family's newest listed one. */
  estimate?: PriceEstimate
}

/** What a read of a price came to: a price, or the refusal to estimate one, or nothing at all (no family, no listed version of it, no version). */
interface PriceLookup {
  read?: ReadPrice
  refusal?: PriceRefusal
}

function lookupPrice(model: string | null | undefined, options: ReadPriceOptions): PriceLookup {
  if (!model) return {}
  const table = options.table ?? catalogue.models
  const version = model.replace(/[-@]\d{8}$/, '')
  for (const key of [model, version]) {
    if (options.overrides && has(options.overrides, key)) return { read: { price: options.overrides[key] } }
    if (has(table, key)) return { read: { price: table[key] } }
  }
  if (!options.family) return {}
  const pricedAs = newestListedOf(options.family, table)
  if (!pricedAs) return {}
  // Only a version named as the id a host reports is estimated: an ARN, an alias or a cloud id says nothing about the version behind it. And an id
  // plainly of **another family the table lists** (an Opus on a Sonnet tier) would be given the price of a model it is not: it stays unpriced. The tier's
  // alias still gives the family of a version whose name says nothing (`claude-nova-1`): the id is never read for a family, only to refuse one.
  if (mapReportedModel(model) !== model || familyInTable(table, model) === model) return {}
  const ofFamily = [...new Set(Object.values(table).flatMap((price) => (price.family && price.family !== options.family ? [price.family] : [])))].find((other) => plainlyOfFamily(other, model))
  if (ofFamily) return { refusal: { model: version, family: options.family, ofFamily } }
  // The price of the version it is estimated from is the price of that version here: the project's own price of it, if it declared one.
  const price = options.overrides && has(options.overrides, pricedAs) ? options.overrides[pricedAs] : table[pricedAs]
  return { read: { price, estimate: { model: version, pricedAs, family: options.family } } }
}

/**
 * The price a version is read with: the project's price of the exact version, then the table's (a dated snapshot is its version), and only then,
 * for a version nobody prices, the newest listed version of its family, as an estimate. Without a family it is `undefined`: the cost stays unknown,
 * as it was before estimates existed. The same when the id is plainly of **another** family the table lists (`plainlyOfFamily`: an Opus on a Sonnet
 * tier), and when it is no version at all (an ARN, a cloud decoration, a family alias): **no caller** gets an estimate for those.
 */
export function readPrice(model: string | null | undefined, options: ReadPriceOptions = {}): ReadPrice | undefined {
  return lookupPrice(model, options).read
}

/** How an estimate is said wherever it is shown: the version nobody lists, and the version whose price stood in for it. */
export const describeEstimate = (estimate: PriceEstimate): string => `${estimate.model} priced as ${estimate.pricedAs} (${estimate.family})`

export interface ReadCostResult {
  /** Whether anything prices the version, exactly or by estimate. */
  found: boolean
  /** The cost from the run's totals; null when nothing prices it, or when the price needs the usage of each call (`partial`). */
  cost: PricedCost | null
  /** The price needs the usage of each call (a long-prompt rate), which a stored run does not keep: it cannot be priced from its totals. */
  partial: boolean
  estimate?: PriceEstimate
  /** Set when the version is unlisted and its tier's family lists a version, but its name is not plainly of that family: it stays unpriced. */
  refusal?: PriceRefusal
}

/**
 * The cost of a run read from its stored totals at the price of today (#1518). Every rate, the cache reads, the cache writes and the context tier,
 * comes from **one** version: the exact one, or the version an estimate stands on, never a mix of two. A price with a long-prompt rate needs the
 * usage of each call, which the ledger does not keep: such a run is `partial` here, and its stored cost, if any, is what stands.
 */
export function costAtRead(model: string | null | undefined, tokens: TokenUsage, options: ReadPriceOptions = {}): ReadCostResult {
  const { read, refusal } = lookupPrice(model, options)
  if (!read) return { found: false, cost: null, partial: false, ...(refusal ? { refusal } : {}) }
  if (read.price.longPrompt) return { found: true, cost: null, partial: true, ...(read.estimate ? { estimate: read.estimate } : {}) }
  return { found: true, cost: money(usageCost(tokens, read.price)), partial: false, ...(read.estimate ? { estimate: read.estimate } : {}) }
}
