import { FEATURE_REFERENCE_TABLES, RELATED_FR_COLUMN, relatedFrCell } from '../builders/srs/templates/pages/epic.tpl'
import { REFERENCE_FIELDS, ReferenceField } from '../builders/srs/templates/pages/fr-fields'
import { RawContent } from '../builders/srs/types'
import { REQUIREMENT_ID_RE } from './feature-register'

// The references of an FR (`urRefs`, `dsRefs`, `tcRefs`) changed by `update-fr` (#1056). An FR lists
// them on its own page, and the row of each requirement it points to lists the FR back in its
// `Related FR` cell on the feature page. This module checks the patch, merges it into the FR's list
// and works out which rows of the feature page must list the FR, or no longer list it.

/** An edit of a list of references: the ids to add at the end and the ids to take out. */
export interface RefChange {
  add?: string[]
  remove?: string[]
}

/** A whole list (it replaces the references, in its order) or an edit of the list the FR holds. */
export type RefsChange = string[] | RefChange

/** The id prefix of each reference field, and what its ids are called. */
const CATEGORY: Record<ReferenceField, string> = { urRefs: 'UR', dsRefs: 'DS', tcRefs: 'TC' }
const KIND: Record<ReferenceField, string> = { urRefs: 'user requirement', dsRefs: 'design specification', tcRefs: 'test case' }

function fail(message: string): never {
  throw new Error(`apply-srs-update: update-fr ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** An id as the patch names it: trimmed and upper-cased, and the id of the category the field lists. */
function refId(field: ReferenceField, value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') return fail(`${label} must be a non-empty string`)
  const id = value.trim().toUpperCase()
  const match = REQUIREMENT_ID_RE.exec(id)
  if (!match) return fail(`${label} ${JSON.stringify(value)} is not a requirement id such as ${CATEGORY[field]}-AUTH-001`)
  if (match[1].toUpperCase() !== CATEGORY[field]) return fail(`${label} ${id} is not a ${KIND[field]} id: \`${field}\` lists ${CATEGORY[field]}-… ids`)
  return id
}

function refIds(field: ReferenceField, value: unknown, label: string): string[] {
  if (!Array.isArray(value)) return fail(`${label} must be an array of ids`)
  return value.map((item, index) => refId(field, item, `${label}[${index}]`))
}

/**
 * Checks the change a patch makes to one list of references and returns it normalized (the ids
 * upper-cased). The same id twice is not refused here: the merge keeps it once and says so. Refused
 * before any write: an entry that is not an id of the category, an unknown key (an id is not
 * reworded, so there is no `replace`), an edit that changes nothing, an id both added and removed.
 */
export function validateRefChange(field: ReferenceField, value: unknown, label: string): RefsChange {
  if (Array.isArray(value)) return refIds(field, value, label)
  if (!isRecord(value)) return fail(`${label} must be an array (the whole list) or { "add": […], "remove": […] }`)
  const unknown = Object.keys(value).find((key) => key !== 'add' && key !== 'remove')
  if (unknown) return fail(`${label} has unknown key "${unknown}" (expected "add" and/or "remove": an id is not reworded)`)
  const change: RefChange = {}
  if (value.add !== undefined) change.add = refIds(field, value.add, `${label}.add`)
  if (value.remove !== undefined) change.remove = refIds(field, value.remove, `${label}.remove`)
  if ((change.add?.length ?? 0) === 0 && (change.remove?.length ?? 0) === 0) return fail(`${label} changes nothing: "add" and "remove" are both empty`)
  const both = (change.add ?? []).find((id) => change.remove?.includes(id))
  if (both) return fail(`${label} both adds and removes ${both}`)
  return change
}

const keyOf = (id: string): string => id.trim().toUpperCase()

/** `ids` without its repeats, each repeat named in a warning. */
function collapse(label: string, ids: string[], warnings: string[]): string[] {
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(keyOf(id))) warnings.push(`${label}: ${keyOf(id)} is listed twice, so it is kept once`)
    seen.add(keyOf(id))
  }
  return ids.filter((id, index) => ids.findIndex((other) => keyOf(other) === keyOf(id)) === index)
}

