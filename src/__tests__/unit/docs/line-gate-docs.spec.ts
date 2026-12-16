import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { GATE_REASONS, WAY_OUT_KINDS } from '../../../lines/gate'

// #1436 (FR-LINES-005) — the milestone gate (`sf workflow line gate`), the third read it asks of the board and the way the release path
// runs it are documented in English and in French: the workflow system guide, the CLI reference, the GitHub integration guide, and
// the Jira adapter study, which says what an adapter has to answer. What a person reads and what the CLI does cannot drift apart
// without this failing.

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
  { name: 'the workflow system guide', file: 'docs/guide/workflow-system.md', heading: '### The milestone gate', prefix: '/guide/workflow-system' },
  { name: 'the French workflow system guide', file: 'docs/fr/guide/workflow-system.md', heading: '### La porte de la milestone', prefix: '/fr/guide/workflow-system' }
]

describe.each(GUIDES)('$name', ({ file, heading, prefix }) => {
  const page = read(file)
  const text = section(page, heading)

  it('names the command, its two actions, the release ticket option and the schema', () => {
    expect(text).toContain('sf workflow line gate freeze')
    expect(text).toContain('sf workflow line gate release')
    expect(text).toContain('`--ticket')
    expect(text).toContain('`--json`')
    expect(text).toContain('`--timeout')
    expect(text).toContain('`schemas/line-gate.schema.json`')
  })

  it('names every reason of the gate, and its verdicts', () => {
    for (const reason of Object.keys(GATE_REASONS)) expect(text).toContain(`\`${reason}\``)
    for (const verdict of ['pass', 'refused', 'unknown']) expect(text).toContain(`\`${verdict}\``)
  })

  it('names the three ways out of an open ticket', () => {
    for (const kind of WAY_OUT_KINDS) expect(text).toContain(`\`${kind}\``)
    expect(text).toContain('`workflow-cli.sh milestone assign <ticket> <milestone>`')
  })

  it('says the exit codes, and what runs the gate on the release path', () => {
    for (const code of ['`0`', '`1`', '`2`']) expect(text).toContain(`| ${code} `)
    expect(text).toContain('`workflow-cli.sh ready-pr <ticket>`')
    expect(text).toContain('`sf workflow line create --freeze`')
    expect(text).toContain('`create-pr`')
    expect(text).toContain('`milestone readiness`')
  })

  it('is linked from the CLI reference at an anchor that exists', () => {
    const reference = read(file.replace('guide/workflow-system', 'cli/sf-workflow'))
    expect(reference).toContain(`(${prefix}#${slug(heading)})`)
    expect(page).toContain(`\n${heading}\n`)
  })
})

describe.each([
  { name: 'the CLI reference', file: 'docs/cli/sf-workflow.md', heading: '### The milestone gate (`line gate`)', link: '(/guide/workflow-system#the-milestone-gate)' },
  { name: 'the French CLI reference', file: 'docs/fr/cli/sf-workflow.md', heading: '### La porte de la milestone (`line gate`)', link: '(/fr/guide/workflow-system#la-porte-de-la-milestone)' }
])('$name', ({ file, heading, link }) => {
  const page = read(file)

  it('lists the command in its table and documents its usage and its exit codes', () => {
    expect(page).toMatch(/\| `line gate <freeze\\\|release>`/)
    const text = section(page, heading)
    expect(text).toContain('sf workflow line gate <freeze|release> [<version|')
    expect(text).toContain('--ticket <id>')
    expect(text).toContain('`schemas/line-gate.schema.json`')
    for (const code of ['`0`', '`1`', '`2`']) expect(text).toContain(`| ${code} `)
    expect(text).toContain('`milestone open-tickets <')
    expect(text).toContain(link)
  })
})

describe('the GitHub integration guide', () => {
  it.each([
    ['docs/workflow/github-integration.md', '### A line that waits for its milestone', '(/guide/workflow-system#the-milestone-gate)'],
    ['docs/fr/workflow/github-integration.md', '### Une ligne qui attend sa milestone', '(/fr/guide/workflow-system#la-porte-de-la-milestone)']
  ])('lists the read the adapter answers for the gate, in %s', (file, heading, link) => {
    const page = read(file)
    expect(page).toMatch(/\| `milestone open-tickets <(name|nom)> --json`/)
    const text = section(page, heading)
    expect(text).toContain('`milestone open-tickets <')
    expect(text).toContain('`{ticket, title, url, parent}`')
    expect(text).toContain('`sf workflow line gate`')
    expect(text).toContain('`ready-pr`')
    expect(text).toContain(link)
  })
})

describe('the Jira adapter study', () => {
  it('says that an adapter answers `milestone open-tickets`, and that a list it cannot read whole is refused', () => {
    const study = read('.claude/docs/jira-adapter-study.md')
    expect(study).toContain('`milestone open-tickets <name> --json`')
    expect(study).toContain('`sf workflow line gate`')
    expect(study).toContain('fixVersion = <id> AND resolution = Unresolved')
    expect(study).toContain('issuesUnresolvedCount')
    expect(study).toContain('**The three reads of the lines (#1433, #1434, #1436).**')
  })
})

describe('the rule of a milestone, in the pages that stated it', () => {
  it.each(['docs/guide/workflow-system.md', 'docs/fr/guide/workflow-system.md'])('no page says a milestone never blocks a release: %s', (file) => {
    expect(read(file)).not.toMatch(/never blocks a release|ne bloque jamais une release/i)
  })
})
