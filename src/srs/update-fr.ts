import { AcChange, AcEntry, mergeAcChanges, normalizeAcId, parseAcChanges, readAcEntries, withoutAcChanges } from '../builders/srs/acceptance-criteria'
import { stripOwnIdPrefix } from '../builders/srs/fr-title-format'
import { featureFrUpdates, RELATED_FR_COLUMN, VERSION_HEADINGS, versionAmendmentLine, versionFrUpdates, withTicketRef } from '../builders/srs/templates/pages/epic.tpl'
import { FR_FIELDS, FrField, REFERENCE_FIELDS } from '../builders/srs/templates/pages/fr-fields'
import { FR_CHANGES_HEADING, frChangeLine, FrPageHeadings, frPageUpdates, readFrDetail } from '../builders/srs/templates/pages/fr.tpl'
import { COMPLEXITIES, FrItem, isComplexity, Priority, RawContent, SectionUpdate, SectionUpdateOutcome, SrsAdapter } from '../builders/srs/types'
import { showTicket, TicketKeyStyle } from '../workflow/ticket-key'
import {
  LineStatus,
  parsePatchTicket,
  patchTicketRefusal,
  plannedStatus,
  rewriteChangesLine,
  UpdateSections,
  VersionChangeLine,
  versionLineState,
  writeChangeLine,
  writeChangesLine
} from './change-lines'
import { mergeRefs, planReferenceRows, ReferenceRowUpdate, RefsChange, validateRefChange } from './fr-references'
import { parseFrChanges } from './spawn/page-content'
import { ExistingSrsTicket, findTicketsForFr, ReconciliationRequirement } from './spawn/reconciliation'
import { parseFrPageTitle } from './tree/fr-title'
import { SrsTreeFr } from './tree/walk'
import { locateFr, locatePage, readSrsTree } from './version-extension'

// `update-fr` (#945): an existing FR changed where it is listed. The FR is found by its id, the
// patch is turned into the cells that differ on the FR page, the version page and the feature
// page, and nothing is appended: the result of a second run is the same SRS and no write.
//
// The references of an FR (#1056) are also listed from the other side: the rows of the feature's UR,
// DS and TC tables name the FRs that reference them. `fr-references.ts` works out those cells.

export const FR_CHANGE_FIELDS = FR_FIELDS
export type FrChangeField = FrField

const TEXT_FIELDS = ['description', 'endpoint', 'requestBody', 'securityRationale'] as const
const LIST_FIELDS = ['acceptanceCriteria', 'validationRules'] as const

/** How the change line names a field. */
const FIELD_LABELS: Record<FrChangeField, string> = {
  title: 'title',
  description: 'description',
  priority: 'priority',
  complexity: 'complexity',
  endpoint: 'endpoint',
  requestBody: 'request body',
  securityRationale: 'security rationale',
  acceptanceCriteria: 'acceptance criteria',
  validationRules: 'validation rules',
  urRefs: 'UR references',
  dsRefs: 'DS references',
  tcRefs: 'TC references'
}

/**
 * Which entry of a list an edit means: `id` is `AC-<n>` (an entry's own leading label, else its
 * position; acceptance criteria only), `index` its 1-based position, `match` its exact text.
 */
export interface ListSelector {
  id?: string
  index?: number
  match?: string
}

/** An entry that gets another text and keeps its place in the list. */
export interface ListReplace extends ListSelector {
  text: string
}

/** An entry removed by its exact text, or (acceptance criteria) by the label it carries. */
export type ListRemove = string | { id: string }

/**
 * A list changed entry by entry: replacements first, each in place, then removals, then the
 * additions at the end. Every entry is resolved against the list as the page holds it, so an
 * entry is edited once per patch.
 */
export interface ListChange {
  add?: string[]
  remove?: ListRemove[]
  replace?: ListReplace[]
}

export interface FrChanges {
  title?: string
  description?: string
  priority?: Priority
  complexity?: FrItem['complexity']
  endpoint?: string
  requestBody?: string
  securityRationale?: string
  /** A full array replaces the list and keeps its order; `{ add, remove }` edits it. */
  acceptanceCriteria?: string[] | ListChange
  validationRules?: string[] | ListChange
  /** The ids of the FR's references (#1056): a whole list replaces the references, `{ add, remove }` edits them. */
  urRefs?: RefsChange
  dsRefs?: RefsChange
  tcRefs?: RefsChange
}

export interface UpdateFrPatch {
  kind: 'update-fr'
  frId: string
  changes: FrChanges
  /** The line the version's "What changed in this version" gains; worded from the patch when unset. */
  change?: string
  /** An annotation, echoed in the result and written nowhere. */
  note?: string
  /** The FR's own page, to take when its id is carried by several. */
  pageId?: string
  /** The version page that records the change, for an FR of an earlier version amended during later work. */
  versionPageId?: string
  /**
   * The ticket the amendment is made for (#1445). With it the FR page gains a `Changed for #N` line
   * in its Changes section and the version's change line ends with `(#N)`; `changes` may then be
   * empty, and `change` alone records an amendment already applied.
   */
  ticket?: string
}

const PATCH_KEYS = ['kind', 'frId', 'changes', 'change', 'note', 'pageId', 'versionPageId', 'ticket']

