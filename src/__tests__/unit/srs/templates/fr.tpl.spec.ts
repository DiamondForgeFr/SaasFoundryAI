import { FR_TITLE_SEPARATOR } from '../../../../builders/srs/constants'
import { FR_CHANGES_HEADING, frChangeAdditions, frChangeLine, frPageUpdates, parseFrChangeLines, readFrDetail, renderFrPage } from '../../../../builders/srs/templates/pages/fr.tpl'
import { FrItem, FrSpec, PageBlock, TableBlock } from '../../../../builders/srs/types'

function findTableAfterHeading(blocks: PageBlock[], headingText: string): TableBlock {
  for (let i = 0; i < blocks.length - 1; i++) {
    const current = blocks[i]
    const next = blocks[i + 1]
    if (current.kind === 'heading' && current.text === headingText && next.kind === 'table') {
      return next
    }
  }
  throw new Error(`table after heading "${headingText}" not found`)
}

describe('renderFrPage — five-category structure', () => {
  it('uses "ID — Title" as the page title', () => {
    const spec: FrSpec = { parentEpicPageId: 'epic', fr: { id: 'FR-AUTH-01-01', title: 'Sign in' } }
    const page = renderFrPage(spec)
    expect(page.title).toBe('FR-AUTH-01-01 — Sign in')
  })

  it('separates FR id from title with em-dash (U+2014), not ASCII hyphen', () => {
    const spec: FrSpec = { parentEpicPageId: 'epic', fr: { id: 'FR-AUTH-01-01', title: 'Sign in' } }
    const page = renderFrPage(spec)
    // Lock the exact separator at the byte level so a silent switch to "-"
    // (U+002D) or ":" breaks the test and surfaces in review.
    expect(page.title).toBe(`FR-AUTH-01-01${FR_TITLE_SEPARATOR}Sign in`)
    expect(FR_TITLE_SEPARATOR).toBe(' \u2014 ')
    const title = page.title ?? ''
    expect(title.includes('\u2014')).toBe(true)
    expect(title.split('\u2014').length).toBe(2)
  })

  it('emits Summary + divider + per-item detail in order', () => {
    const spec: FrSpec = {
      parentEpicPageId: 'epic',
      fr: { id: 'FR-AUTH-01-01', title: 'Sign in' }
    }
    const page = renderFrPage(spec)
    const kinds = page.blocks.map((b) => (b.kind === 'heading' ? `heading:${b.level}:${b.text}` : b.kind))
    expect(kinds).toEqual(['heading:2:Summary', 'table', 'divider', 'heading:2:FR-AUTH-01-01 — Sign in', 'table'])
  })

  it('renders the Summary table with the 6 canonical columns', () => {
    const spec: FrSpec = {
      parentEpicPageId: 'epic',
      fr: {
        id: 'FR-AUTH-01-01',
        title: 'Sign in',
        priority: 'P1',
        urRefs: ['UR-AUTH-01-01'],
        dsRefs: ['DS-AUTH-01-01', 'DS-AUTH-01-02'],
        tcRefs: ['TC-AUTH-01-01']
      }
    }
    const page = renderFrPage(spec)
    const summary = findTableAfterHeading(page.blocks, 'Summary')
    expect(summary.header).toEqual(['ID', 'Requirement', 'Priority', 'Related UR', 'Related DS', 'Related TC'])
    expect(summary.rows).toEqual([['FR-AUTH-01-01', 'Sign in', 'P1', 'UR-AUTH-01-01', 'DS-AUTH-01-01, DS-AUTH-01-02', 'TC-AUTH-01-01']])
  })

  it('renders a vertical detail table with all 13 canonical rows', () => {
    const spec: FrSpec = {
      parentEpicPageId: 'epic',
      fr: {
        id: 'FR-AUTH-01-01',
        title: 'Sign in',
        description: 'Authenticate user via email + password',
        endpoint: 'POST /auth/signin',
        priority: 'P1',
        complexity: 'medium',
        urRefs: ['UR-AUTH-01-01'],
        dsRefs: ['DS-AUTH-01-01'],
        tcRefs: ['TC-AUTH-01-01', 'TC-AUTH-01-02'],
        requestBody: '{ email, password }',
        acceptanceCriteria: ['returns 200 on success', 'returns 401 on invalid credentials'],
        validationRules: ['email required', 'password min 8 chars'],
        securityRationale: 'Prevents user enumeration'
      }
    }
    const page = renderFrPage(spec)
    const detail = findTableAfterHeading(page.blocks, 'FR-AUTH-01-01 — Sign in')
    expect(detail.header).toEqual(['Field', 'Value'])
    expect(detail.rows).toEqual([
      ['ID', 'FR-AUTH-01-01'],
      ['Title', 'Sign in'],
      ['Endpoint', 'POST /auth/signin'],
      ['Priority', 'P1'],
      ['Complexity', 'medium'],
      ['Related UR', 'UR-AUTH-01-01'],
      ['Related DS', 'DS-AUTH-01-01'],
      ['Related TC', 'TC-AUTH-01-01, TC-AUTH-01-02'],
      ['Description', 'Authenticate user via email + password'],
      ['Request Body', '{ email, password }'],
      ['Acceptance Criteria', '• returns 200 on success\n• returns 401 on invalid credentials'],
      ['Validation Rules', '• email required\n• password min 8 chars'],
      ['Security Rationale', 'Prevents user enumeration']
    ])
  })

  it('fills missing fields with the em-dash placeholder', () => {
    const spec: FrSpec = { parentEpicPageId: 'epic', fr: { id: 'FR-1', title: 'Minimal' } }
    const page = renderFrPage(spec)
    const summary = findTableAfterHeading(page.blocks, 'Summary')
    expect(summary.rows).toEqual([['FR-1', 'Minimal', '—', '—', '—', '—']])

    const detail = findTableAfterHeading(page.blocks, 'FR-1 — Minimal')
    const cellFor = (label: string) => detail.rows.find((row) => row[0] === label)?.[1]
    expect(cellFor('Endpoint')).toBe('—')
    expect(cellFor('Priority')).toBe('—')
    expect(cellFor('Related UR')).toBe('—')
    expect(cellFor('Related DS')).toBe('—')
    expect(cellFor('Related TC')).toBe('—')
    expect(cellFor('Description')).toBe('—')
    expect(cellFor('Request Body')).toBe('—')
    expect(cellFor('Acceptance Criteria')).toBe('—')
    expect(cellFor('Validation Rules')).toBe('—')
    expect(cellFor('Security Rationale')).toBe('—')
  })

  it('renders multi-line list cells with bullet prefix and newlines', () => {
    const spec: FrSpec = {
      parentEpicPageId: 'epic',
      fr: {
        id: 'FR-1',
        title: 'T',
        acceptanceCriteria: ['a', 'b', 'c'],
        validationRules: ['r1']
      }
    }
    const page = renderFrPage(spec)
    const detail = findTableAfterHeading(page.blocks, 'FR-1 — T')
    const cellFor = (label: string) => detail.rows.find((row) => row[0] === label)?.[1]
    expect(cellFor('Acceptance Criteria')).toBe('• a\n• b\n• c')
    expect(cellFor('Validation Rules')).toBe('• r1')
  })
})

