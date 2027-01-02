import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import Ajv from 'ajv'

import { renderStoryTicketBody } from '../../../builders/srs/templates/tickets/story.tpl'
import { mergeBody, parseBody } from '../../../security/blocker/ticket/body'
import { appendStoryMarker, freshStory, markerOf, parseStoryBody } from '../../../srs/story-body'
import { spawnSync } from '../../helpers/bounded-child'
import fromJira from '../../fixtures/adf/from-jira.json'
import cases from '../../fixtures/adf/markdown.json'
import records from '../../fixtures/adf/records.json'
import schema from '../../fixtures/adf/schema.json'

/**
 * The text converter of the Jira adapter (#1578): `lib/adf.jq` turns Markdown into ADF and back. Every ADF it writes, whatever the text, is checked against
 * a trimmed copy of the public schema (fixtures/adf/schema.json says where it comes from). `npm run test:jq-compat` runs this file again under the jq of
 * the GitHub runner.
 */
const ROOT = path.resolve(__dirname, '../../../..')
const LIB = path.join(ROOT, 'scaffolds/skills-templates/tools/jira/lib')
const WORKFLOW = path.join(ROOT, 'scaffolds/skills-templates/workflow')

interface Node {
  type: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: { type: string; attrs?: Record<string, unknown> }[]
  content?: Node[]
}
interface Trip {
  adf: Node
  /** N(x), the Markdown read back. */
  normal: string
  /** N(N(x)). */
  again: string
}

let inputs: string
beforeAll(() => {
  inputs = mkdtempSync(path.join(tmpdir(), 'sf-jira-adf-input-'))
})
afterAll(() => rmSync(inputs, { recursive: true, force: true }))

/**
 * The milliseconds of the line `cpu <user> <system>` that bash wrote. The decimal mark is the one of the locale, and bash 5.3 writes a time it rounds up to
 * the next second as `0.:00`, for 1.000: a digit that holds ten.
 */
function cpuOf(stderr: string): number {
  const spent = /^cpu (\d+)[.,](\d{3}|:00) (\d+)[.,](\d{3}|:00)$/m.exec(stderr)
  if (!spent) throw new Error(`No time of jq in ${JSON.stringify(stderr.slice(0, 200))}`)
  const ms = (seconds: string, rest: string): number => Number(seconds) * 1000 + (rest === ':00' ? 1000 : Number(rest))
  return ms(spent[1], spent[2]) + ms(spent[3], spent[4])
}

// The input is a file: on macOS, the spawnSync of Node sometimes never ends a stdin of about 9 KB, and jq then waits for the rest of it for ever.
function jq<T>(filter: string, input: string): T {
  const file = path.join(inputs, 'input.json')
  writeFileSync(file, input)
  const args = ['-c', '-L', LIB, `include "adf"; ${filter}`, file]
  const options = { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 } as const
  const result = jqCpuMs === null ? spawnSync('jq', args, options) : spawnSync('bash', ['-c', 'TIMEFORMAT="cpu %U %S"; time jq "$@"', 'bash', ...args], options)
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`jq exited ${result.status}: ${result.stderr.slice(0, 2000)}`)
  if (jqCpuMs !== null) {
    jqCpuMs += cpuOf(result.stderr)
  }
  return JSON.parse(result.stdout) as T
}

/** What the calls of jq under measure spent so far; null when nothing is measured. */
let jqCpuMs: number | null = null
/** The processor time, in milliseconds, of the calls of jq that `work` makes: the clock on the wall also counts what the rest of the machine does (#1655). */
function jqCpuOf(work: () => void): number {
  jqCpuMs = 0
  try {
    work()
    return jqCpuMs
  } finally {
    jqCpuMs = null
  }
}

const TRIP = '(to_adf) as $adf | ($adf | to_markdown) as $normal | {adf: $adf, normal: $normal, again: ($normal | to_adf | to_markdown)}'
const trips = (texts: string[]): Trip[] => jq<Trip[]>(`map(${TRIP})`, JSON.stringify(texts))
const trip = (text: string): Trip => trips([text])[0]
const toMarkdown = (adf: unknown): string => jq<string>('to_markdown', JSON.stringify(adf))

const valid = new Ajv({ strict: false }).compile(schema)
function expectValid(adf: unknown, of: string): void {
  if (!valid(adf)) throw new Error(`${JSON.stringify(of.slice(0, 300))} gives an ADF the schema refuses: ${JSON.stringify(valid.errors?.slice(0, 3))}\n${JSON.stringify(adf).slice(0, 1000)}`)
}