/** What the patch asks that the list cannot give: an unknown or ambiguous entry, an entry edited twice. Refused before any write. */
class RefusedChange extends Error {}

function fail(message: string): never {
  throw new Error(`apply-srs-update: update-fr ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') return fail(`${label} must be a non-empty string`)
  return value.trim()
}

function listItems(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) return fail(`${label} must be an array of strings`)
  return value.map((item, index) => {
    const text = requiredText(item, `${label}[${index}]`)
    if (text.includes('\n')) return fail(`${label}[${index}] must be a single line: a list entry is one bullet`)
    return text
  })
}

/** An `id` written by the patch, as `AC-<n>`; only the acceptance criteria are addressed by id. */
function acIdOf(value: unknown, label: string, byId: boolean): string {
  if (!byId) return fail(`${label}: only acceptance criteria are addressed by "id"; address this entry by "index" or by its text`)
  const id = typeof value === 'string' ? normalizeAcId(value) : undefined
  return id ?? fail(`${label}.id must be an acceptance criterion id such as "AC-2" (got ${JSON.stringify(value)})`)
}

function replaceEntry(value: unknown, label: string, byId: boolean): ListReplace {
  if (!isRecord(value)) return fail(`${label} must be an object { "id" | "index" | "match", "text" }`)
  const unknown = Object.keys(value).find((key) => !['id', 'index', 'match', 'text'].includes(key))
  if (unknown) return fail(`${label} has unknown key "${unknown}" (expected "id", "index" or "match", and "text")`)
  const selectors = ['id', 'index', 'match'].filter((key) => value[key] !== undefined)
  if (selectors.length !== 1) return fail(`${label} needs exactly one of "id", "index" or "match" to say which entry it replaces (got ${selectors.length === 0 ? 'none' : selectors.join(' and ')})`)
  const text = requiredText(value.text, `${label}.text`)
  if (text.includes('\n')) return fail(`${label}.text must be a single line: a list entry is one bullet`)
  if (value.id !== undefined) return { id: acIdOf(value.id, label, byId), text }
  if (value.index !== undefined) {
    if (typeof value.index !== 'number' || !Number.isInteger(value.index) || value.index < 1) return fail(`${label}.index must be a position from 1 (got ${JSON.stringify(value.index)})`)
    return { index: value.index, text }
  }
  return { match: requiredText(value.match, `${label}.match`), text }
}

function removeEntry(value: unknown, label: string, byId: boolean): ListRemove {
  if (typeof value === 'string') return listItems([value], label)[0]
  if (isRecord(value) && Object.keys(value).length === 1 && value.id !== undefined) return { id: acIdOf(value.id, label, byId) }
  return fail(`${label} must be the exact text of an entry, or { "id": "AC-<n>" }`)
}

function listChange(value: unknown, label: string, byId: boolean): string[] | ListChange {
  if (Array.isArray(value)) {
    if (value.some(isRecord)) return fail(`${label} is a whole list when it is an array, and holds texts only; to edit entries use { "replace": […], "remove": […], "add": […] }`)
    return listItems(value, label)
  }
  if (!isRecord(value)) return fail(`${label} must be an array (the whole list) or { "replace": […], "remove": […], "add": […] }`)
  const unknown = Object.keys(value).filter((key) => key !== 'add' && key !== 'remove' && key !== 'replace')
  if (unknown.length > 0) return fail(`${label} has unknown key "${unknown[0]}" (expected "replace", "remove" and/or "add")`)
  const change: ListChange = {}
  const entries = (key: 'replace' | 'remove'): unknown[] => {
    const list = value[key]
    return Array.isArray(list) ? list : fail(`${label}.${key} must be an array`)
  }
  if (value.replace !== undefined) change.replace = entries('replace').map((entry, index) => replaceEntry(entry, `${label}.replace[${index}]`, byId))
  if (value.remove !== undefined) change.remove = entries('remove').map((entry, index) => removeEntry(entry, `${label}.remove[${index}]`, byId))
  if (value.add !== undefined) change.add = listItems(value.add, `${label}.add`)
  if ((change.add?.length ?? 0) === 0 && (change.remove?.length ?? 0) === 0 && (change.replace?.length ?? 0) === 0) {
    return fail(`${label} changes nothing: "replace", "remove" and "add" are all empty`)
  }
  return change
}

/**
 * Checks an `update-fr` patch and returns it normalized (the id upper-cased, texts trimmed).
 * Everything it refuses is refused before the SRS is read. `ticketKey` says how the project writes a ticket.
 */
export function validateUpdateFrPatch(input: unknown, ticketKey?: TicketKeyStyle): UpdateFrPatch {
  if (!isRecord(input)) return fail('patch must be a JSON object')
  const unknownKey = Object.keys(input).find((key) => !PATCH_KEYS.includes(key))
  if (unknownKey) return fail(`has unknown field "${unknownKey}" (expected ${PATCH_KEYS.join(', ')}); the fields to change go in "changes"`)

  const frId = requiredText(input.frId, '`frId`').toUpperCase()
  if (parseFrPageTitle(frId)?.id !== frId) return fail(`\`frId\` "${frId}" is not an FR id such as FR-AUTH-001`)

  if (!isRecord(input.changes)) return fail('needs `changes`: an object naming the fields to change')
  const raw = input.changes
  const changes: FrChanges = {}
  for (const key of Object.keys(raw)) {
    if (key === 'id') fail('cannot change the `id` of an FR: other pages and tickets refer to it')
    if (key === 'group') fail('cannot change the `group` of an FR here: it positions the row in the tables of the feature')
    if (!(FR_CHANGE_FIELDS as readonly string[]).includes(key)) fail(`cannot change "${key}" (changeable: ${FR_CHANGE_FIELDS.join(', ')})`)
  }
  if (raw.title !== undefined) {
    const title = stripOwnIdPrefix(frId, requiredText(raw.title, '`changes.title`'))
    if (title.includes('\n')) fail('`changes.title` must be a single line')
    changes.title = title.trim()
  }
  for (const field of TEXT_FIELDS) if (raw[field] !== undefined) changes[field] = requiredText(raw[field], `\`changes.${field}\``)
  if (raw.priority !== undefined) {
    if (raw.priority !== 'P1' && raw.priority !== 'P2' && raw.priority !== 'P3') fail(`\`changes.priority\` must be P1, P2 or P3 (got ${JSON.stringify(raw.priority)})`)
    changes.priority = raw.priority as Priority
  }
  if (raw.complexity !== undefined) {
    if (!isComplexity(raw.complexity)) fail(`\`changes.complexity\` must be one of ${COMPLEXITIES.join(', ')} (got ${JSON.stringify(raw.complexity)})`)
    changes.complexity = raw.complexity
  }
  for (const field of LIST_FIELDS) if (raw[field] !== undefined) changes[field] = listChange(raw[field], `\`changes.${field}\``, field === 'acceptanceCriteria')
  for (const field of REFERENCE_FIELDS) if (raw[field] !== undefined) changes[field] = validateRefChange(field, raw[field], `\`changes.${field}\``)

  let ticket: string | undefined
  if (input.ticket !== undefined) {
    ticket = parsePatchTicket(input.ticket, ticketKey)
    if (!ticket) return fail(patchTicketRefusal(input.ticket, ticketKey))
  }
  if (Object.keys(changes).length === 0) {
    if (!ticket) fail('has empty `changes`: name at least one field to change')
    if (input.change === undefined) fail('records an amendment already applied (`changes` is empty, `ticket` is set) and needs `change`: the line to record')
  }

  const patch: UpdateFrPatch = { kind: 'update-fr', frId, changes }
  if (ticket) patch.ticket = ticket
  if (input.change !== undefined) {
    patch.change = requiredText(input.change, '`change`')
    if (patch.change.includes('\n')) fail('`change` must be a single line: it is one bullet of the version')
  }
  if (input.note !== undefined) patch.note = requiredText(input.note, '`note`')
  if (input.pageId !== undefined) patch.pageId = requiredText(input.pageId, '`pageId`')
  if (input.versionPageId !== undefined) patch.versionPageId = requiredText(input.versionPageId, '`versionPageId`')
  return patch
}

