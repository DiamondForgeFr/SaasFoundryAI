import { AcChange, formatAcChanges, parseAcChanges, withoutAcChanges } from '../../acceptance-criteria'
import { showTicket, TicketKeyStyle } from '../../../../workflow/ticket-key'
import { composeFrTitle } from '../../fr-title-format'
import { NUMBER_STYLE, recordedTicketSource, ticketOfReference } from '../../ticket-refs'
import { FrItem, FrSpec, isComplexity, PageBlock, PageContent, Priority, SectionAddition, SectionUpdate } from '../../types'
import { EMPTY_CELL, FrField, listedCells, REFERENCE_COLUMNS, referenceCells, refsCell } from './fr-fields'

/**
 * The section an FR page gains when a ticket amends the FR (#1445): one `Changed for #N` line per
 * amendment. It is created at the end of the page the first time, and it is the evidence the
 * spawner reads to know that the FR was amended for a ticket.
 */
export const FR_CHANGES_HEADING = 'Changes'

/** `Changed for #2964 — Amends FR-X — title (priority) [acceptance criteria: AC-2 replaced]`; `Changed for PROJ-12 — …` in key style. */
export function frChangeLine(ticket: string, change: string, acChanges: AcChange[] = []): string {
  const bracket = formatAcChanges(acChanges)
  // A change the caller already worded with its own bracket is not given a second one
  const worded = withoutAcChanges(change) !== change.trim()
  return `Changed for ${showTicket(ticket)} — ${change}${bracket && !worded ? ` ${bracket}` : ''}`
}

export interface FrChangeRecord {
  /** The ticket number, without `#`, or the ticket key. */
  ticket: string
  /** The change as worded, without its acceptance-criteria bracket. */
  change: string
  /** The acceptance criteria the line says were replaced, added or removed. */
  acChanges: AcChange[]
  /** The whole line. */
  line: string
}

function changeLinePattern(key: TicketKeyStyle): RegExp {
  return new RegExp(`^Changed for (${recordedTicketSource(key)})\\s+[—–-]\\s+(.+)$`, 's')
}

/** The line of a record without its `Changed for #N — `, its acceptance-criteria bracket kept. */
export function changeOfLine(line: string, key: TicketKeyStyle = NUMBER_STYLE): string {
  return changeLinePattern(key).exec(line)?.[2] ?? line
}

/** The `Changed for #N` lines of a page's Changes section, in their order; any other line is left out. */
export function parseFrChangeLines(items: string[], key: TicketKeyStyle = NUMBER_STYLE): FrChangeRecord[] {
  const pattern = changeLinePattern(key)
  const records: FrChangeRecord[] = []
  for (const item of items) {
    const match = pattern.exec(item.trim())
    if (!match) continue
    records.push({ ticket: ticketOfReference(match[1]), change: withoutAcChanges(match[2]), acChanges: parseAcChanges(match[2]), line: item.trim() })
  }
  return records
}

/** What an FR page (or a feature page amended for a ticket) needs to hold the line: the section at the end of the page when it has none. */
export function frChangeAdditions(line: string): SectionAddition[] {
  return [{ kind: 'list-items', heading: FR_CHANGES_HEADING, items: [line], createAtEnd: true }]
}

/** The heading of the first table of an FR page; the reader that amends a page finds it by this text. */
export const FR_SUMMARY_HEADING = 'Summary'

const SUMMARY_HEADER = ['ID', 'Requirement', 'Priority', 'Related UR', 'Related DS', 'Related TC']

/** The labels of the Field/Value table: written by `renderFrPage`, read back by `readFrDetail`. */
const LABELS = {
  id: 'ID',
  title: 'Title',
  endpoint: 'Endpoint',
  priority: 'Priority',
  complexity: 'Complexity',
  urRefs: 'Related UR',
  dsRefs: 'Related DS',
  tcRefs: 'Related TC',
  description: 'Description',
  requestBody: 'Request Body',
  acceptanceCriteria: 'Acceptance Criteria',
  validationRules: 'Validation Rules',
  securityRationale: 'Security Rationale'
} as const

function priorityCell(priority?: Priority): string {
  return priority ?? EMPTY_CELL
}

function textCell(value?: string): string {
  return value && value.trim().length > 0 ? value : EMPTY_CELL
}

function listCell(items?: string[]): string {
  if (!items || items.length === 0) return EMPTY_CELL
  return items.map((item) => `• ${item}`).join('\n')
}

function summaryRow(fr: FrItem): string[] {
  return [fr.id, fr.title, priorityCell(fr.priority), refsCell(fr.urRefs), refsCell(fr.dsRefs), refsCell(fr.tcRefs)]
}

function detailRows(fr: FrItem): string[][] {
  return [
    [LABELS.id, fr.id],
    [LABELS.title, fr.title],
    [LABELS.endpoint, textCell(fr.endpoint)],
    [LABELS.priority, priorityCell(fr.priority)],
    [LABELS.complexity, textCell(fr.complexity)],
    [LABELS.urRefs, refsCell(fr.urRefs)],
    [LABELS.dsRefs, refsCell(fr.dsRefs)],
    [LABELS.tcRefs, refsCell(fr.tcRefs)],
    [LABELS.description, textCell(fr.description)],
    [LABELS.requestBody, textCell(fr.requestBody)],
    [LABELS.acceptanceCriteria, listCell(fr.acceptanceCriteria)],
    [LABELS.validationRules, listCell(fr.validationRules)],
    [LABELS.securityRationale, textCell(fr.securityRationale)]
  ]
}