/** The text of every node and what its attributes say, the address of a link once however many nodes it covers. */
function textOf(node: Node, before?: Node): string {
  const address = (of?: Node): unknown => of?.marks?.find((mark) => mark.type === 'link')?.attrs?.href
  const own = (node.text ?? '') + (address(node) === address(before) ? '' : (address(node) ?? ''))
  // The number Jira shows before each item of a numbered list is text too.
  const number = (index: number): string => (typeof node.attrs?.order === 'number' ? String(node.attrs.order + index) : '')
  return own + (node.attrs?.language ?? '') + (node.content ?? []).map((child, index, all) => number(index) + textOf(child, all[index - 1])).join('')
}
/** The characters of a text that are never Markdown, sorted: the converter may move the Markdown around them, never lose one. */
const letters = (text: string): string => [...text.replace(/[\s*`[\]()>#+.~_-]/g, '')].sort().join('')

function kinds(node: Node): string[] {
  return [node.type, ...(node.marks ?? []).map((mark) => mark.type), ...(node.content ?? []).flatMap(kinds)]
}

describe('Markdown to ADF', () => {
  const rows = cases.map((row) => ({ ...row, text: row.markdown.join('\n'), normal: (row.normal ?? row.markdown).join('\n') }))
  let results: Trip[]
  beforeAll(() => {
    results = trips(rows.map(({ text }) => text))
  })

  it.each(rows.map((row, index) => [row.name, row, index] as const))('%s', (_name, row, index) => {
    expect(results[index].adf).toEqual({ version: 1, type: 'doc', content: row.adf })
    expect(results[index].normal).toBe(row.normal)
    expect(results[index].again).toBe(row.normal)
    expectValid(results[index].adf, row.text)
  })

  it('writes an empty document for no text at all', () => {
    expect(jq('to_adf', 'null')).toEqual({ version: 1, type: 'doc', content: [] })
    expect(trip('').adf).toEqual({ version: 1, type: 'doc', content: [] })
    expect(trip(' \n\t\n').adf).toEqual({ version: 1, type: 'doc', content: [] })
  })
})

describe('the texts the harness writes', () => {
  const texts = Object.entries(records).map(([name, lines]) => [name, lines.join('\n')] as const)

  it.each(texts)('gives the %s back as it was', (_name, text) => {
    const { adf, normal, again } = trip(text)
    expect(normal).toBe(text)
    expect(again).toBe(text)
    expectValid(adf, text)
  })

  it.each(['statuses-solo/3-ai-testing.md', 'statuses/4-ai-testing.md'])('gives the test report template of %s back as it was, its table a code block in Jira only', (file) => {
    const template = /```markdown\n(## Test report[\s\S]*?)\n```/.exec(readFileSync(path.join(WORKFLOW, file), 'utf8'))?.[1] as string
    const { adf, normal, again } = trip(template)
    const table = (template.match(/^\|.*(?:\n\|.*)*/m) as RegExpMatchArray)[0]
    expect(normal).toBe(template)
    expect(again).toBe(normal)
    expect(adf.content).toContainEqual({ type: 'codeBlock', content: [{ type: 'text', text: table }] })
    expectValid(adf, template)
  })

  it('gives every section of a Story back, the criteria as a table and an address as itself', () => {
    const fr = { id: 'FR-DEMO-004', title: 'Export the rows', description: 'Let a team export its `rows`.' }
    const spec = {
      fr,
      frPageUrl: 'https://example.com/fr-demo-004',
      mainSpecUrl: 'https://example.com/demo',
      urRefs: [{ id: 'UR-DEMO-001', narrative: 'As a member, I want my rows' }],
      acceptanceCriteria: [
        { id: 'AC-1', text: 'A file with `a|b` and **3 rows**', sourceFr: fr.id },
        { id: 'AC-2', text: 'Nothing to export:\nthe button is disabled' }
      ],
      dsRefs: [{ id: 'DS-DEMO-001', title: 'One file per export' }]
    }
    const body = appendStoryMarker(renderStoryTicketBody(spec), markerOf(freshStory(fr.id, { title: 'FR-DEMO-004: Export', spec, complexity: 'low' })))
    const { adf, normal, again } = trip(body)
    expect(body).toContain('\n| AC | Criterion | Source FR |\n| --- | --- | --- |\n')
    expect(normal).toBe(body.replace('[https://example.com/demo](https://example.com/demo)', 'https://example.com/demo'))
    expect(again).toBe(normal)
    expectValid(adf, body)
    const read = parseStoryBody(normal)
    expect(read.marker).toEqual(parseStoryBody(body).marker)
    for (const { heading, text } of parseStoryBody(body).sections) {
      if (heading !== 'Specifications') expect(read.sections).toContainEqual({ heading, text })
    }
  })

  it('gives the block of a shared blocker back with its rows and markers, so that a second run adds nothing', () => {
    const advisory = (id: string, version: string | null) => ({ id, package: '@scope/pkg|x', version, fixedVersion: '4.17.21', surface: 'shipped-runtime', location: 'web' })
    const addition = { advisories: [advisory('GHSA-aaaa-bbbb-cccc', '4.17.20'), advisory('GHSA-dddd-eeee-ffff', null)], pullRequests: [12, 14], earlier: [7] }
    const written = mergeBody('Text of a person.\n', addition)
    if (!written.ok) throw new Error(written.reason)
    const { adf, normal, again } = trip(written.body)
    // The only change is a blank line beside a marker line
    const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '')
    expect(lines(normal)).toEqual(lines(written.body))
    expect(again).toBe(normal)
    expectValid(adf, written.body)
    expect(parseBody(normal).rows).toHaveLength(2)
    expect(mergeBody(normal, addition)).toMatchObject({ ok: true, changed: false })
  })

  it('gives the empty record of a spike back, as workflow-cli.sh renders it', () => {
    const script = readFileSync(path.join(WORKFLOW, 'workflow-cli.sh'), 'utf8')
    const sections = /^SPIKE_SECTIONS=.*$/m.exec(script)?.[0] as string
    const functions = ['spike_section_hint', 'render_spike_record'].map((name) => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, 'm').exec(script)?.[0] as string)
    const rendered = spawnSync('/bin/bash', ['-c', [sections, ...functions, 'render_spike_record 1 "" "" "" ""'].join('\n')], { encoding: 'utf8' })
    expect(rendered.stderr).toBe('')
    const record = rendered.stdout.trimEnd()
    expect(record).toContain('### Decision')
    expect(trip(record).normal).toBe(record)
  })
})