/**
 * The list of references after the change: the whole new list, or the old one without what
 * `remove` names and with what `add` brings at the end. An id already listed is not added again,
 * and one that is not listed cannot be removed (a warning, so applying a patch again is not refused).
 */
export function mergeRefs(label: string, current: string[], change: RefsChange): { next: string[]; warnings: string[] } {
  const warnings: string[] = []
  if (Array.isArray(change)) return { next: collapse(label, change, warnings), warnings }
  const removed = new Set(collapse(label, change.remove ?? [], warnings).map(keyOf))
  const listed = new Set(current.map(keyOf))
  for (const id of removed) if (!listed.has(id)) warnings.push(`${label}: ${id} is not in the list, so nothing was removed`)
  const next = current.filter((id) => !removed.has(keyOf(id)))
  for (const id of collapse(label, change.add ?? [], warnings)) if (!next.some((other) => keyOf(other) === keyOf(id))) next.push(id)
  return { next, warnings }
}

/** A row of a requirement table of the feature page. */
export interface RequirementRow {
  /** The first cell as the table writes it: how the backend finds the row. */
  key: string
  /** The `Related FR` cell as it reads now; empty when the table has no such column. */
  relatedFr: string
}

export interface RequirementTable {
  /** The section has a table to read. */
  found: boolean
  /** The table has a `Related FR` column. */
  hasRelatedFr: boolean
  /** The rows in the table's order, the group header rows left out. */
  rows: RequirementRow[]
  /** The first cells that open more than one row: the backend cannot tell which one to change. */
  duplicates: string[]
}

/**
 * The rows of the first table under `heading` of a feature page: the way the backend finds it (the
 * first heading that reads so, then the first table before the next heading). The columns are found
 * by their header, so a table with or without a Version column reads the same, and a group header
 * row, which has nothing but its first cell, is not a requirement.
 */
export function readRequirementRows(raw: RawContent, heading: string): RequirementTable {
  const wanted = heading.trim().toLowerCase()
  const start = raw.blocks.findIndex((block) => block.kind === 'heading' && block.text.trim().toLowerCase() === wanted)
  const empty: RequirementTable = { found: false, hasRelatedFr: false, rows: [], duplicates: [] }
  if (start === -1) return empty
  const next = raw.blocks.findIndex((block, index) => index > start && block.kind === 'heading')
  const table = raw.blocks.slice(start + 1, next === -1 ? undefined : next).find((block) => block.kind === 'table')
  const [header, ...body] = table?.rows ?? []
  if (!header) return empty
  const column = header.findIndex((cell) => cell.trim().toLowerCase() === RELATED_FR_COLUMN.toLowerCase())
  const rows: RequirementRow[] = []
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const row of body) {
    const key = (row[0] ?? '').trim()
    if (!key || row.slice(1).every((cell) => cell.trim() === '')) continue
    if (seen.has(keyOf(key))) duplicates.add(key)
    seen.add(keyOf(key))
    rows.push({ key, relatedFr: column === -1 ? '' : (row[column] ?? '').trim() })
  }
  return { found: true, hasRelatedFr: column !== -1, rows, duplicates: [...duplicates] }
}

/** One `Related FR` cell of the feature page that must change, for the FR's reference field `field`. */
export interface ReferenceRowUpdate {
  field: ReferenceField
  /** The heading of the table that holds the row. */
  heading: string
  /** `UR`, `DS` or `TC`. */
  table: string
  /** The row, by its first cell. */
  rowKey: string
  /** What the `Related FR` cell reads afterwards. */
  cell: string
}

export interface ReferencePlan {
  /** Why the patch is refused before any write: an id no row of the feature's tables lists. */
  refusal?: string
  /** The `Related FR` cells that differ from what the patch asks, in the order of the tables. */
  updates: ReferenceRowUpdate[]
  /** What the patch leaves for the developer to do by hand. */
  notPlaced: string[]
}

