import { EPIC_INTENT_HEADINGS, EpicIntent, epicIntentUpdates, withTicketRef } from '../builders/srs/templates/pages/epic.tpl'
import { frChangeLine } from '../builders/srs/templates/pages/fr.tpl'
import { SectionUpdate, SectionUpdateOutcome, SrsAdapter } from '../builders/srs/types'
import type { TicketKeyStyle } from '../workflow/ticket-key'
import { changesLineIsPresent, LineStatus, parsePatchTicket, patchTicketRefusal, plannedStatus, UpdateSections, versionLineState, writeChangeLine, writeChangesLine } from './change-lines'
import { locatePage, readSrsTree } from './version-extension'

// `update-epic` (#1445): the text of a feature or a version, reworded where it is written. An
// amendment may change what an Epic covers (its Scope) or why it exists (its Business Value), and
// until now `update-fr` was the only patch that amended a page that already existed. The page is
// found by its id, its section is rewritten in place, and one line records the change: the version's
// "What changed in this version" (ending with `(#N)` for a ticket), or the Changes section of a
// feature. Nothing is appended: applying the patch again is the same SRS and no write.

export const EPIC_CHANGE_FIELDS = ['businessValue', 'scope'] as const
export type EpicChangeField = (typeof EPIC_CHANGE_FIELDS)[number]

/** How the change names a field: the heading it is written under. */
const FIELD_HEADINGS: Record<EpicChangeField, string> = EPIC_INTENT_HEADINGS

/** The sections of an Epic page an amendment may reword. */
export type EpicChanges = EpicIntent

export interface UpdateEpicPatch {
  kind: 'update-epic'
  /** The feature or version page to amend. Its level is read from its position in the SRS. */
  pageId: string
  /** The sections to reword; a paragraph per blank line. A page without the heading is refused. */
  changes: EpicChanges
  /** The line the change leaves on the page: one line. */
  change: string
  /** The ticket the amendment is made for; the line then ends with `(#N)` on a version and reads `Changed for #N — …` on a feature. */
  ticket?: string
  /** An annotation, echoed in the result and written nowhere. */
  note?: string
}

const PATCH_KEYS = ['kind', 'pageId', 'changes', 'change', 'ticket', 'note']

function fail(message: string): never {
  throw new Error(`apply-srs-update: update-epic ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') return fail(`${label} must be a non-empty string`)
  return value.trim()
}

/** Checks an `update-epic` patch and returns it normalized (texts trimmed). Everything it refuses is refused before the SRS is read. */
export function validateUpdateEpicPatch(input: unknown, ticketKey?: TicketKeyStyle): UpdateEpicPatch {
  if (!isRecord(input)) return fail('patch must be a JSON object')
  const unknownKey = Object.keys(input).find((key) => !PATCH_KEYS.includes(key))
  if (unknownKey) return fail(`has unknown field "${unknownKey}" (expected ${PATCH_KEYS.join(', ')}); the sections to reword go in "changes"`)

  const pageId = requiredText(input.pageId, '`pageId`')
  if (!isRecord(input.changes)) return fail('needs `changes`: an object naming the sections to reword')
  const changes: EpicChanges = {}
  for (const key of Object.keys(input.changes)) {
    if (!(EPIC_CHANGE_FIELDS as readonly string[]).includes(key)) return fail(`cannot change "${key}" (changeable: ${EPIC_CHANGE_FIELDS.join(', ')})`)
  }
  for (const field of EPIC_CHANGE_FIELDS) if (input.changes[field] !== undefined) changes[field] = requiredText(input.changes[field], `\`changes.${field}\``)
  if (Object.keys(changes).length === 0) return fail('has empty `changes`: name at least one section to reword')

  const change = requiredText(input.change, '`change`')
  if (change.includes('\n')) return fail('`change` must be a single line: it is one bullet of the page')

  const patch: UpdateEpicPatch = { kind: 'update-epic', pageId, changes, change }
  if (input.ticket !== undefined) {
    patch.ticket = parsePatchTicket(input.ticket, ticketKey)
    if (!patch.ticket) return fail(patchTicketRefusal(input.ticket, ticketKey))
  }
  if (input.note !== undefined) patch.note = requiredText(input.note, '`note`')
  return patch
}