describe('a table, which Jira holds as a block of code', () => {
  const TABLE = '| a | b |\n|---|---|\n| c | d |'
  const fenced = (text: string, language = ''): string => `\`\`\`${language}\n${text}\n\`\`\``

  // The two are one ADF, so the shorter one is the normal form
  it('comes back without a fence, whoever wrote one', () => {
    expect(trip(fenced(TABLE))).toEqual({ ...trip(TABLE), normal: TABLE, again: TABLE })
    const nested = `- one\n\n  ${TABLE.split('\n').join('\n  ')}\n\n> ${TABLE.split('\n').join('\n> ')}\n\n1. ${TABLE.split('\n').join('\n   ')}`
    expect(trip(nested)).toMatchObject({ normal: nested, again: nested })
  })

  it.each<[string, string]>([
    ['a language', fenced(TABLE, 'text')],
    ['a line after the table', fenced(`${TABLE}\nend`)],
    ['a blank line after it', fenced(`${TABLE}\n`)],
    ['a blank line before it', fenced(`\n${TABLE}`)],
    ['a line before it', fenced(`text\n${TABLE}`)],
    ['a shell pipe over one cell', fenced('cat f | sort | uniq\n---|')],
    ['more cells in the rule than in the first line', fenced('| a |\n|---|---|')],
    ['an escaped pipe that is no cell', fenced('| a \\| b |\n|---|---|')],
    ['two tables', fenced(`${TABLE}\n\n${TABLE}`)],
    ['no rule', fenced('| a | b |\n| c | d |')],
    ['a first line that opens a list', fenced(`- ${TABLE}`)],
    ['a first line that is a title', fenced(`# ${TABLE}`)],
    ['a row that opens a list', fenced(`${TABLE}\n- a | b`)],
    ['a table in a fence of its own', `\`\`\`\`\n${fenced(TABLE)}\n\`\`\`\``],
    ['a first line with spaces before it, in an item', `- ${fenced(`  ${TABLE}`).split('\n').join('\n  ')}`]
  ])('keeps the fence of a block of code with %s', (_name, text) => {
    expect(trip(text)).toMatchObject({ normal: text, again: text })
  })

  it.each([
    ['escaped pipes', '| a \\| b | c |\n| --- | --- |\n| `d\\|e` | f |'],
    ['no outer pipes', 'a | b\n--- | ---\nc | d'],
    ['an outer pipe on one side', '| a | b\n---|---|\nc | d'],
    ['an escaped pipe at the end', 'a | b \\|\n--- | ---'],
    ['rows shorter and longer than its first line', '| a | b |\n|---|---|\n| c |\n| d | e | f |']
  ])('comes back bare with %s', (_name, text) => {
    expect(trip(text)).toMatchObject({ normal: text, again: text })
    expect(trip(fenced(text)).normal).toBe(text)
  })

  it.each(['plain text', 'c/al', 'x'.repeat(31)])('keeps its fence in a block whose language is %s, which a fence cannot say', (language) => {
    const read = toMarkdown({ type: 'doc', content: [{ type: 'codeBlock', attrs: { language }, content: [{ type: 'text', text: TABLE }] }] })
    expect(read).toBe(fenced(TABLE))
  })

  it('keeps the fence of a table typed with tabs in Jira, which would not be one once written again', () => {
    const read = toMarkdown({ type: 'doc', content: [{ type: 'codeBlock', content: [{ type: 'text', text: `\t${TABLE}` }] }] })
    expect(read).toBe(fenced(`\t${TABLE}`))
  })

  it('stays the same text once written again, whatever is around it', () => {
    const next = random(4)
    const pieces = [TABLE, fenced(TABLE), `  ${TABLE}`, '- a', '  - b', '1. c', '> d', 'text', '', '', '# e', `- ${TABLE}`, `> ${TABLE}`, '| x |\n|---|', '   | y |', '```', '- ', '    ']
    const texts = Array.from({ length: 3000 }, () => Array.from({ length: 1 + next(7) }, () => ' '.repeat(2 * next(3)) + pieces[next(pieces.length)]).join('\n'))
    trips(texts).forEach(({ adf, normal, again }, index) => {
      expectValid(adf, texts[index])
      if (again !== normal) throw new Error(`Not stable: ${JSON.stringify({ text: texts[index], normal, again })}`)
    })
  }, 120_000)
})

describe('ADF to Markdown', () => {
  it.each(fromJira.map((row) => [row.name, row] as const))('%s', (_name, row) => {
    expect(toMarkdown({ version: 1, type: 'doc', content: row.adf })).toBe(row.markdown.join('\n'))
  })

  it('answers an empty text for no description, and takes a plain string', () => {
    expect(toMarkdown(null)).toBe('')
    expect(toMarkdown({ version: 1, type: 'doc', content: [] })).toBe('')
    expect(toMarkdown('plain\u001b[31m text')).toBe('plain[31m text')
  })

  it('says neither who is mentioned nor the site of an issue', () => {
    const text = toMarkdown({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'account-0001', text: '@Jane Example' } }] },
        { type: 'mystery', content: [{ type: 'mention', attrs: { id: 'account-0001', text: '@Jane Example' } }] },
        { type: 'blockCard', attrs: { url: 'https://your-domain.atlassian.net/browse/DEMO-7' } }
      ]
    })
    expect(text).toBe('@someone\n\n@someone\n\nDEMO-7')
  })

  it('keeps the text of 75 nested nodes, near the depth jq 1.7 reads', () => {
    const bottom = '{"type":"paragraph","content":[{"type":"text","text":"bottom"}]}'
    const input = `{"type":"doc","content":[${'{"type":"panel","content":['.repeat(75)}${bottom}${']}'.repeat(75)}]}`
    expect(jq('to_markdown', input)).toBe('bottom')
  }, 30_000)

  it('takes the nodes without their document, and says when the document holds none', () => {
    expect(toMarkdown([{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }, { type: 'rule' }])).toBe('a\n\n---')
    expect(toMarkdown({ type: 'doc', content: 'a' })).toBe('[content not shown: doc]')
    expect(toMarkdown(7)).toBe('[content not shown: unknown]')
  })

  it('survives a document that is not one', () => {
    const odd = [
      { type: 'paragraph', content: 'x' },
      { type: 'text' },
      'loose',
      7,
      null,
      { type: 'heading', content: [null] },
      { type: 7 },
      { type: 'codeBlock', attrs: 'x' },
      { type: 'orderedList', attrs: { order: 'x' } }
    ]
    expect(toMarkdown({ type: 'doc', content: odd })).toContain('[content not shown: unknown]')
  })
})

