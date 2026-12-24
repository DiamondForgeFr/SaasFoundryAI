import { additionOfBody, advisoriesOf, BLOCK_BEGIN, BLOCK_END, holdsAddition, holdsDamagedListing, markerLine, mergeBody, parseBody } from '../../../security/blocker/ticket/body'
import type { TicketAdvisory } from '../../../security/blocker/ticket/contract'

// #1523, review of 72fafce9 (B1, B4) — where the generated block is in a body a person has edited, and which marker lines are the ticket's. A body is what a person
// may have edited: a marker removed, a marker quoted in a code fence, a marker line pasted in a ticket about something else.

const advisory = (id: string, extra: Partial<TicketAdvisory> = {}): TicketAdvisory => ({
  id,
  package: 'lodash',
  version: '4.17.20',
  fixedVersion: '4.17.21',
  surface: 'shipped-runtime',
  location: 'web',
  ...extra
})

const fresh = (ids: string[], pullRequests = [12]): string => {
  const merged = mergeBody(null, { advisories: ids.map((id) => advisory(id)), pullRequests, earlier: [] })
  if (!merged.ok) throw new Error('not ok')
  return merged.body
}

const add = (body: string, id: string, pullRequest: number) => mergeBody(body, { advisories: [advisory(id)], pullRequests: [pullRequest], earlier: [] })

describe('the block of a body is found the way a person leaves it (#1523, B1)', () => {
  it('closes the nearest begin marker with an end marker, never one across another begin', () => {
    const body = ['text A', BLOCK_BEGIN, 'what a person wrote after a begin they never closed', BLOCK_BEGIN, '## Shared dependency blocker', markerLine('GHSA-1'), BLOCK_END, 'text B'].join('\n')
    const parsed = parseBody(body)
    expect(parsed.blocks).toEqual([{ begin: 3, end: 6 }])
    expect(advisoriesOf(body)).toEqual(['GHSA-1'])
  })

  it('keeps the text after a begin marker whose end marker a person removed, through every later write', () => {
    const damaged = `${fresh(['GHSA-aaaa-bbbb-cccc'], [3]).replace(BLOCK_END, '')}\nPERSON NOTE: rollout plan\n`
    expect(parseBody(damaged).blocks).toEqual([])
    const first = add(damaged, 'GHSA-aaaa-bbbb-cccc', 13)
    if (!first.ok) throw new Error('not ok')
    expect(first.body).toContain('PERSON NOTE: rollout plan')
    const second = add(first.body, 'GHSA-aaaa-bbbb-cccc', 14)
    if (!second.ok) throw new Error('not ok')
    expect(second.body).toContain('PERSON NOTE: rollout plan')
    expect(second.body.startsWith(damaged.trimEnd())).toBe(true)
    expect(parseBody(second.body).pullRequests).toEqual([13, 14])
    expect(parseBody(second.body).blocks).toHaveLength(1)
  })

  it('takes a begin marker quoted in a code fence for a quotation: it opens nothing, and the text under it is not rewritten', () => {
    const body = `Do not remove this line:\n\`\`\`\n${BLOCK_BEGIN}\n\`\`\`\nPERSON NOTE\n\n${fresh(['GHSA-1'])}`
    const parsed = parseBody(body)
    expect(parsed.blocks).toHaveLength(1)
    expect(parsed.lines[parsed.blocks[0].begin - 0]).toBe(BLOCK_BEGIN)
    expect(parsed.blocks[0].begin).toBeGreaterThan(4)
    const merged = add(body, 'GHSA-1', 13)
    if (!merged.ok) throw new Error('not ok')
    expect(merged.body.startsWith(`Do not remove this line:\n\`\`\`\n${BLOCK_BEGIN}\n\`\`\`\nPERSON NOTE\n\n`)).toBe(true)
    expect(parseBody(merged.body).pullRequests).toEqual([12, 13])
  })

  it.each([
    ['a backtick fence', '```', '```'],
    ['a tilde fence', '~~~', '~~~'],
    ['a longer fence, closed only by one as long', '````', '````'],
    ['a fence with an info string', '```md', '```']
  ])('reads no marker inside %s', (_name, open, close) => {
    const quoted = [open, BLOCK_BEGIN, markerLine('GHSA-quoted'), BLOCK_END, close].join('\n')
    expect(parseBody(quoted).blocks).toEqual([])
    expect(advisoriesOf(quoted)).toEqual([])
  })

  it('does not close a fence with a shorter one, so what follows is still quotation', () => {
    const body = ['````', '```', BLOCK_BEGIN, markerLine('GHSA-quoted'), BLOCK_END, '```', '````'].join('\n')
    expect(parseBody(body).blocks).toEqual([])
  })

  it('reads a block again after a fence that was closed', () => {
    const body = ['```', 'code', '```', BLOCK_BEGIN, markerLine('GHSA-1'), BLOCK_END].join('\n')
    expect(advisoriesOf(body)).toEqual(['GHSA-1'])
  })

  it('closes a fence a person left open before it appends its block, or the block would be a quotation too', () => {
    const body = 'Context.\n\n```\nunfinished code'
    const merged = add(body, 'GHSA-1', 12)
    if (!merged.ok) throw new Error('not ok')
    expect(merged.body.startsWith(body)).toBe(true)
    expect(advisoriesOf(merged.body)).toEqual(['GHSA-1'])
    expect(parseBody(merged.body).blocks).toHaveLength(1)
    expect(parseBody(merged.body).openFence).toBeNull()
  })

  it('refuses a body with two valid blocks: which one is the ticket, it cannot tell, and nothing is written', () => {
    const body = `${fresh(['GHSA-1'])}\nbetween\n${fresh(['GHSA-2'], [99])}`
    expect(parseBody(body).blocks).toHaveLength(2)
    expect(add(body, 'GHSA-3', 13)).toEqual({ ok: false, reason: 'ambiguous-block' })
    expect(holdsAddition(body, { advisories: [advisory('GHSA-1')], pullRequests: [12], earlier: [] })).toBe(false)
  })

  it('does not take two blocks that are one inside the other for two', () => {
    const body = [BLOCK_BEGIN, 'outer', BLOCK_BEGIN, markerLine('GHSA-1'), BLOCK_END, 'tail', BLOCK_END].join('\n')
    const parsed = parseBody(body)
    expect(parsed.blocks).toEqual([{ begin: 2, end: 4 }])
  })
})

