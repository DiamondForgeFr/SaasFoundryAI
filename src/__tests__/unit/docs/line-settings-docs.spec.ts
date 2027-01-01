import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { DEFAULT_LINE_LAND, DEFAULT_LINE_SYNC, DEFAULT_MILESTONE_BRANCH, DEFAULT_STREAM_BRANCH, LINE_LAND_MODES, LINE_SYNC_MODES } from '../../../lines/settings'

// #1432 (FR-LINES-001, AC-3) — the line settings are documented in the manifest schema page and in the workflow system
// guide, in English and in French, with the keys, the values and the defaults the reader applies. The page a person reads
// and the code that reads the manifest cannot disagree without this failing.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')

const PAGES = [
  { name: 'the manifest schema page the harness installs', file: '.claude/docs/manifest-schema.md', heading: '## Line settings', none: 'none' },
  { name: 'the manifest schema page the scaffold ships', file: 'scaffolds/docs/manifest-schema.md', heading: '## Line settings', none: 'none' },
  { name: 'the workflow system guide', file: 'docs/guide/workflow-system.md', heading: '### Line settings', none: 'none' },
  { name: 'the French workflow system guide', file: 'docs/fr/guide/workflow-system.md', heading: '### Réglages des lignes', none: 'aucun' }
]

/** The cells of the table row of a key, trimmed: key, values, default, what it sets. */
function rowOf(page: string, key: string): string[] {
  const line = page.split('\n').find((candidate) => candidate.startsWith(`| \`${key}\``))
  if (line === undefined) throw new Error(`no table row for ${key}`)
  return line
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim())
}

describe.each(PAGES)('the line settings in $name', ({ file, heading, none }) => {
  const page = read(file)

  it('has a section of its own', () => {
    expect(page).toContain(`\n${heading}\n`)
  })

  it.each([
    ['workflow.lines.sync', LINE_SYNC_MODES, DEFAULT_LINE_SYNC],
    ['workflow.lines.land', LINE_LAND_MODES, DEFAULT_LINE_LAND]
  ])('gives the values and the default of %s as the reader applies them', (key, modes, fallback) => {
    const [, values, defaultCell] = rowOf(page, key)
    for (const mode of modes) expect(values).toContain(`\`${mode}\``)
    expect(defaultCell).toBe(`\`${fallback}\``)
  })

  it.each([
    ['workflow.branchNaming.milestone', '{version}', DEFAULT_MILESTONE_BRANCH],
    ['workflow.branchNaming.stream', '{name}', DEFAULT_STREAM_BRANCH]
  ])('gives the placeholder and the default of %s as the reader applies them', (key, placeholder, fallback) => {
    const [, values, defaultCell] = rowOf(page, key)
    expect(values).toContain(`\`${placeholder}\``)
    expect(defaultCell).toBe(`\`${fallback}\``)
  })

  it('says there is no stream by default, and names the fields of a stream', () => {
    const [, values, defaultCell] = rowOf(page, 'workflow.lines.streams')
    expect(defaultCell).toBe(none)
    for (const field of ['name', 'label', 'milestones']) expect(values).toContain(field)
  })

  it('says that a release line stays rc-{version}', () => {
    expect(page).toContain('rc-{version}')
  })
})

describe('the line settings and the migration framework', () => {
  it('say in the manifest schema page that adding the keys needs no migration', () => {
    expect(read('.claude/docs/manifest-schema.md')).toContain('needs no migration')
  })
})