export interface ChangedText {
  field: EpicChangeField
  /** Where the text sits, in words: `version "v1 — Routing" › Scope`. */
  where: string
  before: string
  after: string
}

export interface UpdateEpicResult {
  kind: 'update-epic'
  /** The feature or version page that was amended. */
  targetPageId: string
  level: 'feature' | 'version'
  dryRun: boolean
  /** What changes (a dry run), or changed. Empty when the SRS already holds the patch. */
  changes: ChangedText[]
  /** The sections as the page held them: a revert patch's `changes`. */
  before: EpicChanges
  /** The line the change leaves on the page, in the section the level names. */
  changeLine?: { pageId: string; section: string; text: string; status: LineStatus }
  ticket?: string
  /** What the patch did not reach and is left to do by hand. */
  notPlaced?: string[]
  note?: string
}

/** A write that stopped midway: what is done, what is not, and the page as it was. Applying the patch again completes it. */
export interface UpdateEpicFailure {
  kind: 'update-epic'
  targetPageId: string
  error: string
  applied: string[]
  pending: string[]
  before: EpicChanges
  rollbackHint: string
}

export type UpdateEpicOutcome = { code: 0; result: UpdateEpicResult } | { code: 2 | 5; message: string } | { code: 6; message: string; payload: UpdateEpicFailure }

export interface UpdateEpicContext {
  adapter: SrsAdapter
  /** The configured backend's name, for the message of a backend that cannot amend a page. */
  backend?: string
  rootPageId?: string
  dryRun: boolean
  /** How the project writes a ticket (`workflow.ticketKey`); a number when unset. */
  ticketKey?: TicketKeyStyle
}

