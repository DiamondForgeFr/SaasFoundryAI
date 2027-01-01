import { VERSION_HEADINGS, versionAmendmentAdditions } from '../builders/srs/templates/pages/epic.tpl'
import { FR_CHANGES_HEADING, frChangeAdditions } from '../builders/srs/templates/pages/fr.tpl'
import { NUMBER_STYLE } from '../builders/srs/ticket-refs'
import { SectionUpdate, SectionUpdateOptions, SectionUpdateOutcome, SrsAdapter } from '../builders/srs/types'
import { expectedForm, parseTicket, TicketKeyStyle } from '../workflow/ticket-key'
import { changesSectionItems, parseEpicPage } from './spawn/page-content'

// The lines an amendment leaves on the pages it concerns (#945, #1445): the version's "What changed
// in this version" list, and the Changes section of an FR or a feature page. `update-fr` and
// `update-epic` write them the same way, so applying a patch again never repeats a line.

/** `would-add` and `would-update` are what a dry run plans; `updated` is an existing line rewritten, `not-placed` a line the page could not take. */
export type LineStatus = 'added' | 'updated' | 'present' | 'would-add' | 'would-update' | 'not-placed'

export type UpdateSections = (pageId: string, updates: SectionUpdate[], options?: SectionUpdateOptions) => Promise<SectionUpdateOutcome[]>

/** The line a version's "What changed" list holds, as `writeChangeLine` leaves it. */
export interface VersionChangeLine {
  pageId: string
  versionTitle: string
  text: string
  status: LineStatus
}

/**
 * The ticket a patch names: as digits in number style, from `2964`, `"2964"` or `"#2964"`; the key, written as it is, in key style.
 * Undefined for anything else.
 */
export function parsePatchTicket(value: unknown, key: TicketKeyStyle = NUMBER_STYLE): string | undefined {
  const written = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''
  if (key.style === 'key') return parseTicket(written, key) === undefined ? undefined : written
  return /^#?(\d+)$/.exec(written)?.[1]
}

/** What a patch whose `ticket` is refused is told. */
export function patchTicketRefusal(value: unknown, key: TicketKeyStyle = NUMBER_STYLE): string {
  const expected = key.style === 'number' ? 'a ticket number such as "2964"' : expectedForm(key)
  return `\`ticket\` must be ${expected} (got ${JSON.stringify(value)})`
}

/** The status a dry run reports for a line in this state. */
export function plannedStatus(state: 'present' | 'rewrite' | 'absent' | 'no-section'): LineStatus {
  if (state === 'no-section') return 'not-placed'
  return state === 'present' ? 'present' : state === 'rewrite' ? 'would-update' : 'would-add'
}

/**
 * What the version page holds of the line: `present`; `rewrite` when it holds the same change without
 * its `(#N)`, which the ticket then completes in place; `absent`; or `no-section` when it has no list to put it in.
 */
export async function versionLineState(adapter: SrsAdapter, versionPageId: string, change: string, line: string): Promise<'present' | 'rewrite' | 'absent' | 'no-section'> {
  const raw = await adapter.fetchPage(versionPageId)
  const section = VERSION_HEADINGS.changes.toLowerCase()
  if (!raw.blocks.some((block) => block.kind === 'heading' && block.text.trim().toLowerCase() === section)) return 'no-section'
  const listed = parseEpicPage(raw).changes.map((existing) => existing.trim())
  if (listed.includes(line.trim())) return 'present'
  return line.trim() !== change.trim() && listed.includes(change.trim()) ? 'rewrite' : 'absent'
}

/** Writes the line to the version's "What changed" list: added, or completed in place when it was written without its ticket. */
export async function writeChangeLine(adapter: SrsAdapter, updateSections: UpdateSections, recording: { pageId: string; title: string }, change: string, line: string): Promise<VersionChangeLine> {
  const base = { pageId: recording.pageId, versionTitle: recording.title, text: line }
  // Read again at the write: the page may have been completed since the plan
  const state = await versionLineState(adapter, recording.pageId, change, line)
  if (state === 'present') return { ...base, status: 'present' }
  if (state === 'no-section') return { ...base, status: 'not-placed' }
  if (state === 'rewrite') {
    const [outcome] = await updateSections(recording.pageId, [{ kind: 'list-item', heading: VERSION_HEADINGS.changes, from: change.trim(), text: line }])
    return { ...base, status: outcome?.status === 'updated' ? 'updated' : outcome?.status === 'unchanged' ? 'present' : 'not-placed' }
  }
  if (!adapter.extendSections) return { ...base, status: 'not-placed' }
  const [outcome] = await adapter.extendSections(recording.pageId, versionAmendmentAdditions(line))
  return { ...base, status: outcome === 'extended' ? 'added' : outcome === 'unchanged' ? 'present' : 'not-placed' }
}

/** Whether the page's Changes section already lists the line. */
export async function changesLineIsPresent(adapter: SrsAdapter, pageId: string, line: string): Promise<boolean> {
  return changesSectionItems(await adapter.fetchPage(pageId)).includes(line.trim())
}

/** Rewrites a line of the page's Changes section in place: the amendment of a ticket gains the criteria a later patch of the same ticket changed. */
export async function rewriteChangesLine(updateSections: UpdateSections, pageId: string, from: string, line: string): Promise<LineStatus> {
  const [outcome] = await updateSections(pageId, [{ kind: 'list-item', heading: FR_CHANGES_HEADING, from, text: line }])
  return outcome?.status === 'updated' ? 'updated' : outcome?.status === 'unchanged' ? 'present' : 'not-placed'
}

/** Adds the line to the page's Changes section, created at the end of the page when it has none. */
export async function writeChangesLine(adapter: SrsAdapter, pageId: string, line: string): Promise<LineStatus> {
  if (!adapter.extendSections) return 'not-placed'
  const [outcome] = await adapter.extendSections(pageId, frChangeAdditions(line))
  return outcome === 'extended' ? 'added' : outcome === 'unchanged' ? 'present' : 'not-placed'
}
