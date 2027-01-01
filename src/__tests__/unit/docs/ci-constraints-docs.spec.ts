import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { CI_CONSTRAINT_IDS } from '../../../ci/constraints'
import { CI_NEEDS_KEYS, readCiNeeds } from '../../../ci/needs'
import { CI_GITHUB_KEYS, CI_PLATFORMS, CI_ARCHES, readCiResources } from '../../../ci/resources'

// #1416 (FR-CIP-002) — the hard constraints are documented where a person looks for them: the CLI page of `sf ci` (English and French), the manifest
// schema page (the one the harness installs and the one the scaffold ships), the exit codes page and the page of `sf workflow validate`. The pages and
// the code cannot disagree without this failing: the constraints, the keys of a need, the example a person copies and the refusal that exits 2.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
/** The comparison collapses the wrapping of the pages, which are written at about 200 columns. */
const flat = (file: string) => read(file).replace(/\s+/g, ' ')

describe.each([
  {
    name: 'the CLI page of sf ci',
    file: 'docs/cli/sf-ci.md',
    heading: '## Constraints',
    anchor: '(#constraints)',
    fork: 'run on GitHub-hosted runners only',
    unplaced: 'A placement that leaves a kind no resource to run on is never written',
    absence: 'absence means it needs nothing, so a project that declares nothing is placed exactly as before',
    neverRecorded: 'derived from the visibility of the repository and never recorded',
    unread: 'the repository is treated as public',
    recordedBy: '[`sf ci policy set-needs`](#record-what-a-kind-needs) records them',
    ownOnly: "**`ci.placement.prReady` is where the project's own pull requests run, and only those.**",
    authoritative: '**`ci.placement` is authoritative only while `sf ci placement` reports no `state` issue.**',
    refuse: 'refuses to route when an issue has `"kind": "state"` or a resource is `null`',
    localTrusted: '`local` always counts as trusted for secrets',
    pushRemote: 'named by its push remote',
    four: 'Four hard constraints apply to every policy'
  },
  {
    name: 'the French CLI page of sf ci',
    file: 'docs/fr/cli/sf-ci.md',
    heading: '## Contraintes',
    anchor: '(#contraintes)',
    fork: 'tournent sur les runners hébergés par GitHub seulement',
    unplaced: "Un placement qui ne laisse à une sorte aucune ressource où tourner n'est jamais écrit",
    absence: "l'absence signifie qu'elle n'a besoin de rien : un projet qui ne déclare rien est donc placé exactement comme avant",
    neverRecorded: 'déduit de la visibilité du dépôt et jamais enregistré',
    unread: 'le dépôt est traité comme public',
    recordedBy: '[`sf ci policy set-needs`](#enregistrer-les-besoins-d-une-sorte) les enregistre',
    ownOnly: "**`ci.placement.prReady` est l'endroit où tournent les PR propres du projet, et elles seules.**",
    authoritative: '**`ci.placement` ne fait foi que tant que `sf ci placement` ne signale aucun problème `state`.**',
    refuse: 'refuse d\'aiguiller quand un problème porte `"kind": "state"` ou qu\'une ressource vaut `null`',
    localTrusted: '`local` compte toujours comme de confiance pour les secrets',
    pushRemote: 'nommé par son remote de push',
    four: "Quatre contraintes dures s'appliquent à toute politique"
  }
])('$name', ({ file, heading, anchor, fork, unplaced, absence, neverRecorded, unread, recordedBy, ownOnly, authoritative, refuse, localTrusted, pushRemote, four }) => {
  const page = read(file)
  const text = flat(file)

  it('has a section of its own for the constraints, linked from the introduction, the placement and the policy', () => {
    expect(page).toContain(`\n${heading}\n`)
    expect(page.split(anchor).length - 1).toBeGreaterThanOrEqual(3)
  })

  it('names each of the four constraints, as the code does, and says there are four', () => {
    expect(CI_CONSTRAINT_IDS).toHaveLength(4)
    for (const id of CI_CONSTRAINT_IDS) expect(page).toContain(`\`${id}\``)
    expect(text).toContain(four)
    // #1423: the fourth is stated in the section of the constraints itself, not only where the kit is explained
    const section = page.slice(page.indexOf(`\n${heading}\n`), page.indexOf('\n## ', page.indexOf(`\n${heading}\n`) + heading.length))
    expect(section).toContain('`runner-limits`')
  })

  it('says where a fork pull request runs, that the row is derived and never recorded, and how an unreadable visibility is read', () => {
    expect(text).toContain(fork)
    expect(text).toContain(neverRecorded)
    expect(text).toContain(unread)
    expect(page).toContain('from a fork')
  })

  it("says ci.placement.prReady is the placement of the project's own pull requests only, and where to read where a fork's run", () => {
    expect(text).toContain(ownOnly)
    expect(page).toContain('`forkPullRequests`')
  })

  it('says ci.placement is authoritative only while no state issue is reported, and that a reader refuses to route on one', () => {
    expect(text).toContain(authoritative)
    expect(text).toContain(refuse)
    expect(page).toContain('`sf ci placement --json`')
  })

  it('says the repository that is asked is the one the project pushes to, and that local counts as trusted for secrets', () => {
    expect(text).toContain(pushRemote)
    expect(text).toContain(localTrusted)
  })

  // #1425: `sf ci policy set-needs` writes it since, after the developer validated it: the page says which command records a need
  it('says what a kind needs is declared in ci.needs, that absence changes nothing, and which command records it', () => {
    expect(page).toContain('`ci.needs`')
    expect(text).toContain(absence)
    expect(text).toContain(recordedBy)
    for (const key of CI_NEEDS_KEYS) expect(page).toContain(`\`${key}\``)
    for (const platform of CI_PLATFORMS) expect(page).toContain(`\`${platform}\``)
    for (const arch of CI_ARCHES) expect(page).toContain(`\`${arch}\``)
    expect(CI_GITHUB_KEYS).toContain('trusted')
    expect(page).toContain('`trusted`')
    expect(page).toContain('`ci.resources.github.trusted`')
  })

  it('gives, in the example a person copies, a need that the reader accepts as it is', () => {
    const block = /```json\n("needs": \{[\s\S]*?\n\})\n```/.exec(page)?.[1]
    expect(block).toBeDefined()
    const reading = readCiNeeds({ ci: JSON.parse(`{${block}}`) })
    expect(reading.issues).toEqual([])
    expect(reading.needs).toEqual({ release: { secrets: true, platform: 'macos', arch: 'arm64' } })
  })

  it('keeps the first example of the resources one the reader accepts, with github.trusted still optional', () => {
    const block = /```json\n("resources": \{[\s\S]*?\n\})\n```/.exec(page)?.[1]
    expect(block).toBeDefined()
    const reading = readCiResources({ ci: JSON.parse(`{${block}}`) })
    expect(reading.issues).toEqual([])
  })

  it('shows what the preview says when a constraint moved a kind, and when none can be placed, with the exit 2', () => {
    expect(page).toContain('constraint: secrets-trusted: this work needs secrets, and mac-mini is not trusted; moved from mac-mini')
    expect(page).toContain('unplaced: secrets-trusted:')
    expect(text).toContain(unplaced)
    expect(page).toContain('sf ci policy set: not written:')
    expect(page).toContain('then run it again.')
  })

  it('lists the refusal of a kind no resource can take among the reasons of exit 2, and still two exit code rows', () => {
    const rows = page.split('\n').filter((line) => /^\| `(1|2)` /.test(line))
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.startsWith('| `2`'))).toMatch(/policy set/)
    expect(rows.find((row) => row.startsWith('| `2`'))).toMatch(/no resource can take|aucune ressource ne peut prendre/)
  })

  it('says the JSON carries the needs, the context and the fork row, and that a resource may be null', () => {
    for (const key of ['needs', 'context', 'forkPullRequests']) expect(page).toContain(`\`${key}\``)
    expect(page).toContain('`null`')
  })
})