export interface MergedList {
  next: string[]
  warnings: string[]
  /** What the patch did to each criterion, for the Changes line: replaced, then removed, then added. Acceptance criteria only. */
  edits: AcChange[]
}

/** The entries of `entries` a selector means. Zero or several is a refusal that says so. */
function entryFor(label: string, entries: AcEntry[], selector: ListSelector): number {
  const named = entries.length === 0 ? 'no entries' : entries.map((entry) => entry.id).join(', ')
  if (selector.index !== undefined) {
    if (selector.index > entries.length) throw new RefusedChange(`${label}: index ${selector.index} is out of range, the list has ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`)
    return selector.index - 1
  }
  const found = entries.filter((entry) => (selector.id !== undefined ? entry.id === selector.id : entry.text.trim() === selector.match))
  const wanted = selector.id ?? `"${shorten(selector.match ?? '')}"`
  if (found.length === 0) throw new RefusedChange(`${label}: ${wanted} is not in the list (it holds ${named})`)
  if (found.length > 1) throw new RefusedChange(`${label}: ${wanted} names ${found.length} entries (positions ${found.map((entry) => entry.position).join(', ')}); address one by "index"`)
  return found[0].position - 1
}

/**
 * A list after a change: the whole new list, or the old one with its replaced entries rewritten in
 * place, without what `remove` names and with what `add` brings at the end. An entry that is
 * addressed twice, or that no entry answers to, is refused: nothing is written.
 */
