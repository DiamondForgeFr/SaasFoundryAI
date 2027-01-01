import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describeEstimate } from '../../../harness/model-prices'
import { pricingNote } from '../../../harness/routing-adjust'
import { estimatedPricesSummary, notEstimatedPricesSummary } from '../../../status/render'

// #1518 (FR-AEX-018) — an estimated price is documented in the agents reference and in the status reference, in English and in French: the rule that picks
// the reference version, what is read and what is stored, where the estimate shows, and what a decision says. What a person reads and what the CLI prints
// cannot disagree without this failing.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')

const ESTIMATE = { model: 'claude-sonnet-5-7', pricedAs: 'claude-sonnet-5-6', family: 'sonnet' }

const PAGES = [
  {
    name: 'the agents reference',
    agents: 'docs/cli/sf-agents.md',
    status: 'docs/cli/sf-status.md',
    heading: '#### An estimated price for a version the table does not list',
    anchor: '#an-estimated-price-for-a-version-the-table-does-not-list',
    statusHeading: '### Versions priced as another version',
    cacheRead: 'corrected to 0.10 per million',
    notBilled: 'Past costs are read at the present list prices',
    bias: 'A version dearer than its elder is therefore understated until it is listed.',
    onlyTotals: 'The JSON lists no run, so the cost each line recorded shows only as the totals of `costs.repriced`',
    realOnly: '`cost.priced` (runs) and `withCost` (tickets) count **real prices only**',
    noDuration: 'A missing duration is no reason to doubt the tokens'
  },
  {
    name: 'the French agents reference',
    agents: 'docs/fr/cli/sf-agents.md',
    status: 'docs/fr/cli/sf-status.md',
    heading: '#### Un prix estimé pour une version que la table ne liste pas',
    anchor: '#un-prix-estime-pour-une-version-que-la-table-ne-liste-pas',
    statusHeading: '### Versions valorisées comme une autre version',
    cacheRead: 'corrigées à 0,10 par million',
    notBilled: 'Les coûts passés sont lus aux prix de liste actuels',
    bias: "Une version plus chère que sa devancière est donc sous-estimée tant qu'elle n'est pas listée.",
    onlyTotals: "Le JSON ne liste aucune exécution : le coût que chaque ligne a enregistré n'apparaît que dans les totaux de `costs.repriced`",
    realOnly: '`cost.priced` (exécutions) et `withCost` (tickets) ne comptent que les **vrais prix**',
    noDuration: "Une durée absente n'est pas une raison de douter des jetons"
  }
]

// A page is wrapped by its formatter: a sentence is looked for on one line, whatever the line breaks of the page are
const flat = (text: string) => text.replace(/\s+/g, ' ')

describe.each(PAGES)('the estimated price in $name', ({ agents, status, heading, anchor, statusHeading, cacheRead, notBilled, bias, onlyTotals, realOnly, noDuration }) => {
  const raw = read(agents)
  const page = flat(raw)
  const statusPage = flat(read(status))

  it('has a section of its own, which the places that speak of an unlisted version link to', () => {
    expect(raw).toContain(`\n${heading}\n`)
    expect(page.split(`(${anchor})`).length - 1).toBeGreaterThanOrEqual(4)
    expect(statusPage).toContain(`sf-agents.md${anchor}`)
  })

  it('shows the estimate the way the CLI names it, and the sentence a decision carries', () => {
    expect(page).toContain(`(\`${describeEstimate(ESTIMATE)}\`)`)
    const rests = pricingNote({ pricing: { estimated: [ESTIMATE], repriced: 0, restsOnCost: true } })
    expect(page).toContain(rests)
  })

  it('names the fields the report and the status gain, and the lines the report prints', () => {
    for (const word of ['costs.estimated', 'costs.repriced', 'cost.estimated', 'expectedFeatureCostEstimates', 'estimatedCosts', 'estimatedPrices', '`Estimated:`', '`Repriced:`']) {
      expect(page).toContain(word)
    }
  })

  it('names the rule: the newest listed version, the family of the tier, one version for every rate, and a project price that wins', () => {
    expect(page).toContain('succeeds')
    expect(page).toContain('CLAUDE_CODE_SUBAGENT_MODEL')
    expect(page).toContain('modules.harness.routing.adjust.prices')
    expect(page).toContain(cacheRead)
    expect(page).toContain('Haiku')
  })

  it('shows the line of sf status as the CLI prints it', () => {
    const line = estimatedPricesSummary([{ version: ESTIMATE.model, pricedAs: ESTIMATE.pricedAs, family: ESTIMATE.family, runs: 2 }])
    expect(statusPage).toContain(line.slice(2))
    expect(read(status)).toContain(`\n${statusHeading}\n`)
    expect(statusPage).toContain('routing.estimatedPrices')
  })

  // A version of another family than its tier's is left unpriced, and the output says why: the pages quote what the CLI prints, and the case the Agent tool causes
  it('names the version left unpriced because it is of another family than its tier, the way the CLI prints it, and the parameter that can cause it', () => {
    const line = notEstimatedPricesSummary([{ version: 'claude-opus-5-7', family: 'sonnet', ofFamily: 'opus', runs: 2 }])
    expect(statusPage).toContain(line.slice(2))
    expect(statusPage).toContain('routing.notEstimatedPrices')
    expect(statusPage).toContain('Agent')
    for (const word of ['costs.notEstimated', 'notEstimatedPrices', '`Not estimated:`', '`not estimated:`', 'claude-opus-5-7', '`model`', 'Agent']) expect(page).toContain(word)
  })

  it('states what an estimate is not: the bias, the present list prices, the totals that show a recorded cost and the real prices the counts hold', () => {
    for (const sentence of [notBilled, bias, onlyTotals, realOnly, noDuration]) expect(page).toContain(sentence)
  })
})
