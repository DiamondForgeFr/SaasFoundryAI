import { BODY_MAX, blocksOf, cell, codeLines, UNBLOCK_BEGIN, UNBLOCK_END, validAdvisoryId, withBlock } from '../ticket/body'
import type { VerifyState } from './contract'

/**
 * The record `sf security unblock verify` writes in the ticket of a shared blocker (#1525, AC-4): a second generated block of its body, one row for each pull
 * request the blocker blocked, with the run that turned green or the advisories still blocking it. A pure module, like `../ticket/body.ts`, whose rules of
 * blocks and code fences it follows: the text around the block stays byte for byte, and two blocks are ambiguous.
 *
 * A second run of the same facts changes nothing, and no time is written. A row is updated in place, unless `stands` says the one there stays.
 */

export interface RecordRow {
  pullRequest: number
  state: VerifyState
  /** The head the state was read at; `null` when the pull request could not be read. */
  head: string | null
  run: number | null
  advisories: string[]
}

export interface UnblockRecord {
  fix: number
  /** The branch the fix was merged into. */
  base: string
  /** The advisories the ticket lists: one that still blocks and is not among them is marked. */
  listed: ReadonlySet<string>
  rows: RecordRow[]
  /** The ticket tool puts blank lines of its own in a text (Jira does, beside a marker): a block that differs by them only is the same one. */
  respaced?: boolean
}

export type RecordMerge = { ok: true; body: string; changed: boolean } | { ok: false; reason: 'ambiguous-block' | 'record-too-large' }

const ROW = /^\| #(\d{1,9}) \| ([a-z-]{1,20}) \| (?:`([0-9a-f]{12})`|-) \| .*\|$/

const short = (head: string): string => head.slice(0, 12)

/**
 * Does the row the ticket holds stay, against what this run read? A pull request that cannot be read takes no row back. A `green` row is stricter: it stays
 * only for a read that failed, a merge or a close, and only of the head it was proven at. A verdict, a run still to come or a head that moved replaces it.
 */
function stands(old: { state: string; head: string | undefined }, row: RecordRow): boolean {
  if (old.state !== 'green') return row.state === 'unknown'
  return (row.state === 'unknown' || row.state === 'closed' || row.state === 'merged') && (row.head === null || short(row.head) === old.head)
}

function renderRow(row: RecordRow, listed: ReadonlySet<string>): string {
  const advisories = row.advisories.filter(validAdvisoryId).map((id) => `\`${id}\`${listed.has(id) ? '' : ' (not in this ticket)'}`)
  const head = row.head === null ? '-' : cell(short(row.head))
  return `| #${row.pullRequest} | ${row.state} | ${head} | ${row.run === null ? '-' : row.run} | ${advisories.length === 0 ? '-' : advisories.join(', ')} |`
}

/** `body` with the record merged into its block, or with a block appended when it has none. `changed` is `false` when the block would be what it is. */
export function mergeRecord(body: string, record: UnblockRecord): RecordMerge {
  const lines = body.split('\n')
  const { code, openFence } = codeLines(lines)
  const blocks = blocksOf(lines, code, UNBLOCK_BEGIN, UNBLOCK_END)
  if (blocks.length > 1) return { ok: false, reason: 'ambiguous-block' }
  const block = blocks[0] ?? null
  const before = block === null ? [] : lines.slice(block.begin, block.end + 1).map((line) => line.replace(/\r$/, ''))

  const rows = new Map<number, { state: string; head: string | undefined; line: string }>()
  for (const line of before) {
    const row = ROW.exec(line)
    if (row !== null) rows.set(Number(row[1]), { state: row[2], head: row[3], line })
  }
  if (rows.size === 0 && record.rows.length === 0) return { ok: true, body, changed: false }
  for (const row of record.rows) {
    const old = rows.get(row.pullRequest)
    if (old !== undefined && stands(old, row)) continue
    rows.set(row.pullRequest, { state: row.state, head: row.head === null ? undefined : short(row.head), line: renderRow(row, record.listed) })
  }

  const next = [
    UNBLOCK_BEGIN,
    '## After the fix',
    '',
    `Fix: #${record.fix}, merged into ${cell(record.base)}. Written by \`sf security unblock verify\`: write your own text outside the two markers, what is between them is rewritten.`,
    '',
    '| Pull request | State | Head | Scan run | Still blocking |',
    '| --- | --- | --- | --- | --- |',
    ...[...rows.entries()].sort(([a], [b]) => a - b).map(([, row]) => row.line),
    UNBLOCK_END
  ]
  const compared = (block: string[]): string => block.filter((line) => record.respaced !== true || line !== '').join('\n')
  if (compared(next) === compared(before)) return { ok: true, body, changed: false }
  const merged = withBlock(body, block, openFence, next)
  if (merged.length > BODY_MAX) return { ok: false, reason: 'record-too-large' }
  return { ok: true, body: merged, changed: true }
}
