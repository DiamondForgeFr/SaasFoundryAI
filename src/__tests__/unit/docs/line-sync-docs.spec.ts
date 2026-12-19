import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { SYNC_USAGE } from '../../../commands/workflow-line'
import { MIN_GIT_FOR_UPDATE_REFS, PRIVATE_REF_NAMESPACE } from '../../../lines/rewrite'

// #1438 (FR-LINES-007) — keeping the lines current (`sf workflow line sync`) is documented in English and in French: the workflow system
// guide and the CLI reference. What a person reads and what the CLI does cannot drift apart without this failing: the command and its
// options, what is never written, how a rewrite is pushed, what a conflict does, what the other clones do, the exit codes, and the Limits of
// "Done and review on a line", which used to say that the cascade belonged to a later ticket.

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
    heading: '### Keeping the lines current',
    done: '### Done and review on a line',
    cli: 'docs/cli/sf-workflow.md',
    cliHeading: '### Keeping the lines current (`line sync`)',
    prefix: '/guide/workflow-system',
    never: 'Never.',
    nearest: 'nearest first',
    nothingRebased: 'nothing is rebased, merged or pushed',
    scratch: 'scratch repository',
    reset: 'git reset --hard origin/<branch>',
    versionNote: 'It needs git 2.38 or later',
    unsigned: 'are not signed',
    cliUnsigned: 'are not signed',
    mergeFix: 'in merge mode',
    stackedWords: 'a stack',
    headingOfCodes: '**The exit codes, and what stops it before anything is pushed.**'
  },
  {
    name: 'the French workflow system guide',
    file: 'docs/fr/guide/workflow-system.md',
    heading: '### Garder les lignes à jour',
    done: '### Done et revue sur une ligne',
    cli: 'docs/fr/cli/sf-workflow.md',
    cliHeading: '### Garder les lignes à jour (`line sync`)',
    prefix: '/fr/guide/workflow-system',
    never: 'Jamais.',
    nearest: 'la plus proche d’abord',
    nothingRebased: 'rien n’est rebasé, fusionné ni poussé',
    scratch: 'dépôt de travail jetable',
    reset: 'git reset --hard origin/<branch>',
    versionNote: 'Il faut git 2.38 ou plus récent',
    unsigned: 'ne sont pas signés',
    cliUnsigned: 'ne sont pas signés',
    mergeFix: 'en mode merge',
    stackedWords: 'une pile',
    headingOfCodes: '**Les codes de sortie, et ce qui l’arrête avant tout push.**'
  }
]