describe('hostile text', () => {
  const big = 30_000
  const nested = Array.from({ length: 500 }, (_, level) => `${'  '.repeat(level)}- level${level}`).join('\n')
  const hostile: [string, string][] = [
    ['an open fence', 'before\n\n```js\nlet a\n\n# not a title'],
    ['a fence in a fence', '````md\n```js\nlet a\n```\n````'],
    ['a fence in a list, closed outside it', '- a\n  ```\n  x\n```\ny'],
    ['control characters', 'a\u0000b\u001b[31mc\u0007 \u009b2J \u202egnp.exe\u202c **d\u0001**'],
    ['control characters between backticks', '`\u0001``\u0001``` a `'],
    ['byte order marks before a title', '\ufeff\u0001\ufeff## a\n\n\ufeff\ufeffb **\ufeffc**'],
    ['500 nested lists', nested],
    ['500 list markers on a line', `${'- '.repeat(500)}x`],
    ['500 quote markers', `${'> '.repeat(500)}x`],
    ['brackets', '['.repeat(big)],
    ['closed brackets', `${'['.repeat(big / 2)}${']'.repeat(big / 2)}`],
    ['links never closed', '[a](http://x'.repeat(big / 10)],
    ['links with open parentheses', `[a](http://${'(a'.repeat(big / 2)}`],
    ['links', '[a](http://x.y.z) '.repeat(big / 15)],
    ['backticks', '`'.repeat(big)],
    ['runs of backticks, all different', Array.from({ length: 240 }, (_, n) => '`'.repeat(n + 1)).join(' ')],
    ['pairs of backticks', '`a` '.repeat(big / 4)],
    ['stars', '*'.repeat(big)],
    ['opened bold', '**a '.repeat(big / 4)],
    ['closed bold', 'a** '.repeat(big / 4)],
    ['bold', '**a** '.repeat(big / 6)],
    ['spaces before a letter', `a${' '.repeat(big)}b`],
    ['spaces at the end', `a${' '.repeat(big)}`],
    ['spaces', ' '.repeat(big)],
    ['a table rule', `|a|\n${'|-'.repeat(big / 2)}|`],
    ['a broken table rule', `|a|\n${'|-'.repeat(big / 2)}|x`],
    ['number signs', '#'.repeat(big)],
    ['digits', `${'1'.repeat(big)}. a`],
    ['short lines', 'a\n'.repeat(big / 2)],
    ['short items', '- a\n'.repeat(big / 4)],
    ['a long block of code', `\`\`\`\n${'let a | b\n'.repeat(big / 10)}\`\`\``],
    ['a block of code that starts as a table', `\`\`\`\n| a |\n|---|\n${'| b |\n'.repeat(big / 6)}- c\n\`\`\``],
    ['a table', `| a |\n|---|\n${'| b |\n'.repeat(big / 6)}`],
    ['small tables', '| a |\n|---|\n\n'.repeat(big / 13)],
    ['fences', '```\n'.repeat(big / 4)],
    ['rules', '---\n'.repeat(big / 4)]
  ]
  // Of processor time: 30,000 characters take well under 2 seconds on a laptop, and a quadratic filter never ends.
  const BOUND = 20_000

  it.each(hostile)(
    '%s: nothing lost, valid, stable, in a bounded time',
    (_name, text) => {
      let read: Trip | undefined
      expect(jqCpuOf(() => (read = trip(text)))).toBeLessThan(BOUND)
      const { adf, normal, again } = read as Trip
      expect(again).toBe(normal)
      expectValid(adf, text)
      const kept = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
      expect(letters(textOf(adf))).toBe(letters(kept))
      expect(letters(normal)).toBe(letters(kept))
    },
    60_000
  )

  it.each([
    ['cpu 0.412 0.006', 418],
    ['cpu 1,250 0,000', 1250],
    ['cpu 0.:00 0.006', 1006],
    ['cpu 1.:00 0.:00', 3000]
  ])('reads the time bash writes: %s', (line, ms) => {
    expect(cpuOf(`${line}\n`)).toBe(ms)
  })

  /** How many times more processor time four times the size takes; each is the best of three runs. */
  function growth(run: (size: number) => void, size: number): number {
    const time = (of: number): number => Math.min(...[0, 1, 2].map(() => jqCpuOf(() => run(of))))
    const small = time(size)
    return time(4 * size) / small
  }

  // The bound above only stops what never ends; this one sees a filter that has become quadratic.
  it.each<[string, (size: number) => string]>([
    ['lines of every mark', (size) => '- **a** `b` [c](https://example.com/d) x_y_z ``` [ ** (e)\n'.repeat(size / 50)],
    ['spaces inside a line', (size) => `a${' '.repeat(size)}b`],
    ['brackets', (size) => '['.repeat(size)],
    ['open addresses', (size) => `[a](http://${'(a'.repeat(size / 2)}`],
    ['a long fence', (size) => `${'`'.repeat(size / 2)}\n${'a\n'.repeat(size / 4)}`],
    ['a table', (size) => `| a |\n|---|\n${'| b |\n'.repeat(size / 6)}`],
    ['bold and code on one line', (size) => '**a** `b` '.repeat(size / 10)]
  ])(
    'takes about four times the time for four times the text, not sixteen: %s',
    (_name, textOfSize) => {
      expect(growth((size) => trip(textOfSize(size)), 7_500)).toBeLessThan(9)
    },
    120_000
  )

  const cell = (attrs: object): object => ({ type: 'tableCell', attrs, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] })
  const row = (count: number, attrs: object = {}): object => ({ type: 'tableRow', content: Array.from({ length: count }, () => cell(attrs)) })
  it.each<[string, (size: number) => object[]]>([
    ['cells merged over 100 columns and 100 rows', (size) => [row(size, { colspan: 100, rowspan: 100 }), ...Array.from({ length: size }, () => row(1))]],
    ['empty rows under a wide one', (size) => [row(size), ...Array.from({ length: size }, () => row(0))]]
  ])(
    'reads a table in a time that follows its size: %s',
    (_name, rowsOfSize) => {
      const read = (size: number): string => toMarkdown({ type: 'doc', content: [{ type: 'table', content: rowsOfSize(size) }] })
      expect(letters(read(300)).replace(/[^a]/g, '')).toHaveLength(JSON.stringify(rowsOfSize(300)).split('"text":"a"').length - 1)
      expect(growth(read, 400)).toBeLessThan(9)
    },
    120_000
  )

  it('converts 32 KB of a report in a bounded time', () => {
    const report = `## Test report\n\n${'- Scenario 1: `npm test` gives **pass**, see [the run](https://example.com/run/1)\n'.repeat(420)}`
    expect(report.length).toBeGreaterThan(32_767)
    expect(jqCpuOf(() => expect(trip(report).normal).toBe(report.trimEnd()))).toBeLessThan(BOUND)
  }, 60_000)

  it('shows no control character in any text output', () => {
    const dirty = '\u001b]0;x\u0007\u009b\u202e'
    const text = toMarkdown({
      type: 'doc',
      content: [
        { type: `odd${dirty}` },
        { type: 'expand', attrs: { title: `t${dirty}` }, content: [] },
        { type: 'paragraph', content: ['emoji', 'status', 'placeholder', 'date'].map((type) => ({ type, attrs: { text: `a${dirty}`, timestamp: `b${dirty}` } })) },
        { type: 'paragraph', content: [{ type: 'text', text: `c${dirty}`, marks: [{ type: 'link', attrs: { href: `https://example.com/${dirty}` } }] }] },
        { type: 'blockCard', attrs: { url: `https://example.com/${dirty}` } },
        { type: 'codeBlock', attrs: { language: `sh${dirty}` }, content: [{ type: 'text', text: `d${dirty}` }] }
      ]
    })
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/)
  })

  it('runs nothing and expands nothing of what it reads', () => {
    const text = '$(touch x) `id` \\(env) \\n %s %d "; exit" {{x}} ${HOME} <script>alert(1)</script>'
    expect(trip(text).normal).toBe(text)
  })
})

