import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { lineBranchGlobs } from '../../../lines/ci-branches'

// #1434 (FR-LINES-003) — the base of a ticket (`workflow-cli.sh base-branch`), the pull request opened against it and the CI
// workflows that run on it are documented in English and in French, in the workflow system guide, in the GitHub integration
// guide and in the CLI reference, and the Jira adapter study says what an adapter has to answer. What a person reads and
// what the CLI does cannot drift apart without this failing.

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
    heading: '### Branching a ticket from its line',
    prefix: '/guide/workflow-system',
    worktree: 'git worktree add <path> -b <branch> origin/<base>'
  },
  {
    name: 'the French workflow system guide',
    file: 'docs/fr/guide/workflow-system.md',
    heading: '### Créer la branche d’un ticket depuis sa ligne',
    prefix: '/fr/guide/workflow-system',
    worktree: 'git worktree add <chemin> -b <branche> origin/<base>'
  }
]

describe.each(GUIDES)('$name', ({ file, heading, prefix, worktree }) => {
  const page = read(file)
  const text = section(page, heading)

  it('says what `base-branch` prints, where the base is used and that it never guesses a line', () => {
    expect(text).toContain('`workflow-cli.sh base-branch <ticket>`')
    expect(text).toContain(worktree)
    expect(text).toContain('`create-pr`')
    expect(text).toContain('`--base`')
    expect(text).toContain('`workflow.branchNaming.stream`')
    expect(text).toContain('`workflow.prTargetBranch`')
    expect(text).toContain('`milestone of`')
    expect(text).toContain('`sync-pr-review`')
  })

  it('names the branches the CI workflows run on, as the CLI derives them from the branch patterns', () => {
    for (const glob of lineBranchGlobs(undefined)) expect(text).toContain(`\`${glob}\``)
    expect(text).toContain('`workflow.branchNaming`')
  })

  it('is linked from the CLI reference at an anchor that exists', () => {
    const reference = read(file.replace('guide/workflow-system', 'cli/sf-workflow'))
    const anchor = `${prefix}#${slug(heading)}`
    expect(reference).toContain(`(${anchor})`)
    expect(page).toContain(`\n${heading}\n`)
  })
})

describe('the GitHub integration guide', () => {
  it.each([
    ['docs/workflow/github-integration.md', '### A ticket that belongs to a line', '(/guide/workflow-system#branching-a-ticket-from-its-line)'],
    ['docs/fr/workflow/github-integration.md', '### Un ticket qui appartient à une ligne', '(/fr/guide/workflow-system#creer-la-branche-d-un-ticket-depuis-sa-ligne)']
  ])('lists the commands the adapter answers for a line, in %s', (file, heading, link) => {
    const page = read(file)
    expect(page).toMatch(/\| `create-pr <ticket> --base <(branch|branche)>`/)
    expect(page).toMatch(/\| `milestone of <ticket>`/)
    const text = section(page, heading)
    expect(text).toContain('`workflow-cli.sh base-branch <ticket>`')
    expect(text).toContain('`milestone list --json`')
    expect(text).toContain(link)
  })
})

describe('the Jira adapter study', () => {
  it('says that an adapter answers `milestone list --json` and `milestone of`, which the lines read', () => {
    const study = read('.claude/docs/jira-adapter-study.md')
    expect(study).toContain('`milestone list [--state open|closed|all] --json`')
    expect(study).toContain('`milestone of <ticket>`')
    expect(study).toContain('`workflow-cli.sh base-branch`')
  })
})

describe('the pages that list the branches the workflows run on', () => {
  it.each(['docs/guide/dependency-security.md', 'docs/fr/guide/dependency-security.md', 'docs/guide/impact-aware-validation.md', 'docs/fr/guide/impact-aware-validation.md'])(
    'name the lines in %s',
    (file) => {
      const page = read(file)
      for (const glob of lineBranchGlobs(undefined)) expect(page).toContain(`\`${glob}\``)
    }
  )
})
