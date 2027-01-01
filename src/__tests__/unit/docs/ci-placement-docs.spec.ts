import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { CI_KINDS, CI_KIND_LABELS, DEFAULT_CI_PLACEMENT } from '../../../ci/placement'
import { CI_COMMITMENT_KEYS, CI_GITHUB_PLANS, CI_MACHINE_KEYS, CI_MACHINE_LABEL_MAX_LENGTH, CI_PROTECT_KEYS, CI_WHEN_BUSY, CI_WHEN_BUSY_DEFAULT, readCiResources } from '../../../ci/resources'

// #1415 (FR-CIP-001) — the placement of the CI is documented where a person looks for it: the CLI page of `sf ci`, the manifest schema page (the one
// the harness installs and the one the scaffold ships), the exit codes page and the migration playbook, in English and in French where the docs have
// both. The pages and the code cannot disagree without this failing: the kinds, their defaults, the keys of a machine and the example a person copies.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
/** The comparison collapses the wrapping of the pages, which are written at about 200 columns. */
const flat = (file: string) => read(file).replace(/\s+/g, ' ')

describe.each([
  {
    name: 'the CLI page of sf ci',
    file: 'docs/cli/sf-ci.md',
    headings: ['## Placement', '## Policy', '## Resources'],
    refusal: 'without a terminal and without `--yes`, it shows the placement, writes nothing and exits `2`',
    hook: 'the guard hook refuses a real run to a delegated agent',
    mandatory: 'The manifest names a machine, it never locates or unlocks it.',
    shape: `at most ${CI_MACHINE_LABEL_MAX_LENGTH} letters and digits`,
    dayRule: ['**A window belongs to the day it opens.**', 'covers Friday from 20:00 and Saturday until 07:00'],
    siteRule: ['The URL or host name of a site resolves to the machine, so it never enters the manifest', 'keyed by the same label'],
    whenBusyRule: ['**Only an executor reads it**', 'refuses `--when-busy` for such a machine (exit `1`)', 'to the next resource that `kinds[].allowed`']
  },
  {
    name: 'the French CLI page of sf ci',
    file: 'docs/fr/cli/sf-ci.md',
    headings: ['## Placement', '## Politique', '## Ressources'],
    refusal: "sans terminal et sans `--yes`, elle montre le placement, n'écrit rien et sort avec `2`",
    hook: "le hook de garde refuse l'exécution réelle à un agent délégué",
    mandatory: 'Le manifeste nomme une machine, il ne la localise ni ne la déverrouille jamais.',
    shape: `au plus ${CI_MACHINE_LABEL_MAX_LENGTH} lettres et chiffres`,
    dayRule: ["**Une fenêtre appartient au jour où elle s'ouvre.**", "couvre le vendredi à partir de 20:00 et le samedi jusqu'à 07:00"],
    siteRule: ["L'URL ou le nom d'hôte d'un site mène à la machine : il n'entre donc jamais dans le manifeste", 'indexé par le même label'],
    whenBusyRule: ['**Seul un exécuteur la lit**', 'refuse `--when-busy` pour une telle machine (sortie `1`)', 'à la ressource suivante que `kinds[].allowed`']
  }
])('$name', ({ file, headings, refusal, hook, mandatory, shape, dayRule, siteRule, whenBusyRule }) => {
  const page = read(file)
  const text = flat(file)

  it('has a section for the placement, the policy and the resources, and the three verbs in its usage', () => {
    for (const heading of headings) expect(page).toContain(`\n${heading}\n`)
    expect(page).toContain('sf ci placement [--json]')
    expect(page).toContain('sf ci policy set fixed <resource> [--yes] [--dry-run] [--json]')
    expect(page).toContain('sf ci resources list [--json]')
  })

  it('names the four kinds of work, as the code does', () => {
    for (const kind of CI_KINDS) expect(page).toContain(`\`${kind}\``)
    for (const label of Object.values(CI_KIND_LABELS)) expect(page).toContain(label)
  })

  it('shows the placement a project that records nothing reads, as the code defaults it', () => {
    for (const kind of CI_KINDS) {
      const row = page.split('\n').find((line) => line.includes(CI_KIND_LABELS[kind]) && /^\s+\S/.test(line) && line.includes('default:'))
      expect(row).toBeDefined()
      expect(row).toContain(DEFAULT_CI_PLACEMENT[kind])
    }
    expect(page).toContain('005')
    expect(page).toContain('declare-ci-placement')
  })

  it('says who validates a policy: --yes, a terminal, nobody (exit 2), and the guard hook for a delegated agent', () => {
    expect(text).toContain(refusal)
    expect(text).toContain(hook)
    expect(page).toContain('`--dry-run`')
  })

  it('says the manifest holds a label, a platform, a trust flag and a commitment, never an address, and what the schema refuses', () => {
    expect(text).toContain(mandatory)
    expect(text).toContain(shape)
  })

  it('gives, in the example a person copies, a machine that the reader accepts as it is', () => {
    const block = /```json\n("resources": \{[\s\S]*?\n\})\n```/.exec(page)?.[1]
    expect(block).toBeDefined()
    const reading = readCiResources({ ci: JSON.parse(`{${block}}`) })
    expect(reading.issues).toEqual([])
    expect(reading.machines.map((machine) => machine.label)).toEqual(['mac-mini'])
    expect(reading.github.plan).toBe('free')
    // #1420: the example commits everything a commitment can hold, so that what a person copies reads without a word
    expect(Object.keys(reading.machines[0].commitment ?? {}).sort()).toEqual([...CI_COMMITMENT_KEYS].sort())
  })

  // #1420 (FR-CIP-006): the keys the onboarding adds, the day a window belongs to, and where the address of a site stays
  it('says what each key of a commitment is, that a window belongs to the day it opens, and that the address of a protected site never enters the manifest', () => {
    for (const key of [...CI_COMMITMENT_KEYS, ...CI_PROTECT_KEYS]) expect(page).toContain(`\`${key}\``)
    for (const sentence of [...dayRule, ...siteRule]) expect(text).toContain(sentence)
  })

  // #1423 (FR-CIP-008): `whenBusy` was left undecided by #1420 and is decided here, so the page says what it is, who reads it and what it never does
  it('says what whenBusy is: wait or next, the default, that only an executor reads it, and where next goes', () => {
    expect(page).toContain('`whenBusy`')
    for (const word of CI_WHEN_BUSY) expect(text).toContain(`\`${word}\``)
    for (const word of ['kinds[].allowed', '--when-busy']) expect(text).toContain(word)
    expect(CI_WHEN_BUSY_DEFAULT).toBe('wait')
    for (const sentence of whenBusyRule) expect(text).toContain(sentence)
  })

  it('documents the exit codes of policy set: 2 for a refusal on purpose, 1 for a command that cannot be used', () => {
    const rows = page.split('\n').filter((line) => /^\| `(1|2)` /.test(line))
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.startsWith('| `2`'))).toContain('policy set')
    expect(rows.find((row) => row.startsWith('| `1`'))).toContain('.saasfoundry.json')
  })
})