function refuse(code: 2 | 5, message: string): UpdateEpicOutcome {
  return { code, message: `✗ apply-srs-update: update-epic — ${message}\n` }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface Step {
  field: EpicChangeField
  update: SectionUpdate
}

/**
 * Rewords the sections of a feature or version page. The sections are written first and the line that
 * records the change last, so the page never claims a change its text lacks. Whatever stops the write
 * midway, applying the patch again finishes it: a section already at its text is left alone and the line
 * is not repeated.
 */
export async function applyUpdateEpic(input: UpdateEpicPatch, ctx: UpdateEpicContext): Promise<UpdateEpicOutcome> {
  const patch = validateUpdateEpicPatch(input, ctx.ticketKey)
  const { adapter } = ctx
  const updateSections: UpdateSections | undefined = adapter.updateSections?.bind(adapter)
  if (!updateSections) {
    return refuse(
      5,
      `the ${ctx.backend ? `"${ctx.backend}" ` : ''}SRS backend cannot change a page that already exists (its adapter has no \`updateSections\`). Nothing was written; reword the page in the SRS by hand.`
    )
  }
  if (!ctx.rootPageId) return refuse(2, `page ${patch.pageId} is found in the SRS tree, which needs \`.saasfoundry.json → tools.srs.rootPage.id\`.`)

  const tree = await readSrsTree(adapter, ctx.rootPageId)
  if (!tree) return refuse(2, 'the SRS tree could not be read.')
  const location = locatePage(tree, patch.pageId)
  if (!location) return refuse(2, `page ${patch.pageId} is not a feature or version page of this SRS.`)
  if (location.level === 'fr') return refuse(2, `page ${patch.pageId} is an FR page: amend an FR with an update-fr patch. update-epic rewords a feature or a version.`)
  const level = location.level
  const pageId = (level === 'version' ? location.versionPageId : location.featurePageId) ?? patch.pageId
  const title = (level === 'version' ? location.versionTitle : location.featureTitle) ?? ''
  const pageLabel = `${level} "${title}"`

  // One update per field, in the order the page lists its sections
  const steps: Step[] = EPIC_CHANGE_FIELDS.filter((field) => patch.changes[field] !== undefined).flatMap((field) =>
    epicIntentUpdates({ [field]: patch.changes[field] }).map((update) => ({ field, update }))
  )

  const outcomes = await updateSections(
    pageId,
    steps.map((step) => step.update),
    { dryRun: true }
  )
  const noAnswer: SectionUpdateOutcome = { status: 'unplaced', reason: 'the backend gave no answer for this update' }
  const planned = steps.map((step, index) => ({ step, outcome: outcomes[index] ?? noAnswer }))
  const blocking = planned.filter(({ outcome }) => outcome.status === 'unplaced')
  if (blocking.length > 0) {
    const reasons = blocking.map(({ step, outcome }) => `  - ${pageLabel} › ${FIELD_HEADINGS[step.field]}: ${outcome.reason}`).join('\n')
    return refuse(2, `the ${pageLabel} page cannot take every change, so nothing was written (a page written before it had the section, or edited by hand, may differ):\n${reasons}`)
  }

  const writes = planned.filter(({ outcome }) => outcome.status === 'updated')
  const before: EpicChanges = {}
  for (const { step, outcome } of planned) before[step.field] = String(outcome.before ?? '')
  const changes: ChangedText[] = writes.map(({ step, outcome }) => ({
    field: step.field,
    where: `${pageLabel} › ${FIELD_HEADINGS[step.field]}`,
    before: String(outcome.before ?? ''),
    after: String(patch.changes[step.field])
  }))

  // A version lists what changed in it, and ends the line with `(#N)` for a ticket; a feature lists it in its Changes section
  const section = level === 'version' ? 'What changed in this version' : 'Changes'
  const line = level === 'version' ? (patch.ticket ? withTicketRef(patch.change, patch.ticket) : patch.change) : patch.ticket ? frChangeLine(patch.ticket, patch.change) : patch.change
  const lineByHand = (): string => `${pageLabel}: add this line to its "${section}" section by hand — ${line}`

  const result: UpdateEpicResult = {
    kind: 'update-epic',
    targetPageId: pageId,
    level,
    dryRun: ctx.dryRun,
    changes,
    before,
    ...(patch.ticket ? { ticket: patch.ticket } : {}),
    ...(patch.note ? { note: patch.note } : {})
  }
  const notPlaced: string[] = []
  const recording = { pageId, title }

  if (ctx.dryRun) {
    let status: LineStatus
    if (level === 'version') status = plannedStatus(await versionLineState(adapter, pageId, patch.change, line))
    else status = (await changesLineIsPresent(adapter, pageId, line)) ? 'present' : adapter.extendSections ? 'would-add' : 'not-placed'
    result.changeLine = { pageId, section, text: line, status }
    if (status === 'not-placed') notPlaced.push(lineByHand())
  } else {
    const applied: string[] = []
    const stop = (error: unknown, at: string): UpdateEpicOutcome => {
      const index = writes.findIndex(({ step }) => FIELD_HEADINGS[step.field] === at)
      const pending = [...writes.slice(index === -1 ? writes.length : index).map(({ step }) => FIELD_HEADINGS[step.field]), `${section} line`]
      const message = messageOf(error)
      const failure: UpdateEpicFailure = {
        kind: 'update-epic',
        targetPageId: pageId,
        error: message,
        applied,
        pending,
        before,
        rollbackHint: `Applying the same patch again finishes it: a section already at its text is left alone. To go back, apply an update-epic patch whose "changes" is this "before".`
      }
      return { code: 6, message: `✗ apply-srs-update: update-epic — the write of ${pageLabel} stopped at ${at}: ${message}\n`, payload: failure }
    }
    for (const { step } of writes) {
      const at = FIELD_HEADINGS[step.field]
      try {
        const [outcome] = await updateSections(pageId, [step.update])
        if (outcome?.status === 'unplaced') throw new Error(outcome.reason ?? 'the page no longer holds it')
      } catch (error) {
        return stop(error, at)
      }
      applied.push(`${pageLabel} › ${at}`)
    }
    try {
      const written =
        level === 'version' ? await writeChangeLine(adapter, updateSections, recording, patch.change, line) : { pageId, text: line, status: await writeChangesLine(adapter, pageId, line) }
      result.changeLine = { pageId, section, text: line, status: written.status }
      if (written.status === 'not-placed') notPlaced.push(lineByHand())
    } catch (error) {
      return stop(error, `${section} line`)
    }
  }

  if (notPlaced.length > 0) result.notPlaced = notPlaced
  return { code: 0, result }
}