// #945 — an FR amended in place is read back from, and written to, the page the renderer wrote
describe('readFrDetail', () => {
  const fr: FrItem = {
    id: 'FR-AUTH-01-01',
    title: 'Sign in',
    description: 'Authenticate user via email + password',
    endpoint: 'POST /auth/signin',
    priority: 'P1',
    complexity: 'medium',
    urRefs: ['UR-AUTH-01-01'],
    dsRefs: ['DS-AUTH-01-01', 'DS-AUTH-01-02'],
    tcRefs: ['TC-AUTH-01-01'],
    requestBody: '{ email, password }',
    acceptanceCriteria: ['returns 200 on success', 'returns 401 on invalid credentials'],
    validationRules: ['email required'],
    securityRationale: 'Prevents user enumeration'
  }
  const detailRows = (item: FrItem) => findTableAfterHeading(renderFrPage({ parentEpicPageId: 'epic', fr: item }).blocks, `${item.id} — ${item.title}`).rows
  const withHeader = (rows: string[][]) => [['Field', 'Value'], ...rows]

  it('is the inverse of what the renderer writes in the Field/Value table', () => {
    expect(readFrDetail(withHeader(detailRows(fr)), { id: fr.id, title: 'ignored' })).toEqual(fr)
  })

  it('reads the em-dash placeholder as no value', () => {
    const read = readFrDetail(withHeader(detailRows({ id: 'FR-1', title: 'Bare' })), { id: 'FR-1', title: 'Bare' })

    expect(read).toEqual({
      id: 'FR-1',
      title: 'Bare',
      endpoint: undefined,
      priority: undefined,
      complexity: undefined,
      urRefs: [],
      dsRefs: [],
      tcRefs: [],
      description: undefined,
      requestBody: undefined,
      acceptanceCriteria: [],
      validationRules: [],
      securityRationale: undefined
    })
  })

  it('takes the id and the title from the fallback when the table lacks them, and ignores a value it does not know', () => {
    const rows = withHeader([
      ['Priority', 'High'],
      ['Complexity', 'huge']
    ])

    expect(readFrDetail(rows, { id: 'FR-9', title: 'From the page title' })).toMatchObject({ id: 'FR-9', title: 'From the page title', priority: undefined, complexity: undefined })
  })
})

