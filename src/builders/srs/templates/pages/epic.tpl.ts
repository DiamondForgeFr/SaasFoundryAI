import { showTicket, TicketKeyStyle } from '../../../../workflow/ticket-key'
import { NUMBER_STYLE, recordedTicketSource, ticketOfReference } from '../../ticket-refs'
import { DsItem, EpicSpec, FrItem, NfrItem, PageBlock, PageContent, Priority, SectionAddition, SectionUpdate, TcItem, UrItem } from '../../types'
import { EMPTY_CELL, FrField, listedCells, ReferenceField, referenceCells, refsCell } from './fr-fields'

/**
 * The section headings of a feature page. `write-srs` adds to these sections on a feature
 * written in an earlier batch (#899, #900), and the spawn parser reads them back: one source.
 */
export const FEATURE_HEADINGS = {
  versions: 'Versions',
  traceability: 'Traceability',
  urs: 'User Requirements (UR)',
  frs: 'Functional Requirements (FR)',
  ds: 'Design Specifications (DS)',
  tc: 'Test Cases (TC)',
  nfr: 'Non-Functional Requirements (NFR)'
} as const

/** The sections of a version page: an FR added to an existing version extends both (#917). */
export const VERSION_HEADINGS = {
  changes: 'What changed in this version',
  frs: FEATURE_HEADINGS.frs
} as const

export const VERSION_FR_HEADER = ['ID', 'Requirement', 'Priority']

/** The columns of the feature's FR table before its Version column, which a feature may or may not have. */
const FEATURE_FR_HEADER = ['ID', 'Requirement', 'Priority', 'Related UR', 'Related DS']

function versionFrRow(fr: FrItem): string[] {
  return [fr.id, fr.title, priorityCell(fr.priority)]
}

/** The line "What changed" gains when an FR joins an existing version, unless the spec words it. */
export function versionChangeLine(fr: Pick<FrItem, 'id' | 'title'>, change?: string): string {
  return change?.trim() || `Adds ${fr.id} — ${fr.title}`
}

/** What a version written in an earlier batch gains from a new FR: its change line and its FR row. */
export function versionFrAdditions(fr: FrItem, change?: string): SectionAddition[] {
  return [
    { kind: 'list-items', heading: VERSION_HEADINGS.changes, items: [versionChangeLine(fr, change)] },
    { kind: 'table-rows', heading: VERSION_HEADINGS.frs, layouts: [{ header: VERSION_FR_HEADER, rows: [versionFrRow(fr)] }] }
  ]
}

/**
 * The line "What changed" gains when an FR is amended in place (#945), unless the patch words it:
 * it names the fields the patch changes, so applying the same patch again states the same line.
 */
export function versionAmendmentLine(fr: Pick<FrItem, 'id' | 'title'>, fields: string[], change?: string): string {
  return change?.trim() || `Amends ${fr.id} — ${fr.title}${fields.length > 0 ? ` (${fields.join(', ')})` : ''}`
}

/**
 * The line "What changed" holds for a change made for a ticket (#1445): the line followed by `(#N)`, or `(PROJ-N)` in key style.
 * That suffix is how a later spawn finds the version that records the ticket's amendments.
 */
export function withTicketRef(line: string, ticket: string): string {
  const text = line.trim()
  const reference = `(${showTicket(ticket)})`
  return text.endsWith(reference) ? text : `${text} ${reference}`
}

/** The tickets a "What changed" line names with the `(#N)` it ends with; a `(#N)` inside the text is part of what the line says. */
export function ticketRefsOf(line: string, key: TicketKeyStyle = NUMBER_STYLE): string[] {
  const reference = recordedTicketSource(key)
  const trailing = new RegExp(`((?:\\s*\\(${reference}\\))+)$`).exec(line.trim())
  return trailing ? [...trailing[1].matchAll(new RegExp(`\\((${reference})\\)`, 'g'))].map((match) => ticketOfReference(match[1])) : []
}

/** The change line alone: an amended FR keeps its row in the version's FR table. */
export function versionAmendmentAdditions(line: string): SectionAddition[] {
  return [{ kind: 'list-items', heading: VERSION_HEADINGS.changes, items: [line] }]
}