export function mergeList(label: string, current: string[], change: string[] | ListChange, byId = false): MergedList {
  if (Array.isArray(change)) return { next: change, warnings: [], edits: [] }
  const warnings: string[] = []
  const entries = readAcEntries(current)
  const claimed = new Map<number, string>()
  const claim = (index: number, by: string): void => {
    const earlier = claimed.get(index)
    // An entry removed twice (by its text, then by its label) is removed once
    if (earlier === 'remove' && by === 'remove') return
    if (earlier) throw new RefusedChange(`${label}: entry ${index + 1} is edited twice (${earlier}, then ${by}); one patch edits an entry once`)
    claimed.set(index, by)
  }

  const replaced = new Map<number, string>()
  // An entry addressed by its position (an `index`, or the `AC-<n>` of an entry that carries no label) is the entry that sits there now
  const positional = new Set<number>()
  for (const entry of change.replace ?? []) {
    // The text this entry is asked to hold is already in the list and the old one is gone: the patch was applied before, and applying it again changes nothing
    if (entry.match !== undefined && !entries.some((candidate) => candidate.text.trim() === entry.match)) {
      const done = entries.find((candidate) => candidate.text.trim() === entry.text || (candidate.labelled && `${candidate.prefix}${entry.text}`.trim() === candidate.text.trim()))
      if (done) {
        warnings.push(`${label}: "${shorten(entry.match)}" is already replaced by "${shorten(entry.text)}", so it is left as it is`)
        continue
      }
    }
    const index = entryFor(label, entries, entry)
    claim(index, 'replace')
    const old = entries[index]
    if (entry.index !== undefined || (entry.id !== undefined && !old.labelled)) positional.add(index)
    // Another label would make the entry another criterion: what the patch records about it would name the wrong one
    const own = readAcEntries([entry.text])[0]
    if (byId && own.labelled && own.id !== old.id) {
      throw new RefusedChange(`${label}: the replacement of ${old.id} opens with the label ${own.id}, which would make it another criterion; drop the label, or keep ${old.id}`)
    }
    // The label an entry opens with is how it is addressed: a replacement without one keeps it
    const keepsLabel = old.labelled && !own.labelled
    replaced.set(index, keepsLabel ? `${old.prefix}${entry.text}` : entry.text)
  }

  const removed = new Set<number>()
  const removedTexts = new Set<string>()
  const removedIds = new Set<string>()
  for (const item of change.remove ?? []) {
    if (typeof item === 'string') {
      // The same text named twice is one removal
      if (removedTexts.has(item)) continue
      removedTexts.add(item)
      const matching = entries.filter((entry) => entry.text.trim() === item)
      if (matching.length === 0) warnings.push(`${label}: "${shorten(item)}" is not in the list, so nothing was removed`)
      for (const entry of matching) {
        claim(entry.position - 1, 'remove')
        removed.add(entry.position - 1)
      }
      continue
    }
    if (removedIds.has(item.id)) continue
    removedIds.add(item.id)
    // A position moves when an entry before it goes: only the label an entry carries names it for good
    const same = entries.filter((entry) => entry.id === item.id)
    const labelled = same.filter((entry) => entry.labelled)
    if (same.length > 0 && labelled.length === 0) {
      throw new RefusedChange(`${label}: ${item.id} is the position of an entry that carries no label, and a position names another entry once one before it is removed. Remove it by its text.`)
    }
    if (labelled.length > 1) throw new RefusedChange(`${label}: ${item.id} names ${labelled.length} entries (positions ${labelled.map((entry) => entry.position).join(', ')}); remove one by its text`)
    if (labelled.length === 0) {
      warnings.push(`${label}: ${item.id} is not in the list, so nothing was removed`)
      continue
    }
    claim(labelled[0].position - 1, 'remove')
    removed.add(labelled[0].position - 1)
  }

  // A position names another entry once one before it goes, so applying the patch again would edit that one instead
  for (const index of positional) {
    if ([...removed].some((gone) => gone < index)) {
      throw new RefusedChange(
        `${label}: entry ${index + 1} is replaced by its position while an entry before it is removed, so its position changes with the patch and applying it again would replace another entry. Replace it by its text ("match"), or in a patch of its own`
      )
    }
  }

  const next = current.flatMap((text, index) => (removed.has(index) ? [] : [replaced.get(index) ?? text]))
  const added: string[] = []
  for (const item of change.add ?? []) {
    // An entry the list already holds is not appended again, and is not recorded as added
    if (next.some((existing) => existing.trim() === item)) continue
    next.push(item)
    added.push(item)
  }

  const edits: AcChange[] = []
  if (byId) {
    const after = readAcEntries(next)
    // Named as the list reads after the patch: an entry takes the position it holds in the new list
    const newIndexOf = (index: number): number => index - [...removed].filter((gone) => gone < index).length
    for (const index of [...replaced.keys()].sort((a, b) => a - b)) edits.push({ id: after[newIndexOf(index)]?.id ?? entries[index].id, kind: 'replaced' })
    for (const index of [...removed].sort((a, b) => a - b)) edits.push({ id: entries[index].id, kind: 'removed', was: entries[index].text.slice(entries[index].prefix.length).trim() })
    for (const item of added) {
      const entry = after.find((candidate) => candidate.text.trim() === item)
      if (entry) edits.push({ id: entry.id, kind: 'added' })
    }
  }
  return { next, warnings, edits }
}

function shorten(text: string): string {
  return text.length > 80 ? `${text.slice(0, 77)}…` : text
}

