import { clean } from '../text'
import type { TicketAdvisory } from './contract'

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
 * - #7 (closed)
 * <!-- sf-security-blocker:end -->
 * ```
 *
 * A merge rewrites what is between the markers and nothing else: the text before and after them stays byte for byte. A body with no pair of
 * markers (a person removed one) is kept whole and gets a new block after it; the marker lines found anywhere in it still count.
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
const PULL_REQUESTS_HEADING = '### Blocked pull requests'
const EARLIER_HEADING = '### Earlier tickets'

/** The text of an advisory id: the shape the report reader accepts, with no `--` (it would end an HTML comment), at most 64 characters. */
export const ADVISORY_ID = /^(?!.*--)[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const MARKER_LINE = /^<!-- sf-security-advisory: ([^ ]{1,64}) -->$/
const ROW_LINE = /^\| `([A-Za-z0-9][A-Za-z0-9._:-]{0,63})` \|.*\|$/
const PULL_REQUEST_ITEM = /^- #(\d{1,9})$/
const EARLIER_ITEM = /^- #(\d{1,9}) \(closed\)$/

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
function cell(value: string | null): string {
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

export interface ParsedBody {
  /** The ids of every marker line of the body, anywhere in it, each once, in order. A line counts only when it is exactly a marker line of a valid id. */
  advisories: string[]
  /** The rows of the table between the markers, by the id they start with. */
  rows: Array<{ id: string; text: string }>
  pullRequests: number[]
  earlier: number[]
  /** The lines of the first pair of markers, `begin` and `end` included (`end` is the index of the end marker): `null` when there is no pair. */
  block: { begin: number; end: number } | null
  lines: string[]
}

const stripReturn = (line: string): string => line.replace(/\r$/, '')

/** What a body holds of the generated part. Never throws: a body is what a person may have edited. */
export function parseBody(body: string): ParsedBody {
  const lines = body.split('\n')
  const advisories: string[] = []
  for (const line of lines) {
    const match = MARKER_LINE.exec(stripReturn(line))
    if (match !== null && validAdvisoryId(match[1]) && !advisories.includes(match[1])) advisories.push(match[1])
  }
  const begin = lines.findIndex((line) => stripReturn(line) === BLOCK_BEGIN)
  const end = begin < 0 ? -1 : lines.findIndex((line, index) => index > begin && stripReturn(line) === BLOCK_END)
  const rows: ParsedBody['rows'] = []
  const pullRequests: number[] = []
  const earlier: number[] = []
  if (begin >= 0 && end > begin) {
    let section: 'table' | 'pull-requests' | 'earlier' = 'table'
    for (const raw of lines.slice(begin + 1, end)) {
      const line = stripReturn(raw)
      if (line === PULL_REQUESTS_HEADING) section = 'pull-requests'
      else if (line === EARLIER_HEADING) section = 'earlier'
      else if (section === 'table') {
        const row = ROW_LINE.exec(line)
        if (row !== null) rows.push({ id: row[1], text: line })
      } else if (section === 'pull-requests') {
        const item = PULL_REQUEST_ITEM.exec(line)
        if (item !== null && !pullRequests.includes(Number(item[1]))) pullRequests.push(Number(item[1]))
      } else {
        const item = EARLIER_ITEM.exec(line)
        if (item !== null && !earlier.includes(Number(item[1]))) earlier.push(Number(item[1]))
      }
    }
  }
  return { advisories, rows, pullRequests, earlier, block: begin >= 0 && end > begin ? { begin, end } : null, lines }
}

/** The ids of the advisories a body lists, matched exactly: `GHSA-1` is not `GHSA-12`. */
export const advisoriesOf = (body: string): string[] => parseBody(body).advisories

export interface BodyAddition {
  advisories: TicketAdvisory[]
  pullRequests: number[]
  earlier: number[]
}

export interface BodyAdded {
  advisories: string[]
  pullRequests: number[]
  earlier: number[]
}

export type MergeResult = { ok: true; body: string; changed: boolean; added: BodyAdded } | { ok: false; reason: 'too-many-advisories' | 'too-large' }

function renderBlock(ids: string[], rowsOf: (id: string) => string[], pullRequests: number[], earlier: number[]): string[] {
  const lines = [BLOCK_BEGIN, '## Shared dependency blocker', '', INTRO, '', TABLE_HEADER, TABLE_SEPARATOR]
  for (const id of ids) lines.push(...rowsOf(id))
  lines.push('', ...ids.map(markerLine), '', PULL_REQUESTS_HEADING, '', ...pullRequests.map((number) => `- #${number}`))
  if (earlier.length > 0) lines.push('', EARLIER_HEADING, '', ...earlier.map((number) => `- #${number} (closed)`))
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
  let body: string
  if (existing === null) body = `${block.join('\n')}\n`
  else if (parsed.block !== null) body = [...parsed.lines.slice(0, parsed.block.begin), ...block, ...parsed.lines.slice(parsed.block.end + 1)].join('\n')
  else body = `${existing.replace(/\s+$/, '')}${existing.trim() === '' ? '' : '\n\n'}${block.join('\n')}\n`
  if (body.length > BODY_MAX) return { ok: false, reason: 'too-large' }
  return { ok: true, body, changed: true, added }
}

/** Does the body hold everything of the addition? What a read back of a written ticket is held to. */
export function holdsAddition(body: string, addition: BodyAddition): boolean {
  const merged = mergeBody(body, addition)
  return merged.ok && !merged.changed
}
