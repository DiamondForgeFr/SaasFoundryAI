import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { MOVE_USAGE } from '../../../commands/workflow-line'
import { LINE_MOVE_REFUSALS } from '../../../lines/move'

// #1439 (FR-LINES-008) — moving a ticket to another line (`sf workflow line move`) is documented in English and in French: the workflow
// system guide and the CLI reference. What a person reads and what the CLI does cannot drift apart without this failing: the command and its
// options, what it does for each place the work can be, how the branch is pushed, every refusal the planner can give, the ticket and its
// children, the exit codes, and the gate that now points at it.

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
    heading: '### Moving a ticket to another line',
    before: '### Branching a ticket from its line',
    after: '### Done and review on a line',
    gate: '### The milestone gate',
    cli: 'docs/cli/sf-workflow.md',
    cliHeading: '### Moving a ticket to another line (`line move`)',
    prefix: '/guide/workflow-system',
    nothingWritten: 'nothing is retargeted, pushed, opened or written',
    scratch: 'scratch repository',
    never: '**The command never rewrites a ticket branch.**',
    rerun: '**A rerun finishes the rest.**',
    bundled: 'The other children keep theirs and are listed',
    comment: 'It is best effort',
    codes: '**Exit codes.**',
    guard: 'the guard hook refuses a delegated agent every form but `--dry-run`'
  },
  {
    name: 'the French workflow system guide',
    file: 'docs/fr/guide/workflow-system.md',
    heading: '### Déplacer un ticket vers une autre ligne',
    before: '### Créer la branche d’un ticket depuis sa ligne',
    after: '### Done et revue sur une ligne',
    gate: '### La porte de la milestone',
    cli: 'docs/fr/cli/sf-workflow.md',
    cliHeading: '### Déplacer un ticket vers une autre ligne (`line move`)',
    prefix: '/fr/guide/workflow-system',
    nothingWritten: "rien n'est retargeté, poussé, ouvert ni écrit",
    scratch: 'dépôt jetable',
    never: '**La commande ne réécrit jamais la branche d’un ticket.**',
    rerun: '**Une relance termine le reste.**',
    bundled: 'Les autres enfants gardent la leur et sont listés',
    comment: 'C’est au mieux',
    codes: '**Les codes de sortie.**',
    guard: 'le hook de garde refuse à un agent délégué toutes les formes sauf `--dry-run`'
  }
]

describe.each(GUIDES)('$name', ({ file, heading, before, after, gate, cli, cliHeading, prefix, nothingWritten, scratch, never, rerun, bundled, comment, codes, guard }) => {
  const page = read(file)
  const text = section(page, heading)
  // the page wraps its lines: what a person reads has one space where the source has a line break
  const flat = text.replace(/\s+/g, ' ')

  it('has the section, after "Branching a ticket from its line" and before "Done and review on a line"', () => {
    expect(page).toContain(`\n${heading}\n`)
    expect(page.indexOf(`\n${before}\n`)).toBeGreaterThan(-1)
    expect(page.indexOf(`\n${before}\n`)).toBeLessThan(page.indexOf(`\n${heading}\n`))
    expect(page.indexOf(`\n${heading}\n`)).toBeLessThan(page.indexOf(`\n${after}\n`))
  })

  it('has the command, its options and the dry run', () => {
    expect(flat).toContain('sf workflow line move 1439 1.8.0')
    expect(flat).toContain('`--dry-run`')
    expect(flat).toContain('--dry-run')
    expect(flat).toContain('--timeout 30')
    expect(flat).toContain('`--timeout`')
    expect(flat).toContain('`v1.8.0`')
    expect(flat).toContain('`workflow-cli.sh milestone assign`')
  })

  it('says what it does for each place the work can be: nothing, an open pull request, merged work later, merged work earlier', () => {
    expect(flat).toContain('`workflow-cli.sh work-present`')
    expect(flat).toContain('`gh pr edit --base`')
    expect(flat).toContain('`git cherry-pick -x`')
    expect(flat).toContain('`shipped-earlier`')
    expect(flat).toContain('`sf workflow line sync`')
    expect(flat).toContain('`git rebase --onto origin/<')
  })

  it('says how the new branch is pushed: create-only, never --force, never to a line, and the pull request is a draft from a detached checkout', () => {
    expect(flat).toContain('`--force-with-lease=refs/heads/<')
    expect(flat).toContain('`--force`')
    expect(flat).toContain('`workflow-cli.sh create-pr <ticket> --draft --head <')
    expect(flat).toContain('feature/42-thing-1.7.0')
    expect(flat).toContain(scratch)
    expect(flat).toContain(never)
  })

  it('says the ticket goes back to AI testing, that the open bundled children follow it, and that the comment is best effort', () => {
    expect(flat).toContain('`workflow-cli.sh update-status`')
    expect(flat).toContain('AI testing')
    expect(flat).toContain('`nature:bundled-pr`')
    expect(flat).toContain(bundled)
    expect(flat).toContain(comment)
  })

  it('names every refusal code the planner can give, with its own row', () => {
    for (const code of Object.keys(LINE_MOVE_REFUSALS)) expect(text).toMatch(new RegExp(`\\| \`${code}\`\\s+\\|`))
  })

  it('says a rerun finishes the rest, and that the work comes first', () => {
    expect(flat).toContain(rerun)
    expect(flat).toContain('`already`')
  })

  it('names the three exit codes', () => {
    expect(flat).toContain(codes)
    for (const code of ['`0`', '`1`', '`2`']) expect(text).toContain(`| ${code}`)
  })

  it('says who runs it: the guard hook refuses a delegated agent every form but --dry-run', () => {
    expect(flat).toContain(guard)
    expect(flat).toContain('Claude Code')
  })

  it('is what the gate of the milestone points at, at an anchor that exists', () => {
    const gateText = section(page, gate).replace(/\s+/g, ' ')
    expect(gateText).toContain('`sf workflow line move <ticket> <milestone>`')
    expect(gateText).toContain(`(#${slug(heading)})`)
    expect(gateText).toContain('`workflow-cli.sh milestone assign <ticket> <milestone>`')
  })

  it('has its entry in the CLI reference, with the usage, and links the guide at an anchor that exists', () => {
    const reference = read(cli)
    const entry = section(reference, cliHeading)
    expect(entry).toContain('sf workflow line move <ticket> <milestone> [--dry-run] [--timeout <s>]')
    expect(entry).toContain(nothingWritten)
    for (const code of ['`0`', '`1`', '`2`']) expect(entry).toContain(`| ${code}`)
    expect(entry).toContain(`(${prefix}#${slug(heading)})`)
    expect(reference).toMatch(/\| `line move <ticket> <milestone>`\s+\|/)
  })
})

describe('the usage the CLI prints and the reference', () => {
  it('print the usage line that the references give', () => {
    expect(MOVE_USAGE.split('\n')[0]).toBe('Usage: sf workflow line move <ticket> <milestone> [--dry-run] [--timeout <s>]')
    for (const reference of ['docs/cli/sf-workflow.md', 'docs/fr/cli/sf-workflow.md']) expect(read(reference)).toContain(MOVE_USAGE.split('\n')[0].replace('Usage: ', ''))
  })
})
