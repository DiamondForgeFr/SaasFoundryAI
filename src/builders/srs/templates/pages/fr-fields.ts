import { FrItem } from '../../types'

/** The placeholder a table cell holds when it has nothing to show. */
export const EMPTY_CELL = '—'

/**
 * The references an FR carries to the requirements it traces to (#1056): its user requirements, its
 * design specifications and its test cases. Each is listed on the FR page and, from the other side,
 * in the `Related FR` cell of the row of that requirement on the feature page.
 */
export const REFERENCE_FIELDS = ['urRefs', 'dsRefs', 'tcRefs'] as const
export type ReferenceField = (typeof REFERENCE_FIELDS)[number]

/** The column that lists each reference, in the Summary table of the FR page (the feature's FR table has the first two). */
export const REFERENCE_COLUMNS: Record<ReferenceField, string> = { urRefs: 'Related UR', dsRefs: 'Related DS', tcRefs: 'Related TC' }

/**
 * The fields of an FR that can be amended in place (#945, #1056): the text fields and the lists of
 * its page, then its references. Which are listed in a table other than the Field/Value table of its
 * page is `listedCells` and `referenceCells`; the order here is the order the amendment is written in.
 */
export const FR_FIELDS = ['title', 'description', 'priority', 'complexity', 'endpoint', 'requestBody', 'securityRationale', 'acceptanceCriteria', 'validationRules', ...REFERENCE_FIELDS] as const
export type FrField = (typeof FR_FIELDS)[number]

/** A list of ids as a table cell holds it: `UR-1, UR-2`, or the placeholder when there are none. */
export function refsCell(refs?: string[]): string {
  return refs && refs.length > 0 ? refs.join(', ') : EMPTY_CELL
}

/**
 * The cells an FR's row shows among `fields`, by column header: its title is the Requirement and
 * its priority the Priority, in the Summary table of its page, the FR table of its version and
 * that of its feature alike. The other fields are listed nowhere but on the FR page, except the
 * references (`referenceCells`).
 *
 * The amended values are asserted whether or not they differ from what the FR page held: the
 * tables are compared with the page they are in, so a write that stopped midway is finished by
 * applying the same patch again.
 */
export function listedCells(fr: FrItem, fields: readonly FrField[]): Record<string, string> {
  const cells: Record<string, string> = {}
  if (fields.includes('title')) cells.Requirement = fr.title
  if (fields.includes('priority')) cells.Priority = fr.priority ?? EMPTY_CELL
  return cells
}

/**
 * The reference cells of an FR's row among `fields`, by column header, for the tables that have
 * these `columns`: the Summary table of the FR page has all three, the feature's FR table the
 * first two. Asserted like `listedCells`.
 */
export function referenceCells(fr: FrItem, fields: readonly FrField[], columns: Partial<Record<ReferenceField, string>>): Record<string, string> {
  const cells: Record<string, string> = {}
  for (const field of REFERENCE_FIELDS) {
    const column = columns[field]
    if (column && fields.includes(field)) cells[column] = refsCell(fr[field])
  }
  return cells
}
