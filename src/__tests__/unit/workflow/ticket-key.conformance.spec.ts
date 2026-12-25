import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import Ajv from 'ajv'

import { expectedForm, isTicketRef, parseTicket, readTicketKey, showTicket, ticketSource, type TicketKeyStyle } from '../../../workflow/ticket-key'
import { spawnSync } from '../../helpers/bounded-child'
import table from '../../fixtures/ticket-key/cases.json'

/**
 * One ticket key grammar (#1575): the table of cases of fixtures/ticket-key runs through `lib/ticket-key.sh` of the workflow skill (bash `[[ =~ ]]`,
 * `sed -E` and its jq definitions) and, for what `src/workflow/ticket-key.ts` reads, through it too: a ticket argument, the identifier in a branch, the
 * manifest field. TypeScript reads no commit header, title or body, so those cases are the shell's alone. The manifest schema takes what both readers
 * take, but for the differences a test names. The bash is /bin/bash, 3.2 on macOS and 5 on Linux; `npm run test:jq-compat` runs this file again under the jq of the GitHub runner.
 */
const ROOT = path.resolve(__dirname, '../../../..')
const HELPER = path.join(ROOT, 'scaffolds/skills-templates/workflow/lib/ticket-key.sh')

type Style = 'number' | 'key'
type Position = 'argument' | 'branch' | 'header' | 'title' | 'body'
interface TicketCase {
  style: Style
  position: Position
  input: string
  ticket: string | null
}
interface FieldCase {
  name: string
  manifest: { workflow?: unknown }
  key?: string
  refused?: 'shape' | 'style' | 'projectKey' | 'tool' | 'unreadable'
}

const tickets = table.tickets as TicketCase[]
const fields = table.fields as FieldCase[]
const manifests: Record<Style, unknown> = {
  number: { workflow: { tool: 'github-projects' } },
  key: { workflow: { tool: 'jira', ticketKey: { style: 'key', projectKey: table.projectKey } } }
}
const styles: Record<Style, TicketKeyStyle> = { number: { style: 'number' }, key: { style: 'key', projectKey: table.projectKey } }

