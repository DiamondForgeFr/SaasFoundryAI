import { clean } from '../text'
import { showTicket } from '../../../workflow/ticket-key'
import type { TicketAdvisory } from './contract'
import type { TicketId } from './found'

/**
 * The body of the ticket of a shared blocker (#1523, AC-1): what `sf security ticket` writes, reads back and merges. A pure module: no call to the
 * ticket tool, no clock, and nothing of it is ever passed to a shell.
 *
 * The generated part sits between two markers, and a person writes around it:
 *
 * ```
 * <!-- sf-security-blocker:begin -->
 * ## Shared dependency blocker
 * (what the ticket is)
 * | Advisory | Package or module | Version | Fixed version | Surface | Location |
 * | --- | --- | --- | --- | --- | --- |
 * | `GHSA-…` | `lodash` | `4.17.20` | `4.17.21` | `shipped-runtime` | `web` |
 * <!-- sf-security-advisory: GHSA-… -->          one marker line per advisory id: what the search matches, exactly
 * ### Blocked pull requests
 * - #12
 * ### Earlier tickets
 * - #7 (closed)                                  a ticket, as the project writes it: `PROJ-7` where tickets are keys
 * <!-- sf-security-blocker:end -->
 * ```
 *
 * A merge rewrites what is between the markers and nothing else: the text before and after them stays byte for byte. A body with no pair of
 * markers (a person removed one) is kept whole and gets a new block after it.
 *
 * What counts as a block, and as an advisory the ticket lists:
 *
 * - an `end` marker closes the **nearest `begin` before it**, never one across another `begin`: a `begin` with no `end` (a person removed it) is plain text,
 *   and the first block a merge writes after it is the one that is read next time. The text between a lone `begin` and the block that follows it is never taken
 *   for part of the block, so it is never rewritten;
 * - a marker inside a fenced code block is a quotation, not a marker: it does not open, close or list anything. A merge that appends a block to a body that
 *   ends inside a fence closes the fence first, or the block it writes would be a quotation too;
 * - a **marker line counts only inside a valid block**: a marker line pasted in a ticket about something else (a documentation example, a quoted comment) is
 *   text, and a ticket whose only markers are of that kind is not the ticket of a blocker and is never rewritten;
 * - a body with **more than one valid block** is ambiguous (which one is the ticket's?): a merge refuses it, and nothing is written.
 *
 * Everything that came from a report is untrusted text. An advisory id must be an advisory id (`ADVISORY_ID`): it is the only text that reaches a title
 * or a marker. A package, a version, a surface and a location are cleaned (`clean`: a character a terminal acts on is `?`) and written inside a code
 * span, where Markdown makes no mention, reference, link or HTML of them; the three characters that could leave the span or the table (a backtick, a pipe,
 * a backslash) are replaced.
 */

/** What the search of the adapter looks for in a body: every marker line holds it, and nothing else this command writes. */
export const MARKER_NEEDLE = 'sf-security-advisory:'

export const BLOCK_BEGIN = '<!-- sf-security-blocker:begin -->'
export const BLOCK_END = '<!-- sf-security-blocker:end -->'
/** The second generated block of the ticket: what `sf security unblock verify` records after the fix (#1525, `../unblock/record.ts`). */
export const UNBLOCK_BEGIN = '<!-- sf-security-unblock:begin -->'
export const UNBLOCK_END = '<!-- sf-security-unblock:end -->'
const PULL_REQUESTS_HEADING = '### Blocked pull requests'
const EARLIER_HEADING = '### Earlier tickets'

