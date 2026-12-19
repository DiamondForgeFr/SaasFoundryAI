import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { LAND_USAGE } from '../../../commands/workflow-line'
import { LINE_LAND_REFUSALS } from '../../../lines/land'

// #1440 (FR-LINES-009) — landing a line (`sf workflow line land`) is documented in English and in French: the workflow system guide and the CLI reference.
// What a person reads and what the CLI does cannot drift apart without this failing: the command and its options, that it never merges and takes two runs, how
// the line reaches the working branch, every refusal the planner and the command can give, what is pushed and how, what the review and merge checks do with the
// landing pull request, the exit codes, and the order of the sections.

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
    heading: '### Landing a line',
    before: '### Done and review on a line',
    after: '## Tool support',
    cli: 'docs/cli/sf-workflow.md',
    cliHeading: '### Landing a line (`line land`)',
    prefix: '/guide/workflow-system',
    nothingWritten: 'nothing is rebased, pushed, opened, retargeted or deleted',
    never: '**The command never merges.**',
    rerun: '**A rerun finishes the rest.**',
    codes: '**Exit codes.**',
    guard: 'the guard hook refuses a delegated agent every form but `--dry-run`',
    noTicket: '**The landing pull request delivers no ticket.**',
    limits: '**Limits.**',
    draft: '**draft**',
    scratch: 'scratch repository'
  },
  {
    name: 'the French workflow system guide',
    file: 'docs/fr/guide/workflow-system.md',
    heading: '### Faire atterrir une ligne',
    before: '### Done et revue sur une ligne',
    after: '## Prise en charge des outils',
    cli: 'docs/fr/cli/sf-workflow.md',
    cliHeading: '### Faire atterrir une ligne (`line land`)',
    prefix: '/fr/guide/workflow-system',
    nothingWritten: "rien n'est rebasé, poussé, ouvert, retargeté ni supprimé",
    never: '**La commande ne fusionne jamais.**',
    rerun: '**Une relance termine le reste.**',
    codes: '**Les codes de sortie.**',
    guard: 'le hook de garde refuse à un agent délégué toutes les formes sauf `--dry-run`',
    noTicket: '**La pull request d’atterrissage ne livre aucun ticket.**',
    limits: '**Limites.**',
    draft: '**brouillon**',
    scratch: 'dépôt jetable'
  }
]