describe('only the markers inside a generated block list an advisory (#1523, B4)', () => {
  it('reads no marker line pasted outside a block: a documentation example, a quoted comment, a ticket about something else', () => {
    const body = `Docs example:\n\n${markerLine('GHSA-aaaa-bbbb-cccc')}\n\nBilling spec`
    expect(advisoriesOf(body)).toEqual([])
  })

  it('reads no marker line pasted in a code fence, whether or not a block is in the same body', () => {
    const body = `\`\`\`\n${markerLine('GHSA-aaaa-bbbb-cccc')}\n\`\`\`\n\n${fresh(['GHSA-other'])}`
    expect(advisoriesOf(body)).toEqual(['GHSA-other'])
  })

  it('reads no marker line before or after the block', () => {
    const body = `${markerLine('GHSA-before')}\n${fresh(['GHSA-in'])}\n${markerLine('GHSA-after')}\n`
    expect(advisoriesOf(body)).toEqual(['GHSA-in'])
  })

  it('writes a block after the pasted marker, which stays where it was, and counts the advisory as new', () => {
    const body = `Docs example:\n${markerLine('GHSA-aaaa-bbbb-cccc')}\n`
    const merged = add(body, 'GHSA-aaaa-bbbb-cccc', 12)
    if (!merged.ok) throw new Error('not ok')
    expect(merged.changed).toBe(true)
    expect(merged.added.advisories).toEqual(['GHSA-aaaa-bbbb-cccc'])
    expect(merged.body.startsWith(body.trimEnd())).toBe(true)
    expect(advisoriesOf(merged.body)).toEqual(['GHSA-aaaa-bbbb-cccc'])
  })
})

