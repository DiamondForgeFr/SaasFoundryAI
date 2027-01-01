import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { LINE_USAGE, MAX_TIMEOUT_SECONDS } from '../../../commands/workflow-line'
import { DEFAULT_MILESTONE_TIMEOUT_MS, MILESTONE_UNAVAILABLE } from '../../../lines/milestones'
import { LINES_MILESTONES_SOURCES, LINES_SCHEMA_VERSION, LINE_ISSUES, LINE_KINDS, STRAY_REASONS } from '../../../lines/resolve'

// #1433 (FR-LINES-002) — `sf workflow line list` is documented in the workflow system guide and in the CLI reference, in
// English and in French: the lines, their order, the codes of the issues with their severity, the fields of the JSON report
// and the exit codes. What a person reads and what the resolver prints cannot disagree without this failing.

const root = resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
const schema = JSON.parse(read('schemas/lines.schema.json'))

/** The text under `heading`, up to the next heading of its level or above. */
function section(page: string, heading: string): string {
  const start = page.indexOf(`\n${heading}\n`)
  if (start === -1) throw new Error(`no section ${heading}`)
  const body = page.slice(start + heading.length + 2)
  const level = heading.match(/^#+/)![0].length
  const end = body.search(new RegExp(`\\n#{1,${level}} `))
  return end === -1 ? body : body.slice(0, end)
}

/** The cells of every table row of a section, trimmed, the header and the separator included. */
const rows = (text: string): string[][] =>
  text
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim())
    )

/** The row whose first cell is exactly `first`. */
function rowOf(text: string, first: string): string[] {
  const found = rows(text).find((cells) => cells[0] === first)
  if (found === undefined) throw new Error(`no table row for ${first}`)
  return found
}

/** The options of `sf workflow line list`, the first line of its usage in this order. */
const OPTIONS = ['--json', '--no-network', '--fetch', '--timeout']

/** What a cell puts between backticks, in order. */
const tokens = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1])

const GUIDES = [
  { name: 'the workflow system guide', file: 'docs/guide/workflow-system.md', heading: '### Finding the lines', after: '### Line settings' },
  { name: 'the French workflow system guide', file: 'docs/fr/guide/workflow-system.md', heading: '### Trouver les lignes', after: '### Réglages des lignes' }
]

const REFERENCES = [
  { name: 'the sf workflow reference', file: 'docs/cli/sf-workflow.md', heading: '### Finding the lines (`line list`)', link: '(/guide/workflow-system#finding-the-lines)' },
  { name: 'the French sf workflow reference', file: 'docs/fr/cli/sf-workflow.md', heading: '### Trouver les lignes (`line list`)', link: '(/fr/guide/workflow-system#trouver-les-lignes)' }
]