/** The FR as it reads once the patch is applied, what the patch could not do, and what it did to each acceptance criterion. */
export function applyChanges(before: FrItem, changes: FrChanges): { after: FrItem; warnings: string[]; acEdits: AcChange[] } {
  const after: FrItem = { ...before }
  const warnings: string[] = []
  let acEdits: AcChange[] = []
  if (changes.title !== undefined) after.title = changes.title
  for (const field of TEXT_FIELDS) if (changes[field] !== undefined) after[field] = changes[field]
  if (changes.priority !== undefined) after.priority = changes.priority
  if (changes.complexity !== undefined) after.complexity = changes.complexity
  for (const field of LIST_FIELDS) {
    const change = changes[field]
    if (change === undefined) continue
    const merged = mergeList(FIELD_LABELS[field], before[field] ?? [], change, field === 'acceptanceCriteria')
    after[field] = merged.next
    warnings.push(...merged.warnings)
    if (field === 'acceptanceCriteria') acEdits = merged.edits
  }
  for (const field of REFERENCE_FIELDS) {
    const change = changes[field]
    if (change === undefined) continue
    const merged = mergeRefs(FIELD_LABELS[field], before[field] ?? [], change)
    after[field] = merged.next
    warnings.push(...merged.warnings)
  }
  return { after, warnings, acEdits }
}

/**
 * What reverts the patch: the fields it names, as the FR held them. A field the FR left empty cannot
 * be cleared again, so it is absent. The references go back as whole lists, which also put the
 * Related FR cells of the feature's tables back (a whole list asserts every row of its table).
 */
export function revertChanges(before: FrItem, changes: FrChanges): FrChanges {
  const revert: FrChanges = {}
  for (const field of FR_CHANGE_FIELDS) {
    if (changes[field] === undefined) continue
    const value = before[field]
    if (value === undefined) continue
    if ((LIST_FIELDS as readonly string[]).includes(field) || (REFERENCE_FIELDS as readonly string[]).includes(field)) (revert as Record<string, unknown>)[field] = [...(value as string[])]
    else (revert as Record<string, unknown>)[field] = value
  }
  return revert
}

/** The headings and the FR a page carries, read back from the page `renderFrPage` wrote. */
export function readFrPage(raw: RawContent, fr: Pick<SrsTreeFr, 'id' | 'title'>): { item: FrItem; headings: FrPageHeadings } | { error: string } {
  let heading = ''
  let summary: string | undefined
  let detail: { heading: string; rows: string[][] } | undefined
  for (const block of raw.blocks) {
    if (block.kind === 'heading') {
      heading = block.text.trim()
      continue
    }
    if (block.kind !== 'table' || !block.rows?.length) continue
    const header = block.rows[0].map((cell) => cell.trim().toLowerCase())
    if (!detail && header[0] === 'field') detail = { heading, rows: block.rows }
    else if (summary === undefined && header[0] === 'id' && header.includes('requirement')) summary = heading
  }
  if (!detail) return { error: 'its page has no Field/Value table to amend' }
  if (!detail.heading) return { error: 'its Field/Value table has no heading above it' }
  if (!summary) return { error: 'its page has no Summary table, or no heading above it' }
  return { item: readFrDetail(detail.rows, fr), headings: { summary, detail: detail.heading } }
}

export interface ChangedCell {
  page: 'fr' | 'version' | 'feature'
  pageId: string
  /** Where the cell sits, in words: `FR page › Description`. */
  where: string
  before: string
  after: string
}

export interface UpdateFrResult {
  kind: 'update-fr'
  frId: string
  /** The FR's own page. */
  targetPageId: string
  dryRun: boolean
  /** What changes (a dry run), or changed. Empty when the SRS already holds the patch. */
  changes: ChangedCell[]
  /** The fields as the FR held them: a revert patch's `changes`. */
  before: FrChanges
  /** The line the version's "What changed in this version" gains. `updated`: the same line without its `(#N)` was rewritten. */
  changeLine?: VersionChangeLine
  /** The ticket the amendment is recorded for (#1445). */
  ticket?: string
  /** The `Changed for #N` line the FR page's Changes section gains. */
  frChangeLine?: { pageId: string; text: string; status: LineStatus }
  warnings?: string[]
  /** What the patch did not reach and is left to do by hand. */
  notPlaced?: string[]
  followUps?: string[]
  note?: string
}

/** A write that stopped midway: what is done, what is not, and the FR as it was. Applying the patch again completes it. */
export interface UpdateFrFailure {
  kind: 'update-fr'
  frId: string
  targetPageId: string
  error: string
  applied: string[]
  pending: string[]
  before: FrChanges
  rollbackHint: string
}

export type UpdateFrOutcome = { code: 0; result: UpdateFrResult } | { code: 2 | 5; message: string } | { code: 6; message: string; payload: UpdateFrFailure }

export interface UpdateFrContext {
  adapter: SrsAdapter
  /** The configured backend's name, for the message of a backend that cannot amend a page. */
  backend?: string
  rootPageId?: string
  dryRun: boolean
  /** How the project writes a ticket (`workflow.ticketKey`); a number when unset. */
  ticketKey?: TicketKeyStyle
  /** Reads the board for the tickets that carry these FRs. Absent when the project has no board to read. */
  inspectTickets?: (requirements: ReconciliationRequirement[]) => ExistingSrsTicket[]
}

interface Step {
  page: ChangedCell['page']
  pageId: string
  pageLabel: string
  /** A page that cannot take it refuses the patch; the version and feature tables are reported instead. */
  required: boolean
  update: SectionUpdate
  /** The words for one cell of it (or for the heading and the title). */
  describe: (cell?: string) => string
}

interface PlannedStep {
  step: Step
  outcome: SectionUpdateOutcome
}

