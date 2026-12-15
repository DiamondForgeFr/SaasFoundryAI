import path from 'node:path'

import { Client, isFullPage } from '@notionhq/client'

import { renderEpicPage } from '../../builders/srs/templates/pages/epic.tpl'
import { renderFrPage } from '../../builders/srs/templates/pages/fr.tpl'
import {
  EpicSpec,
  FrSpec,
  PageContent,
  PageRef,
  PageScan,
  RawContent,
  ResolvedParent,
  SectionAddition,
  SectionAdditionOutcome,
  SectionUpdate,
  SectionUpdateOptions,
  SectionUpdateOutcome,
  SrsAdapter
} from '../../builders/srs/types'
import { loadEnvFile } from '../../utils/env-file'
import { renderPageContentToNotionBlocks, renderRichText, renderTableRows } from './page-content.renderer'

export interface NotionSrsAdapterOptions {
  apiToken: string
  notionVersion?: string
  client?: Client
}

type BlocksChildrenListResponse = Awaited<ReturnType<Client['blocks']['children']['list']>>
type BlockResult = BlocksChildrenListResponse['results'][number]
type RawBlock = RawContent['blocks'][number]
type AnyBlockRequest = Parameters<Client['blocks']['children']['append']>[0]['children'][number]

const NOTION_MAX_CHILDREN_PER_REQUEST = 100

export class NotionSrsAdapter implements SrsAdapter {
  private readonly client: Client

  constructor(options: NotionSrsAdapterOptions) {
    if (!options.apiToken && !options.client) {
      throw new Error('NotionSrsAdapter: apiToken is required')
    }
    this.client =
      options.client ??
      new Client({
        auth: options.apiToken,
        notionVersion: options.notionVersion
      })
  }

