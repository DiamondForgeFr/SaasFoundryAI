import { mergeRecord, type UnblockRecord } from '../../../security/blocker/unblock/record'
import { BODY_MAX, mergeBody, UNBLOCK_BEGIN, UNBLOCK_END } from '../../../security/blocker/ticket/body'

// #1525, AC-4 — the block of the record: where it goes in a body a person wrote, and what it never takes back.

const record = (rows: UnblockRecord['rows'], extra: Partial<UnblockRecord> = {}): UnblockRecord => ({ fix: 20, base: 'develop', listed: new Set(['GHSA-a']), rows, ...extra })
const HEAD = 'a'.repeat(40)
const green = { pullRequest: 12, state: 'green' as const, head: HEAD, run: 1201, advisories: [] }

const merged = (body: string, change: UnblockRecord) => {
  const result = mergeRecord(body, change)
  if (!result.ok) throw new Error(result.reason)
  return result
}

describe('the record of the ticket', () => {
  it('goes after what a person wrote, closing a code fence left open, and keeps the text around it byte for byte', () => {
    const body = 'Note.\r\n\r\n```\nunclosed'
    const written = merged(body, record([green])).body
    expect(written.startsWith(`${body}\n\`\`\`\n\n${UNBLOCK_BEGIN}`)).toBe(true)
    const after = `${written}\nA note after.\n`
    const again = merged(after, record([{ ...green, pullRequest: 14 }]))
    expect(again.body.endsWith(`${UNBLOCK_END}\n\nA note after.\n`)).toBe(true)
    expect(again.body.startsWith(body)).toBe(true)
  })

  it('is the same record with other blank lines, only where the ticket tool puts its own (#1579)', () => {
    const spaced = merged('', record([green])).body.replace(UNBLOCK_BEGIN, `${UNBLOCK_BEGIN}\n`)
    expect(merged(spaced, record([green], { respaced: true })).changed).toBe(false)
    expect(merged(spaced, record([green])).changed).toBe(true)
    expect(merged(spaced, record([{ ...green, run: 1202 }], { respaced: true })).changed).toBe(true)
  })

  it('takes a block quoted in a code fence for a quotation', () => {
    const body = ['```', UNBLOCK_BEGIN, UNBLOCK_END, '```'].join('\n')
    expect(merged(body, record([green])).body.split(UNBLOCK_BEGIN)).toHaveLength(3)
  })

  it('refuses two blocks: which one is the record cannot be told', () => {
    const block = `${UNBLOCK_BEGIN}\n${UNBLOCK_END}`
    expect(mergeRecord(`${block}\n${block}`, record([green]))).toEqual({ ok: false, reason: 'ambiguous-block' })
  })

  it('refuses a body that would be larger than the forge takes', () => {
    expect(mergeRecord('x'.repeat(BODY_MAX), record([green]))).toEqual({ ok: false, reason: 'record-too-large' })
  })

  it('writes nothing for no row', () => {
    expect(merged('Body.', record([]))).toEqual({ ok: true, body: 'Body.', changed: false })
  })

  it('writes no word of a report in the ticket: an id that is none is left out, and a branch is in a code span', () => {
    const written = merged('', record([{ pullRequest: 12, state: 'blocked', head: null, run: 1, advisories: ['GHSA-a', '<!-- x -->', '@someone'] }], { base: 'x`|<y>' })).body
    expect(written).toContain('| #12 | blocked | - | 1 | `GHSA-a` |')
    expect(written).toContain("merged into `x'??y?`.")
    expect(written).not.toContain('@someone')
  })

  it('and the block of sf security ticket leave each other byte for byte', () => {
    const filed = mergeBody(null, { advisories: [], pullRequests: [12], earlier: [] })
    if (!filed.ok) throw new Error(filed.reason)
    const recorded = merged(filed.body, record([green])).body
    expect(recorded.startsWith(filed.body.trimEnd())).toBe(true)
    const listed = mergeBody(recorded, { advisories: [], pullRequests: [13], earlier: [] })
    expect(listed.ok && listed.body.slice(listed.body.indexOf(UNBLOCK_BEGIN))).toBe(recorded.slice(recorded.indexOf(UNBLOCK_BEGIN)))
  })

  it('keeps the rows of pull requests this run does not name, in the order of their numbers', () => {
    const first = merged('', record([{ ...green, pullRequest: 30 }])).body
    const rows = merged(first, record([green]))
      .body.split('\n')
      .filter((line) => /^\| #/.test(line))
    expect(rows).toEqual(['| #12 | green | `aaaaaaaaaaaa` | 1201 | - |', '| #30 | green | `aaaaaaaaaaaa` | 1201 | - |'])
  })

  const rowAfter = (first: UnblockRecord['rows'][number], next: UnblockRecord['rows'][number]) =>
    merged(merged('', record([first])).body, record([next]))
      .body.split('\n')
      .find((line) => /^\| #/.test(line))

  const unread = { pullRequest: 12, state: 'unknown' as const, head: null, run: null, advisories: [] }

  it('takes no row back for a pull request that cannot be read', () => {
    expect(rowAfter(green, unread)).toContain('| green |')
    expect(rowAfter({ ...green, state: 'blocked' }, unread)).toContain('| blocked |')
  })

  it.each(['unknown', 'closed', 'merged'] as const)('keeps a green row over %s at the same head, and not at another', (state) => {
    expect(rowAfter(green, { ...unread, state, head: HEAD })).toContain('| green |')
    expect(rowAfter(green, { ...unread, state, head: 'b'.repeat(40) })).toContain(`| ${state} |`)
  })

  it.each(['blocked', 'red', 'pending', 'no-verdict', 'needs-new-run', 'conflicting', 'other-base'] as const)('takes a green row back over %s, at the same head', (state) => {
    expect(rowAfter(green, { ...green, state })).toContain(`| ${state} |`)
  })
})