export function renderFrPage(spec: FrSpec): PageContent {
  const frs: FrItem[] = [spec.fr]
  const blocks: PageBlock[] = []

  blocks.push({ kind: 'heading', level: 2, text: FR_SUMMARY_HEADING })
  blocks.push({
    kind: 'table',
    header: SUMMARY_HEADER,
    rows: frs.map(summaryRow)
  })

  blocks.push({ kind: 'divider' })

  frs.forEach((fr, idx) => {
    blocks.push({ kind: 'heading', level: 2, text: composeFrTitle(fr.id, fr.title) })
    blocks.push({ kind: 'table', header: ['Field', 'Value'], rows: detailRows(fr) })
    if (idx < frs.length - 1) blocks.push({ kind: 'divider' })
  })

  return { title: composeFrTitle(spec.fr.id, spec.fr.title), blocks }
}

function readText(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed && trimmed !== EMPTY_CELL ? trimmed : undefined
}

/** `• a\n• b`, the list a cell holds, back to its items. */
function readList(value: string | undefined): string[] {
  const text = readText(value)
  if (!text) return []
  return text
    .split('\n')
    .map((line) => line.replace(/^\s*[•\-*]\s*/, '').trim())
    .filter((line) => line && line !== EMPTY_CELL)
}

function readRefs(value: string | undefined): string[] {
  const text = readText(value)
  if (!text) return []
  return text
    .split(',')
    .map((ref) => ref.trim())
    .filter((ref) => ref && ref !== EMPTY_CELL)
}

/**
 * The FR a page's Field/Value table describes: the inverse of what `renderFrPage` writes there.
 * Only what the table holds is read, and `fallback` stands in for an id or title it lacks.
 */
export function readFrDetail(rows: string[][], fallback: Pick<FrItem, 'id' | 'title'>): FrItem {
  const fields = new Map<string, string>()
  for (const [label, value] of rows.slice(1)) if (label) fields.set(label.trim(), value ?? '')
  const priority = readText(fields.get(LABELS.priority))
  const complexity = readText(fields.get(LABELS.complexity))
  return {
    id: fallback.id,
    title: readText(fields.get(LABELS.title)) ?? fallback.title,
    endpoint: readText(fields.get(LABELS.endpoint)),
    priority: priority === 'P1' || priority === 'P2' || priority === 'P3' ? priority : undefined,
    complexity: isComplexity(complexity) ? complexity : undefined,
    urRefs: readRefs(fields.get(LABELS.urRefs)),
    dsRefs: readRefs(fields.get(LABELS.dsRefs)),
    tcRefs: readRefs(fields.get(LABELS.tcRefs)),
    description: readText(fields.get(LABELS.description)),
    requestBody: readText(fields.get(LABELS.requestBody)),
    acceptanceCriteria: readList(fields.get(LABELS.acceptanceCriteria)),
    validationRules: readList(fields.get(LABELS.validationRules)),
    securityRationale: readText(fields.get(LABELS.securityRationale))
  }
}

/** The headings an FR page carries now: the first names its summary table, the second its detail table. */
export interface FrPageHeadings {
  summary: string
  detail: string
}

/** The label of each amendable field in the Field/Value table. */
const FIELD_LABELS: Record<FrField, string> = {
  title: LABELS.title,
  description: LABELS.description,
  priority: LABELS.priority,
  complexity: LABELS.complexity,
  endpoint: LABELS.endpoint,
  requestBody: LABELS.requestBody,
  securityRationale: LABELS.securityRationale,
  acceptanceCriteria: LABELS.acceptanceCriteria,
  validationRules: LABELS.validationRules,
  urRefs: LABELS.urRefs,
  dsRefs: LABELS.dsRefs,
  tcRefs: LABELS.tcRefs
}

/**
 * What an FR page needs to hold the amended `fields` of `fr`, in place (#945): the cells of its
 * Summary table (its requirement, priority and references) and of its Field/Value table, then — for
 * a new title — its heading and its page title. The cells are addressed under the headings the page
 * has now, so the detail table is amended before its heading is renamed. The values are asserted,
 * not diffed: the page tells which of them it already holds.
 */
export function frPageUpdates(fr: FrItem, fields: readonly FrField[], headings: FrPageHeadings): SectionUpdate[] {
  const updates: SectionUpdate[] = []

  const summary = { ...listedCells(fr, fields), ...referenceCells(fr, fields, REFERENCE_COLUMNS) }
  if (Object.keys(summary).length > 0) updates.push({ kind: 'table-cells', heading: headings.summary, rowKey: fr.id, cells: summary })

  const rows = new Map(detailRows(fr).map(([label, value]) => [label, value]))
  for (const field of fields) updates.push({ kind: 'table-cells', heading: headings.detail, rowKey: FIELD_LABELS[field], cells: { Value: rows.get(FIELD_LABELS[field]) ?? EMPTY_CELL } })

  if (fields.includes('title')) {
    const title = composeFrTitle(fr.id, fr.title)
    updates.push({ kind: 'heading', heading: headings.detail, text: title }, { kind: 'title', text: title })
  }
  return updates
}
