import chalk from 'chalk'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { EVENTS_LIMIT_DEFAULT, EVENTS_LIMIT_MAX, EVENTS_VERSION, eventsLines, readEvents } from '../../../ci/events'
import {
  EXECUTOR_EVENT_ACTIONS,
  EXECUTOR_EVENT_TYPES,
  EXECUTOR_EVENT_VERSION,
  EXECUTOR_JOURNAL_FILE,
  EXECUTOR_MAX_BYTES,
  EXECUTOR_MAX_LINE_LENGTH,
  EXECUTOR_MAX_LINES
} from '../../../ci/executor-journal'
import { CI_KINDS } from '../../../ci/kinds'
import { readCiPlacement } from '../../../ci/placement'
import { placementJson } from '../../../ci/placement-view'
import { CI_COMMITMENT_KEYS, CI_MACHINE_KEYS, CI_WHEN_BUSY, readCiResources } from '../../../ci/resources'

// #1423 (FR-CIP-008, AC-1 and AC-2) — the contract of an executor is documented where a person who writes one looks for it, in English and in French: the page of
// `sf ci`. What an executor reads (a machine as `sf ci resources list --json` gives it, and `kinds[].allowed` of `sf ci placement --json`) and what it writes (the
// journal) are held to the code: the JSON a page gives is what the code gives for the same manifest, the text of `sf ci events` is what it prints, and the two languages
// state the same facts. A contract that a page states and the code no longer gives fails here, and not in an executor.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
const flat = (text: string) => text.replace(/\s+/g, ' ')

const PAGES = [
  {
    name: 'the CLI page of sf ci',
    file: 'docs/cli/sf-ci.md',
    executor: '## For an executor',
    events: '## Executor events',
    never: ['**SaaSFoundryAI never starts an executor, never writes its journal and never contacts a machine for it**', '**without ever reading the journal**'],
    nothing: ['No executor has recorded anything here', '**nothing about what happened on the machines you lend**'],
    reschedule: ['**A reschedule is not a move.**', 'The placement is unchanged'],
    versions: ['stays at **version 1**', '(`eventsVersion`: 1)'],
    words: { neverLocal: 'never `local`', characters: 'characters', lines: 'lines', limit: (max: number, def: number) => `from 1 to ${max} (default ${def})`, colon: ':' }
  },
  {
    name: 'the French CLI page of sf ci',
    file: 'docs/fr/cli/sf-ci.md',
    executor: '## Pour un exécuteur',
    events: "## Événements de l'exécuteur",
    never: ["**SaaSFoundryAI ne lance jamais d'exécuteur, n'écrit jamais son journal et ne contacte jamais une machine pour lui**", '**sans jamais lire le journal**'],
    nothing: ['No executor has recorded anything here', "**rien de ce qui s'est passé sur les machines que vous prêtez**"],
    reschedule: ["**Une replanification n'est pas un déplacement.**", 'le placement est inchangé'],
    versions: ['reste en **version 1**', '(`eventsVersion` : 1)'],
    words: { neverLocal: 'jamais `local`', characters: 'caractères', lines: 'lignes', limit: (max: number, def: number) => `de 1 à ${max} (${def} par défaut)`, colon: ' :' }
  }
]

/** The section of a page: from its heading to the next heading of the same level. */
function sectionOf(page: string, heading: string): string {
  const from = page.indexOf(`\n${heading}\n`)
  if (from < 0) throw new Error(`no section ${heading}`)
  const next = page.indexOf('\n## ', from + heading.length)
  return page.slice(from, next < 0 ? undefined : next)
}
const blocks = (section: string, language: string): string[] => [...section.matchAll(new RegExp('```' + language + '\\n([\\s\\S]*?)\\n```', 'g'))].map((match) => match[1])

// the project the examples of the pages are about: a Mac an executor drives, a Linux box that is not trusted, and release builds that need secrets
const MAC = {
  label: 'mac-mini',
  platform: 'macos',
  arch: 'arm64',
  trusted: true,
  commitment: {
    maxCores: 4,
    maxMemoryGb: 8,
    maxDiskGb: 40,
    windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }],
    timezone: 'Europe/Paris',
    lowPriority: true,
    maxLoadPerCore: 0.7,
    protect: [{ label: 'blog', maxResponseMs: 800 }],
    whenBusy: 'next'
  },
  via: 'executor'
}
const CI = {
  needs: { release: { secrets: true } },
  placement: { agentTests: 'local', prReady: 'mac-mini', nightly: 'github', release: 'mac-mini' },
  resources: { github: {}, local: {}, machines: [MAC, { label: 'builder', platform: 'linux', trusted: false }] }
}
const manifest = { version: '1.6.0', structure: 'cli', projectName: 'p', ci: CI }