describe.each(GUIDES)(
  '$name',
  ({ heading, done, cli, cliHeading, prefix, never, nearest, nothingRebased, scratch, reset, versionNote, file, unsigned, cliUnsigned, mergeFix, stackedWords, headingOfCodes }) => {
    const page = read(file)
    const text = section(page, heading)

    it('has the section, with the command, its options and the dry run', () => {
      expect(page).toContain(`\n${heading}\n`)
      expect(text).toContain('sf workflow line sync')
      expect(text).toContain('`--dry-run`')
      expect(text).toContain('--timeout 30')
      expect(text).toContain(nothingRebased)
    })

    it('says which lines are never written, and that the cascade goes nearest first', () => {
      expect(text.split(never).length - 1).toBe(2)
      expect(text).toContain('`rc-{version}`')
      expect(text).toContain(`**${nearest}**`)
    })

    it('names the two modes of `workflow.lines.sync`, and the git version a rebase needs', () => {
      expect(text).toContain('`workflow.lines.sync`')
      expect(text).toContain('`rebase`')
      expect(text).toContain('`merge`')
      expect(text).toContain('`git rebase --update-refs`')
      expect(text).toContain(versionNote)
      expect(text).toContain(`${MIN_GIT_FOR_UPDATE_REFS.major}.${MIN_GIT_FOR_UPDATE_REFS.minor}`)
    })

    it('says how a rewrite is pushed: an explicit lease on the commit that was read, never --force, atomic, and a list no option lifts', () => {
      expect(text).toContain('--force-with-lease=refs/heads/<branch>:<commit>')
      expect(text).toContain('`--force`')
      expect(text).toContain('`--atomic`')
      for (const never of ['`rc-*`', '`workflow.branchNaming.release`']) expect(text).toContain(never)
    })

    it('says the work is done in a scratch repository, and what it leaves in this clone while it runs', () => {
      expect(text).toContain(scratch)
      expect(text).toContain(`\`${PRIVATE_REF_NAMESPACE}/…\``)
    })

    it('says what other clones do after a rebase, and what a conflict does', () => {
      expect(text).toContain(reset)
      expect(text).toContain('git rebase --onto origin/<branch> <old commit>')
      expect(text).toContain('`already`')
    })

    it('names the three exit codes', () => {
      for (const code of ['`0`', '`1`', '`2`']) expect(text).toContain(`| ${code}`)
    })

    it('names the ticket branches that are left by hand', () => {
      expect(text).toContain('gh pr list')
    })

    // #1438 review — what a person has to know to trust the command with ticket branches
    it('says which heads are rewritten (the naming of the tickets), which are left by hand, and that a stack goes with its base', () => {
      expect(text).toContain('`workflow.branchNaming`')
      expect(text).toContain('`feature/{N}-…`')
      expect(text).toContain('`fix/{N}-…`')
      expect(text).toContain(stackedWords)
      expect(text).toContain('`restacked`')
      expect(text).toContain('`origin/<line>`')
      expect(text).toContain('500')
    })

    it('says what a conflict does on a line and on a ticket branch, in each mode, and that a ticket left for you makes the exit status 2', () => {
      expect(text).toContain('`Left for you`')
      expect(text).toContain('git rebase --onto origin/<line before> <old commit> <line>')
      expect(text).toContain(mergeFix)
      expect(text).toContain('git merge origin/<line before>')
      expect(text).toContain('git push origin HEAD:<line>')
    })

    it('says the commits are not signed, and what to do for a line whose ruleset requires signatures', () => {
      expect(text).toContain(unsigned)
      expect(text).toContain('`commit.gpgsign`')
      expect(text).toContain('`merge`')
    })

    it('says how the default branch is found, that a push under a lease is also the one of a merge, and that a push URL that looks like an option is refused', () => {
      expect(text).toContain('refs/remotes/origin/HEAD')
      expect(text).toContain('git ls-remote --symref origin HEAD')
      expect(text).toContain('git remote set-head origin --auto')
      expect(text).toContain('`-`')
    })

    it('says what --timeout bounds, and what it does not', () => {
      expect(text).toContain('`gh pr list`')
      expect(text).toContain('`gh api`')
      expect(text).toContain('30')
    })

    it('has a heading for the exit codes that says it also lists the one of a clean run', () => {
      expect(text).toContain(headingOfCodes)
    })

    it('is linked from the limits of "Done and review on a line", at an anchor that exists', () => {
      const limits = section(page, done)
      expect(limits).toContain('`sf workflow line sync`')
      expect(limits).toContain(`(#${slug(heading)})`)
      expect(page).toContain(`\n${heading}\n`)
    })

    it('has its entry in the CLI reference, with the usage, and links the guide at an anchor that exists', () => {
      const reference = read(cli)
      const entry = section(reference, cliHeading)
      expect(entry).toContain('sf workflow line sync [--dry-run] [--timeout <s>]')
      expect(entry).toContain('`--force-with-lease`')
      expect(entry).toContain(cliUnsigned)
      for (const code of ['`0`', '`1`', '`2`']) expect(entry).toContain(`| ${code}`)
      expect(entry).toContain(`(${prefix}#${slug(heading)})`)
      expect(reference).toMatch(/\| `line sync`\s+\|/)
    })
  }
)

describe('the usage the CLI prints and the reference', () => {
  it('print the usage line that the reference gives, and the three exit codes', () => {
    expect(SYNC_USAGE.split('\n')[0]).toBe('Usage: sf workflow line sync [--dry-run] [--timeout <s>]')
    for (const reference of ['docs/cli/sf-workflow.md', 'docs/fr/cli/sf-workflow.md']) expect(read(reference)).toContain(SYNC_USAGE.split('\n')[0].replace('Usage: ', ''))
  })
})