  async init(): Promise<void> {
    try {
      await this.client.users.me({})
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`NotionSrsAdapter: token validation failed — ${message}`)
    }
  }

  async resolveParent(input: string): Promise<ResolvedParent> {
    const trimmed = input.trim()
    if (!trimmed) {
      throw new Error('NotionSrsAdapter.resolveParent: input is empty — paste the Notion page URL or page ID.')
    }

    const pageId = extractNotionPageId(trimmed)
    if (!pageId) {
      throw new Error(`NotionSrsAdapter.resolveParent: could not extract a Notion page ID from "${trimmed}". Paste the full URL (e.g. https://www.notion.so/My-page-<id>) or the 32-character ID.`)
    }

    try {
      const page = await this.client.pages.retrieve({ page_id: pageId })
      const title = extractPageTitle(page)
      const url = isFullPage(page) ? page.url : undefined
      return { id: pageId, name: title || pageId, url }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`NotionSrsAdapter.resolveParent: could not access page "${pageId}" — ${message}. Make sure the page is shared with your Notion integration.`)
    }
  }

  async createPage(parentPageId: string, title: string, content?: PageContent): Promise<PageRef> {
    const blocks = content ? renderPageContentToNotionBlocks({ blocks: content.blocks }) : []
    return this.createPageWithChildren({ page_id: parentPageId }, title, blocks)
  }

  async createEpicPage(spec: EpicSpec): Promise<PageRef> {
    const pageContent = renderEpicPage(spec)
    const children = renderPageContentToNotionBlocks({ blocks: pageContent.blocks })
    return this.createPageWithChildren({ page_id: spec.parentPageId }, spec.title, children)
  }

  async createFrPage(spec: FrSpec): Promise<PageRef> {
    if (!spec.parentEpicPageId) {
      throw new Error(
        `NotionSrsAdapter.createFrPage: FR "${spec.fr.id}" has no parentEpicPageId resolved. write-srs must resolve FrSpec.parentEpicId to a concrete page id before calling the adapter.`
      )
    }
    const pageContent = renderFrPage(spec)
    const title = pageContent.title ?? `${spec.fr.id} — ${spec.fr.title}`
    const children = renderPageContentToNotionBlocks({ blocks: pageContent.blocks })
    return this.createPageWithChildren({ page_id: spec.parentEpicPageId }, title, children)
  }

  async updatePage(pageId: string, content: PageContent): Promise<void> {
    const blocks = renderPageContentToNotionBlocks(content)
    if (blocks.length === 0) return
    await this.appendChildrenInChunks(pageId, blocks)
  }

  async fetchPage(pageId: string): Promise<RawContent> {
    const [page, allBlocks] = await Promise.all([this.client.pages.retrieve({ page_id: pageId }), this.listAllChildren(pageId)])
    const url = isFullPage(page) ? page.url : ''
    const title = extractPageTitle(page)
    const blocks: RawBlock[] = []
    for (const block of allBlocks) {
      const raw = mapBlockToRaw(block)
      // A table's content lives in its row blocks: an FR page keeps its description,
      // acceptance criteria and references there, and a table read as empty is how every
      // spawned Story body said "No acceptance criteria yet." (#837). One call per table.
      if (raw.kind === 'table' && 'id' in block) raw.rows = await this.readTableRows(block.id)
      blocks.push(raw)
    }
    return { pageId, title, url, blocks }
  }

  /**
   * One request per page (its title is not read), one per table and one per block that holds
   * others. The pages under it come from the same blocks, with no request of their own.
   */
  async scanPage(pageId: string): Promise<PageScan> {
    const scan: PageScan = { blocks: [], childPages: [] }
    await this.scanBlocks(pageId, scan)
    return scan
  }

  private async scanBlocks(parentId: string, scan: PageScan): Promise<void> {
    for (const block of await this.listAllChildren(parentId)) {
      if (isChildPageBlock(block)) {
        scan.childPages.push(pageRefOf(block))
        continue
      }
      const raw = mapBlockToRaw(block)
      scan.blocks.push(raw)
      if (raw.kind === 'table') raw.rows = await this.readTableRows(block.id)
      else {
        if (raw.kind === 'other') raw.text = textOf(block)
        // A database holds its rows as pages of its own, which no block lists
        if ('type' in block && block.has_children && block.type !== 'child_database') await this.scanBlocks(block.id, scan)
      }
    }
  }

  private async readTableRows(tableId: string): Promise<string[][]> {
    return (await this.listAllChildren(tableId)).filter(isTableRowBlock).map((row) => row.table_row.cells.map(extractRichText))
  }

  async listChildren(parentPageId: string): Promise<PageRef[]> {
    const allBlocks = await this.listAllChildren(parentPageId)
    const refs: PageRef[] = []
    for (const block of allBlocks) {
      if (!isChildPageBlock(block)) continue
      refs.push(pageRefOf(block))
    }
    return refs
  }

  async move(pageId: string, newParentPageId: string): Promise<void> {
    await this.client.pages.move({ page_id: pageId, parent: { type: 'page_id', page_id: newParentPageId } })
  }

  async extendSections(pageId: string, additions: SectionAddition[]): Promise<SectionAdditionOutcome[]> {
    const outcomes: SectionAdditionOutcome[] = []
    // Read again for each addition: the previous one moved the blocks it is placed among
    for (const addition of additions) outcomes.push(await this.extendSection(pageId, addition))
    return outcomes
  }

  private async extendSection(pageId: string, addition: SectionAddition): Promise<SectionAdditionOutcome> {
    const blocks = await this.listAllChildren(pageId)
    const start = blocks.findIndex((block) => sameHeading(headingText(block), addition.heading))
    const end = start === -1 ? -1 : nextHeadingIndex(blocks, start)
    const section = start === -1 ? [] : blocks.slice(start + 1, end)

    if (addition.kind === 'list-items') {
      if (start === -1) {
        const before = addition.createBefore ? blocks.findIndex((block) => sameHeading(headingText(block), addition.createBefore!)) : -1
        if (before <= 0 && !addition.createAtEnd) return 'unplaced'
        const children = renderPageContentToNotionBlocks({
          blocks: [
            { kind: 'heading', level: 2, text: addition.heading },
            ...(addition.intro ? [{ kind: 'paragraph' as const, text: addition.intro }] : []),
            { kind: 'bulleted_list', items: addition.items }
          ]
        })
        if (before > 0) await this.appendAfter(pageId, blockId(blocks[before - 1]), children)
        else await this.appendChildrenInChunks(pageId, children)
        return 'extended'
      }
      const listed = section.filter(isBulletBlock).map((block) => extractRichText(block.bulleted_list_item.rich_text).trim())
      const missing = addition.items.filter((item) => !listed.includes(item.trim()))
      if (missing.length === 0) return 'unchanged'
      // A section written empty holds only its "No … yet." line: the list takes its place, as a table does
      const placeholder = section.length === 1 && isPlaceholder(section[0]) ? section[0] : undefined
      const lastBullet = [...section].reverse().find(isBulletBlock)
      const anchor = lastBullet ?? section.at(-1) ?? blocks[start]
      await this.appendAfter(pageId, blockId(anchor), renderPageContentToNotionBlocks({ blocks: [{ kind: 'bulleted_list', items: missing }] }))
      if (placeholder) await this.client.blocks.delete({ block_id: blockId(placeholder) })
      return 'extended'
    }

    if (start === -1) return 'unplaced'
    const table = section.find(isTableBlock)
    if (!table) {
      // A section written empty holds only its "No … yet." line: the table takes its place
      const placeholder = section.length === 1 && isPlaceholder(section[0]) ? section[0] : undefined
      const [first] = addition.layouts
      if (!first) return 'unplaced'
      const anchor = placeholder ?? section.at(-1) ?? blocks[start]
      await this.appendAfter(pageId, blockId(anchor), renderPageContentToNotionBlocks({ blocks: [{ kind: 'table', header: first.header, rows: first.rows }] }))
      if (placeholder) await this.client.blocks.delete({ block_id: blockId(placeholder) })
      return 'extended'
    }
    const layout = addition.layouts.find((candidate) => candidate.header.length === table.table.table_width)
    if (!layout) return 'unplaced'
    const known = new Set((await this.listAllChildren(table.id)).filter(isTableRowBlock).map((row) => extractRichText(row.table_row.cells[0] ?? []).trim()))
    const rows = layout.rows.filter((row) => !known.has((row[0] ?? '').trim()))
    if (rows.length === 0) return 'unchanged'
    await this.client.blocks.children.append({ block_id: table.id, children: renderTableRows(rows) })
    return 'extended'
  }

  async updateSections(pageId: string, updates: SectionUpdate[], options: SectionUpdateOptions = {}): Promise<SectionUpdateOutcome[]> {
    const outcomes: SectionUpdateOutcome[] = []
    // Read again for each update: a heading the previous one rewrote is found under its new text
    for (const update of updates) outcomes.push(await this.updateSection(pageId, update, options.dryRun === true))
    return outcomes
  }

  private async updateSection(pageId: string, update: SectionUpdate, dryRun: boolean): Promise<SectionUpdateOutcome> {
    if (update.kind === 'title') return this.updateTitle(pageId, update.text, dryRun)
    // A kind this adapter does not know is reported as not placed, never taken for another kind's update
    const kind: string = update.kind
    if (!KNOWN_UPDATE_KINDS.includes(kind)) return unplaced(`this adapter cannot apply a "${kind}" update`)

    const blocks = await this.listAllChildren(pageId)
    const start = blocks.findIndex((block) => sameHeading(headingText(block), update.heading))
    if (start === -1) return unplaced(`no "${update.heading}" heading on the page`)

    if (update.kind === 'heading') {
      const current = headingText(blocks[start]) ?? ''
      if (current.trim() === update.text.trim()) return { status: 'unchanged', before: current }
      if (!dryRun) await this.rewriteHeading(blocks[start], update.text)
      return { status: 'updated', before: current }
    }

    if (update.kind === 'list-item') {
      const bullets = blocks.slice(start + 1, nextHeadingIndex(blocks, start)).filter(isBulletBlock)
      const textOfBullet = (bullet: BulletBlock): string => extractRichText(bullet.bulleted_list_item.rich_text).trim()
      // A list that already holds the new text is left alone: rewriting a second bullet would repeat it
      if (bullets.some((bullet) => textOfBullet(bullet) === update.text.trim())) return { status: 'unchanged', before: update.text }
      const target = bullets.find((bullet) => textOfBullet(bullet) === update.from.trim())
      if (!target) return unplaced(`no "${update.from}" item under "${update.heading}"`)
      if (!dryRun) await this.client.blocks.update({ block_id: target.id, bulleted_list_item: { rich_text: renderRichText(update.text) } })
      return { status: 'updated', before: textOfBullet(target) }
    }

    if (update.kind === 'section-text') return this.updateSectionText(pageId, blocks.slice(start + 1, nextHeadingIndex(blocks, start)), blocks[start], update, dryRun)

    const table = blocks.slice(start + 1, nextHeadingIndex(blocks, start)).find(isTableBlock)
    if (!table) return unplaced(`no table under "${update.heading}"`)
    const [headerRow, ...body] = (await this.listAllChildren(table.id)).filter(isTableRowBlock)
    if (!headerRow) return unplaced(`the table under "${update.heading}" has no header row`)

    const headers = headerRow.table_row.cells.map((cell) => extractRichText(cell).trim())
    const columns = new Map<string, number>()
    for (const name of Object.keys(update.cells)) {
      const column = headers.findIndex((header) => header.toLowerCase() === name.trim().toLowerCase())
      if (column === -1) return unplaced(`the table under "${update.heading}" has no "${name}" column (it has: ${headers.join(', ')})`)
      columns.set(name, column)
    }
    const rows = body.filter((row) => extractRichText(row.table_row.cells[0] ?? []).trim() === update.rowKey.trim())
    if (rows.length === 0) return unplaced(`no "${update.rowKey}" row in the table under "${update.heading}"`)
    if (rows.length > 1) return unplaced(`${rows.length} rows start with "${update.rowKey}" in the table under "${update.heading}": it is not clear which one to change`)

    const row = rows[0]
    const cells: unknown[][] = headers.map((_, column) => (row.table_row.cells[column] ?? []).map(asRequestRichText))
    const before: Record<string, string> = {}
    let changed = false
    for (const [name, text] of Object.entries(update.cells)) {
      const column = columns.get(name)!
      const current = extractRichText(row.table_row.cells[column] ?? [])
      before[name] = current
      if (current.trim() === text.trim()) continue
      cells[column] = renderRichText(text)
      changed = true
    }
    // Only the cells named are rewritten: the others are sent back as they were read
    if (changed && !dryRun) await this.client.blocks.update({ block_id: row.id, table_row: { cells: cells as never } })
    return { status: changed ? 'updated' : 'unchanged', before }
  }

  /**
   * Rewrites the prose under a heading (#1445): the section's paragraphs take the new text, one
   * paragraph per blank line, the first ones in place so they keep their block, and the surplus
   * ones are removed or appended. A section that holds anything but paragraphs (a table, a list)
   * is not prose to rewrite, and is left alone.
   */
  private async updateSectionText(
    pageId: string,
    section: BlockResult[],
    heading: BlockResult,
    update: Extract<SectionUpdate, { kind: 'section-text' }>,
    dryRun: boolean
  ): Promise<SectionUpdateOutcome> {
    const other = section.find((block) => !isParagraphBlock(block))
    if (other) return unplaced(`the "${update.heading}" section holds more than paragraphs (${'type' in other ? other.type : 'a block'}): only prose is rewritten`)
    const textOfParagraph = (paragraph: ParagraphBlock): string => extractRichText(paragraph.paragraph.rich_text).trim()
    // A blank paragraph is spacing: it stays where it is
    const paragraphs = section.filter(isParagraphBlock).filter((paragraph) => textOfParagraph(paragraph) !== '')
    const current = paragraphs.map(textOfParagraph)
    const wanted = update.text
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean)
    const before = current.join('\n\n')
    if (current.length === wanted.length && current.every((paragraph, index) => paragraph === wanted[index])) return { status: 'unchanged', before }
    if (dryRun) return { status: 'updated', before }

    const shared = Math.min(current.length, wanted.length)
    for (let index = 0; index < shared; index++) {
      if (current[index] === wanted[index]) continue
      await this.client.blocks.update({ block_id: paragraphs[index].id, paragraph: { rich_text: renderRichText(wanted[index]) } })
    }
    for (const surplus of paragraphs.slice(shared)) await this.client.blocks.delete({ block_id: surplus.id })
    if (wanted.length > shared) {
      const anchor = paragraphs[shared - 1] ?? heading
      await this.appendAfter(pageId, blockId(anchor), renderPageContentToNotionBlocks({ blocks: wanted.slice(shared).map((text) => ({ kind: 'paragraph' as const, text })) }))
    }
    return { status: 'updated', before }
  }

  private async rewriteHeading(block: BlockResult, text: string): Promise<void> {
    if (!('type' in block)) return
    const rich_text = renderRichText(text)
    if (block.type === 'heading_1') await this.client.blocks.update({ block_id: block.id, heading_1: { rich_text } })
    else if (block.type === 'heading_2') await this.client.blocks.update({ block_id: block.id, heading_2: { rich_text } })
    else if (block.type === 'heading_3') await this.client.blocks.update({ block_id: block.id, heading_3: { rich_text } })
  }

  private async updateTitle(pageId: string, text: string, dryRun: boolean): Promise<SectionUpdateOutcome> {
    const page = await this.client.pages.retrieve({ page_id: pageId })
    const current = extractPageTitle(page)
    if (current.trim() === text.trim()) return { status: 'unchanged', before: current }
    // The title property is named "title" under a page and "Name" in a database: find it by its type
    const property = isFullPage(page) ? Object.entries(page.properties).find(([, value]) => value.type === 'title') : undefined
    if (!property) return unplaced('the page has no title property')
    if (!dryRun) await this.client.pages.update({ page_id: pageId, properties: { [property[0]]: { title: renderRichText(text) } } })
    return { status: 'updated', before: current }
  }

  private async appendAfter(pageId: string, afterBlockId: string, children: AnyBlockRequest[]): Promise<void> {
    await this.client.blocks.children.append({ block_id: pageId, children, position: { type: 'after_block', after_block: { id: afterBlockId } } })
  }

  private async createPageWithChildren(parent: { page_id: string }, titleContent: string, children: AnyBlockRequest[]): Promise<PageRef> {
    const firstChunk = children.slice(0, NOTION_MAX_CHILDREN_PER_REQUEST)
    const rest = children.slice(NOTION_MAX_CHILDREN_PER_REQUEST)

    const response = await this.client.pages.create({
      parent,
      properties: { title: { title: [{ type: 'text', text: { content: titleContent } }] } },
      children: firstChunk
    })

    const pageId = response.id
    const url = isFullPage(response) ? response.url : ''

    if (rest.length > 0) {
      try {
        await this.appendChildrenInChunks(pageId, rest)
      } catch (error) {
        // Rollback: archive the partially-created page so we do not leave orphans.
        try {
          await this.client.pages.update({ page_id: pageId, archived: true })
        } catch {
          // best-effort; surface the original error
        }
        throw error
      }
    }

    return { id: pageId, url, title: titleContent }
  }

  private async appendChildrenInChunks(pageId: string, children: AnyBlockRequest[]): Promise<void> {
    for (let i = 0; i < children.length; i += NOTION_MAX_CHILDREN_PER_REQUEST) {
      const chunk = children.slice(i, i + NOTION_MAX_CHILDREN_PER_REQUEST)
      await this.client.blocks.children.append({ block_id: pageId, children: chunk })
    }
  }

  private async listAllChildren(pageId: string): Promise<BlockResult[]> {
    const all: BlockResult[] = []
    let cursor: string | undefined = undefined
    do {
      const response: BlocksChildrenListResponse = await this.client.blocks.children.list({
        block_id: pageId,
        page_size: NOTION_MAX_CHILDREN_PER_REQUEST,
        start_cursor: cursor
      })
      all.push(...response.results)
      cursor = response.has_more ? (response.next_cursor ?? undefined) : undefined
    } while (cursor)
    return all
  }
}

