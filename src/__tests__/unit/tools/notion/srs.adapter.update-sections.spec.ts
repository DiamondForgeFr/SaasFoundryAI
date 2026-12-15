import type { Client } from '@notionhq/client'

import { NotionSrsAdapter } from '../../../../tools/notion/srs.adapter'

const text = (content: string) => [{ type: 'text', plain_text: content, href: null, annotations: { bold: false }, text: { content, link: null } }]
const h2 = (id: string, content: string) => ({ id, object: 'block', type: 'heading_2', heading_2: { rich_text: text(content) } })
const h3 = (id: string, content: string) => ({ id, object: 'block', type: 'heading_3', heading_3: { rich_text: text(content) } })
const divider = (id: string) => ({ id, object: 'block', type: 'divider', divider: {} })
const table = (id: string, width: number) => ({ id, object: 'block', type: 'table', table: { table_width: width, has_column_header: true } })
const row = (id: string, cells: string[]) => ({ id, object: 'block', type: 'table_row', table_row: { cells: cells.map(text) } })

interface UpdateCall {
  block_id: string
  [key: string]: unknown
}

/** A Notion client serving fixed children per block id and one page, recording every mutating call. */
function fakeClient(children: Record<string, unknown[]>, page: { title: string; propertyName?: string } = { title: 'FR-LIVE-001 — Notes' }) {
  const blockUpdates: UpdateCall[] = []
  const pageUpdates: Array<Record<string, unknown>> = []
  const mutations: string[] = []
  const deletes: string[] = []
  const appends: Array<Record<string, unknown>> = []
  const client = {
    pages: {
      retrieve: async () => ({
        id: 'page',
        object: 'page',
        url: 'https://notion.so/page',
        properties: { [page.propertyName ?? 'title']: { type: 'title', title: text(page.title) } }
      }),
      update: async (args: Record<string, unknown>) => {
        mutations.push('pages.update')
        pageUpdates.push(args)
        return {}
      }
    },
    blocks: {
      children: {
        list: async ({ block_id }: { block_id: string }) => ({ results: children[block_id] ?? [], next_cursor: null, has_more: false }),
        append: async (args: Record<string, unknown>) => {
          mutations.push('blocks.children.append')
          appends.push(args)
          return {}
        }
      },
      update: async (args: UpdateCall) => {
        mutations.push('blocks.update')
        blockUpdates.push(args)
        return {}
      },
      delete: async ({ block_id }: { block_id: string }) => {
        mutations.push('blocks.delete')
        deletes.push(block_id)
        return {}
      }
    }
  }
  return { adapter: new NotionSrsAdapter({ apiToken: 'secret', client: client as unknown as Client }), blockUpdates, pageUpdates, mutations, deletes, appends }
}

/** The pages `sf srs write` produces for an FR: a Summary table, then a Field/Value table under the FR heading. */
const frPage = [h2('h-summary', 'Summary'), table('t-summary', 6), divider('d-1'), h2('h-detail', 'FR-LIVE-001 — Notes'), table('t-detail', 2)]
const frTables: Record<string, unknown[]> = {
  page: frPage,
  't-summary': [row('s-h', ['ID', 'Requirement', 'Priority', 'Related UR', 'Related DS', 'Related TC']), row('s-1', ['FR-LIVE-001', 'Notes', 'P2', 'UR-1', '—', '—'])],
  't-detail': [
    row('f-h', ['Field', 'Value']),
    row('f-id', ['ID', 'FR-LIVE-001']),
    row('f-title', ['Title', 'Notes']),
    row('f-priority', ['Priority', 'P2']),
    row('f-description', ['Description', 'Old description']),
    row('f-ac', ['Acceptance Criteria', '• First\n• Second'])
  ]
}

const contents = (call: UpdateCall): string[][] => ((call.table_row as { cells: Array<Array<{ text: { content: string } }>> }).cells ?? []).map((cell) => cell.map((item) => item.text.content))