/** The cells of an FR's row in the FR table of its version that show the amended `fields`: its title and its priority. */
export function versionFrUpdates(fr: FrItem, fields: readonly FrField[]): SectionUpdate[] {
  const cells = listedCells(fr, fields)
  return Object.keys(cells).length > 0 ? [{ kind: 'table-cells', heading: VERSION_HEADINGS.frs, rowKey: fr.id, cells }] : []
}

/** The columns of the FR table of a feature that list an FR's references: it has no `Related TC` column. */
const FEATURE_FR_REFERENCE_COLUMNS: Partial<Record<ReferenceField, string>> = { urRefs: 'Related UR', dsRefs: 'Related DS' }

/**
 * The same cells in the FR table of the feature. The columns are found by their header, so a
 * table with or without the Version column is amended the same way, and the group header rows
 * between FRs are never touched.
 *
 * The references (#1056) are a second update of the same row: a table edited by hand that lost
 * its `Related UR` or `Related DS` column then loses only those cells, not the new title or priority.
 */
export function featureFrUpdates(fr: FrItem, fields: readonly FrField[]): SectionUpdate[] {
  const updates: SectionUpdate[] = []
  for (const cells of [listedCells(fr, fields), referenceCells(fr, fields, FEATURE_FR_REFERENCE_COLUMNS)]) {
    if (Object.keys(cells).length > 0) updates.push({ kind: 'table-cells', heading: FEATURE_HEADINGS.frs, rowKey: fr.id, cells })
  }
  return updates
}

/** The feature table that lists the rows each reference of an FR points to. A row's `Related FR` cell names the FRs that reference it. */
export const FEATURE_REFERENCE_TABLES: Record<ReferenceField, string> = { urRefs: FEATURE_HEADINGS.urs, dsRefs: FEATURE_HEADINGS.ds, tcRefs: FEATURE_HEADINGS.tc }
export const RELATED_FR_COLUMN = 'Related FR'

/** The tokens of a `Related FR` cell: split on the commas outside parentheses, so a hand note such as `FR-A (partial, see B)` stays one. */
function relatedFrTokens(cell: string): string[] {
  const tokens: string[] = []
  let depth = 0
  let token = ''
  for (const char of cell) {
    if (char === '(') depth++
    else if (char === ')') depth = Math.max(0, depth - 1)
    if (char === ',' && depth === 0) {
      tokens.push(token)
      token = ''
    } else token += char
  }
  tokens.push(token)
  return tokens.map((entry) => entry.trim()).filter((entry) => entry !== '' && entry !== EMPTY_CELL)
}

/** Whether a `Related FR` token names the FR: its leading id is the FR's, whatever note follows (`FR-A (partial)`). */
function namesFr(token: string, frId: string): boolean {
  const id = frId.trim().toUpperCase()
  const upper = token.toUpperCase()
  return upper.startsWith(id) && !/[A-Z0-9-]/.test(upper.charAt(id.length))
}

/**
 * The `Related FR` cell of a UR, DS or TC row once `frId` is listed in it (`present`) or is not: the
 * ids it already lists, in their order, with the FR added at the end or taken out, and the
 * placeholder when none is left. A cell that already says it is returned as it was written, so the
 * page reports no change, and a token that names the FR with a note after it stays as written.
 */
export function relatedFrCell(current: string, frId: string, present: boolean): string {
  const tokens = relatedFrTokens(current)
  const listed = tokens.some((token) => namesFr(token, frId))
  if (listed === present) return current
  return refsCell(present ? [...tokens, frId] : tokens.filter((token) => !namesFr(token, frId)))
}

export const VERSIONS_INTRO = 'Each version below holds the FRs that belong to it. Doing the same thing again later means adding a version, not renaming this page.'

function priorityCell(priority?: Priority): string {
  return priority ?? EMPTY_CELL
}

