import { BODY_MAX, blocksOf, cell, codeLines, UNBLOCK_BEGIN, UNBLOCK_END, validAdvisoryId, withBlock } from '../ticket/body'
import type { VerifyState } from './contract'

/**
 * The record `sf security unblock verify` writes in the ticket of a shared blocker (#1525, AC-4): a second generated block of its body, one row for each pull
 * request the blocker blocked, with the run that turned green or the advisories still blocking it. A pure module, like `../ticket/body.ts`, whose rules of
 * blocks and code fences it follows: the text around the block stays byte for byte, and two blocks are ambiguous.
 *
 * A second run of the same facts changes nothing, and no time is written. A row is updated in place, with two exceptions: a pull request that cannot be read
 * takes no row back, and a row that turned `green` stays (that run is the record of the fix) unless an advisory blocks the pull request again.
 */

export interface RecordRow {
  pullRequest: number
  state: VerifyState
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
}

export type RecordMerge = { ok: true; body: string; changed: boolean } | { ok: false; reason: 'ambiguous-block' | 'record-too-large' }

const ROW = /^\| #(\d{1,9}) \| ([a-z-]{1,20}) \| .*\|$/

function renderRow(row: RecordRow, listed: ReadonlySet<string>): string {
  const advisories = row.advisories.filter(validAdvisoryId).map((id) => `\`${id}\`${listed.has(id) ? '' : ' (not in this ticket)'}`)
  return `| #${row.pullRequest} | ${row.state} | ${row.run === null ? '-' : row.run} | ${advisories.length === 0 ? '-' : advisories.join(', ')} |`
}

/** `body` with the record merged into its block, or with a block appended when it has none. `changed` is `false` when the block would be what it is. */
export function mergeRecord(body: string, record: UnblockRecord): RecordMerge {
  const lines = body.split('\n')
  const { code, openFence } = codeLines(lines)
  const blocks = blocksOf(lines, code, UNBLOCK_BEGIN, UNBLOCK_END)
  if (blocks.length > 1) return { ok: false, reason: 'ambiguous-block' }
  const block = blocks[0] ?? null
  const before = block === null ? [] : lines.slice(block.begin, block.end + 1).map((line) => line.replace(/\r$/, ''))

  const rows = new Map<number, { state: string; line: string }>()
  for (const line of before) {
    const row = ROW.exec(line)
    if (row !== null) rows.set(Number(row[1]), { state: row[2], line })
  }
  if (rows.size === 0 && record.rows.length === 0) return { ok: true, body, changed: false }
  for (const row of record.rows) {
    const old = rows.get(row.pullRequest)
    if (old !== undefined && (row.state === 'unknown' || (old.state === 'green' && row.state !== 'blocked'))) continue
    rows.set(row.pullRequest, { state: row.state, line: renderRow(row, record.listed) })
  }

  const next = [
    UNBLOCK_BEGIN,
    '## After the fix',
    '',
    `Fix: #${record.fix}, merged into ${cell(record.base)}. Written by \`sf security unblock verify\`: write your own text outside the two markers, what is between them is rewritten.`,
    '',
    '| Pull request | State | Scan run | Still blocking |',
    '| --- | --- | --- | --- |',
    ...[...rows.entries()].sort(([a], [b]) => a - b).map(([, row]) => row.line),
    UNBLOCK_END
  ]
  if (next.join('\n') === before.join('\n')) return { ok: true, body, changed: false }
  const merged = withBlock(body, block, openFence, next)
  if (merged.length > BODY_MAX) return { ok: false, reason: 'record-too-large' }
  return { ok: true, body: merged, changed: true }
}