function refuse(code: 2 | 5, message: string): UpdateFrOutcome {
  return { code, message: `✗ apply-srs-update: update-fr — ${message}\n` }
}

/** The updates that put the amended `fields` of `item` on the FR page and in the tables that list it. */
function buildSteps(fr: SrsTreeFr, item: FrItem, fields: readonly FrChangeField[], headings: FrPageHeadings): Step[] {
  const frPage = (update: SectionUpdate): Step => ({
    page: 'fr',
    pageId: fr.pageId,
    pageLabel: 'FR page',
    required: true,
    update,
    describe: (cell) => {
      if (update.kind === 'heading') return 'FR page › heading'
      if (update.kind === 'title') return 'FR page › page title'
      if (update.kind !== 'table-cells') return 'FR page'
      return update.heading === headings.summary ? `FR page › summary › ${cell ?? Object.keys(update.cells).join(', ')}` : `FR page › ${update.rowKey}`
    }
  })
  const steps = frPageUpdates(item, fields, headings).map(frPage)
  if (fr.versionPageId) {
    const pageLabel = `version "${fr.version}"`
    steps.push(
      ...versionFrUpdates(item, fields).map((update) => ({
        page: 'version' as const,
        pageId: fr.versionPageId!,
        pageLabel,
        required: false,
        update,
        describe: (cell?: string) => `${pageLabel} › FR table › ${cell}`
      }))
    )
  }
  const featureLabel = `feature "${fr.featureTitle}"`
  steps.push(
    ...featureFrUpdates(item, fields).map((update) => ({
      page: 'feature' as const,
      pageId: fr.featurePageId,
      pageLabel: featureLabel,
      required: false,
      update,
      describe: (cell?: string) => `${featureLabel} › FR table › ${cell}`
    }))
  )
  return steps
}

/** The `Related FR` cells of the feature's UR, DS and TC tables that list the FR, or no longer do, once the references are amended. */
function referenceRowSteps(fr: SrsTreeFr, updates: ReferenceRowUpdate[]): Step[] {
  const pageLabel = `feature "${fr.featureTitle}"`
  return updates.map((update) => ({
    page: 'feature' as const,
    pageId: fr.featurePageId,
    pageLabel,
    required: false,
    update: { kind: 'table-cells' as const, heading: update.heading, rowKey: update.rowKey, cells: { [RELATED_FR_COLUMN]: update.cell } },
    describe: (cell?: string) => `${pageLabel} › ${update.table} table › ${update.rowKey} › ${cell ?? RELATED_FR_COLUMN}`
  }))
}

/** Plans every step without writing: the adapter answers each with what the page holds now. */
async function planSteps(updateSections: UpdateSections, steps: Step[]): Promise<PlannedStep[]> {
  const planned = new Map<Step, SectionUpdateOutcome>()
  for (const pageId of [...new Set(steps.map((step) => step.pageId))]) {
    const group = steps.filter((step) => step.pageId === pageId)
    const outcomes = await updateSections(
      pageId,
      group.map((step) => step.update),
      { dryRun: true }
    )
    group.forEach((step, index) => planned.set(step, outcomes[index] ?? { status: 'unplaced', reason: 'the backend gave no answer for this update' }))
  }
  return steps.map((step) => ({ step, outcome: planned.get(step)! }))
}

function changedCellsOf({ step, outcome }: PlannedStep): ChangedCell[] {
  if (outcome.status !== 'updated') return []
  const { update } = step
  if (update.kind !== 'table-cells') return [{ page: step.page, pageId: step.pageId, where: step.describe(), before: String(outcome.before ?? ''), after: update.text }]
  const before = (outcome.before ?? {}) as Record<string, string>
  return Object.entries(update.cells)
    .filter(([name, text]) => (before[name] ?? '').trim() !== text.trim())
    .map(([name, text]) => ({ page: step.page, pageId: step.pageId, where: step.describe(name), before: before[name] ?? '', after: text }))
}

