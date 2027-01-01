import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { LINE_CREATE_REFUSALS, type LineCreateRefusalCode } from '../../../lines/create'
import { MERGE_LINES_RULESET_NAME, RELEASE_RULESET_NAME } from '../../../lines/protection'

// #1437 (FR-LINES-006) — creating a line (`sf workflow line create`) is documented in English and in French: the workflow system guide
// and the CLI reference. What a person reads and what the CLI does cannot drift apart without this failing: the forms, the exit codes, the
// names of the rulesets, the refusals the guide names, and the sentence of the release path that used to say no command cuts a release branch.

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

/** The refusals the guide names in its table of bases, each one a rule that says no and changes nothing. */
const NAMED_REFUSALS: LineCreateRefusalCode[] = ['milestone-missing', 'not-after-active', 'stream-label-mismatch', 'gate-refused', 'release-line-open']

const GUIDES = [
  { name: 'the workflow system guide', file: 'docs/guide/workflow-system.md', heading: '### Creating a line', gate: '### The milestone gate', stale: /No command cuts a release branch yet/ },
  {
    name: 'the French workflow system guide',
    file: 'docs/fr/guide/workflow-system.md',
    heading: '### Créer une ligne',
    gate: '### La porte de la milestone',
    stale: /Aucune commande ne coupe encore une branche de release/
  }
]

describe.each(GUIDES)('$name', ({ file, heading, gate, stale }) => {
  const page = read(file)
  const text = section(page, heading)

  it('has the section, and no page still says that no command cuts a release branch', () => {
    expect(page).toContain(`\n${heading}\n`)
    expect(page).not.toMatch(stale)
  })

  it('names the three forms and the options they take', () => {
    for (const form of ['sf workflow line create --milestone', 'sf workflow line create --stream', 'sf workflow line create --freeze']) expect(text).toContain(form)
    for (const option of ['`--ticket <id>`', '`--label <label>`', '`--dry-run`', '`--timeout <s>`']) expect(text).toContain(option)
  })

  it('names both rulesets and what they require, as the code names them', () => {
    expect(text).toContain(`\`${RELEASE_RULESET_NAME}\``)
    expect(text).toContain(`\`${MERGE_LINES_RULESET_NAME}\``)
    expect(text).toContain('`refs/heads/rc-*`')
    expect(text).toContain('`non_fast_forward`')
    // a release line takes no `deletion` rule: its branch is deleted once it has shipped
    expect(text).toContain('`deletion`')
  })

  it('says how the branch is pushed, and that the lease keeps another branch from being overwritten', () => {
    expect(text).toContain('--force-with-lease=refs/heads/<')
    expect(text).toContain('`--no-verify`')
  })

  it('names the refusals it lists, each one a refusal of the code with exit status 2', () => {
    for (const code of NAMED_REFUSALS) {
      expect(text).toContain(`\`${code}\``)
      expect(LINE_CREATE_REFUSALS[code]).toBe(2)
    }
  })

  it('says the exit codes, and what a rerun does when the protection could not be applied', () => {
    for (const code of ['`0`', '`1`', '`2`']) expect(text).toContain(`| ${code} `)
    expect(text).toContain('NOT complete')
    expect(text).toContain('`gh api`')
    expect(text).toContain('`already`')
    expect(text).toContain('`permissions.admin`')
  })

  it('says what a stream adds: its label through the adapter, its manifest entry, never committed', () => {
    expect(text).toContain('`workflow-cli.sh label ensure <label>`')
    expect(text).toContain('`github-projects-cli.sh ensure-label`')
    expect(text).toContain('`workflow.lines.streams`')
    expect(text).toContain('`.saasfoundry.json`')
    expect(text).toMatch(/`stream:<(name|nom)>`/)
  })

  it('is linked from the milestone gate, which keeps the command that cuts the release branch', () => {
    const gateText = section(page, gate)
    expect(gateText).toContain('`sf workflow line create --freeze`')
    expect(gateText).toContain(`(#${slug(heading)})`)
  })

  it('does not say a stream label is the name people read', () => {
    expect(page).not.toMatch(/label` is the name people read|label` est le nom que lisent les personnes/)
  })
})

describe.each([
  {
    name: 'the CLI reference',
    file: 'docs/cli/sf-workflow.md',
    heading: '### Creating a line (`line create`)',
    link: '(/guide/workflow-system#creating-a-line)',
    stale: /run by hand until a command cuts the branch/
  },
  {
    name: 'the French CLI reference',
    file: 'docs/fr/cli/sf-workflow.md',
    heading: '### Créer une ligne (`line create`)',
    link: '(/fr/guide/workflow-system#creer-une-ligne)',
    stale: /se lance à la main tant qu'aucune commande ne coupe la/
  }
])('$name', ({ file, heading, link, stale }) => {
  const page = read(file)

  it('lists the command in its table and documents its three usages and its options', () => {
    expect(page).toMatch(/\| `line create`/)
    const text = section(page, heading)
    expect(text).toContain('sf workflow line create --milestone <version>')
    expect(text).toMatch(/sf workflow line create --stream <(name|nom)> \[--label <label>\]/)
    expect(text).toContain('sf workflow line create --freeze [<version>] [--ticket <id>]')
    for (const option of ['`--dry-run`', '`--label <label>`', '`--ticket <id>`', '`--timeout`']) expect(text).toContain(option)
  })

  it('says its exit codes and names the two rulesets', () => {
    const text = section(page, heading)
    for (const code of ['`0`', '`1`', '`2`']) expect(text).toContain(`| ${code} `)
    expect(text).toContain(`\`${RELEASE_RULESET_NAME}\``)
    expect(text).toContain(`\`${MERGE_LINES_RULESET_NAME}\``)
  })

  it('links the guide at an anchor that exists, and no longer says the freeze gate is run by hand', () => {
    expect(section(page, heading)).toContain(link)
    expect(page).not.toMatch(stale)
    const guide = read(file.replace('cli/sf-workflow', 'guide/workflow-system'))
    const guideHeading = file.includes('/fr/') ? '### Créer une ligne' : '### Creating a line'
    expect(guide).toContain(`\n${guideHeading}\n`)
    expect(link).toContain(`#${slug(guideHeading)})`)
  })
})

describe('the release path of the workflow skill', () => {
  it.each(['scaffolds/skills-templates/workflow/reference/pull-requests.md', '.claude/skills/sf-workflow/reference/pull-requests.md', '.agents/skills/sf-workflow/reference/pull-requests.md'])(
    'names the command that cuts the release branch, in %s',
    (file) => {
      const page = read(file)
      expect(page).toContain('`sf workflow line create --freeze --ticket <N>`, gated')
      expect(page).not.toContain('once `sf workflow line gate freeze <version> --ticket <N>` passes')
    }
  )
})