describe('text read from a file, as the adapter does', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'sf-jira-adf-'))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const read = (bytes: Buffer): Trip => {
    // A file, not /dev/stdin: Linux cannot open the socket Node gives for it.
    const file = path.join(dir, 'text.md')
    writeFileSync(file, bytes)
    const result = spawnSync('jq', ['-n', '-c', '-L', LIB, '--rawfile', 'text', file, `include "adf"; $text | ${TRIP}`], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    return JSON.parse(result.stdout) as Trip
  }

  it('takes bytes that are no text, and shows where they were', () => {
    // 0xff is never UTF-8; ed a0 80 is a surrogate on its own.
    const { adf, normal, again } = read(Buffer.concat([Buffer.from('a **b'), Buffer.from([0xff]), Buffer.from('** c'), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from(' d')]))
    expect(normal).toMatch(/^a \*\*b\ufffd\*\* c\ufffd+ d$/)
    expect(again).toBe(normal)
    expectValid(adf, normal)
  })

  it('breaks no character across 64 KiB', () => {
    const text = `a${'é'.repeat(40_000)}`
    expect(read(Buffer.from(text)).normal).toBe(text)
  })
})

describe('what is never written', () => {
  it('mentions nobody, and links to http, https and mailto only', () => {
    const { adf } = trip(
      '@jane and [~accountid:account-0001] [a](javascript:alert(1)) [b](data:text/html,x) [c](/etc/passwd) [d](JAVASCRIPT:x) [e]( https://example.com) [f](file:///x) [g](https://example.com "title") ![h](https://example.com/i.png)'
    )
    expect(kinds(adf)).toEqual(['doc', 'paragraph', 'text'])
    expect(kinds(trip('[a](https://example.com) [b](http://example.com) [c](mailto:dev@example.com)').adf).filter((kind) => kind === 'link')).toHaveLength(3)
  })
})

/** A small generator with a seed: the same texts on every run. */
function random(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return Math.floor((state / 2 ** 32) * below)
  }
}