describe.each(GUIDES)('the lines in $name', ({ file, heading, after }) => {
  const page = read(file)
  const text = section(page, heading)

  it('has a section of its own, right after the line settings it reads', () => {
    expect(page.indexOf(`\n${after}\n`)).toBeGreaterThan(-1)
    expect(page.indexOf(`\n${heading}\n`)).toBeGreaterThan(page.indexOf(`\n${after}\n`))
    expect(text.length).toBeGreaterThan(0)
  })

  it('names every kind of line, with its branch', () => {
    const named = rows(text).filter((cells) => LINE_KINDS.some((kind) => cells[0] === `\`${kind}\``))
    expect(named.map((cells) => tokens(cells[0])[0])).toEqual([...LINE_KINDS])
    expect(rowOf(text, '`release`')[1]).toContain('rc-{version}')
    expect(rowOf(text, '`milestone`')[1]).toContain('milestone/{version}')
    expect(rowOf(text, '`stream`')[1]).toContain('stream/{name}')
  })

  it('lists every issue code with the severity the resolver gives it, and no other code', () => {
    const codes = rows(text).filter((cells) => /^`[a-z]+(-[a-z]+)+`$/.test(cells[0]))
    expect(codes.map((cells) => tokens(cells[0])[0]).sort()).toEqual(Object.keys(LINE_ISSUES).sort())
    for (const [code, severity] of Object.entries(LINE_ISSUES)) {
      expect(rowOf(text, `\`${code}\``)[1]).toMatch(new RegExp(`^\`${severity}\``))
    }
  })

  it('says a release line conflict is only a warning when the milestones were not read', () => {
    expect(tokens(rowOf(text, '`release-line-conflict`')[1])).toEqual(['error', 'warning'])
  })

  it('names the reasons of a stray branch and the ways the milestones may not be read', () => {
    for (const reason of STRAY_REASONS) expect(text).toContain(`\`${reason}\``)
    for (const reason of MILESTONE_UNAVAILABLE) expect(text).toContain(`\`${reason}\``)
    expect(LINES_MILESTONES_SOURCES).toEqual(['read', ...MILESTONE_UNAVAILABLE])
    expect(rowOf(text, '`sources`')[2]).toContain('`read`')
  })

  it('says what an unconfirmed line is, and that the report holds it', () => {
    expect(text).toContain('"confirmed": false')
    expect(text).toContain('`sources.milestones`')
  })

  it.each([
    ['report', schema.properties],
    ['sources', schema.properties.sources.properties],
    ['line', schema.definitions.line.properties],
    ['line.milestone', schema.definitions.milestone.properties],
    ['line.stream', schema.definitions.stream.properties],
    ['issue', schema.definitions.issue.properties]
  ])('gives the fields of %s as the schema publishes them', (object, properties) => {
    expect(tokens(rowOf(text, `\`${object}\``)[1])).toEqual(Object.keys(properties))
  })

  it('names the schema, its version, and the four options', () => {
    expect(text).toContain('`schemas/lines.schema.json`')
    expect(text).toContain(`\`schemaVersion\` ${LINES_SCHEMA_VERSION}`)
    for (const option of OPTIONS) expect(text).toContain(`\`${option}\``)
  })

  it('gives the time each call may take, as the command does', () => {
    expect(text).toContain(`\`--timeout\` (${DEFAULT_MILESTONE_TIMEOUT_MS / 1000}`)
    expect(text).toContain(`${MAX_TIMEOUT_SECONDS}`)
    expect(text).toContain('sf workflow line list --timeout 60')
  })

  it('says what the table does with a control character, and that it never does it to the JSON', () => {
    expect(text).toContain('`?`')
    expect(text).toContain('`--no-network`')
  })

  it('says the duplicate milestone is an error with two open milestones and a warning with a closed one', () => {
    expect(tokens(rowOf(text, '`milestone-duplicate-version`')[1])).toEqual(['error', 'warning'])
  })

  it('gives the three exit codes, and says the report is still printed for 2', () => {
    for (const code of ['0', '1', '2']) expect(rowOf(text, `\`${code}\``)).toHaveLength(2)
    expect(rowOf(text, '`2`')[1]).toContain('`error`')
  })
})

describe.each(REFERENCES)('the line list command in $name', ({ file, heading, link }) => {
  const page = read(file)
  const text = section(page, heading)

  it('is listed among the subcommands, with its options', () => {
    const [, description] = rowOf(page, '`line list`')
    for (const option of OPTIONS) expect(description).toContain(`\`${option}\``)
  })

  it('gives the usage the command prints', () => {
    expect(text).toContain(LINE_USAGE.split('\n')[0].replace('Usage: ', ''))
  })

  it('documents each option and each exit code', () => {
    for (const option of OPTIONS) expect(tokens(rowOf(text, `\`${option}\``)[0])).toEqual([option])
    for (const code of ['0', '1', '2']) expect(rowOf(text, `\`${code}\``)).toHaveLength(2)
  })

  it('gives the bounds of --timeout as the command has them', () => {
    expect(rowOf(text, '`--timeout`')[1]).toContain(`${DEFAULT_MILESTONE_TIMEOUT_MS / 1000}`)
    expect(rowOf(text, '`--timeout`')[1]).toContain(`${MAX_TIMEOUT_SECONDS}`)
  })

  it('names the two calls it makes to the ticket tool, and what MoltenTerm does with --no-network', () => {
    expect(text).toContain('milestone list --state open --json')
    expect(text).toContain('`--state closed`')
    expect(text).toContain('MoltenTerm')
    expect(text).toContain('`--no-network`')
  })

  it('points to the guide for the rules, the fields and the codes', () => {
    expect(text).toContain(link)
  })
})