describe.each([
  ['the manifest schema page the harness installs', '.claude/docs/manifest-schema.md'],
  ['the manifest schema page the scaffold ships', 'scaffolds/docs/manifest-schema.md']
])('the hard constraints in %s', (_name, file) => {
  const page = read(file)
  const text = flat(file)

  it('lists ci.needs and ci.resources.github.trusted among the keys, with the read snippets that default to no', () => {
    expect(page).toContain('`ci.needs.<kind>`')
    expect(page).toContain('`ci.resources.github.trusted`')
    expect(page).toContain(`jq -r '.ci.needs.release.secrets // false'`)
    expect(page).toContain(`jq -r '.ci.resources.github.trusted // false'`)
  })

  // #1425: `sf ci policy set-needs` writes these keys since, on the developer's validation
  it('says that absence means no need, which command writes these keys, and that the manifest records the placement as resolved', () => {
    expect(text).toContain('**Absent means no need**')
    expect(text).toContain("`sf ci policy set-needs`, on the developer's validation")
    expect(text).toContain('The placement the manifest records is the one resolved with these constraints')
  })

  it('says where the schema and the reader part on the constraints', () => {
    expect(text).toContain('The schema and the reader do not run the same checks here')
  })

  it('says a fork of a public repository runs on GitHub-hosted runners, and that an unreadable repository is public', () => {
    expect(text).toContain('runs on GitHub-hosted runners only')
    expect(text).toContain('treated as public')
  })

  it('says ci.placement.prReady is the placement of the own pull requests only: a fork never follows it, and the fork row is read from sf ci placement --json', () => {
    expect(text).toContain("**`ci.placement.prReady` is the placement of the project's own pull requests only.**")
    expect(text).toContain('always runs on GitHub-hosted runners, whatever is recorded')
    expect(text).toContain('never written to the manifest')
    expect(text).toContain('`forkPullRequests`')
    expect(text).toContain('never from `ci.placement.prReady`')
  })

  it('says ci.placement is authoritative only while sf ci placement reports no state issue, and what a reader that routes work does', () => {
    expect(text).toContain('**`ci.placement` is authoritative only while `sf ci placement` reports no `state` issue.**')
    expect(text).toContain('`sf ci placement --json`')
    expect(text).toContain('refuses to route when an issue has `"kind": "state"` or a resource is `null`')
  })

  it('says local always counts as trusted for secrets, and in a team it is whichever computer drives the ticket', () => {
    expect(text).toContain('`local` always counts as trusted for secrets')
    expect(text).toContain('whichever computer drives the ticket')
  })
})

describe.each(['.claude/docs/exit-codes.md', 'scaffolds/docs/exit-codes.md'])('the exit codes of the hard constraints in %s', (file) => {
  it('says that a kind no resource can take is a refusal of policy set, with --yes and with --dry-run', () => {
    const text = flat(file)
    expect(text).toContain('a kind of work that no resource can take under the hard constraints')
    expect(text).toContain('with `--yes` and with `--dry-run` as well')
    expect(text).toContain('#1415 and #1416')
  })
})

describe.each([
  ['the CLI page of sf workflow', 'docs/cli/sf-workflow.md', '(/cli/sf-ci#constraints)'],
  ['the French CLI page of sf workflow', 'docs/fr/cli/sf-workflow.md', '(/fr/cli/sf-ci#contraintes)']
])('the validation of the hard constraints in %s', (_name, file, link) => {
  it('links to the constraints, and lists ci.needs among what it reports', () => {
    const page = read(file)
    expect(page).toContain(link)
    expect(page).toContain('`needs`')
  })
})