describe('texts drawn at random from the marks of Markdown', () => {
  const pieces =
    '*|**|***|`|``|```|~~~|[|]|](https://e.com/a)|](https://your-domain.atlassian.net/browse/DEMO-1)|](http://e.com/(b))|(|)|!|_|#|## |>|> |- |* |+ |-|1. |2. |7. |8. |999999999. |---|- - -|\n|\n|\n|\n\n|  |    | |   |a|b|c d|é|\u{1F600}|:|x|1|https://e.com/a|\t|\\|<!-- |-->|& '
      .split('|')
      .concat(['|', '|---|', '| a | b |\n|---|---|\n', '\r\n', '**[a](https://e.com)**', '**a `b` c**', '```js title=x\n', '\n  ', '\n   '])
  const draw = (seed: number, count: number, longest: number): string[] => {
    const next = random(seed)
    return Array.from({ length: count }, () => Array.from({ length: 1 + next(longest) }, () => pieces[next(pieces.length)]).join(''))
  }
  // The longest first: one starts another.
  const addresses = ['https://your-domain.atlassian.net/browse/DEMO-1', 'https://e.com/a', 'http://e.com/(b)', 'https://e.com']
  const withoutLinks = (node: Node): Node => ({ ...node, marks: undefined, content: node.content?.map(withoutLinks) })

  it.each([
    [1, 3000, 8],
    [2, 1500, 20],
    [3, 300, 90]
  ])(
    'seed %i: %i texts are kept, valid and stable',
    (seed, count, longest) => {
      const texts = draw(seed, count, longest)
      trips(texts).forEach(({ adf, normal, again }, index) => {
        const text = texts[index]
        expectValid(adf, text)
        if (again !== normal) throw new Error(`Not stable: ${JSON.stringify({ text, normal, again })}`)
        // One number written on several items means "count for me": only then may a digit change. An address may cover two links, and is looked for by itself.
        const numbers = [...text.matchAll(/([0-9]+)\.(?=\s|$)/g)].map(([, number]) => number)
        const ignored = new Set(numbers).size === numbers.length ? /DEMO-1/g : /DEMO-1|[0-9]/g
        const words = (from: string): string => letters(addresses.reduce((rest, address) => rest.split(address).join(''), from).replace(ignored, ''))
        const written = JSON.stringify(adf)
        for (const address of addresses) if (text.includes(address) && !written.includes(address)) throw new Error(`Address lost: ${JSON.stringify({ text, adf })}`)
        if (words(textOf(withoutLinks(adf))) !== words(text)) throw new Error(`Lost in ADF: ${JSON.stringify({ text, adf })}`)
        if (words(normal) !== words(text)) throw new Error(`Lost in Markdown: ${JSON.stringify({ text, normal })}`)
      })
    },
    120_000
  )

  // The re-sync of a Story reads its sections in that text: what is code there and what is a section have to be what they are for Jira (#1622, review).
  // A line of dashes or a "## " in a block of code, behind a list marker or a quote too, starts no section, and hides none that follows
  it('holds the sections that a re-sync finds in it', () => {
    const next = random(5)
    const marks = ['- ', '- ', '1. ', '10. ', '> ', '  ', '   ', '    ', '```', '```bash', '````', '~~~', '\n', '\n', '\n', '\n\n', '## b', 'c', 'let d', '`e`', '7. ', '* ']
    const texts = Array.from({ length: 4000 }, () => `## One\n\n${Array.from({ length: 1 + next(14) }, () => marks[next(marks.length)]).join('')}\n\n## Two\n\nx`)
    const read = jq<{ normal: string; headings: string[] }[]>(
      'map(to_adf | {normal: to_markdown, headings: [.content[] | select(.type == "heading" and .attrs.level == 2) | [.content[]?.text] | join("")]})',
      JSON.stringify(texts)
    )
    const plain = (names: string[]): string => names.join('|').replace(/`/g, '')
    let hidden = 0
    read.forEach(({ normal, headings }) => {
      const found = (ownForm: boolean): string[] => parseStoryBody(normal, ownForm).sections.map(({ heading }) => heading)
      const wanted = headings.filter((heading) => heading !== '')
      if (plain(found(true)) !== plain(wanted)) throw new Error(`Other sections: ${JSON.stringify({ normal, wanted, found: found(true) })}`)
      if (plain(found(false)) !== plain(wanted)) hidden++
    })
    // The texts are such that the way a body of GitHub is read does not find them all
    expect(hidden).toBeGreaterThan(100)
  })

  // An edit (#1579): a text written over another one says exactly what it says alone, and nothing the converter writes ever locks a description
  // 150 pairs for each call of jq: one call for the 1500 passed the 60 seconds a child process has, on a loaded machine (#1655)
  it.each([0, 150, 300, 450, 600, 750, 900, 1050, 1200, 1350])(
    'a text over another one reads as the new one, and locks nothing: 150 pairs from %i',
    (from) => {
      const texts = draw(4, 1500, 25)
      const all = texts.map((text, index) => ({ old: `${text}\n\n${texts[(index + 1) % texts.length]}`, text: `${texts[(index + 2) % texts.length]}\n\n${text}` }))
      const pairs = all.slice(from, from + 150)
      expect(pairs).toHaveLength(150)
      const filter =
        'map((.old | to_adf) as $held | (.text | to_adf) as $sent | ({$held, $sent} | adf_over) as $over | {over: $over.doc, lost: $over.lost, sent: $sent, locked: ($held | adf_locked)} | . + {a: (.over | to_markdown), b: (.sent | to_markdown)})'
      jq<{ over: Node; a: string; b: string; locked: string[]; lost: string[] }[]>(filter, JSON.stringify(pairs)).forEach(({ over, a, b, locked, lost }, index) => {
        expectValid(over, pairs[index].text)
        if (a !== b) throw new Error(`Changed by the old text: ${JSON.stringify({ ...pairs[index], a, b })}`)
        expect(locked).toEqual([])
        // Of what the converter wrote itself, only the link of a bare address does not come back
        expect(lost.filter((kind) => kind !== 'link')).toEqual([])
      })
    },
    120_000
  )
})

describe('a description that is written over', () => {
  const p = (text: string, ...marks: { type: string; attrs?: Record<string, unknown> }[]): Node => ({ type: 'paragraph', content: [{ type: 'text', text, ...(marks.length > 0 ? { marks } : {}) }] })
  const docOf = (...content: Node[]): Node => ({ type: 'doc', content }) as Node
  const over = (held: Node | null, text: string): { doc: Node; lost: string[] } => jq('{held, sent: (.text | to_adf)} | adf_over', JSON.stringify({ held, text }))

  it('keeps a block for each time it was there, and no more', () => {
    const red = { type: 'textColor', attrs: { color: '#ff0000' } }
    const { doc, lost } = over(docOf(p('Same', red), p('Same'), p('Gone', red)), 'Same\n\nNew\n\nSame\n\nSame')

    expect(doc.content).toEqual([p('Same', red), p('New'), p('Same'), p('Same')])
    expect(lost).toEqual(['textColor'])
  })

  it('writes the text alone over no description', () => {
    expect(over(null, 'New')).toEqual({ doc: { version: 1, type: 'doc', content: [p('New')] }, lost: [] })
  })

  it.each([
    ['nothing', null, []],
    ['an emoji of the standard set', docOf({ type: 'paragraph', content: [{ type: 'emoji', attrs: { shortName: ':smile:', text: '\u{1F604}' } }] }), []],
    ['an emoji of the site', docOf({ type: 'paragraph', content: [{ type: 'emoji', attrs: { shortName: ':team:', text: ':team:' } }] }), ['emoji']],
    ['a person named in the text', docOf(p('Ask [~accountid:5b10ac8d82e05b22cc7d4ef5]')), ['mention']],
    ['a link to the profile of a person', docOf(p('Ask her', { type: 'link', attrs: { href: 'https://your-domain.atlassian.net/people/5b10ac8d82e05b22cc7d4ef5' } })), ['mention']],
    ['a node of a name it does not know', docOf({ type: 'canary-node' }), ['other']],
    ['a text instead of a document', 'some text', ['other']],
    ['two images in a quote', docOf({ type: 'blockquote', content: [{ type: 'mediaSingle', content: [{ type: 'media' }] }] }), ['media']]
  ])('names what it would destroy: %s', (_name, held, locked) => {
    expect(jq('adf_locked', JSON.stringify(held))).toEqual(locked)
  })

  // What no Markdown says of a block that goes: whatever to_adf does not write, whose name is said (#1622, review)
  const link = (href: string) => ({ type: 'link', attrs: { href } })
  const of = (site: string, key: string): string => `https://${site}.atlassian.net/browse/${key}`
  const linksOf = (...links: [string, string][]): Node => ({
    type: 'paragraph',
    content: links.flatMap(([text, href], index) => [...(index > 0 ? [{ type: 'text', text: ' and ' }] : []), { type: 'text', text, marks: [link(href)] }])
  })
  it.each<[string, Node, string, string[]]>([
    ['italics', p('Gone', { type: 'em' }), 'New', ['em']],
    ['a strike', p('Gone', { type: 'strike' }), 'New', ['strike']],
    ['an underline', p('Gone', { type: 'underline' }), 'New', ['underline']],
    ['a centred paragraph', { ...p('Gone'), marks: [{ type: 'alignment', attrs: { align: 'center' } }] }, 'New', ['alignment']],
    ['an indented title', { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Gone' }], marks: [{ type: 'indentation', attrs: { level: 1 } }] }, '## New', ['indentation']],
    ['a mark and an attribute of tomorrow', { ...p('Gone', { type: 'glow' }), attrs: { pace: 2, localId: 'a', none: null } }, 'New', ['other']],
    ['a colour deep in a list', { type: 'bulletList', content: [{ type: 'listItem', content: [p('Gone', { type: 'textColor', attrs: { color: '#ff5630' } })] }] }, '- New', ['textColor']],
    ['code in bold', p('ls', { type: 'code' }, { type: 'strong' }), '`ls -l`', ['strong']],
    ['a language a fence cannot say', { type: 'codeBlock', attrs: { language: 'plain text' }, content: [{ type: 'text', text: 'ls' }] }, '```\nls -l\n```', ['language']],
    ['bold, code and a language that come back', { type: 'bulletList', content: [{ type: 'listItem', content: [p('a', { type: 'strong' })] }] }, '- **b**', []],
    ['a link with a text of its own', p('the guide', link('https://example.com/a')), 'See [the guide](https://example.com/a)', []],
    ['an address typed in the editor, which makes a link of it', p('https://example.com/a', link('https://example.com/a')), 'See https://example.com/a', ['link']],
    ['the key of an issue that was a link', p('PROJ-7', link(of('your-domain', 'PROJ-7'))), 'See PROJ-7', ['link']],
    ['a link to the issue of another site', p('it', link(of('your-domain', 'DEMO-7'))), 'See [it](DEMO-7)', ['link']],
    [
      'one of two links to an issue, whose name was its key',
      linksOf(['PROJ-7', of('your-domain', 'PROJ-7')], ['the export', of('your-domain', 'PROJ-7')]),
      'Read PROJ-7 and [the export](https://your-domain.atlassian.net/browse/PROJ-7)',
      ['link']
    ],
    [
      'one of two links to a page, whose name was its address',
      linksOf(['https://e.com/a', 'https://e.com/a'], ['the page', 'https://e.com/a']),
      'Read https://e.com/a and [the page](https://e.com/a)',
      ['link']
    ],
    ['one of two links to a page, which the new text does not name any more', linksOf(['this', 'https://e.com/a'], ['the page', 'https://e.com/a']), 'Read [the page](https://e.com/a)', []],
    [
      'one link of two texts, and an address the new text also says',
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'the ', marks: [link('https://e.com/a')] },
          { type: 'text', text: 'page', marks: [link('https://e.com/a'), { type: 'strong' }] }
        ]
      },
      'Read [the page](https://e.com/a) at https://e.com/a',
      []
    ],
    [
      'one link of two texts, bold and not',
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'the ', marks: [link('https://e.com/a')] },
          { type: 'text', text: 'page', marks: [link('https://e.com/a'), { type: 'strong' }] }
        ]
      },
      'Read [the **page**](https://e.com/a)',
      []
    ],
    ['a link that the new text does not name', p('PROJ-7', link(of('your-domain', 'PROJ-7'))), 'See PROJ-70 and MORE', []]
  ])('says what the replaced text had and the new one cannot have: %s', (_name, held, text, lost) => {
    expect(over(docOf(held), text).lost).toEqual(lost)
    // Of a block that stays, nothing is lost
    expect(over(docOf(held), toMarkdown(docOf(held)))).toEqual({ doc: { version: 1, type: 'doc', content: [held] }, lost: [] })
  })

  it('keeps a paragraph with an empty line in it, spaces before it or a tab, though its Markdown is read otherwise', () => {
    const gap: Node = { type: 'paragraph', content: [{ type: 'text', text: 'one' }, { type: 'hardBreak' }, { type: 'hardBreak' }, { type: 'text', text: 'two' }] }
    const code: Node = { type: 'codeBlock', attrs: { language: 'make' }, content: [{ type: 'text', text: 'all:\n\tls' }] }
    const blocks = [p('  spaces  '), gap, code, { ...p('last'), content: [{ type: 'text', text: 'last' }, { type: 'hardBreak' }] }]
    const held = docOf(p('Old'), ...blocks)

    expect(over(held, toMarkdown(held).replace('Old', 'New')).doc.content).toEqual([p('New'), ...blocks])
    expect(jq('adf_locked', JSON.stringify(held))).toEqual([])
  })

  // Text somebody typed in Jira with the marks of Markdown: once written again, it would be code or a list
  it.each<[string, Node[]]>([
    ['a line of three backticks', [p('One'), p('```'), p('Two')]],
    ['a line of three backticks at the end', [p('One'), p('```')]],
    ['two paragraphs numbered by hand', [p('1. first'), p('2. second')]],
    ['two paragraphs with a dash', [p('- first'), p('- second')]],
    ['a paragraph with two spaces after a list', [{ type: 'bulletList', content: [{ type: 'listItem', content: [p('a')] }] }, p('  b')]],
    ['two lists that follow each other', [1, 2].map((order) => ({ type: 'orderedList', attrs: { order: 1 }, content: [{ type: 'listItem', content: [p(`item ${order}`)] }] }))]
  ])('locks a description that would not read the same: %s', (_name, blocks) => {
    expect(jq('adf_locked', JSON.stringify(docOf(...blocks)))).toEqual(['markdown'])
  })

  // The body of a Story as spawn sends it, then as the editor of Jira may give it back (live check L8 of #1579)
  it('locks no Story that spawn wrote, nor once the editor saved it', () => {
    const story = `## Objective\n\nCreates it, see [the guide](https://example.com/a).\n\n* once\n* or twice\n\n1. a\n   - b\n\n## Context\n\n- **UR-PROJ-1** — As a member\n\n## Acceptance Criteria\n\n| AC | Criterion | Source FR |\n| --- | --- | --- |\n| AC-1 | Says *why* | FR-PROJ-001 |\n\n## Specifications\n\n- FR page: [https://example.com/fr](https://example.com/fr)\n\n## Constraints\n\n80 characters \\| \`at most\`\n\n<!-- sf-srs-story: FR-PROJ-001 title=0a1b2c3d complexity=low -->`
    const written = jq<Node>('to_adf', JSON.stringify(story))
    const saved = (node: Node): Node => ({ ...node, ...(node.type === 'text' ? {} : { attrs: { ...node.attrs, localId: 'x' } }), ...(node.content ? { content: node.content.map(saved) } : {}) })
    const opened = saved(written)
    opened.content!.push({ type: 'paragraph', attrs: { localId: 'y' } }, { type: 'paragraph', content: [{ type: 'hardBreak' }] })
    opened.content!.filter(({ type }) => type === 'codeBlock').forEach((node) => (node.attrs = { ...node.attrs, language: null }))

    for (const held of [written, opened]) expect(jq('adf_locked', JSON.stringify(held))).toEqual([])
    expect(over(opened, toMarkdown(opened).replace('or twice', 'or three times')).lost).toEqual([])
  })
})