export interface ReferencePlanInput {
  frId: string
  featureTitle: string
  /** The feature page, as read now. */
  page: RawContent
  /** The reference changes of the patch. */
  changes: Partial<Record<ReferenceField, RefsChange>>
  /** What the FR page lists before the patch, by field. */
  carried: Partial<Record<ReferenceField, string[]>>
}

/**
 * The rows of a table that the patch asserts the FR for, by upper-cased first cell: `true` when the
 * row must list the FR, `false` when it must not. The cells are asserted from the patch, never
 * diffed against the FR page: that page may already hold the new list when a write stopped midway,
 * and the rows would then keep the old links.
 *
 * - `{ add, remove }`: the rows added list the FR, the rows removed do not; no other row is touched.
 * - a whole list: every row of the table lists the FR if the list names it and does not otherwise,
 *   so the FR's links are exactly that list on both sides.
 */
export function relatedFrTargets(change: RefsChange, rows: RequirementRow[]): Map<string, boolean> {
  const targets = new Map<string, boolean>()
  if (Array.isArray(change)) {
    const named = new Set(change.map(keyOf))
    for (const row of rows) targets.set(keyOf(row.key), named.has(keyOf(row.key)))
    return targets
  }
  for (const id of change.add ?? []) targets.set(keyOf(id), true)
  for (const id of change.remove ?? []) targets.set(keyOf(id), false)
  return targets
}

/**
 * The `Related FR` cells of the feature's UR, DS and TC tables that must change for the references
 * a patch changes (`relatedFrTargets`). An id the patch puts on the FR must be a row of its table,
 * unless the FR page already carries it: that one is kept and reported. An id taken out need not be
 * a row.
 */
export function planReferenceRows(input: ReferencePlanInput): ReferencePlan {
  const { frId, featureTitle } = input
  const plan: ReferencePlan = { updates: [], notPlaced: [] }
  const refused: string[] = []
  for (const field of REFERENCE_FIELDS) {
    const change = input.changes[field]
    if (change === undefined) continue
    const heading = FEATURE_REFERENCE_TABLES[field]
    const name = CATEGORY[field]
    const table = readRequirementRows(input.page, heading)
    const rows = new Set(table.rows.map((row) => keyOf(row.key)))
    const carried = new Set((input.carried[field] ?? []).map(keyOf))
    const put = (Array.isArray(change) ? change : (change.add ?? [])).map(keyOf)

    const unknown = [...new Set(put.filter((id) => !rows.has(id) && !carried.has(id)))]
    if (unknown.length > 0) {
      refused.push(
        `${unknown.join(', ')} ${unknown.length === 1 ? 'is not a row' : 'are not rows'} of the "${heading}" table of feature "${featureTitle}", so ${frId} cannot reference ${unknown.length === 1 ? 'it' : 'them'}`
      )
      continue
    }
    for (const id of new Set(put.filter((id) => !rows.has(id)))) plan.notPlaced.push(`${id} is not a row of the ${name} table of feature "${featureTitle}": its Related FR cell is not updated.`)

    const wanted = relatedFrTargets(change, table.rows)
    const handled = new Set<string>()
    const missingColumn: string[] = []
    for (const row of table.rows) {
      const id = keyOf(row.key)
      if (handled.has(id) || !wanted.has(id)) continue
      handled.add(id)
      if (!table.hasRelatedFr) {
        if (wanted.get(id)) missingColumn.push(row.key)
        continue
      }
      const cell = relatedFrCell(row.relatedFr, frId, wanted.get(id)!)
      if (cell !== row.relatedFr) plan.updates.push({ field, heading, table: name, rowKey: row.key, cell })
    }
    if (missingColumn.length > 0) {
      plan.notPlaced.push(
        `${frId} on feature "${featureTitle}": the ${name} table has no "${RELATED_FR_COLUMN}" column, so ${missingColumn.join(', ')} ${missingColumn.length === 1 ? 'is' : 'are'} not updated — change it by hand there.`
      )
    }
  }
  if (refused.length > 0) plan.refusal = refused.join('; ')
  return plan
}