describe.each(PAGES)('the contract of an executor in $name', ({ file, executor, events, never, nothing, reschedule, versions, words }) => {
  const page = read(file)
  const section = sectionOf(page, executor)
  const text = flat(section)

  it('has a section for an executor and one for the events, and the usage line of the command', () => {
    expect(page).toContain(`\n${executor}\n`)
    expect(page).toContain(`\n${events}\n`)
    expect(page.split('\n').filter((line) => line === 'sf ci events [--machine <label>] [--since <date>] [--limit <n>] [--json]').length).toBe(2)
    expect(page.split('\n').some((line) => line.startsWith('| `events` '))).toBe(true)
    expect(page).toContain('sf ci events --machine mac-mini --since 2026-12-01')
    expect(page).toContain('sf ci machine commit mac-mini --when-busy next --dry-run')
  })

  it('says what SaaSFoundryAI does not do for an executor: it starts none, writes no journal, and never reads one to place work', () => {
    for (const sentence of never) expect(flat(page)).toContain(sentence)
  })

  it('gives, as the declaration of a machine, what sf ci resources list --json gives for it', () => {
    const [machine] = blocks(section, 'json')
    const reading = readCiResources(manifest)
    expect(reading.issues).toEqual([])
    expect(JSON.parse(machine)).toEqual(reading.machines[0])
    // every key a commitment can hold is in it, and every key a machine can hold but the arch and the way it is driven is explained
    expect(Object.keys(JSON.parse(machine).commitment).sort()).toEqual([...CI_COMMITMENT_KEYS].sort())
    for (const key of [...CI_COMMITMENT_KEYS, 'trusted', 'via']) expect(text).toContain(`\`${key}\``)
    for (const key of CI_MACHINE_KEYS) expect(page).toContain(`\`${key}\``)
  })

  it('gives, as kinds[].allowed, what sf ci placement --json gives for the same project, and the fork row under the fork rule', () => {
    const [, kinds] = blocks(section, 'json')
    const reading = readCiPlacement(manifest, { context: { visibility: 'public' } })
    expect(reading.issues).toEqual([])
    const json = placementJson(reading) as { kinds: { kind: string; resource: string | null; allowed: string[] }[]; forkPullRequests: { allowed: string[] } | null }
    expect(JSON.parse(kinds).kinds).toEqual(json.kinds.map(({ kind, resource, allowed }) => ({ kind, resource, allowed })))
    expect(JSON.parse(kinds).kinds.map((one: { kind: string }) => one.kind)).toEqual([...CI_KINDS])
    expect(json.forkPullRequests?.allowed).toEqual(['github'])
    expect(text).toContain('`["github"]`')
    // never this computer, whatever the kind is placed on, and the page says so
    expect(JSON.stringify(json.kinds.map((one) => one.allowed))).not.toContain('local')
    expect(json.kinds.find((one) => one.kind === 'agentTests')?.resource).toBe('local')
    expect(text).toContain(words.neverLocal)
  })

  it('says what whenBusy does: wait is the default, next goes no further than kinds[].allowed, never back up the list, never to this computer', () => {
    for (const word of CI_WHEN_BUSY) expect(text).toContain(`\`${word}\``)
    expect(text).toContain('kinds[].allowed')
    expect(text).toContain('`rescheduled`')
  })

  it('says that a rescheduled job is not a move of its kind, and that placement never reads the journal', () => {
    for (const sentence of reschedule) expect(flat(page)).toContain(sentence)
  })

  it('says what is said when there is no journal, and that the versions stay', () => {
    for (const sentence of nothing) expect(flat(page)).toContain(sentence)
    for (const sentence of versions) expect(flat(page)).toContain(sentence)
    expect(text).toContain('`resourcesVersion`')
    expect(text).toContain('`placementVersion`')
  })

  it('names the file, the version and the closed sets of the journal, and its limits, as the code holds them', () => {
    const journal = flat(page)
    expect(journal).toContain(`.git/saasfoundry/${EXECUTOR_JOURNAL_FILE}`)
    expect(journal).toContain(`"v": ${EXECUTOR_EVENT_VERSION}`)
    for (const type of EXECUTOR_EVENT_TYPES) expect(journal).toContain(`\`${type}\``)
    for (const action of EXECUTOR_EVENT_ACTIONS) expect(journal).toContain(`\`${action}\``)
    for (const kind of CI_KINDS) expect(journal).toContain(`\`${kind}\``)
    expect(journal).toContain(`${EXECUTOR_MAX_LINE_LENGTH} ${words.characters}`)
    expect(journal).toContain(`${EXECUTOR_MAX_LINES} ${words.lines}`)
    expect(journal).toContain(`${EXECUTOR_MAX_BYTES / 1024 / 1024} MiB`)
    expect(journal).toContain('src/ci/executor-journal.ts')
  })

  it('names the options of sf ci events, its limits and its JSON, as the code holds them', () => {
    const section = flat(sectionOf(page, events))
    for (const option of ['--machine', '--since', '--limit', '--json']) expect(section).toContain(`\`${option}\``)
    expect(section).toContain(words.limit(EVENTS_LIMIT_MAX, EVENTS_LIMIT_DEFAULT))
    expect(section).toContain(`\`eventsVersion\`${words.colon} ${EVENTS_VERSION}`)
    for (const key of ['journal', 'filters', 'total', 'events', 'placementUnchanged', 'outsideAllowed', 'againstDeclaration', 'crossed', 'done', 'todo']) {
      expect(section).toContain(`\`${key}\``)
    }
    expect(section).toContain('**PARTIAL**')
  })
})