describe.each([
  ['the manifest schema page the harness installs', '.claude/docs/manifest-schema.md'],
  ['the manifest schema page the scaffold ships', 'scaffolds/docs/manifest-schema.md']
])('the CI placement in %s', (_name, file) => {
  const page = read(file)
  const text = flat(file)

  it('has a section of its own, a place in the canonical shape, and the read snippets with the defaults of the code', () => {
    expect(page).toContain('\n## CI placement\n')
    expect(page).toContain('"policy": { "mode": "fixed" }')
    expect(page).toContain('"resources": { "github": {}, "local": {} }')
    for (const kind of CI_KINDS) expect(page).toContain(`jq -r '.ci.placement.${kind} // "${DEFAULT_CI_PLACEMENT[kind]}"'`)
    expect(page).toContain(`jq -c '.ci.resources.machines // []'`)
  })

  it('gives the default placement of the canonical shape, the one the code defaults', () => {
    expect(page).toContain(`"placement": { ${CI_KINDS.map((kind) => `"${kind}": "${DEFAULT_CI_PLACEMENT[kind]}"`).join(', ')} }`)
  })

  it('lists the keys of a machine and of a commitment, and the plans of GitHub, as the schema and the reader hold them', () => {
    for (const key of [...CI_MACHINE_KEYS, ...CI_COMMITMENT_KEYS]) expect(page).toContain(`\`${key}\``)
    for (const plan of CI_GITHUB_PLANS) expect(page).toContain(`\`${plan}\``)
  })

  it('says that a machine is named and never located, and that a label has no dot', () => {
    expect(text).toContain('**A machine is named, never located or unlocked.**')
    expect(text).toContain('No address, host name, user, key or token is ever recorded')
    expect(text).toContain(`at most ${CI_MACHINE_LABEL_MAX_LENGTH} letters and digits joined by one \`_\` or \`-\`, never only digits, and has no dot`)
  })

  it('says that absence means the default, that the migration records it, and where the schema and the reader part', () => {
    expect(text).toContain('**Absent means the default of its kind.**')
    expect(text).toContain('migration `005-declare-ci-placement`')
    expect(text).toContain('The schema and the reader part on purpose')
    expect(text).toContain('the mode `auto`')
  })

  it('names the one command that writes the placement', () => {
    expect(text).toContain('`sf ci policy set` is the one command that writes them')
  })
})

describe.each(['.claude/docs/exit-codes.md', 'scaffolds/docs/exit-codes.md'])('the exit codes of the CI placement in %s', (file) => {
  const text = flat(file)

  it('says that reading the placement exits 0 whatever the issues, and what policy set refuses with 2 and with 1', () => {
    expect(text).toContain('`placement` and `resources list` exit `0` even when the `ci` block has issues')
    expect(text).toContain('`policy set` exits `2`')
    expect(text).toContain('It exits `1` when the command cannot be used')
  })
})

describe('the migration playbook', () => {
  const page = read('.claude/docs/migration-framework.md')

  it('lists the migration that declares the placement in its registry layout, and names the helper it shares with sf new', () => {
    expect(page).toContain('005-declare-ci-placement.ts')
    expect(page).toContain('defaultCiBlock()')
  })

  it('points the integration step at the specs that exist', () => {
    expect(page).toContain('src/__tests__/integration/commands/update.spec.ts')
    expect(page).toContain('src/__tests__/unit/migrations/drift-guard.spec.ts')
    expect(page).not.toContain('migration-v0-to-current')
  })
})

describe.each([
  ['the workflow system guide', 'docs/guide/workflow-system.md', '(../cli/sf-ci.md#placement)'],
  ['the French workflow system guide', 'docs/fr/guide/workflow-system.md', '(../cli/sf-ci.md#placement)'],
  ['the CLI page of sf workflow', 'docs/cli/sf-workflow.md', '(/cli/sf-ci#placement)'],
  ['the French CLI page of sf workflow', 'docs/fr/cli/sf-workflow.md', '(/fr/cli/sf-ci#placement)'],
  ['the GitHub integration page', 'docs/workflow/github-integration.md', '(/cli/sf-ci#placement)'],
  ['the French GitHub integration page', 'docs/fr/workflow/github-integration.md', '(/fr/cli/sf-ci#placement)']
])('the link to the placement in %s', (_name, file, link) => {
  it('points at the Placement section of sf ci', () => {
    expect(read(file)).toContain(link)
  })
})