describe('frPageUpdates', () => {
  const fr: FrItem = { id: 'FR-AUTH-01-01', title: 'Sign in with SSO', priority: 'P2', description: 'New text', acceptanceCriteria: ['a', 'b'] }
  const headings = { summary: 'Summary', detail: 'FR-AUTH-01-01 — Sign in' }

  it('addresses the detail rows by their label, for the fields amended only', () => {
    expect(frPageUpdates(fr, ['description', 'acceptanceCriteria'], headings)).toEqual([
      { kind: 'table-cells', heading: 'FR-AUTH-01-01 — Sign in', rowKey: 'Description', cells: { Value: 'New text' } },
      { kind: 'table-cells', heading: 'FR-AUTH-01-01 — Sign in', rowKey: 'Acceptance Criteria', cells: { Value: '• a\n• b' } }
    ])
  })

  it('amends the Summary row by the FR id for a title or a priority, and the heading and page title for a title', () => {
    expect(frPageUpdates(fr, ['title', 'priority'], headings)).toEqual([
      { kind: 'table-cells', heading: 'Summary', rowKey: 'FR-AUTH-01-01', cells: { Requirement: 'Sign in with SSO', Priority: 'P2' } },
      { kind: 'table-cells', heading: 'FR-AUTH-01-01 — Sign in', rowKey: 'Title', cells: { Value: 'Sign in with SSO' } },
      { kind: 'table-cells', heading: 'FR-AUTH-01-01 — Sign in', rowKey: 'Priority', cells: { Value: 'P2' } },
      { kind: 'heading', heading: 'FR-AUTH-01-01 — Sign in', text: 'FR-AUTH-01-01 — Sign in with SSO' },
      { kind: 'title', text: 'FR-AUTH-01-01 — Sign in with SSO' }
    ])
  })

  it('writes the em-dash placeholder for a list emptied', () => {
    expect(frPageUpdates({ ...fr, acceptanceCriteria: [] }, ['acceptanceCriteria'], headings)).toEqual([
      { kind: 'table-cells', heading: 'FR-AUTH-01-01 — Sign in', rowKey: 'Acceptance Criteria', cells: { Value: '—' } }
    ])
  })

  it('updates nothing for no field', () => {
    expect(frPageUpdates(fr, [], headings)).toEqual([])
  })

  // #1056 — the references are listed in the Summary row and in the detail table
  describe('the references', () => {
    const linked: FrItem = { ...fr, urRefs: ['UR-AUTH-1', 'UR-AUTH-2'], dsRefs: [], tcRefs: ['TC-AUTH-1'] }

    it('puts the reference cells of the fields amended in the Summary row, and one detail row for each', () => {
      expect(frPageUpdates(linked, ['urRefs', 'tcRefs'], headings)).toEqual([
        { kind: 'table-cells', heading: 'Summary', rowKey: 'FR-AUTH-01-01', cells: { 'Related UR': 'UR-AUTH-1, UR-AUTH-2', 'Related TC': 'TC-AUTH-1' } },
        { kind: 'table-cells', heading: 'FR-AUTH-01-01 — Sign in', rowKey: 'Related UR', cells: { Value: 'UR-AUTH-1, UR-AUTH-2' } },
        { kind: 'table-cells', heading: 'FR-AUTH-01-01 — Sign in', rowKey: 'Related TC', cells: { Value: 'TC-AUTH-1' } }
      ])
    })

    it('writes the em-dash placeholder for a list of references emptied', () => {
      expect(frPageUpdates(linked, ['dsRefs'], headings)).toEqual([
        { kind: 'table-cells', heading: 'Summary', rowKey: 'FR-AUTH-01-01', cells: { 'Related DS': '—' } },
        { kind: 'table-cells', heading: 'FR-AUTH-01-01 — Sign in', rowKey: 'Related DS', cells: { Value: '—' } }
      ])
    })

    it('keeps the references in the one Summary update of a title or a priority, in the order of the columns', () => {
      const [summary] = frPageUpdates(linked, ['urRefs', 'title'], headings)

      expect(summary).toEqual({
        kind: 'table-cells',
        heading: 'Summary',
        rowKey: 'FR-AUTH-01-01',
        cells: { Requirement: 'Sign in with SSO', 'Related UR': 'UR-AUTH-1, UR-AUTH-2' }
      })
    })

    it('names a column of the Summary table of an FR page that renderFrPage writes', () => {
      const page = renderFrPage({ parentEpicPageId: 'v', fr: linked })
      const summary = page.blocks.find((block): block is TableBlock => block.kind === 'table')!

      expect(summary.header).toEqual(['ID', 'Requirement', 'Priority', 'Related UR', 'Related DS', 'Related TC'])
    })
  })
})