describe('the text that sf ci events prints, as the pages give it', () => {
  const level = chalk.level
  let dir: string
  beforeAll(() => {
    chalk.level = 0
    dir = mkdtempSync(join(tmpdir(), 'sf-ci-events-docs-'))
  })
  afterAll(() => {
    chalk.level = level
    rmSync(dir, { recursive: true, force: true })
  })

  it('is the example of both pages, for a Mac that sends its job on and a site that crossed its threshold', async () => {
    writeFileSync(join(dir, '.saasfoundry.json'), JSON.stringify(manifest))
    mkdirSync(join(dir, 'saasfoundry'))
    const journal = join(dir, 'saasfoundry', EXECUTOR_JOURNAL_FILE)
    writeFileSync(
      journal,
      [
        { v: 1, at: '2026-12-03T02:14:00Z', machine: 'mac-mini', type: 'breach', commitment: 'maxCores', job: 'unit', action: 'rescheduled', to: 'github', kind: 'agentTests' },
        { v: 1, at: '2026-12-04T03:00:00Z', machine: 'builder', type: 'incident', site: 'blog' }
      ]
        .map((line) => JSON.stringify(line))
        .join('\n') + '\n'
    )
    const lines = eventsLines(await readEvents(dir, {}, { journal }))
    for (const [file, heading] of [
      ['docs/cli/sf-ci.md', '## Executor events'],
      ['docs/fr/cli/sf-ci.md', "## Événements de l'exécuteur"]
    ]) {
      const [example] = blocks(sectionOf(read(file), heading), 'text')
      expect(example.split('\n')).toEqual(lines)
    }
  })
})

describe('the two pages of the contract of an executor say the same', () => {
  const en = read('docs/cli/sf-ci.md')
  const fr = read('docs/fr/cli/sf-ci.md')

  it('give the same JSON, the same example of what sf ci events prints and the same commands', () => {
    expect(blocks(sectionOf(fr, '## Pour un exécuteur'), 'json')).toEqual(blocks(sectionOf(en, '## For an executor'), 'json'))
    expect(blocks(sectionOf(fr, "## Événements de l'exécuteur"), 'text')).toEqual(blocks(sectionOf(en, '## Executor events'), 'text'))
    expect(blocks(sectionOf(fr, "## Événements de l'exécuteur"), 'bash')).toEqual(blocks(sectionOf(en, '## Executor events'), 'bash'))
  })

  it('give the same keys of the journal in the same order, with the keys that were added to version 1', () => {
    const keys = (page: string, heading: string) =>
      sectionOf(page, heading)
        .split('\n')
        .filter((line) => /^\| `(v|at|machine|type|commitment|site|job|action|to|kind)` /.test(line))
        .map((line) => line.split('|')[1].trim())
    expect(keys(fr, "## Rapport d'usage")).toEqual(keys(en, '## Usage report'))
    expect(keys(en, '## Usage report')).toEqual(['`v`', '`at`', '`machine`', '`type`', '`commitment`', '`site`', '`job`', '`action`', '`to`', '`kind`'])
  })
})
