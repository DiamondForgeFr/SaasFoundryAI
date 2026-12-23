import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { CI_OVERFLOW_CONDITIONS, CI_OVERFLOW_GITHUB, CI_OVERFLOW_TARGET_MAX_LENGTH, readCiOverflow } from '../../../ci/overflow'

// #1456 (FR-CIP-001, FR-CIP-003) — `ci.overflow` and the provenance the gate prints are documented where a person looks for them:
// the manifest schema page (the one the harness installs and the one the scaffold ships), the GitHub integration page and the CLI
// page of `sf workflow validate`, in English and in French. The page and the code that reads the manifest cannot disagree without
// this failing, and neither can the page and the words the gate prints.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
/** The comparison collapses the wrapping of the pages, which are written at about 200 columns. */
const flat = (file: string) => read(file).replace(/\s+/g, ' ')

// The gate lives in the code-host script of the workflow skill since #1513; the GitHub Projects script only forwards to it
const GATE = resolve(root, 'scaffolds/skills-templates/workflow/github-pr-cli.sh')
const NOT_STATED = 'this computer (not stated)'
const HEADER = 'where each ran, as its publisher states (not verified):'
const gateSource = () => readFileSync(GATE, 'utf8')

describe.each([
  ['the manifest schema page the harness installs', '.claude/docs/manifest-schema.md'],
  ['the manifest schema page the scaffold ships', 'scaffolds/docs/manifest-schema.md']
])('ci.overflow in %s', (_name, file) => {
  const page = read(file)
  const row = (key: string) => {
    const line = page.split('\n').find((candidate) => candidate.startsWith(`| \`${key}\``))
    if (line === undefined) throw new Error(`no table row for ${key}`)
    return line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim())
  }

  it('has a section of its own, and a place in the canonical shape and the read snippets', () => {
    expect(page).toContain('\n## CI overflow\n')
    expect(page).toContain('"overflow": { "to": "github", "when": "loaded" }')
    expect(page).toContain(`jq -c '.ci.overflow // null'`)
  })

  it('gives the values of the target and of the condition as the reader accepts them', () => {
    expect(row('ci.overflow.to')[1]).toContain(`\`${CI_OVERFLOW_GITHUB}\``)
    for (const condition of CI_OVERFLOW_CONDITIONS) expect(row('ci.overflow.when')[1]).toContain(`\`${condition}\``)
    for (const key of ['ci.overflow.to', 'ci.overflow.when']) expect(row(key)[2]).toBe('no overflow')
  })

  it('says that nothing overflows when the key is absent, that it needs no migration, and that the target is github or a declared machine', () => {
    const text = flat(file)
    expect(text).toContain('**Absent means nothing overflows.**')
    expect(text).toContain('ships without a migration')
    expect(text).toContain('target is `github`, in lowercase, or the label of a machine that `ci.resources.machines` declares')
    expect(text).toContain('`local` included')
    expect(text).toContain('SaaSFoundry does not measure load')
  })

  it('says where the schema and `sf workflow validate` part: a key beside to and when, a target that is not lowercase github, a machine that is not declared, the shape of a label', () => {
    const text = flat(file)
    expect(text).toContain('the schema refuses it, and `sf workflow validate` ignores it')
    expect(text).toContain('`GitHub` is refused with "did you mean github"')
    expect(text).toContain('the reader is the only one to refuse an undeclared one')
    expect(text).toContain(`at most ${CI_OVERFLOW_TARGET_MAX_LENGTH} letters and digits, joined by one \`_\` or \`-\`, never only digits, and no dot`)
  })

  it('agrees with the reader on what the example declares', () => {
    expect(readCiOverflow({ ci: { overflow: { to: 'github', when: 'loaded' } } }).overflow).toEqual({ to: 'github', when: 'loaded' })
  })
})

describe.each([
  {
    name: 'the GitHub integration page',
    file: 'docs/workflow/github-integration.md',
    heading: '#### Statuses from a remote run',
    ran: '`ran on <where>`',
    checkRun: 'a GitHub check run (the result of a workflow job) is not a commit status'
  },
  {
    name: 'the French GitHub integration page',
    file: 'docs/fr/workflow/github-integration.md',
    heading: "#### Statuts issus d'une exécution distante",
    ran: '`ran on <où>`',
    checkRun: "un check run GitHub (le résultat d'un job de workflow) n'est pas un statut de commit"
  }
])('the provenance of a status in $name', ({ file, heading, ran, checkRun }) => {
  const page = read(file)

  it('has a section of its own under the pull-request-ready gate', () => {
    expect(page).toContain(`\n${heading}\n`)
    expect(page.indexOf(heading)).toBeGreaterThan(page.search(/^###\s+(The pull-request-ready gate|La porte de la pull request prête)$/m))
  })

  it('names the prefix of the description, and shows the lines the gate prints', () => {
    expect(page).toContain(ran)
    expect(page).toContain('    local-unit: ran on github (run 42)')
    expect(page).toContain(`    local-lint: ${NOT_STATED}`)
  })

  it('prints the words the gate prints for a status that does not say where it ran, and the header it prints before them', () => {
    const gate = readFileSync(GATE, 'utf8')
    expect(gate).toContain(`"${NOT_STATED}"`)
    expect(gate).toContain(`echo "  ${HEADER}"`)
    expect(page).toContain(`\n  ${HEADER}\n    local-unit:`)
  })

  it('says that only a commit status counts, and that a state it cannot read is listed as unreadable', () => {
    expect(flat(file)).toContain(checkRun)
    expect(page).toContain('`unreadable`')
    expect(gateSource()).toContain('state=unreadable')
  })

  it('names the key, its one value for now, and the command that reports a value that does not hold', () => {
    expect(page).toContain('`ci.overflow`')
    expect(page).toContain('{ "to": "github", "when": "loaded" }')
    expect(page).toContain('sf workflow validate')
  })
})

describe.each([
  ['the CLI page of sf workflow', 'docs/cli/sf-workflow.md', '/workflow/github-integration#statuses-from-a-remote-run'],
  ['the French CLI page of sf workflow', 'docs/fr/cli/sf-workflow.md', '/fr/workflow/github-integration#statuts-issus-d-une-execution-distante']
])('sf workflow validate in %s', (_name, file, link) => {
  it('says that it reports ci.overflow, and where the section on remote statuses is', () => {
    const text = flat(file)
    expect(text).toContain('`ci.overflow`')
    expect(text).toContain(`](${link})`)
  })
})
