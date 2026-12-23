import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { CI_RULES_END, CI_RULES_START, ciRulesBlockOf, withCiRulesBlock } from '../../../ci/agent-rules'
import { CI_RULES_DIRECTORY, renderCiRulesDocuments } from '../../../harness/ci-rules'

// #1418 (FR-CIP-004) — the AI testing status follows the placement, and the pages that tell it say what the code does: the markers, the two
// documents, the command that updates them, the line `sf ci policy set` prints, the key of its JSON. The pages and the code cannot disagree
// without this failing, in English and in French. The dogfood copies of this repository equal what the template ships for the placement it records.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
const flat = (file: string) => read(file).replace(/\s+/g, ' ')

const SOLO_TEMPLATE = 'scaffolds/skills-templates/workflow/statuses-solo/3-ai-testing.md'
const TEAM_TEMPLATE = 'scaffolds/skills-templates/workflow/statuses/4-ai-testing.md'

describe.each([
  ['the GitHub integration page', 'docs/workflow/github-integration.md', '**Wait for the pull-request-ready check on GitHub**', 'sf update'],
  ['the French GitHub integration page', 'docs/fr/workflow/github-integration.md', '**Attendre la vérification de pull request prête sur GitHub**', 'sf update']
])('the agent instructions in %s', (_name, file, wait, update) => {
  const text = flat(file)

  it('names the markers, the two documents and the two copies a refresh writes', () => {
    expect(text).toContain(`\`${CI_RULES_START}\``)
    expect(text).toContain(`\`${CI_RULES_END}\``)
    expect(text).toContain('`3-ai-testing.md`')
    expect(text).toContain('`4-ai-testing.md`')
    expect(text).toContain(`\`${CI_RULES_DIRECTORY}/\``)
    expect(text).toContain('`.agents/skills/sf-workflow/statuses/`')
    expect(text).toContain('`sf agents refresh`')
  })

  it('says what the steps tell the agent for a check on GitHub (AC-1): wait, run no local pipeline, start a run that counts, watch it', () => {
    expect(text).toContain(wait)
    expect(text).toContain('`gh workflow run <workflow> --ref <branch>`'.replace('<branch>', file.includes('/fr/') ? '<branche>' : '<branch>'))
    expect(text).toContain('`gh run watch`')
    expect(text).toContain('`pull_request`')
  })

  it('says the placement that does not hold stops the steps, and that the default text is the template byte for byte', () => {
    expect(text).toContain('`state`')
    expect(text).toContain('`sf ci placement`')
    expect(text).toMatch(/byte for byte|octet pour octet/)
  })

  it('says only a resource label gets into the text, and which command brings the markers to a copy that lacks them', () => {
    expect(text).toMatch(/Only the label of a declared resource|Seul le label d'une ressource déclarée/)
    expect(text).toContain(`\`${update}\``)
  })

  it('names the key of the JSON of sf ci policy set that lists the documents a refresh updates', () => {
    expect(text).toContain('`instructionsStale`')
  })

  it('sends the full runs of a delegated agent through the queue, whatever is placed', () => {
    expect(text).toContain('`sf ci queue run --ticket <n> --`')
  })
})

describe.each([
  ['the CLI page of sf ci', 'docs/cli/sf-ci.md', '/workflow/github-integration#the-pull-request-ready-gate'],
  ['the French CLI page of sf ci', 'docs/fr/cli/sf-ci.md', '/fr/workflow/github-integration#la-porte-de-la-pull-request-prete']
])('the line sf ci policy set prints, in %s', (_name, file, link) => {
  it('is the line the command prints, with the document it names', () => {
    expect(read(file)).toContain('The agent instructions follow the placement: run sf agents refresh to update .claude/skills/sf-workflow/statuses/3-ai-testing.md.')
    expect(read('src/ci/policy-set.ts')).toContain('The agent instructions follow the placement: run sf agents refresh to update ${paths.join')
  })

  it('names the key of its JSON, says it is present only when not empty, and links the gate', () => {
    const text = flat(file)
    expect(text).toContain('`instructionsStale`')
    expect(text).toContain(`](${link})`)
  })
})

describe.each([
  ['the CLI page of sf agents', 'docs/cli/sf-agents.md', '/cli/sf-ci#policy'],
  ['the French CLI page of sf agents', 'docs/fr/cli/sf-agents.md', '/fr/cli/sf-ci#politique']
])('the refresh in %s', (_name, file, link) => {
  it('says a refresh writes the steps of the check in the AI testing status and its .agents copy, between the markers, and links the placement command', () => {
    const text = flat(file)
    expect(text).toContain('`.claude/skills/sf-workflow/statuses/3-ai-testing.md`')
    expect(text).toContain('`.agents`')
    expect(text).toContain('`saasfoundry:ci-rules`')
    expect(text).toContain(`](${link})`)
  })
})

describe('the documents of this repository', () => {
  it('hold the block the recorded placement renders, and the template everywhere else', async () => {
    const dogfood = read('.claude/skills/sf-workflow/statuses/3-ai-testing.md')
    const { documents, warnings } = await renderCiRulesDocuments(root, JSON.parse(read('.saasfoundry.json')))
    expect(warnings).toEqual([])
    expect(documents.map(({ path, stale }) => ({ path, stale }))).toEqual([{ path: '.claude/skills/sf-workflow/statuses/3-ai-testing.md', stale: false }])
    expect(dogfood).toBe(withCiRulesBlock(read(SOLO_TEMPLATE), ciRulesBlockOf(dogfood) ?? ''))
    expect(read('.agents/skills/sf-workflow/statuses/3-ai-testing.md')).toBe(dogfood)
  })

  it.each([
    ['solo', SOLO_TEMPLATE],
    ['team', TEAM_TEMPLATE]
  ])('carry the markers of the %s template once each, in order, around steps 6 and 7', (_variant, file) => {
    const template = read(file)
    expect(template.split(CI_RULES_START)).toHaveLength(2)
    expect(template.split(CI_RULES_END)).toHaveLength(2)
    expect(template.indexOf(CI_RULES_START)).toBeLessThan(template.indexOf(CI_RULES_END))
    const block = ciRulesBlockOf(template) ?? ''
    expect(block).toMatch(/^6\. \*\*Run the heavy local validation\*\*/)
    expect(block).toContain('\n7. **Make the local CI gate green**')
  })

  it('names, before the markers, that every full run of a delegated agent goes through the queue', () => {
    for (const file of [SOLO_TEMPLATE, TEAM_TEMPLATE]) {
      const text = flat(file)
      expect(text.slice(0, text.indexOf(CI_RULES_START))).toContain('goes through `sf ci queue run --ticket <n> --`')
    }
  })
})