describe('a link to an issue, whose address is given as its key', () => {
  const own = `https://${'-'.repeat(63)}.atlassian.net/browse/`
  const hrefs = (node: Node): unknown[] => [...(node.marks ?? []).filter(({ type }) => type === 'link').map(({ attrs }) => attrs?.href), ...(node.content ?? []).flatMap(hrefs)]
  const linked = (text: string): Node => jq<Node>(`to_adf | adf_linked("name.atlassian.net")`, JSON.stringify(text))

  it('is a link again, to the site that is given last, and reads as it was', () => {
    const text = 'See [the **export**](PROJ-7) and [it](MY_APP2-10).\n\n- [in a list](PROJ-8)'

    expect(hrefs(trip(text).adf)).toEqual([`${own}PROJ-7`, `${own}PROJ-7`, `${own}MY_APP2-10`, `${own}PROJ-8`])
    expect(hrefs(linked(text))).toEqual(['PROJ-7', 'PROJ-7', 'MY_APP2-10', 'PROJ-8'].map((key) => `https://name.atlassian.net/browse/${key}`))
    expect([trip(text).normal, toMarkdown(linked(text))]).toEqual([text, text])
  })

  it.each(['`[a](PROJ-7)`', '```\n[a](PROJ-7)\n```', '![a](PROJ-7)', '[a](proj-7)', '[a](PROJ-7/x)', '[a](PROJ-)', '[a] (PROJ-7)', 'PROJ-7'])('stays text: %s', (text) => {
    expect([hrefs(trip(text).adf), trip(text).normal]).toEqual([[], text])
  })

  it('changes no other address', () => {
    expect(hrefs(linked('[a](https://example.com/browse/PROJ-7) [b](https://your-domain.atlassian.net/browse/PROJ-7)'))).toEqual([
      'https://example.com/browse/PROJ-7',
      'https://your-domain.atlassian.net/browse/PROJ-7'
    ])
  })
})