function describeStep(planned: PlannedStep): string {
  return changedCellsOf(planned)
    .map((cell) => cell.where)
    .join(', ')
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The Story spawned from the FR keeps the text the FR had until it is re-synced: the result names it, and the command that brings it back
 * in line (#1057). Nothing here rewrites it, since the developer may have written in it.
 */
function storyFollowUps(fr: SrsTreeFr, ctx: UpdateFrContext): string[] {
  const requirement: ReconciliationRequirement = { frId: fr.id, title: fr.title, frPageUrl: fr.url }
  const tail = `run \`sf srs resync-story --fr ${fr.id} --dry-run\` to see what it would change, then without --dry-run to bring it back in line.`
  if (!ctx.inspectTickets) return [`If a Story was spawned from ${fr.id}, it keeps the old text: ${tail}`]
  try {
    const found = findTicketsForFr(requirement, ctx.inspectTickets([requirement]))
    if (found.length === 0) return [`No Story spawned from ${fr.id} was found on the board. One that exists elsewhere keeps the old text: ${tail}`]
    return found.map(
      (ticket) =>
        `Story ${showTicket(ticket.number)} (${ticket.state.toLowerCase()}) was spawned from ${fr.id} and keeps the old text: ${ticket.state === 'CLOSED' ? 'a closed Story is not re-synced.' : tail}`
    )
  } catch (error) {
    return [`The board could not be read for the Story spawned from ${fr.id} (${shorten(messageOf(error))}). If there is one, it keeps the old text: ${tail}`]
  }
}

/**
 * Amends an FR in place. The order is deliberate: the FR page (the source of truth), the
 * version table, the feature's FR table, the rows its references point to (#1056), then the
 * version's change line, so the history never claims a change the tables lack. Whatever stops the write midway, applying the patch again finishes
 * it: a cell already at its value is left alone and the change line is not repeated.
 */
export async function applyUpdateFr(input: UpdateFrPatch, ctx: UpdateFrContext): Promise<UpdateFrOutcome> {
  const patch = validateUpdateFrPatch(input, ctx.ticketKey)
  const { adapter } = ctx
  const updateSections: UpdateSections | undefined = adapter.updateSections?.bind(adapter)
  if (!updateSections) {
    return refuse(
      5,
      `the ${ctx.backend ? `"${ctx.backend}" ` : ''}SRS backend cannot change a page that already exists (its adapter has no \`updateSections\`). Nothing was written; change ${patch.frId} in the SRS by hand.`
    )
  }
  if (!ctx.rootPageId) return refuse(2, `${patch.frId} is found by its id in the SRS tree, which needs \`.saasfoundry.json → tools.srs.rootPage.id\`.`)

  const tree = await readSrsTree(adapter, ctx.rootPageId)
  if (!tree) return refuse(2, 'the SRS tree could not be read.')
  const found = locateFr(tree, patch.frId, patch.pageId)
  if (found.error !== undefined) return refuse(2, found.error)
  const fr = found.fr

  // The version page that records the change: the FR's own, or the one named for later work on an older FR
  let recording: { pageId: string; title: string } | undefined = fr.versionPageId ? { pageId: fr.versionPageId, title: fr.version ?? '' } : undefined
  if (patch.versionPageId) {
    const location = locatePage(tree, patch.versionPageId)
    if (location?.level !== 'version' || location.featurePageId !== fr.featurePageId || !location.versionPageId) {
      return refuse(2, `\`versionPageId\` ${patch.versionPageId} is not a version of "${fr.featureTitle}", the feature of ${fr.id}.`)
    }
    recording = { pageId: location.versionPageId, title: location.versionTitle ?? '' }
  }

  const page = await adapter.fetchPage(fr.pageId)
  const fields = FR_CHANGE_FIELDS.filter((field) => patch.changes[field] !== undefined)
  let amended: { after: FrItem; warnings: string[]; acEdits: AcChange[] } = { after: { id: fr.id, title: fr.title }, warnings: [], acEdits: [] }
  let before: FrChanges = {}
  let steps: Step[] = []
  let referencesNotPlaced: string[] = []
  // A patch that records an amendment already applied changes no field, so the FR page needs no table to amend
  if (fields.length > 0) {
    const layout = readFrPage(page, fr)
    if ('error' in layout) return refuse(2, `${fr.id}: ${layout.error}, so it is not amended.`)
    try {
      amended = applyChanges(layout.item, patch.changes)
    } catch (error) {
      if (error instanceof RefusedChange) return refuse(2, `${fr.id}: ${error.message}. Nothing was written.`)
      throw error
    }
    before = revertChanges(layout.item, patch.changes)
    steps = buildSteps(fr, amended.after, fields, layout.headings)
    // The rows the FR's references point to list the FR in their own cells, on the feature page: read once, in a dry run too
    if (REFERENCE_FIELDS.some((field) => patch.changes[field] !== undefined)) {
      const rows = planReferenceRows({ frId: fr.id, featureTitle: fr.featureTitle, page: await adapter.fetchPage(fr.featurePageId), changes: patch.changes, carried: layout.item })
      if (rows.refusal) return refuse(2, `${fr.id}: ${rows.refusal}. Nothing was written.`)
      steps.push(...referenceRowSteps(fr, rows.updates))
      referencesNotPlaced = rows.notPlaced
    }
  }
  const { after, warnings, acEdits } = amended
  const planned = await planSteps(updateSections, steps)
  const blocking = planned.filter(({ step, outcome }) => step.required && outcome.status === 'unplaced')
  if (blocking.length > 0) {
    const reasons = blocking.map(({ step, outcome }) => `  - ${step.describe()}: ${outcome.reason}`).join('\n')
    return refuse(2, `${fr.id}'s page cannot take every change, so nothing was written (a page written before the Complexity row existed, or edited by hand, may differ):\n${reasons}`)
  }
  const notPlaced = planned
    .filter(({ step, outcome }) => !step.required && outcome.status === 'unplaced')
    .map(({ step, outcome }) => `${fr.id} on ${step.pageLabel}: ${outcome.reason} — change it by hand there.`)
  notPlaced.push(...referencesNotPlaced)

  // The change as worded; with a ticket the version's line ends with `(#N)` and the FR page records the amendment too (#1445)
  const change = versionAmendmentLine(
    { id: fr.id, title: after.title },
    fields.map((field) => FIELD_LABELS[field]),
    patch.change
  )
  const line = recording ? (patch.ticket ? withTicketRef(change, patch.ticket) : change) : undefined
  // The ticket's amendment as the FR page already records it, worded the same: a patch of the same ticket completes that line
  // instead of adding a second one, and the same patch applied again changes nothing
  const wording = withoutAcChanges(change)
  const recorded = patch.ticket ? parseFrChanges(page, ctx.ticketKey).find((record) => record.ticket === patch.ticket && record.change === wording) : undefined
  const recordedChanges = recorded?.acChanges ?? []
  const lineChanges = mergeAcChanges(recordedChanges, mergeAcChanges(parseAcChanges(change), acEdits))
  const frLine = patch.ticket ? frChangeLine(patch.ticket, wording, lineChanges) : undefined
  if (!recording) notPlaced.push(`${fr.id}: no version page lists it, so no change line was recorded.`)

  const result: UpdateFrResult = {
    kind: 'update-fr',
    frId: fr.id,
    targetPageId: fr.pageId,
    dryRun: ctx.dryRun,
    changes: planned.flatMap(changedCellsOf),
    before,
    ...(patch.ticket ? { ticket: patch.ticket } : {}),
    ...(patch.note ? { note: patch.note } : {})
  }
  if (warnings.length > 0) result.warnings = warnings

  // `present`: the line already lists every change of this patch; `rewrite`: it lists others, and the patch's are added to it
  const frState: 'present' | 'rewrite' | 'absent' = !recorded ? 'absent' : lineChanges.length > recordedChanges.length ? 'rewrite' : 'present'
  const frLineNotPlaced = (): string => `${fr.id}: add this line to a "${FR_CHANGES_HEADING}" section of its page by hand — ${frLine}`

  if (ctx.dryRun) {
    if (frLine && patch.ticket) {
      const planned: LineStatus = frState === 'present' ? 'present' : frState === 'rewrite' ? 'would-update' : adapter.extendSections ? 'would-add' : 'not-placed'
      result.frChangeLine = { pageId: fr.pageId, text: frLine, status: planned }
    }
    if (frLine && result.frChangeLine?.status === 'not-placed') notPlaced.push(frLineNotPlaced())
    if (recording && line) {
      const state = await versionLineState(adapter, recording.pageId, change, line)
      result.changeLine = { pageId: recording.pageId, versionTitle: recording.title, text: line, status: plannedStatus(state) }
      if (state === 'no-section') notPlaced.push(`${fr.id} on version "${recording.title}": no "${VERSION_HEADINGS.changes}" section — add the change line by hand.`)
    }
  } else {
    const writes = planned.filter(({ outcome }) => outcome.status === 'updated')
    const applied: string[] = []
    const stop = (error: unknown, at: PlannedStep | 'FR Changes line' | 'change line'): UpdateFrOutcome => {
      const index = typeof at === 'string' ? writes.length : writes.indexOf(at)
      const tail = [...(frLine && at !== 'change line' ? ['FR Changes line'] : []), ...(recording && line ? ['version change line'] : [])]
      const pending = [...writes.slice(index).map(describeStep), ...tail].filter(Boolean)
      const message = messageOf(error)
      const failure: UpdateFrFailure = {
        kind: 'update-fr',
        frId: fr.id,
        targetPageId: fr.pageId,
        error: message,
        applied,
        pending,
        before,
        rollbackHint: `Applying the same patch again finishes it: a cell already at its value is left alone. To go back, apply an update-fr patch whose "changes" is this "before".`
      }
      return { code: 6, message: `✗ apply-srs-update: update-fr — the write of ${fr.id} stopped at ${typeof at === 'string' ? at : describeStep(at)}: ${message}\n`, payload: failure }
    }
    for (const write of writes) {
      try {
        const [outcome] = await updateSections(write.step.pageId, [write.step.update])
        if (outcome?.status === 'unplaced') throw new Error(outcome.reason ?? 'the page no longer holds it')
      } catch (error) {
        return stop(error, write)
      }
      applied.push(describeStep(write))
    }
    if (frLine) {
      try {
        const status =
          frState === 'present'
            ? 'present'
            : frState === 'rewrite' && recorded
              ? await rewriteChangesLine(updateSections, fr.pageId, recorded.line, frLine)
              : await writeChangesLine(adapter, fr.pageId, frLine)
        result.frChangeLine = { pageId: fr.pageId, text: frLine, status }
        if (result.frChangeLine.status === 'not-placed') notPlaced.push(frLineNotPlaced())
      } catch (error) {
        return stop(error, 'FR Changes line')
      }
    }
    if (recording && line) {
      try {
        result.changeLine = await writeChangeLine(adapter, updateSections, recording, change, line)
        if (result.changeLine.status === 'not-placed') notPlaced.push(`${fr.id} on version "${recording.title}": no "${VERSION_HEADINGS.changes}" section — add the change line by hand.`)
      } catch (error) {
        return stop(error, 'change line')
      }
    }
  }

  if (notPlaced.length > 0) result.notPlaced = notPlaced
  // The Story body shows the user requirements and the design references, not the test cases: a change of those alone leaves it as it reads
  const testCasesOnly = fields.length > 0 && fields.every((field) => field === 'tcRefs')
  if (result.changes.length > 0 && !testCasesOnly) result.followUps = storyFollowUps(fr, ctx)
  return { code: 0, result }
}