const REQUIREMENT_TYPES_ROWS: string[][] = [
  ['UR', 'User Requirement', "High-level user need describing what the user wants to achieve. Written from the user's perspective.", '"The user must be able to log in to access the product"'],
  ['FR', 'Functional Requirement', 'What the system must do to fulfill user requirements. Describes system behavior.', '"The system displays a generic error message on login failure"'],
  ['DS', 'Design Specification', 'How the system implements the functional requirements. Technical implementation details.', '"JWT tokens stored in httpOnly cookies"'],
  [
    'TC',
    'Test Case',
    'Verifiable steps that prove a functional requirement is satisfied. Bridges spec and QA.',
    '"Given valid credentials, when user submits login form, then 200 OK and JWT cookie set"'
  ],
  ['NFR', 'Non-Functional Requirement', 'Quality attributes: performance, security, availability, scalability.', '"Login response time ≤ 1 second (p95)"']
]

const TRACEABILITY_TREE = `UR (User Requirement)
  └── FR (Functional Requirement)
        ├── DS (Design Specification)
        ├── TC (Test Case)
        └── NFR (Non-Functional Requirement)`

const TRACEABILITY_NOTE = 'Each lower-level requirement traces back to a higher-level requirement, ensuring complete coverage and compliance traceability.'

function groupHeaderRow(groupId: string, columnCount: number): string[] {
  const row = [groupId]
  while (row.length < columnCount) row.push('')
  return row
}

function buildGroupedRows<T>(items: T[], getGroup: (item: T) => string | undefined, getRow: (item: T) => string[]): string[][] {
  if (items.length === 0) return []
  const columnCount = getRow(items[0]).length
  const rows: string[][] = []
  let lastGroup: string | undefined
  for (const item of items) {
    const group = getGroup(item)
    if (group && group !== lastGroup) {
      rows.push(groupHeaderRow(group, columnCount))
    }
    lastGroup = group
    rows.push(getRow(item))
  }
  return rows
}

function urRow(ur: UrItem, allFrs: FrItem[]): string[] {
  const relatedFrs = allFrs.filter((fr) => fr.urRefs?.includes(ur.id)).map((fr) => fr.id)
  return [ur.id, ur.narrative, priorityCell(ur.priority), refsCell(relatedFrs.length > 0 ? relatedFrs : undefined)]
}

function frRow(fr: FrItem): string[] {
  return [fr.id, fr.title, priorityCell(fr.priority), refsCell(fr.urRefs), refsCell(fr.dsRefs)]
}

/** The Version column sits third, where #850 put it in the FR table. */
function withVersionColumn(header: string[]): string[] {
  return [...header.slice(0, 2), 'Version', ...header.slice(2)]
}

function withVersionCell(row: string[], version?: string): string[] {
  return [...row.slice(0, 2), version ?? EMPTY_CELL, ...row.slice(2)]
}

/** The FRs a DS lists itself, and the FRs whose `dsRefs` point to it. */
function dsRow(ds: DsItem, allFrs: FrItem[]): string[] {
  const related = [...new Set([...(ds.frRefs ?? []), ...allFrs.filter((fr) => fr.dsRefs?.includes(ds.id)).map((fr) => fr.id)])]
  return [ds.id, ds.title, ds.description?.trim() || EMPTY_CELL, refsCell(related)]
}

function nfrRow(nfr: NfrItem): string[] {
  return [nfr.id, nfr.title, nfr.target ?? EMPTY_CELL, priorityCell(nfr.priority), refsCell(nfr.frRefs)]
}

function listCell(items?: string[]): string {
  if (!items || items.length === 0) return EMPTY_CELL
  return items.map((item) => `• ${item}`).join('\n')
}

function tcRow(tc: TcItem): string[] {
  return [tc.id, tc.title, listCell(tc.steps), tc.expectedResult ?? EMPTY_CELL, refsCell(tc.frRefs)]
}

interface TableDefinition<T> {
  heading: string
  header: string[]
  empty: string
  /** The feature's own items, then those its versions bring. */
  own: T[]
  fromVersions: Array<T & { version: string }>
  group?: (item: T) => string | undefined
  row: (item: T) => string[]
}

interface RenderedTable {
  heading: string
  header: string[]
  empty: string
  rows: string[][]
  /** The rows of the items its versions bring, in the table's two possible shapes (#900). */
  additions: Array<{ header: string[]; rows: string[][] }>
}