// #945 — an FR amended after it was written is changed where it is listed, not appended to
describe('NotionSrsAdapter.updateSections', () => {
  describe('table-cells', () => {
    it('rewrites only the named cell of the row, and sends the other cells back as they were read', async () => {
      const { adapter, blockUpdates } = fakeClient(frTables)

      const outcomes = await adapter.updateSections('page', [{ kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-001', cells: { Priority: 'P1' } }])

      expect(outcomes).toEqual([{ status: 'updated', before: { Priority: 'P2' } }])
      expect(blockUpdates).toHaveLength(1)
      expect(blockUpdates[0].block_id).toBe('s-1')
      expect(contents(blockUpdates[0])).toEqual([['FR-LIVE-001'], ['Notes'], ['P1'], ['UR-1'], ['—'], ['—']])
    })

    it('finds the Field/Value row of the detail table under the heading that names the FR', async () => {
      const { adapter, blockUpdates } = fakeClient(frTables)

      const [outcome] = await adapter.updateSections('page', [{ kind: 'table-cells', heading: 'FR-LIVE-001 — Notes', rowKey: 'Description', cells: { Value: 'New description' } }])

      expect(outcome).toEqual({ status: 'updated', before: { Value: 'Old description' } })
      expect(blockUpdates[0].block_id).toBe('f-description')
      expect(contents(blockUpdates[0])).toEqual([['Description'], ['New description']])
    })

    it('changes several cells of one row in a single write', async () => {
      const { adapter, blockUpdates } = fakeClient(frTables)

      const [outcome] = await adapter.updateSections('page', [{ kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-001', cells: { Requirement: 'Live notes', Priority: 'P1' } }])

      expect(outcome).toEqual({ status: 'updated', before: { Requirement: 'Notes', Priority: 'P2' } })
      expect(blockUpdates).toHaveLength(1)
      expect(contents(blockUpdates[0])[1]).toEqual(['Live notes'])
      expect(contents(blockUpdates[0])[2]).toEqual(['P1'])
    })

    it('writes nothing for a cell that already holds the value, whatever the spacing around it', async () => {
      const { adapter, mutations } = fakeClient(frTables)

      const outcomes = await adapter.updateSections('page', [{ kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-001', cells: { Priority: ' P2 ' } }])

      expect(outcomes).toEqual([{ status: 'unchanged', before: { Priority: 'P2' } }])
      expect(mutations).toEqual([])
    })

    it('plans the same outcome and makes no mutating call with dryRun', async () => {
      const { adapter, mutations } = fakeClient(frTables)

      const outcomes = await adapter.updateSections('page', [{ kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-001', cells: { Priority: 'P1' } }], { dryRun: true })

      expect(outcomes).toEqual([{ status: 'updated', before: { Priority: 'P2' } }])
      expect(mutations).toEqual([])
    })

    it('keeps the multi-line text of a cell and splits what Notion would refuse at 2000 characters', async () => {
      const { adapter, blockUpdates } = fakeClient(frTables)
      const long = 'x'.repeat(2500)

      await adapter.updateSections('page', [{ kind: 'table-cells', heading: 'FR-LIVE-001 — Notes', rowKey: 'Acceptance Criteria', cells: { Value: `• First\n• ${long}` } }])

      const [, value] = (blockUpdates[0].table_row as { cells: Array<Array<{ text: { content: string } }>> }).cells
      expect(value.map((item) => item.text.content.length)).toEqual([2000, 510])
      expect(value[0].text.content.startsWith('• First\n• ')).toBe(true)
    })

    it('keeps the formatting and the link of the cells it does not change, and drops the fields only a response carries', async () => {
      const styled = [{ type: 'text', plain_text: 'P2', href: 'https://example.test', annotations: { bold: true }, text: { content: 'P2', link: { url: 'https://example.test' } } }]
      const tables = {
        ...frTables,
        't-summary': [row('s-h', ['ID', 'Requirement', 'Priority']), { id: 's-1', object: 'block', type: 'table_row', table_row: { cells: [text('FR-LIVE-001'), text('Notes'), styled] } }]
      }
      const { adapter, blockUpdates } = fakeClient(tables)

      await adapter.updateSections('page', [{ kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-001', cells: { Requirement: 'Live notes' } }])

      const sent = (blockUpdates[0].table_row as { cells: Array<Array<Record<string, unknown>>> }).cells
      expect(sent[2]).toEqual([{ type: 'text', text: { content: 'P2', link: { url: 'https://example.test' } }, annotations: { bold: true } }])
      expect(sent[0][0]).not.toHaveProperty('plain_text')
      expect(sent[0][0]).not.toHaveProperty('href')
    })

    it('matches the column header whatever its case', async () => {
      const { adapter } = fakeClient(frTables)

      const [outcome] = await adapter.updateSections('page', [{ kind: 'table-cells', heading: 'summary', rowKey: 'FR-LIVE-001', cells: { priority: 'P1' } }], { dryRun: true })

      expect(outcome.status).toBe('updated')
    })

    it('finds the row of a feature table that has group header rows and a Version column', async () => {
      const tables = {
        page: [h2('h-frs', 'Functional Requirements (FR)'), table('t-frs', 6)],
        't-frs': [
          row('r-h', ['ID', 'Requirement', 'Version', 'Priority', 'Related UR', 'Related DS']),
          row('r-g', ['Capture', '', '', '', '', '']),
          row('r-1', ['FR-LIVE-001', 'Notes', 'v1 — Topics', 'P2', 'UR-1', '—']),
          row('r-2', ['FR-LIVE-002', 'Topics', 'v1 — Topics', 'P3', 'UR-1', '—'])
        ]
      }
      const { adapter, blockUpdates } = fakeClient(tables)

      const [outcome] = await adapter.updateSections('page', [
        { kind: 'table-cells', heading: 'Functional Requirements (FR)', rowKey: 'FR-LIVE-002', cells: { Requirement: 'Topic list', Priority: 'P1' } }
      ])

      expect(outcome).toEqual({ status: 'updated', before: { Requirement: 'Topics', Priority: 'P3' } })
      expect(blockUpdates[0].block_id).toBe('r-2')
      expect(contents(blockUpdates[0])).toEqual([['FR-LIVE-002'], ['Topic list'], ['v1 — Topics'], ['P1'], ['UR-1'], ['—']])
    })

    it('leaves unplaced, with the reason and without a write, what the page does not hold', async () => {
      const duplicated = {
        ...frTables,
        't-summary': [row('s-h', ['ID', 'Requirement', 'Priority']), row('s-1', ['FR-LIVE-001', 'Notes', 'P2']), row('s-2', ['FR-LIVE-001', 'Notes again', 'P2'])]
      }
      const empty = { page: [h2('h-summary', 'Summary'), { id: 'p', object: 'block', type: 'paragraph', paragraph: { rich_text: text('No requirements yet.') } }] }
      const { adapter, mutations } = fakeClient(frTables)
      const duplicatedClient = fakeClient(duplicated)
      const emptyClient = fakeClient(empty)

      const outcomes = await adapter.updateSections('page', [
        { kind: 'table-cells', heading: 'Glossary', rowKey: 'FR-LIVE-001', cells: { Priority: 'P1' } },
        { kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-009', cells: { Priority: 'P1' } },
        { kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-001', cells: { Complexity: 'low' } }
      ])
      const [ambiguous] = await duplicatedClient.adapter.updateSections('page', [{ kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-001', cells: { Priority: 'P1' } }])
      const [noTable] = await emptyClient.adapter.updateSections('page', [{ kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-001', cells: { Priority: 'P1' } }])

      expect(outcomes.map((outcome) => outcome.status)).toEqual(['unplaced', 'unplaced', 'unplaced'])
      expect(outcomes[0].reason).toContain('"Glossary"')
      expect(outcomes[1].reason).toContain('"FR-LIVE-009"')
      expect(outcomes[2].reason).toContain('no "Complexity" column')
      expect(outcomes[2].reason).toContain('ID, Requirement, Priority')
      expect(ambiguous.reason).toContain('2 rows start with "FR-LIVE-001"')
      expect(noTable.reason).toContain('no table under "Summary"')
      expect([...mutations, ...duplicatedClient.mutations, ...emptyClient.mutations]).toEqual([])
    })
  })

  describe('heading', () => {
    it('rewrites the heading in place and keeps its level', async () => {
      const { adapter, blockUpdates } = fakeClient({ page: [h3('h-detail', 'FR-LIVE-001 — Notes')] })

      const [outcome] = await adapter.updateSections('page', [{ kind: 'heading', heading: 'FR-LIVE-001 — Notes', text: 'FR-LIVE-001 — Live notes' }])

      expect(outcome).toEqual({ status: 'updated', before: 'FR-LIVE-001 — Notes' })
      expect(blockUpdates).toEqual([{ block_id: 'h-detail', heading_3: { rich_text: [{ type: 'text', text: { content: 'FR-LIVE-001 — Live notes' } }] } }])
    })

    it('writes nothing when the heading already reads as asked, or on a dry run, and leaves a missing one unplaced', async () => {
      const { adapter, mutations } = fakeClient(frTables)

      const outcomes = await adapter.updateSections(
        'page',
        [
          { kind: 'heading', heading: 'FR-LIVE-001 — Notes', text: 'FR-LIVE-001 — Notes' },
          { kind: 'heading', heading: 'FR-LIVE-001 — Notes', text: 'FR-LIVE-001 — Live notes' },
          { kind: 'heading', heading: 'FR-LIVE-404 — Gone', text: 'FR-LIVE-404 — Back' }
        ],
        { dryRun: true }
      )

      expect(outcomes.map((outcome) => outcome.status)).toEqual(['unchanged', 'updated', 'unplaced'])
      expect(mutations).toEqual([])
    })
  })

  describe('title', () => {
    it('renames the page through its title property', async () => {
      const { adapter, pageUpdates } = fakeClient({}, { title: 'FR-LIVE-001 — Notes' })

      const [outcome] = await adapter.updateSections('page', [{ kind: 'title', text: 'FR-LIVE-001 — Live notes' }])

      expect(outcome).toEqual({ status: 'updated', before: 'FR-LIVE-001 — Notes' })
      expect(pageUpdates).toEqual([{ page_id: 'page', properties: { title: { title: [{ type: 'text', text: { content: 'FR-LIVE-001 — Live notes' } }] } } }])
    })

    it('finds the title property by its type when it is not called "title"', async () => {
      const { adapter, pageUpdates } = fakeClient({}, { title: 'Old', propertyName: 'Name' })

      await adapter.updateSections('page', [{ kind: 'title', text: 'New' }])

      expect(Object.keys((pageUpdates[0].properties as Record<string, unknown>) ?? {})).toEqual(['Name'])
    })

    it('writes nothing for a title already in place, or on a dry run', async () => {
      const { adapter, mutations } = fakeClient({}, { title: 'FR-LIVE-001 — Notes' })

      const outcomes = await adapter.updateSections(
        'page',
        [
          { kind: 'title', text: 'FR-LIVE-001 — Notes' },
          { kind: 'title', text: 'Other' }
        ],
        { dryRun: true }
      )

      expect(outcomes.map((outcome) => outcome.status)).toEqual(['unchanged', 'updated'])
      expect(mutations).toEqual([])
    })
  })

  // #1445 — a change line made for a ticket completes the line the version already holds, instead of repeating it
  describe('list-item', () => {
    const li = (id: string, content: string) => ({ id, object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: text(content) } })
    const versionPage = [
      h2('h-changes', 'What changed in this version'),
      li('l-1', 'Adds FR-1 — One'),
      li('l-2', 'Amends FR-1 — wording'),
      h2('h-frs', 'Functional Requirements (FR)'),
      li('l-3', 'Not in the section')
    ]
    const rewrite = { kind: 'list-item' as const, heading: 'What changed in this version', from: 'Amends FR-1 — wording', text: 'Amends FR-1 — wording (#2964)' }

    it('rewrites the bullet in place and answers with the text it held', async () => {
      const { adapter, blockUpdates } = fakeClient({ version: versionPage })

      const [outcome] = await adapter.updateSections('version', [rewrite])

      expect(outcome).toEqual({ status: 'updated', before: 'Amends FR-1 — wording' })
      expect(blockUpdates).toEqual([{ block_id: 'l-2', bulleted_list_item: { rich_text: [{ type: 'text', text: { content: 'Amends FR-1 — wording (#2964)' } }] } }])
    })

    it('writes nothing when the section already holds the new text, even if it still holds the old one', async () => {
      const both = [...versionPage.slice(0, 3), li('l-4', 'Amends FR-1 — wording (#2964)'), ...versionPage.slice(3)]
      const { adapter, mutations } = fakeClient({ version: both })

      const [outcome] = await adapter.updateSections('version', [rewrite])

      expect(outcome.status).toBe('unchanged')
      expect(mutations).toEqual([])
    })

    it('plans the rewrite on a dry run without making it', async () => {
      const { adapter, mutations } = fakeClient({ version: versionPage })

      const [outcome] = await adapter.updateSections('version', [rewrite], { dryRun: true })

      expect(outcome.status).toBe('updated')
      expect(mutations).toEqual([])
    })

    it('leaves unplaced a bullet the section does not hold, one under another heading, and a missing section', async () => {
      const { adapter, mutations } = fakeClient({ version: versionPage })

      const outcomes = await adapter.updateSections('version', [
        { ...rewrite, from: 'Never written' },
        { ...rewrite, from: 'Not in the section' },
        { ...rewrite, heading: 'Glossary' }
      ])

      expect(outcomes.map((outcome) => outcome.status)).toEqual(['unplaced', 'unplaced', 'unplaced'])
      expect(outcomes[0].reason).toContain('no "Never written" item under "What changed in this version"')
      expect(mutations).toEqual([])
    })
  })

  // #1445 — an Epic's Scope or Business Value is reworded where it is written
  describe('section-text', () => {
    const para = (id: string, content: string) => ({ id, object: 'block', type: 'paragraph', paragraph: { rich_text: text(content) } })
    const li = (id: string, content: string) => ({ id, object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: text(content) } })
    const epicPage = [
      h2('h-value', 'Business Value'),
      para('p-value', 'Agents run where they are cheapest.'),
      h2('h-scope', 'Scope'),
      para('p-scope', 'Routing of agent runs.'),
      h2('h-changes', 'What changed in this version'),
      li('l-1', 'Routing by cost')
    ]
    const reword = (textOf: string) => ({ kind: 'section-text' as const, heading: 'Scope', text: textOf })

    it('rewrites the paragraph in place and answers with the text it held', async () => {
      const { adapter, blockUpdates, deletes, appends } = fakeClient({ page: epicPage })

      const [outcome] = await adapter.updateSections('page', [reword('Routing of agent runs and of their retries.')])

      expect(outcome).toEqual({ status: 'updated', before: 'Routing of agent runs.' })
      expect(blockUpdates).toEqual([{ block_id: 'p-scope', paragraph: { rich_text: [{ type: 'text', text: { content: 'Routing of agent runs and of their retries.' } }] } }])
      expect(deletes).toEqual([])
      expect(appends).toEqual([])
    })

    it('touches only the section it is aimed at', async () => {
      const { adapter, blockUpdates } = fakeClient({ page: epicPage })

      await adapter.updateSections('page', [{ kind: 'section-text', heading: 'business value', text: 'Agents run where it is cheapest.' }])

      expect(blockUpdates.map((call) => call.block_id)).toEqual(['p-value'])
    })

    it('writes nothing when the section already reads as asked, whatever the spacing around it, or on a dry run', async () => {
      const { adapter, mutations } = fakeClient({ page: epicPage })

      const [same] = await adapter.updateSections('page', [reword('  Routing of agent runs.  ')])
      const [planned] = await adapter.updateSections('page', [reword('Another scope.')], { dryRun: true })

      expect(same).toEqual({ status: 'unchanged', before: 'Routing of agent runs.' })
      expect(planned).toEqual({ status: 'updated', before: 'Routing of agent runs.' })
      expect(mutations).toEqual([])
    })

    it('appends the paragraphs a longer text adds after the last one, and rewrites only those that differ', async () => {
      const { adapter, blockUpdates, appends } = fakeClient({ page: epicPage })

      const [outcome] = await adapter.updateSections('page', [reword('Routing of agent runs.\n\nIt covers retries.\n\nAnd fallbacks.')])

      expect(outcome.status).toBe('updated')
      expect(blockUpdates).toEqual([])
      expect(appends).toHaveLength(1)
      expect(appends[0]).toMatchObject({ block_id: 'page', position: { type: 'after_block', after_block: { id: 'p-scope' } } })
      expect((appends[0].children as Array<{ paragraph: { rich_text: Array<{ text: { content: string } }> } }>).map((child) => child.paragraph.rich_text[0].text.content)).toEqual([
        'It covers retries.',
        'And fallbacks.'
      ])
    })

    it('removes the paragraphs a shorter text no longer has, and keeps a blank paragraph where it is', async () => {
      const page = [h2('h-scope', 'Scope'), para('p-1', 'One.'), para('p-blank', ''), para('p-2', 'Two.'), para('p-3', 'Three.')]
      const { adapter, blockUpdates, deletes } = fakeClient({ page })

      const [outcome] = await adapter.updateSections('page', [reword('One.\n\nTwo, reworded.')])

      expect(outcome).toEqual({ status: 'updated', before: 'One.\n\nTwo.\n\nThree.' })
      expect(blockUpdates.map((call) => call.block_id)).toEqual(['p-2'])
      expect(deletes).toEqual(['p-3'])
    })

    it('puts the paragraphs after the heading when the section holds none', async () => {
      const { adapter, appends } = fakeClient({ page: [h2('h-scope', 'Scope'), h2('h-next', 'Next')] })

      const [outcome] = await adapter.updateSections('page', [reword('A scope.')])

      expect(outcome).toEqual({ status: 'updated', before: '' })
      expect(appends[0]).toMatchObject({ position: { after_block: { id: 'h-scope' } } })
    })

    it('leaves unplaced a missing heading, and a section that holds a list or a table, without a write', async () => {
      const { adapter, mutations } = fakeClient({ page: [h2('h-scope', 'Scope'), li('l-1', 'one'), h2('h-table', 'Table'), table('t-1', 2)], bare: [h2('h-other', 'Other')] })

      const outcomes = await adapter.updateSections('page', [reword('A scope.'), { kind: 'section-text', heading: 'Table', text: 'A scope.' }])
      const [missing] = await adapter.updateSections('bare', [reword('A scope.')])

      expect(outcomes.map((outcome) => outcome.status)).toEqual(['unplaced', 'unplaced'])
      expect(outcomes[0].reason).toContain('the "Scope" section holds more than paragraphs (bulleted_list_item)')
      expect(outcomes[1].reason).toContain('(table)')
      expect(missing).toEqual({ status: 'unplaced', reason: 'no "Scope" heading on the page' })
      expect(mutations).toEqual([])
    })
  })

  // A kind the adapter does not know is answered, never taken for a table update
  it('leaves unplaced, with the kind named, an update of a kind it does not know', async () => {
    const { adapter, mutations } = fakeClient({ page: [h2('h-scope', 'Scope')] })

    const outcomes = await adapter.updateSections('page', [{ kind: 'reorder-sections', order: ['Scope'] } as never, { kind: 'section-text', heading: 'Scope', text: 'x' }])

    expect(outcomes[0]).toEqual({ status: 'unplaced', reason: 'this adapter cannot apply a "reorder-sections" update' })
    expect(outcomes[1].status).toBe('updated')
    expect(mutations).toEqual(['blocks.children.append'])
  })

  it('answers each update in order', async () => {
    const { adapter } = fakeClient(frTables)

    const outcomes = await adapter.updateSections('page', [
      { kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-001', cells: { Priority: 'P2' } },
      { kind: 'table-cells', heading: 'Summary', rowKey: 'FR-LIVE-001', cells: { Priority: 'P1' } },
      { kind: 'table-cells', heading: 'Nowhere', rowKey: 'x', cells: { Priority: 'P1' } }
    ])

    expect(outcomes.map((outcome) => outcome.status)).toEqual(['unchanged', 'updated', 'unplaced'])
  })
})