describe('everything one block holds can be folded into another (#1523, M5)', () => {
  it('gives the advisories with their rows, the pull requests and the earlier tickets of its single block', () => {
    const merged = mergeBody(null, { advisories: [advisory('GHSA-1'), advisory('GHSA-2', { location: 'api' })], pullRequests: [12, 15], earlier: [7] })
    if (!merged.ok) throw new Error('not ok')
    const folded = additionOfBody(`PERSON NOTE\n${merged.body}`)
    expect(folded).not.toBeNull()
    expect(folded?.rows?.map((row) => row.id)).toEqual(['GHSA-1', 'GHSA-2'])
    expect(folded?.pullRequests).toEqual([12, 15])
    expect(folded?.earlier).toEqual([7])
    const target = mergeBody(fresh(['GHSA-1'], [3]), folded ?? { advisories: [], pullRequests: [], earlier: [] })
    if (!target.ok) throw new Error('not ok')
    expect(advisoriesOf(target.body)).toEqual(['GHSA-1', 'GHSA-2'])
    expect(parseBody(target.body).pullRequests).toEqual([3, 12, 15])
    expect(parseBody(target.body).earlier).toEqual([7])
    expect(target.body.split('\n').filter((line) => line.startsWith('| `GHSA-1`'))).toHaveLength(1)
  })

  it('gives a bare row to an advisory whose row a person removed', () => {
    const body = fresh(['GHSA-1']).replace(/^\| `GHSA-1`.*\n/m, '')
    expect(additionOfBody(body)?.rows).toEqual([{ id: 'GHSA-1', text: '| `GHSA-1` | - | - | - | - | - |' }])
  })

  it('gives nothing for a body with no block, or with two', () => {
    expect(additionOfBody('text')).toBeNull()
    expect(additionOfBody(`${fresh(['GHSA-1'])}\n${fresh(['GHSA-2'])}`)).toBeNull()
  })
})

describe('a body that holds a marker of an advisory and no block this command can read (#1523, P7)', () => {
  const wanted = new Set(['GHSA-1'])

  it.each([
    ['an end marker a person removed', fresh(['GHSA-1']).replace(BLOCK_END, '')],
    ['a fence left open that swallows the block', `\`\`\`\nlog\n\n${fresh(['GHSA-1'])}`],
    ['a closing fence indented too far', `1. step:\n\n   \`\`\`sh\n   npm ls\n    \`\`\`\n\nText.\n\n${fresh(['GHSA-1'])}`],
    ['a marker line on its own in a ticket about something else', `Docs example:\n\n${markerLine('GHSA-1')}\n\nBilling spec`],
    ['a marker line in a code fence', `Docs example:\n\`\`\`\n${markerLine('GHSA-1')}\n\`\`\`\n`],
    ['an indented marker line', `    ${markerLine('GHSA-1')}\n`],
    ['a marker line with a carriage return', `${markerLine('GHSA-1')}\r\nmore\r\n`]
  ])('says it is damaged: %s', (_what, body) => {
    expect(parseBody(body).blocks).toEqual([])
    expect(holdsDamagedListing(body, wanted)).toBe(true)
  })

  it.each([
    ['a body with a block this command reads', fresh(['GHSA-1'])],
    ['a block, and a marker line pasted outside it', `${fresh(['GHSA-1'])}\n${markerLine('GHSA-1')}\n`],
    ['no marker at all', 'A ticket about something else.'],
    ['the marker of another advisory', `\`\`\`\n${fresh(['GHSA-2'])}`],
    ['a marker that is not alone on its line', `See ${markerLine('GHSA-1')} and more`],
    ['a marker whose id only starts like the one wanted', markerLine('GHSA-12')]
  ])('says it is not: %s', (_what, body) => {
    expect(holdsDamagedListing(body, wanted)).toBe(false)
  })
})