function renderTable<T>(table: TableDefinition<T>): RenderedTable {
  const versioned = table.fromVersions.length > 0
  const group = table.group ?? (() => undefined)
  const items: Array<{ item: T; version?: string }> = [...table.own.map((item) => ({ item })), ...table.fromVersions.map((item) => ({ item, version: item.version }))]
  const rows = buildGroupedRows(
    items,
    (entry) => group(entry.item),
    (entry) => (versioned ? withVersionCell(table.row(entry.item), entry.version) : table.row(entry.item))
  )
  return {
    heading: table.heading,
    header: versioned ? withVersionColumn(table.header) : table.header,
    empty: table.empty,
    rows,
    additions: versioned
      ? [
          { header: withVersionColumn(table.header), rows: buildGroupedRows(table.fromVersions, group, (item) => withVersionCell(table.row(item), item.version)) },
          { header: table.header, rows: buildGroupedRows(table.fromVersions, group, table.row) }
        ]
      : []
  }
}

/**
 * The requirement tables of a feature page. The feature is their register: an item a version
 * or one of its FRs carries is listed with that version, as #850 did for the FRs (#900).
 */
function featureTables(spec: EpicSpec, allFrs: FrItem[]): RenderedTable[] {
  const versionItems = spec.versionItems
  return [
    renderTable<UrItem>({
      heading: FEATURE_HEADINGS.urs,
      header: ['ID', 'Requirement', 'Priority', 'Related FR'],
      empty: 'No user requirements yet.',
      own: spec.urs,
      fromVersions: versionItems?.urs ?? [],
      group: (ur) => ur.group,
      row: (ur) => urRow(ur, allFrs)
    }),
    renderTable<FrItem>({
      heading: FEATURE_HEADINGS.frs,
      header: FEATURE_FR_HEADER,
      empty: 'No functional requirements yet.',
      own: spec.frs,
      fromVersions: spec.versionFrs ?? [],
      group: (fr) => fr.group,
      row: frRow
    }),
    renderTable<DsItem>({
      heading: FEATURE_HEADINGS.ds,
      header: ['ID', 'Specification', 'Description', 'Related FR'],
      empty: 'No design specifications yet.',
      own: spec.dsItems ?? [],
      fromVersions: versionItems?.dsItems ?? [],
      group: (ds) => ds.group,
      row: (ds) => dsRow(ds, allFrs)
    }),
    renderTable<TcItem>({
      heading: FEATURE_HEADINGS.tc,
      header: ['ID', 'Title', 'Steps', 'Expected Result', 'Related FR'],
      empty: 'No test cases yet.',
      own: spec.tcItems ?? [],
      fromVersions: versionItems?.tcItems ?? [],
      row: tcRow
    }),
    renderTable<NfrItem>({
      heading: FEATURE_HEADINGS.nfr,
      header: ['ID', 'Requirement', 'Target', 'Priority', 'Related FR'],
      empty: 'No non-functional requirements yet.',
      own: spec.nfrItems ?? [],
      fromVersions: versionItems?.nfrItems ?? [],
      group: (nfr) => nfr.group,
      row: nfrRow
    })
  ]
}

/**
 * What a feature written in an earlier batch gains from a new version: the rows of each of
 * its tables, in both shapes a table may have — the feature may predate the Version column.
 */
export function featureTableAdditions(spec: Pick<EpicSpec, 'versionFrs' | 'versionItems'>): SectionAddition[] {
  const allFrs: FrItem[] = spec.versionFrs ?? []
  return featureTables({ title: '', parentPageId: '', urs: [], frs: [], ...spec }, allFrs)
    .filter((table) => table.additions.length > 0)
    .map((table) => ({ kind: 'table-rows', heading: table.heading, layouts: table.additions }))
}

/** The two sections that state a feature's or a version's intent: written by `renderEpicPage`, amended by `update-epic` (#1445). */
export const EPIC_INTENT_HEADINGS = {
  businessValue: 'Business Value',
  scope: 'Scope'
} as const

/** The prose of an Epic page that an amendment may reword: its business value and its scope. */
export interface EpicIntent {
  businessValue?: string
  scope?: string
}