// #1445 — the Changes section is what the spawner reads to know an FR was amended for a ticket
describe('the Changes section of an FR page', () => {
  it('words the line with the ticket, the change and the acceptance criteria it touched', () => {
    expect(frChangeLine('2964', 'Amends FR-1 — wording')).toBe('Changed for #2964 — Amends FR-1 — wording')
    expect(
      frChangeLine('2964', 'Amends FR-1 — wording', [
        { id: 'AC-2', kind: 'replaced' },
        { id: 'AC-18', kind: 'added' }
      ])
    ).toBe('Changed for #2964 — Amends FR-1 — wording [acceptance criteria: AC-2 replaced, AC-18 added]')
  })

  it('does not give a second bracket to a change the caller already worded with one', () => {
    const worded = 'Amends FR-1 [acceptance criteria: AC-3 replaced]'

    expect(frChangeLine('2964', worded, [{ id: 'AC-9', kind: 'added' }])).toBe(`Changed for #2964 — ${worded}`)
  })

  it('reads the lines back, whatever the dash, and leaves out a line that is not a change', () => {
    const records = parseFrChangeLines([
      'Changed for #2964 — Amends FR-1 — wording [acceptance criteria: AC-2 replaced]',
      'Changed for #12 - hyphen',
      'Changed for 77 — no hash',
      'Something else',
      'Changed for #5 – en dash'
    ])

    expect(records.map((record) => [record.ticket, record.change, record.acChanges.length])).toEqual([
      ['2964', 'Amends FR-1 — wording', 1],
      ['12', 'hyphen', 0],
      ['5', 'en dash', 0]
    ])
  })

  it('is created at the end of a page that has no such section', () => {
    expect(frChangeAdditions('Changed for #1 — x')).toEqual([{ kind: 'list-items', heading: FR_CHANGES_HEADING, items: ['Changed for #1 — x'], createAtEnd: true }])
    expect(FR_CHANGES_HEADING).toBe('Changes')
  })
})
