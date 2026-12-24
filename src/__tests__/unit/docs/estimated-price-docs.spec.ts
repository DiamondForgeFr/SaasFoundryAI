import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describeEstimate } from '../../../harness/model-prices'
import { pricingNote } from '../../../harness/routing-adjust'
import { estimatedPricesSummary } from '../../../status/render'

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
    cacheRead: 'corrected to 0.10 per million'
  },
  {
    name: 'the French agents reference',
    agents: 'docs/fr/cli/sf-agents.md',
    status: 'docs/fr/cli/sf-status.md',
    heading: '#### Un prix estimé pour une version que la table ne liste pas',
    anchor: '#un-prix-estime-pour-une-version-que-la-table-ne-liste-pas',
    statusHeading: '### Versions valorisées comme une autre version',
    cacheRead: 'corrigées à 0,10 par million'
  }
]

// A page is wrapped by its formatter: a sentence is looked for on one line, whatever the line breaks of the page are
const flat = (text: string) => text.replace(/\s+/g, ' ')

describe.each(PAGES)('the estimated price in $name', ({ agents, status, heading, anchor, statusHeading, cacheRead }) => {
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
})