/** The updates that give a feature or version page the intent text `intent` names, in the order the page lists the sections. */
export function epicIntentUpdates(intent: EpicIntent): SectionUpdate[] {
  const updates: SectionUpdate[] = []
  if (intent.businessValue !== undefined) updates.push({ kind: 'section-text', heading: EPIC_INTENT_HEADINGS.businessValue, text: intent.businessValue })
  if (intent.scope !== undefined) updates.push({ kind: 'section-text', heading: EPIC_INTENT_HEADINGS.scope, text: intent.scope })
  return updates
}

/**
 * Why the feature or version exists and what it covers, first on its page and only when
 * the spec states them. Both fields were accepted and written nowhere, so the feature's
 * intent was lost from the SRS (#843).
 */
function intentBlocks(spec: EpicSpec): PageBlock[] {
  const blocks: PageBlock[] = []
  const businessValue = spec.businessValue?.trim()
  if (businessValue) blocks.push({ kind: 'heading', level: 2, text: EPIC_INTENT_HEADINGS.businessValue }, { kind: 'paragraph', text: businessValue })
  const scope = spec.scope?.trim()
  if (scope) blocks.push({ kind: 'heading', level: 2, text: EPIC_INTENT_HEADINGS.scope }, { kind: 'paragraph', text: scope })
  return blocks
}

/**
 * A version page carries what changed and the FRs that belong to it — not the
 * traceability primer, which belongs once per feature rather than once per version.
 */
function renderVersionPage(spec: EpicSpec): PageContent {
  const blocks: PageBlock[] = intentBlocks(spec)

  blocks.push({ kind: 'heading', level: 2, text: VERSION_HEADINGS.changes })
  const changes = spec.version?.changes ?? []
  if (changes.length === 0) {
    // "No … yet." is the shape a later addition replaces in place (#917)
    blocks.push({ kind: 'paragraph', text: 'No changes listed yet.' })
  } else {
    blocks.push({ kind: 'bulleted_list', items: changes })
  }

  blocks.push({ kind: 'heading', level: 2, text: FEATURE_HEADINGS.frs })
  if (spec.frs.length === 0) {
    blocks.push({ kind: 'paragraph', text: 'No functional requirements yet.' })
  } else {
    blocks.push({
      kind: 'table',
      header: VERSION_FR_HEADER,
      rows: spec.frs.map(versionFrRow)
    })
  }

  return { title: spec.title, blocks }
}

export function renderEpicPage(spec: EpicSpec): PageContent {
  // Position decides the shape, the same rule the traversal reads the tree by.
  if (spec.parentId !== undefined) return renderVersionPage(spec)

  const blocks: PageBlock[] = intentBlocks(spec)
  // A feature's FRs live in its versions: its own `frs` is empty in the three-level model (#850)
  const versionFrs = spec.versionFrs ?? []
  const allFrs: FrItem[] = [...spec.frs, ...versionFrs]

  if (spec.versions && spec.versions.length > 0) {
    blocks.push({ kind: 'heading', level: 2, text: FEATURE_HEADINGS.versions })
    blocks.push({ kind: 'paragraph', text: VERSIONS_INTRO })
    blocks.push({ kind: 'bulleted_list', items: spec.versions })
  }

  blocks.push({ kind: 'heading', level: 2, text: FEATURE_HEADINGS.traceability })
  blocks.push({ kind: 'code', language: 'plain text', text: TRACEABILITY_TREE })
  blocks.push({ kind: 'paragraph', text: TRACEABILITY_NOTE })

  blocks.push({ kind: 'heading', level: 2, text: 'Requirement Types' })
  blocks.push({ kind: 'table', header: ['Prefix', 'Type', 'Description', 'Example'], rows: REQUIREMENT_TYPES_ROWS })

  for (const table of featureTables(spec, allFrs)) {
    blocks.push({ kind: 'heading', level: 2, text: table.heading })
    if (table.rows.length === 0) blocks.push({ kind: 'paragraph', text: table.empty })
    else blocks.push({ kind: 'table', header: table.header, rows: table.rows })
  }

  return { title: spec.title, blocks }
}