export function createNotionSrsAdapterFromEnv(): NotionSrsAdapter {
  if (!process.env.NOTION_API_TOKEN) {
    loadEnvFile(path.join(process.cwd(), '.env'))
  }
  const apiToken = process.env.NOTION_API_TOKEN
  if (!apiToken) {
    throw new Error('createNotionSrsAdapterFromEnv: NOTION_API_TOKEN is not set (checked process.env and .env). Run `sf update` to persist it, or export it manually.')
  }
  return new NotionSrsAdapter({
    apiToken,
    notionVersion: process.env.NOTION_API_VERSION
  })
}

const NOTION_ID_LENGTH = 32
const NOTION_ID_REGEX = /[0-9a-f]{32}/i
// Only match a 32-hex id sitting at a natural URL boundary: preceded by
// start-of-string, `/`, or `-` (standard Notion slug-id pattern) and followed
// by end-of-string, `?`, `#`, or `/`. Rejects stray hex blobs buried in query
// strings or other URL positions to avoid resolving to the wrong page.
const ANCHORED_NOTION_ID_REGEX = /(?:^|[-/])([0-9a-f]{32})(?=$|[?#/])/gi

/**
 * Composes a page URL from its id.
 *
 * A `child_page` block carries no URL — the API does not return one — and this
 * used to be filled with an empty string, so every ticket spawned from the SRS
 * linked back to nothing. Retrieving each page to read its real `url` would cost
 * one request per FR: 236 extra calls on the live tree, on every walk.
 *
 * The dash-less id form resolves and redirects to the canonical slug, which is
 * the same page a human would land on.
 */
export function notionPageUrl(pageId: string): string {
  return `https://www.notion.so/${pageId.replace(/-/g, '')}`
}

export function extractNotionPageId(input: string): string | null {
  const clean = input.trim().replace(/^<|>$/g, '')
  const direct = clean.replace(/-/g, '')
  if (direct.length === NOTION_ID_LENGTH && NOTION_ID_REGEX.test(direct)) {
    return formatNotionId(direct)
  }
  const matches = Array.from(clean.matchAll(ANCHORED_NOTION_ID_REGEX))
  if (matches.length === 1) return formatNotionId(matches[0][1])
  // Ambiguous (multiple candidates) or none — refuse to guess.
  return null
}

function formatNotionId(raw: string): string {
  const normalized = raw.toLowerCase()
  return `${normalized.slice(0, 8)}-${normalized.slice(8, 12)}-${normalized.slice(12, 16)}-${normalized.slice(16, 20)}-${normalized.slice(20)}`
}

function extractPageTitle(page: Awaited<ReturnType<Client['pages']['retrieve']>>): string {
  if (!isFullPage(page)) return ''
  const title = page.properties['title'] ?? page.properties['Name']
  if (!title || title.type !== 'title') return ''
  return title.title.map((t) => (t.type === 'text' ? t.text.content : t.plain_text)).join('')
}

function isTableRowBlock(block: BlockResult): block is BlockResult & { type: 'table_row'; table_row: { cells: RichTextResult[][] } } {
  return 'type' in block && block.type === 'table_row'
}

function isChildPageBlock(block: BlockResult): block is BlockResult & { type: 'child_page'; child_page: { title: string } } {
  return 'type' in block && block.type === 'child_page'
}

function pageRefOf(block: { id: string; child_page: { title: string } }): PageRef {
  return { id: block.id, url: notionPageUrl(block.id), title: block.child_page.title }
}

/** The text of a block of any type that writes some: its rich text and its caption. */
function textOf(block: BlockResult): string {
  if (!('type' in block)) return ''
  const payload = (block as unknown as Record<string, { rich_text?: RichTextResult[]; caption?: RichTextResult[] } | undefined>)[block.type]
  return [payload?.rich_text, payload?.caption].flatMap((rich) => (Array.isArray(rich) ? [extractRichText(rich)] : [])).join(' ')
}

function headingText(block: BlockResult): string | undefined {
  if (!('type' in block)) return undefined
  if (block.type === 'heading_1') return extractRichText(block.heading_1.rich_text)
  if (block.type === 'heading_2') return extractRichText(block.heading_2.rich_text)
  if (block.type === 'heading_3') return extractRichText(block.heading_3.rich_text)
  return undefined
}

function sameHeading(text: string | undefined, heading: string): boolean {
  return text !== undefined && text.trim().toLowerCase() === heading.trim().toLowerCase()
}

function nextHeadingIndex(blocks: BlockResult[], start: number): number {
  const next = blocks.findIndex((block, index) => index > start && headingText(block) !== undefined)
  return next === -1 ? blocks.length : next
}

function blockId(block: BlockResult): string {
  return block.id
}

type BulletBlock = Extract<BlockResult, { type: 'bulleted_list_item' }>
type TableBlock = Extract<BlockResult, { type: 'table' }>
type ParagraphBlock = Extract<BlockResult, { type: 'paragraph' }>

/** The kinds of update `updateSection` places; any other is reported as not placed. */
const KNOWN_UPDATE_KINDS: string[] = ['table-cells', 'heading', 'list-item', 'section-text']

function isParagraphBlock(block: BlockResult): block is ParagraphBlock {
  return 'type' in block && block.type === 'paragraph'
}

function isBulletBlock(block: BlockResult): block is BulletBlock {
  return 'type' in block && block.type === 'bulleted_list_item'
}

function isTableBlock(block: BlockResult): block is TableBlock {
  return 'type' in block && block.type === 'table'
}

function isPlaceholder(block: BlockResult): boolean {
  return 'type' in block && block.type === 'paragraph' && /^No .+ yet\.$/.test(extractRichText(block.paragraph.rich_text).trim())
}

function mapBlockToRaw(block: BlockResult): RawBlock {
  if (!('type' in block)) return { kind: 'other', text: '' }
  switch (block.type) {
    case 'heading_1':
      return { kind: 'heading', text: extractRichText(block.heading_1.rich_text) }
    case 'heading_2':
      return { kind: 'heading', text: extractRichText(block.heading_2.rich_text) }
    case 'heading_3':
      return { kind: 'heading', text: extractRichText(block.heading_3.rich_text) }
    case 'paragraph':
      return { kind: 'paragraph', text: extractRichText(block.paragraph.rich_text) }
    case 'bulleted_list_item':
      return { kind: 'list', text: extractRichText(block.bulleted_list_item.rich_text) }
    case 'numbered_list_item':
      return { kind: 'list', text: extractRichText(block.numbered_list_item.rich_text) }
    case 'table':
      return { kind: 'table', text: '' }
    default:
      return { kind: 'other', text: '' }
  }
}

type RichTextResult = { type: string; plain_text?: string; text?: { content: string; link?: { url: string } | null }; annotations?: Record<string, unknown> }

function extractRichText(rich: RichTextResult[]): string {
  return rich.map((t) => t.plain_text ?? t.text?.content ?? '').join('')
}

function unplaced(reason: string): SectionUpdateOutcome {
  return { status: 'unplaced', reason }
}

/**
 * A piece of rich text as it was read, in the shape a request takes: the fields the API only
 * returns (`plain_text`, `href`) are dropped from a text object, and its formatting and link stay.
 */
function asRequestRichText(item: RichTextResult): unknown {
  if (item.type !== 'text' || !item.text) return item
  return { type: 'text', text: { content: item.text.content, ...(item.text.link ? { link: item.text.link } : {}) }, ...(item.annotations ? { annotations: item.annotations } : {}) }
}
