import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { DEFAULT_MILESTONE_BRANCH, DEFAULT_RELEASE_BRANCH, DEFAULT_STREAM_BRANCH } from '../../../lines/settings'

// #1435 (FR-LINES-004) — Done and the review of a pull request that goes into a line are documented in English and in French, in
// the workflow system guide and in the GitHub integration guide, and the skill says the same in a few words. What a person reads and
// what the workflow CLI does cannot drift apart without this failing.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')

/** The text under `heading`, up to the next heading of its level or above. */
function section(page: string, heading: string): string {
  const start = page.indexOf(`\n${heading}\n`)
  if (start === -1) throw new Error(`no section ${heading}`)
  const body = page.slice(start + heading.length + 2)
  const level = heading.match(/^#+/)![0].length
  const end = body.search(new RegExp(`\\n#{1,${level}} `))
  return end === -1 ? body : body.slice(0, end)
}

/** The anchor VitePress gives a heading: lower case, accents dropped, every run of other characters one dash. */
const slug = (heading: string): string =>
  heading
    .replace(/^#+\s+/, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

const GUIDES = [
  {
    name: 'the workflow system guide',
    file: 'docs/guide/workflow-system.md',
    heading: '### Done and review on a line',
    branching: '### Branching a ticket from its line',
    prefix: '/guide/workflow-system',
    integration: 'docs/workflow/github-integration.md',
    notCovered: 'What is not covered yet'
  },
  {
    name: 'the French workflow system guide',
    file: 'docs/fr/guide/workflow-system.md',
    heading: '### Done et revue sur une ligne',
    branching: '### Créer la branche d’un ticket depuis sa ligne',
    prefix: '/fr/guide/workflow-system',
    integration: 'docs/fr/workflow/github-integration.md',
    notCovered: 'Ce qui n’est pas encore couvert'
  }
]

describe.each(GUIDES)('$name', ({ file, heading, branching, prefix, integration, notCovered }) => {
  const page = read(file)
  const text = section(page, heading)
  const anchor = `${prefix}#${slug(heading)}`

  it('says what Done accepts on a line, what the review sync does and what it asks of the ticket tool', () => {
    expect(text).toContain('`update-status <ticket> Done`')
    expect(text).toContain('`sync-pr-review`')
    expect(text).toContain('`milestone of`')
    expect(text).toContain('`workflow.branchNaming.stream`')
    expect(text).toContain('`workflow.lines.streams`')
    expect(text).toContain('`Resolves #<ticket>`')
    expect(text).toContain('`Part of #<ticket>`')
  })

  it('names the line patterns the rejection of the review sync names, as the manifest defaults have them', () => {
    for (const pattern of [DEFAULT_RELEASE_BRANCH, DEFAULT_MILESTONE_BRANCH, DEFAULT_STREAM_BRANCH]) expect(text).toContain(`\`${pattern}\``)
    expect(text).toContain('`workflow.branchNaming`')
  })

  it('shows the refusal of a merge into another ticket line, as the guard prints it', () => {
    expect(text).toContain("has no verified merged PR into its line — cannot transition to 'Done'")
    expect(text).toContain('#333 merged into milestone/1.8.0: milestone/1.8.0 is the line of version 1.8.0, and the ticket is in the milestone v1.7.0 (version 1.7.0)')
  })

  it('states the three limits: several tickets in one pull request, a line brought onto another, a line cut before the update', () => {
    expect(text).toContain('rc-1.6.0')
    expect(text.match(/^- /gm)).toHaveLength(3)
  })

  it('is no longer the paragraph that said the guards did not cover a line yet, and is still linked from the branching section', () => {
    expect(page).not.toContain(notCovered)
    const branchingText = section(page, branching)
    expect(branchingText).toContain('`sync-pr-review`')
    expect(branchingText).toContain(`(#${slug(heading)})`)
    expect(page).toContain(`\n${heading}\n`)
  })

  it('is linked from the GitHub integration guide at an anchor that exists', () => {
    expect(read(integration)).toContain(`(${anchor})`)
  })
})

describe('the two languages of the section', () => {
  const english = section(read(GUIDES[0].file), GUIDES[0].heading)
  const french = section(read(GUIDES[1].file), GUIDES[1].heading)
  const spans = (text: string) => new Set([...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]))

  it('name the same commands, settings and branches', () => {
    const missing = [...spans(english)].filter((span) => !spans(french).has(span))
    expect(missing).toEqual([])
  })
})

describe('the release ticket of a line, in the GitHub integration guide', () => {
  it.each([
    ['docs/workflow/github-integration.md', 'the pull requests merged into the RC branch itself'],
    ['docs/fr/workflow/github-integration.md', 'pull requests fusionnées dans la branche RC elle-même']
  ])('says that the pull requests merged into the RC branch do not tie it, in %s', (file, words) => {
    expect(read(file).replace(/\s+/g, ' ')).toContain(words)
  })
})

describe('the skill and the Jira adapter study', () => {
  const flat = (text: string) => text.replace(/\s+/g, ' ')

  it('say that the PR-merged guard takes a merge into the ticket line, and the review listener one into a line', () => {
    const reference = flat(read('scaffolds/skills-templates/workflow/reference/pull-requests.md'))
    expect(reference).toContain("The PR-merged guard asks for a merge into the delivery branch or the ticket's line.")
    expect(reference).toContain('A pull request merged into the PR target or a line moves its ticket to Done through the guards')
    expect(read('.claude/skills/sf-workflow/reference/pull-requests.md')).toBe(read('scaffolds/skills-templates/workflow/reference/pull-requests.md'))
  })

  it.each([
    ['scaffolds/skills-templates/workflow/statuses-solo/5-done.md', '.claude/skills/sf-workflow/statuses/5-done.md'],
    ['scaffolds/skills-templates/workflow/statuses/7-done.md', undefined]
  ])('say in %s that Done accepts a merge into the working branch or into the ticket line', (template, copy) => {
    expect(flat(read(template))).toContain('merged into the configured working branch or its line')
    if (copy) expect(read(copy)).toBe(read(template))
  })

  it('says that the Done guard reads `milestone of` too', () => {
    const study = read('.claude/docs/jira-adapter-study.md')
    expect(study).toContain('the Done guard reads (#1435)')
    expect(study).toContain('cannot pass Done on a line')
  })
})