describe.each(GUIDES)('$name', ({ file, heading, before, after, cli, cliHeading, prefix, nothingWritten, never, rerun, codes, guard, noTicket, limits, draft, scratch }) => {
  const page = read(file)
  const text = section(page, heading)
  // the page wraps its lines: what a person reads has one space where the source has a line break
  const flat = text.replace(/\s+/g, ' ')

  it('has the section, after "Done and review on a line" and before "Tool support"', () => {
    expect(page).toContain(`\n${heading}\n`)
    expect(page.indexOf(`\n${before}\n`)).toBeGreaterThan(-1)
    expect(page.indexOf(`\n${before}\n`)).toBeLessThan(page.indexOf(`\n${heading}\n`))
    expect(page.indexOf(`\n${heading}\n`)).toBeLessThan(page.indexOf(`\n${after}\n`))
  })

  it('has the command, a version or a branch, a stream, a ticket, the dry run and the time limit', () => {
    expect(flat).toContain('sf workflow line land 1.7.0')
    expect(flat).toContain('sf workflow line land milestone/1.7.0')
    expect(flat).toContain('sf workflow line land --stream skylode')
    expect(flat).toContain('sf workflow line land 1.7.0 --ticket 1440')
    expect(flat).toContain('sf workflow line land 1.7.0 --dry-run')
    expect(flat).toContain('sf workflow line land 1.7.0 --timeout 30')
    expect(flat).toContain(nothingWritten)
  })

  it('says it never merges, takes two runs with the merge between them, and names the command to merge with the method of the configuration', () => {
    expect(flat).toContain(never)
    expect(flat).toContain('`gh pr merge <N> --merge`')
    expect(flat).toContain('`--rebase`')
    expect(flat).toContain('`workflow.lines.land`')
    expect(flat).toContain('`workflow.lines.sync`')
    expect(flat).toContain('`already`')
    expect(flat).toContain(draft)
  })

  it('says how the line reaches the working branch, for each value of the setting', () => {
    expect(text).toMatch(/\| `merge` \(/)
    expect(text).toMatch(/\| `rebase`\s+\|/)
    expect(flat).toContain('`git revert -m 1`')
    expect(flat).toContain('`--rebase-merges`')
  })

  it('names every refusal code the command can give, with its own row', () => {
    for (const code of Object.keys(LINE_LAND_REFUSALS)) expect(text).toMatch(new RegExp(`\\| \`${code}\`\\s+\\|`))
  })

  it('says what is pushed and how: a lease, never --force, an empty source for the deletion, a scratch repository, and a local branch left alone', () => {
    expect(flat).toContain('`--force-with-lease=refs/heads/<')
    expect(flat).toContain('`--force`')
    expect(flat).toContain('`:refs/heads/<')
    expect(flat).toContain(scratch)
    expect(flat).toMatch(/local branch of the line is left where it is|branche locale de la ligne est laissée où elle est/)
  })

  it('says the pull requests into the line are retargeted and read back, and that the deletion comes last', () => {
    expect(flat).toContain('`Resolves`')
    expect(flat).toContain('`chore(#N): …`')
    expect(flat).toContain(rerun)
  })

  it('says the landing pull request delivers no ticket, and what the review and merge checks do with it', () => {
    expect(flat).toContain(noTicket)
    expect(flat).toContain('`Closes`')
    expect(flat).toContain('Validated line landing pull request; no ticket transition is required.')
  })

  it('names the three exit codes', () => {
    expect(flat).toContain(codes)
    for (const code of ['`0`', '`1`', '`2`']) expect(text).toContain(`| ${code}`)
  })

  it('says who runs it: the guard hook refuses a delegated agent every form but --dry-run', () => {
    expect(flat).toContain(guard)
    expect(flat).toContain('Claude Code')
  })

  it('is what the limits of "Done and review on a line" point at, at an anchor that exists', () => {
    const doneText = section(page, before).replace(/\s+/g, ' ')
    expect(doneText).toContain(`(#${slug(heading)})`)
    expect(page).toContain(limits)
  })

  it('has its entry in the CLI reference, with the usage, and links the guide at an anchor that exists', () => {
    const reference = read(cli)
    const entry = section(reference, cliHeading)
    expect(entry).toContain(LAND_USAGE.split('\n')[0].replace('Usage: ', ''))
    expect(entry).toContain('sf workflow line land --stream <name> [--ticket <id>] [--dry-run] [--timeout <s>]')
    expect(entry).toContain(nothingWritten)
    for (const code of ['`0`', '`1`', '`2`']) expect(entry).toContain(`| ${code}`)
    expect(entry).toContain(`(${prefix}#${slug(heading)})`)
    expect(reference).toMatch(/\| `line land <version\\\|branch>`\s+\|/)
  })
})

describe('the usage the CLI prints and the reference', () => {
  it('print the usage line that the references give', () => {
    expect(LAND_USAGE.split('\n')[0]).toBe('Usage: sf workflow line land <version|branch> [--ticket <id>] [--dry-run] [--timeout <s>]')
    for (const reference of ['docs/cli/sf-workflow.md', 'docs/fr/cli/sf-workflow.md']) expect(read(reference)).toContain(LAND_USAGE.split('\n')[0].replace('Usage: ', ''))
  })

  it('has the same refusal codes in both languages', () => {
    const english = section(read('docs/guide/workflow-system.md'), '### Landing a line')
    const french = section(read('docs/fr/guide/workflow-system.md'), '### Faire atterrir une ligne')
    const codesOf = (text: string): string[] => [...text.matchAll(/^\| `([a-z-]+)`\s+\|/gm)].map((match) => match[1])
    const refusals = Object.keys(LINE_LAND_REFUSALS)
    expect(codesOf(english).filter((code) => refusals.includes(code))).toEqual(codesOf(french).filter((code) => refusals.includes(code)))
  })
})