let dir: string
const manifestFile = (style: Style): string => path.join(dir, `${style}.json`)

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'sf-ticket-key-'))
  for (const style of ['number', 'key'] as const) writeFileSync(manifestFile(style), JSON.stringify(manifests[style]))
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Sources the helper, loads a manifest and runs `body`, with `values` as "$1"… */
function shell(manifest: string, body: string, values: string[] = [], stdin = ''): { status: number | null; stdout: string; stderr: string } {
  const script = `. "$SF_HELPER" || exit 90\nticket_key_load "$SF_MANIFEST" || exit $?\n${body}`
  const result = spawnSync('/bin/bash', ['-c', script, 'bash', ...values], {
    encoding: 'utf8',
    input: stdin,
    env: { ...process.env, SF_HELPER: HELPER, SF_MANIFEST: manifest }
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

const jq = (style: Style, program: string, input: unknown): string => {
  const result = shell(manifestFile(style), 'jq -r "${TICKET_JQ_DEFS}${1}"', [program], JSON.stringify(input))
  expect(result.stderr).toBe('')
  return result.stdout.replace(/\n$/, '')
}

const BRANCH_PATTERN = 'feature/{N}-{description}'
const SED_TITLE = '-e "s/^\\[${TICKET_REF}(${TICKET_ERE})\\]([[:space:]].*)?$/\\1/p"'
const SED_HEADER = '-e "s/^[[:alnum:]_.-]+\\(${TICKET_REF}(${TICKET_ERE})\\)!?:.*/\\1/p"'

/** How the shell reads each position: the forms its scripts use. */
const readers: Record<Position, Record<string, (style: Style, input: string) => string>> = {
  argument: {
    'bash =~': (style, input) => shell(manifestFile(style), 'if ticket_is_valid "$1"; then printf %s "$1"; fi', [input]).stdout
  },
  branch: {
    'jq capture': (style, input) =>
      jq(style, '. as $in | ($pattern | ticket_capture_pattern) as $p | $in.branch | capture($p) | .ticket'.replace('$pattern', JSON.stringify(BRANCH_PATTERN)), {
        branch: input
      }),
    'jq any ticket': (style, input) =>
      jq(style, `.branch | if test((${JSON.stringify(BRANCH_PATTERN)} | any_ticket_pattern)) then capture(ticket_re | "(?<t>" + . + ")") | .t else empty end`, {
        branch: input
      })
  },
  header: {
    'sed -E': (style, input) => shell(manifestFile(style), `printf '%s\\n' "$1" | sed -nE ${SED_HEADER}`, [input]).stdout.replace(/\n$/, ''),
    'jq title_ticket': (style, input) => jq(style, '.subject | title_ticket', { subject: input })
  },
  title: {
    'sed -E': (style, input) => shell(manifestFile(style), `printf '%s\\n' "$1" | sed -nE ${SED_TITLE} ${SED_HEADER}`, [input]).stdout.replace(/\n$/, ''),
    'jq title_ticket': (style, input) => jq(style, '.title | title_ticket', { title: input })
  },
  body: {
    'jq body_tickets': (style, input) => jq(style, '.body | body_tickets("(?:resolves|closes|part\\\\s+of)") | .[]', { body: input })
  }
}

describe('the ticket key grammar, case by case', () => {
  const rows = tickets.flatMap((row) =>
    Object.keys(readers[row.position])
      // An argument of a process cannot hold a NUL
      .filter((reader) => !(row.input.includes('\u0000') && /bash|sed/.test(reader)))
      .map((reader) => [row.style, row.position, reader, JSON.stringify(row.input), row.ticket ?? 'refused', row] as const)
  )

  it.each(rows)('%s style, %s, %s reads %s as %s', (_style, position, reader, _shown, _verdict, row) => {
    expect(readers[position][reader](row.style, row.input)).toBe(row.ticket ?? '')
  })

  it.each(tickets.filter((row) => row.position === 'argument').map((row) => [row.style, JSON.stringify(row.input), row] as const))(
    'parseTicket, %s style, answers the same for %s',
    (_style, _shown, row) => {
      const ticket = parseTicket(row.input, styles[row.style])
      expect(ticket === undefined ? null : String(ticket)).toBe(row.ticket)
      // What an argument gives is what a record holds
      expect(ticket === undefined || isTicketRef(ticket)).toBe(true)
    }
  )

  it.each(tickets.filter((row) => row.position === 'branch').map((row) => [row.style, row.input, row] as const))(
    'ticketSource, %s style, finds the same ticket in the branch %s',
    (_style, _input, row) => {
      const pattern = new RegExp(`^feature/(${ticketSource(styles[row.style], '[1-9][0-9]*')})-.+$`)
      expect(pattern.exec(row.input)?.[1] ?? null).toBe(row.ticket)
    }
  )

  it('keeps PROJ-1 and PROJ-12 apart', () => {
    const program = `.branch | test((${JSON.stringify(BRANCH_PATTERN)} | ticket_pattern($t)))`
    const matches = (ticket: string): string =>
      shell(manifestFile('key'), 'jq -r --arg t "$1" "${TICKET_JQ_DEFS}${2}"', [ticket, program], JSON.stringify({ branch: 'feature/PROJ-12-thing' })).stdout.trim()
    expect([matches('PROJ-1'), matches('PROJ-12')]).toEqual(['false', 'true'])
  })

  it('tells a title that names a ticket from one that names another', () => {
    expect(jq('key', '. as $pr | [("PROJ-12", "PROJ-1") as $t | $pr | title_names_ticket($t)] | join(",")', { title: '[PROJ-12] x' })).toBe('true,false')
  })
})

/** The delivery, release and title definitions the workflow scripts hold today, as number style must keep them. */
const TODAY = readFileSync(path.join(ROOT, 'src/__tests__/fixtures/ticket-key/number-style-today.jq'), 'utf8')

const METACHARACTERS = '\\.^$|?*+()[]{}'
const NAMINGS: unknown[] = [
  'feature/{N}-{description}',
  'fix/{N}-{description}',
  'feature/{ticket}-{name}',
  'story/{number}',
  'fix/{issue-number}',
  'fix.{N}',
  '{N}',
  'a+b(c)/{N}[x]^$|*?\\.{description}',
  'feature/{N}-{ticket}',
  'feature/{name}',
  'feature/{N}-{name}-{description}',
  'feature/{description}-{N}',
  12,
  'rc-{version}',
  'release/{version}/x',
  '{version}-{version}',
  'rc',
  'r.c+{version}'
]
const PROBE = `[.[] | {
  usable: [usable], delivery: [ticket_pattern("12")], any: [any_ticket_pattern], capture: [ticket_capture_pattern], release: [release_pattern]
}]`
const TITLES: unknown[] = ['[#12] x', '[#12]x', '[#12]', 'chore(#12): x', 'fix(#12)!: x', 'feat.a_b-c(#12): x', 'chore(#123): x', '(#12): x', 'x [#12]', null, 12]

describe('the shell definitions against those of the scripts today', () => {
  const today = (program: string, input: unknown): unknown => {
    const result = spawnSync('jq', ['-c', `${TODAY}${program}`], { encoding: 'utf8', input: JSON.stringify(input) })
    expect(result.stderr).toBe('')
    return JSON.parse(result.stdout)
  }
  const helper = (program: string, input: unknown): unknown => {
    const result = shell(manifestFile('number'), 'jq -c "${TICKET_JQ_DEFS}${1}"', [program], JSON.stringify(input))
    expect(result.stderr).toBe('')
    return JSON.parse(result.stdout)
  }

  it('escapes every metacharacter', () => {
    const escaped = [...METACHARACTERS].map((character) => `\\${character}`).join('')
    expect(helper('literal', METACHARACTERS)).toBe(escaped)
    expect(today('literal', METACHARACTERS)).toBe(escaped)
    expect(helper('. as $text | literal as $re | $text | test("^" + $re + "$")', METACHARACTERS)).toBe(true)
  })

  it.each(NAMINGS.map((naming) => [JSON.stringify(naming), naming] as const))('reads the naming %s alike', (_shown, naming) => {
    expect(helper(PROBE, [naming])).toEqual(today(PROBE, [naming]))
  })

  it('takes one ticket placeholder of any spelling, at most one description, and one version', () => {
    const read = (naming: unknown): unknown => helper('[[ticket_pattern("12")], [release_pattern]]', naming)
    expect(['feature/{N}', 'feature/{ticket}', 'feature/{number}', 'feature/{issue-number}'].map((naming) => (read(naming) as string[][])[0])).toEqual(Array(4).fill(['^feature/12$']))
    expect(['feature/{N}-{ticket}', 'feature/{name}', 'feature/{N}-{name}-{description}'].map((naming) => (read(naming) as string[][])[0])).toEqual([[], [], []])
    expect(['rc-{version}', 'rc', '{version}-{version}'].map((naming) => (read(naming) as string[][])[1])).toEqual([['^rc-.+$'], [], []])
  })

  it.each(TITLES.map((title) => [JSON.stringify(title), title] as const))('reads the title %s alike', (_shown, title) => {
    const program = '[title_names_ticket("12")]'
    expect(helper(program, { title })).toEqual(today(program, { title }))
  })

  it('names a ticket by a bracket or by the scope of a header', () => {
    expect(TITLES.slice(0, 7).map((title) => helper('title_names_ticket("12")', { title }))).toEqual([true, false, true, true, true, true, false])
  })

  it('has the {ticket} alias in key style too', () => {
    expect(jq('key', '"feature/{ticket}-{name}" | ticket_capture_pattern', null)).toBe('^feature/(?<ticket>PROJ-[1-9][0-9]*)-.+$')
    expect(jq('key', 'title_names_ticket("PROJ-12")', { title: 'chore(PROJ-12): x' })).toBe('true')
  })

  // The frozen copy is what the scripts held before they loaded the helper: it stays the reference, and no script keeps a definition of its own
  it.each(['workflow-cli.sh', 'github-pr-cli.sh'])('is the only one: %s defines none of them again', (name) => {
    const script = readFileSync(path.join(ROOT, 'scaffolds/skills-templates/workflow', name), 'utf8')
    const defined = [...script.matchAll(/^\s*def (\w+)/gm)].map((match) => match[1])
    const shared = [...TODAY.matchAll(/^\s*def (\w+)/gm)].map((match) => match[1]).filter((definition) => definition !== 'prefer_titled_release')
    expect(shared).toContain('ticket_pattern')
    expect(defined.filter((definition) => shared.includes(definition))).toEqual([])
    expect(script).toContain('load_ticket_key "$COMMAND"')
  })
})

describe('number style is what the scripts write today', () => {
  it('has the sigil, the expression and the scans of today, byte for byte', () => {
    expect(shell(manifestFile('number'), 'printf "%s\\n" "$TICKET_KEY_STYLE" "$TICKET_PROJECT_KEY" "$TICKET_REF" "$TICKET_ERE"').stdout).toBe('number\n\n#\n[1-9][0-9]*\n')
    expect(jq('number', '[ticket_re, ticket_ref, body_pattern("resolves"), body_pattern("part\\\\s+of")] | .[]', null).split('\n')).toEqual([
      '[1-9][0-9]*',
      '#',
      String.raw`(?im)^\s*resolves\s+#([1-9][0-9]*)\s*$`,
      String.raw`(?im)^\s*part\s+of\s+#([1-9][0-9]*)\s*$`
    ])
    expect(jq('number', 'title_pattern', null)).toBe(String.raw`^\[#(?<a>[1-9][0-9]*)\](?:\s|$)|^[[:alnum:]_.-]+\(#(?<b>[1-9][0-9]*)\)!?:`)
    expect(jq('number', '"feature/{N}-{description}" | any_ticket_pattern, ticket_capture_pattern, ticket_pattern("12")', null).split('\n')).toEqual([
      '^feature/[1-9][0-9]*-.+$',
      '^feature/(?<ticket>[1-9][0-9]*)-.+$',
      '^feature/12-.+$'
    ])
  })

  it('gives a key no sigil and matches it with its case', () => {
    expect(shell(manifestFile('key'), 'printf "%s\\n" "$TICKET_KEY_STYLE" "$TICKET_PROJECT_KEY" "$TICKET_REF" "$TICKET_ERE"').stdout).toBe('key\nPROJ\n\nPROJ-[1-9][0-9]*\n')
  })

  it('reads a manifest that is not there as number style', () => {
    expect(shell(path.join(dir, 'absent.json'), 'printf %s "$TICKET_KEY_STYLE"')).toMatchObject({ status: 0, stdout: 'number' })
  })

  it('refuses a manifest that is a link to nothing', () => {
    const link = path.join(dir, 'dangling.json')
    symlinkSync(path.join(dir, 'gone.json'), link)
    const result = shell(link, 'echo loaded')
    expect(result).toMatchObject({ status: 2, stdout: '' })
    expect(result.stderr).toContain('could not be read')
  })

  it.each([
    ['empty', ''],
    ['not JSON', '{'],
    ['not an object', '[]'],
    ['two documents', '{}{}']
  ])('refuses a manifest that is %s', (_name, content) => {
    const file = path.join(dir, 'broken.json')
    writeFileSync(file, content)
    const result = shell(file, 'echo loaded')
    expect(result).toMatchObject({ status: 2, stdout: '' })
    expect(result.stderr).toContain('could not be read')
  })
})

describe('the manifest field', () => {
  const schema = JSON.parse(readFileSync(path.join(ROOT, 'schemas/saasfoundry-manifest.schema.json'), 'utf8'))
  const field = schema.definitions?.workflowConfig.properties.ticketKey ?? schema.$defs?.workflowConfig.properties.ticketKey

  it.each(fields.map((row) => [row.name, row] as const))('%s', (_name, row) => {
    const read = readTicketKey(row.manifest)
    const file = path.join(dir, 'field.json')
    writeFileSync(file, JSON.stringify(row.manifest))
    const loaded = shell(file, 'printf %s "${TICKET_PROJECT_KEY:-number}"')
    if (row.refused === undefined) {
      expect(read).toEqual({ ok: true, key: row.key === 'number' ? { style: 'number' } : { style: 'key', projectKey: row.key } })
      expect(loaded).toEqual({ status: 0, stdout: row.key, stderr: '' })
    } else {
      if (read.ok) throw new Error('accepted')
      expect(loaded).toMatchObject({ status: 2, stdout: '' })
      // Both name the same fault in the same words
      expect(loaded.stderr).toContain(read.issue)
      expect(loaded.stderr).toContain(read.remediation)
      if (row.refused !== 'unreadable') expect(read.issue).toContain('workflow.ticketKey')
    }
  })

  /** The rows whose manifest holds the field: what the schema of the field can be asked about. */
  const held = fields.filter((row) => (row.manifest.workflow as { ticketKey?: unknown } | undefined)?.ticketKey !== undefined)

  it.each(held.map((row) => [row.name, row] as const))('the schema takes the field as the readers do: %s', (_name, row) => {
    const validate = new Ajv({ strict: false }).compile(field)
    // The tool is another field, and the number style ignores a project key the schema still reads: the readers' own refusals
    const readersOnly = row.refused === 'tool' || row.name === 'number style with a stray key'
    expect(validate((row.manifest.workflow as { ticketKey: unknown }).ticketKey)).toBe(readersOnly ? row.refused === 'tool' : row.refused === undefined)
  })

  // A declared difference: the readers take a null block as absent, as they do the field, and the schema of a manifest asks for an object
  it('reads a null workflow block as number style, which the schema of the manifest refuses', () => {
    const validate = new Ajv({ strict: false, validateFormats: false }).compile({ definitions: schema.definitions, ...schema.properties.workflow })
    expect(readTicketKey({ workflow: null })).toEqual({ ok: true, key: { style: 'number' } })
    expect([validate({ tool: 'jira' }), validate(null)]).toEqual([true, false])
  })

  it('has the same project key pattern in the schema as in the code', () => {
    const pattern = new RegExp(field.properties.projectKey.pattern)
    for (const row of fields.filter((candidate) => candidate.refused === 'projectKey')) {
      const projectKey = (row.manifest.workflow as { ticketKey: { projectKey?: unknown } }).ticketKey.projectKey
      if (typeof projectKey === 'string') expect([row.name, pattern.test(projectKey)]).toEqual([row.name, false])
    }
    expect(['PROJ', 'AB', 'AB_1'].every((key) => pattern.test(key))).toBe(true)
    expect(field.properties.style.enum).toEqual(['number', 'key'])
    expect(field.additionalProperties).toBe(false)
  })
})

describe('the TypeScript side', () => {
  it('writes a number with its sigil and a key as it is', () => {
    expect([showTicket(12), showTicket('12'), showTicket('PROJ-12')]).toEqual(['#12', '#12', 'PROJ-12'])
  })

  it('knows a ticket of a record, of any project, whatever the manifest says', () => {
    expect([12, 'PROJ-12', 'OTHER-1', 'AB_1-2', 'A1-30'].every(isTicketRef)).toBe(true)
    expect([0, -1, 1.5, '12', '#12', 'proj-1', 'PROJ-0', 'PROJ-01', 'PROJ-1\n', '', null, undefined].some(isTicketRef)).toBe(false)
  })

  it('gives a number for a number and a key as it is, and nothing past the safe integers', () => {
    expect([parseTicket('12', styles.number), parseTicket('PROJ-12', styles.key), parseTicket('99999999999999999999', styles.number)]).toEqual([12, 'PROJ-12', undefined])
  })

  it('returns the source it is given for numbers', () => {
    expect(ticketSource({ style: 'number' }, '\\d+')).toBe('\\d+')
  })

  it('says what a ticket looks like', () => {
    expect([expectedForm(styles.number), expectedForm(styles.key)]).toEqual(['a ticket number such as 12', 'a ticket key such as PROJ-12'])
    expect(shell(manifestFile('number'), 'ticket_expected_form').stdout).toBe('a ticket number such as 12')
    expect(shell(manifestFile('key'), 'ticket_expected_form').stdout).toBe('a ticket key such as PROJ-12')
  })
})