/** The text of an advisory id: the shape the report reader accepts, with no `--` (it would end an HTML comment), at most 64 characters. */
export const ADVISORY_ID = /^(?!.*--)[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const MARKER_LINE = /^<!-- sf-security-advisory: ([^ ]{1,64}) -->$/
const ROW_LINE = /^\| `([A-Za-z0-9][A-Za-z0-9._:-]{0,63})` \|.*\|$/
const PULL_REQUEST_ITEM = /^- #(\d{1,9})$/
/** A ticket, in either style: the number of an issue, or a key. A blocked pull request is always a number, on GitHub, whatever holds the tickets. */
const EARLIER_ITEM = /^- (?:#(\d{1,9})|([A-Z][A-Z0-9_]+-[1-9]\d{0,8})) \(closed\)$/

/** The most advisories, rows, pull requests and earlier tickets one ticket holds: a body is at most 65536 characters on GitHub. */
export const MAX_ADVISORIES = 200
export const MAX_ROWS = 400
export const MAX_PULL_REQUESTS = 200
export const MAX_EARLIER = 50
export const BODY_MAX = 60_000

export const validAdvisoryId = (id: string): boolean => ADVISORY_ID.test(id)

export const markerLine = (id: string): string => `<!-- sf-security-advisory: ${id} -->`

const INTRO =
  'These advisories block pull requests whose diff does not bring them: fix them once, here, and not in each pull request. Written by `sf security ticket`: write your own text outside the two markers, what is between them is rewritten.'
const TABLE_HEADER = '| Advisory | Package or module | Version | Fixed version | Surface | Location |'
const TABLE_SEPARATOR = '| --- | --- | --- | --- | --- | --- |'

/** One value of the table, from a report: cleaned, with what could leave the code span or the table replaced, cut, and inside a code span. `-` for none. */
export function cell(value: string | null): string {
  if (value === null || value.trim() === '') return '-'
  // `<` and `>` too: no HTML comment, and so no marker line, can be written by what a report says, even inside a code span
  const text = clean(value.trim(), 100).replace(/[`|\\<>]/g, (char) => (char === '`' ? "'" : '?'))
  return `\`${text}\``
}

/** The row of the table for an advisory. */
export function rowOf(advisory: TicketAdvisory): string {
  return `| \`${advisory.id}\` | ${cell(advisory.package)} | ${cell(advisory.version)} | ${cell(advisory.fixedVersion)} | ${cell(advisory.surface)} | ${cell(advisory.location)} |`
}

/** The row of an id whose row is gone (a person removed it) or was never there: the id and dashes. */
const placeholderRow = (id: string): string => `| \`${id}\` | - | - | - | - | - |`

/**
 * Does a row of the table name this finding of a report: its id, with the same package, version and location? An id the table has no row for (a row of
 * dashes, or none) is named by its id alone; whether the ticket lists the id at all is the caller's to check.
 */
export function listsFinding(rows: Array<{ id: string; text: string }>, finding: { id: string; package: string; version: string | null; location: string }): boolean {
  const mine = rows.filter((row) => row.id === finding.id && row.text !== placeholderRow(finding.id))
  if (mine.length === 0) return true
  // a version is cut at 64 before it reaches a row, as `classify` hands it over
  const wanted = [cell(finding.package), cell(finding.version === null ? null : clean(finding.version, 64)), cell(finding.location)]
  return mine.some(({ text }) => {
    const cells = text.split('|').map((part) => part.trim())
    return [cells[2], cells[3], cells[6]].every((value, at) => value === wanted[at])
  })
}

export interface BodyBlock {
  /** The index of the line of the `begin` marker. */
  begin: number
  /** The index of the line of the `end` marker. */
  end: number
}

export interface ParsedBody {
  /** The ids of the marker lines inside a valid block, each once, in order. A line counts only when it is exactly a marker line of a valid id, outside a code fence. */
  advisories: string[]
  /** The rows of the table of the block, by the id they start with. Read from the first block; a body with several is refused by a merge. */
  rows: Array<{ id: string; text: string }>
  pullRequests: number[]
  earlier: TicketId[]
  /** Every valid block of the body, in order: an `end` marker and the nearest `begin` before it, outside a code fence. */
  blocks: BodyBlock[]
  /** The first valid block, `null` when there is none. */
  block: BodyBlock | null
  /** The fence a code block of the body leaves open at its end, `null` when none: a block appended after it would sit inside it. */
  openFence: { char: string; length: number } | null
  lines: string[]
}

const stripReturn = (line: string): string => line.replace(/\r$/, '')

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

/** Which lines are code, a fence line and what it encloses: quotation, never a marker. And the fence still open at the end. */
export function codeLines(lines: readonly string[]): { code: boolean[]; openFence: ParsedBody['openFence'] } {
  const code: boolean[] = []
  let fence: { char: string; length: number } | null = null
  for (const raw of lines) {
    const line = stripReturn(raw)
    if (fence === null) {
      const open = FENCE_OPEN.exec(line)
      // a backtick fence cannot have a backtick in its info string (it would be an inline code span)
      if (open !== null && !(open[1][0] === '`' && open[2].includes('`'))) {
        fence = { char: open[1][0], length: open[1].length }
        code.push(true)
      } else code.push(false)
    } else {
      code.push(true)
      const close = FENCE_CLOSE.exec(line)
      if (close !== null && close[1][0] === fence.char && close[1].length >= fence.length) fence = null
    }
  }
  return { code, openFence: fence }
}

/** Every block between two marker lines, outside code, in order: an `end` marker closes the nearest `begin` before it, never across another `begin`. */
export function blocksOf(lines: readonly string[], code: readonly boolean[], beginMarker: string, endMarker: string): BodyBlock[] {
  const blocks: BodyBlock[] = []
  let begin: number | null = null
  lines.forEach((raw, index) => {
    if (code[index]) return
    const line = stripReturn(raw)
    if (line === beginMarker) begin = index
    else if (line === endMarker && begin !== null) {
      blocks.push({ begin, end: index })
      begin = null
    }
  })
  return blocks
}

/**
 * `existing` with the lines of a generated block in place of the block it has (`at`), or after it when it has none: the text around stays byte for byte, and a
 * code fence a person left open is closed first, or the block would be a quotation that the next read would not find.
 */
export function withBlock(existing: string | null, at: BodyBlock | null, openFence: ParsedBody['openFence'], block: readonly string[]): string {
  if (existing === null) return `${block.join('\n')}\n`
  if (at !== null) {
    const lines = existing.split('\n')
    return [...lines.slice(0, at.begin), ...block, ...lines.slice(at.end + 1)].join('\n')
  }
  if (openFence !== null) return `${existing.replace(/\s+$/, '')}\n${openFence.char.repeat(openFence.length)}\n\n${block.join('\n')}\n`
  return `${existing.replace(/\s+$/, '')}${existing.trim() === '' ? '' : '\n\n'}${block.join('\n')}\n`
}

/** What a body holds of the generated part. Never throws: a body is what a person may have edited. */
export function parseBody(body: string): ParsedBody {
  const lines = body.split('\n')
  const { code, openFence } = codeLines(lines)
  const blocks = blocksOf(lines, code, BLOCK_BEGIN, BLOCK_END)

  const advisories: string[] = []
  for (const block of blocks) {
    for (let index = block.begin + 1; index < block.end; index++) {
      if (code[index]) continue
      const match = MARKER_LINE.exec(stripReturn(lines[index]))
      if (match !== null && validAdvisoryId(match[1]) && !advisories.includes(match[1])) advisories.push(match[1])
    }
  }

  const rows: ParsedBody['rows'] = []
  const pullRequests: number[] = []
  const earlier: TicketId[] = []
  const first = blocks[0]
  if (first !== undefined) {
    let section: 'table' | 'pull-requests' | 'earlier' = 'table'
    for (let index = first.begin + 1; index < first.end; index++) {
      if (code[index]) continue
      const line = stripReturn(lines[index])
      if (line === PULL_REQUESTS_HEADING) section = 'pull-requests'
      else if (line === EARLIER_HEADING) section = 'earlier'
      else if (section === 'table') {
        const row = ROW_LINE.exec(line)
        if (row !== null && validAdvisoryId(row[1])) rows.push({ id: row[1], text: line })
      } else if (section === 'pull-requests') {
        const item = PULL_REQUEST_ITEM.exec(line)
        if (item !== null && !pullRequests.includes(Number(item[1]))) pullRequests.push(Number(item[1]))
      } else {
        const item = EARLIER_ITEM.exec(line)
        const ticket = item === null ? null : (item[2] ?? Number(item[1]))
        if (ticket !== null && !earlier.includes(ticket)) earlier.push(ticket)
      }
    }
  }
  return { advisories, rows, pullRequests, earlier, blocks, block: first ?? null, openFence, lines }
}

/** The ids of the advisories a body lists in its generated block, matched exactly: `GHSA-1` is not `GHSA-12`. */
export const advisoriesOf = (body: string): string[] => parseBody(body).advisories

/**
 * Does the body hold the marker line of one of these advisories, and no valid generated block at all? That is a ticket this command may have written and a
 * person damaged (an end marker removed, a fence left open that swallows the block), or a ticket that quotes a marker: either way it is not a ticket this run can
 * read, or write to, and it is not nothing, so a run that found no other ticket does not create one beside it. A marker line is looked for as it stands, wherever
 * it is, indented or in a fence: this is a refusal, and it errs on the side of refusing.
 */
export function holdsDamagedListing(body: string, wanted: ReadonlySet<string>): boolean {
  if (parseBody(body).blocks.length > 0) return false
  return body.split('\n').some((raw) => {
    const match = MARKER_LINE.exec(stripReturn(raw).trim())
    return match !== null && wanted.has(match[1])
  })
}

export interface BodyAddition {
  advisories: TicketAdvisory[]
  pullRequests: number[]
  earlier: TicketId[]
}

export interface BodyAdded {
  advisories: string[]
  pullRequests: number[]
  earlier: TicketId[]
}

export type MergeResult = { ok: true; body: string; changed: boolean; added: BodyAdded } | { ok: false; reason: 'too-many-advisories' | 'too-large' | 'ambiguous-block' }

function renderBlock(ids: string[], rowsOf: (id: string) => string[], pullRequests: number[], earlier: TicketId[]): string[] {
  const lines = [BLOCK_BEGIN, '## Shared dependency blocker', '', INTRO, '', TABLE_HEADER, TABLE_SEPARATOR]
  for (const id of ids) lines.push(...rowsOf(id))
  lines.push('', ...ids.map(markerLine), '', PULL_REQUESTS_HEADING, '', ...pullRequests.map((number) => `- #${number}`))
  if (earlier.length > 0) lines.push('', EARLIER_HEADING, '', ...earlier.map((ticket) => `- ${showTicket(ticket)} (closed)`))
  lines.push(BLOCK_END)
  return lines
}

/**
 * `existing` (the body of a ticket, or `null` for a new one) with the addition merged in: the advisories it does not list (a marker line and a row each),
 * the pull requests it does not list and the earlier tickets it does not link. Nothing is ever removed. `changed` is `false` when there was nothing to add,
 * and the body is then `existing` itself, untouched: no write is made for it.
 */
export function mergeBody(existing: string | null, addition: BodyAddition): MergeResult {
  const parsed = parseBody(existing ?? '')
  // two valid blocks: which one is the ticket's cannot be told, so neither is rewritten
  if (parsed.blocks.length > 1) return { ok: false, reason: 'ambiguous-block' }
  const ids = [...parsed.advisories]
  const rows = new Map<string, string[]>()
  for (const row of parsed.rows) {
    rows.set(row.id, [...(rows.get(row.id) ?? []), row.text])
    // a row whose marker line a person removed is kept: the rewrite gives it its marker back
    if (!ids.includes(row.id)) ids.push(row.id)
  }
  const addedAdvisories: string[] = []
  // what the search finds is the marker line: an advisory with a row and no marker is added back
  const marked = new Set(parsed.advisories)
  for (const advisory of addition.advisories) {
    if (!marked.has(advisory.id)) {
      marked.add(advisory.id)
      if (!ids.includes(advisory.id)) ids.push(advisory.id)
      addedAdvisories.push(advisory.id)
    }
    const text = rowOf(advisory)
    const current = rows.get(advisory.id) ?? []
    if (!current.includes(text)) {
      rows.set(advisory.id, [...current, text])
      if (!addedAdvisories.includes(advisory.id)) addedAdvisories.push(advisory.id)
    }
  }
  const pullRequests = [...parsed.pullRequests]
  const addedPullRequests = addition.pullRequests.filter((number, at, all) => !pullRequests.includes(number) && all.indexOf(number) === at)
  pullRequests.push(...addedPullRequests)
  const earlier = [...parsed.earlier]
  const addedEarlier = addition.earlier.filter((number, at, all) => !earlier.includes(number) && all.indexOf(number) === at)
  earlier.push(...addedEarlier)

  const added: BodyAdded = { advisories: addedAdvisories, pullRequests: addedPullRequests, earlier: addedEarlier }
  if (addedAdvisories.length === 0 && addedPullRequests.length === 0 && addedEarlier.length === 0) return { ok: true, body: existing ?? '', changed: false, added }
  if (ids.length > MAX_ADVISORIES || [...rows.values()].reduce((sum, list) => sum + list.length, 0) > MAX_ROWS) return { ok: false, reason: 'too-many-advisories' }
  if (pullRequests.length > MAX_PULL_REQUESTS || earlier.length > MAX_EARLIER) return { ok: false, reason: 'too-large' }

  const block = renderBlock(ids, (id) => rows.get(id) ?? [placeholderRow(id)], pullRequests, earlier)
  const body = withBlock(existing, parsed.block, parsed.openFence, block)
  if (body.length > BODY_MAX) return { ok: false, reason: 'too-large' }
  return { ok: true, body, changed: true, added }
}

/** Does the body hold everything of the addition? What a read back of a written ticket is held to. */
export function holdsAddition(body: string, addition: BodyAddition): boolean {
  const merged = mergeBody(body, addition)
  return merged.ok && !merged.changed
}
