import { canWriteTicket, isMaintainerTicket, parseFound, trustOf, type FoundTicket } from '../../../security/blocker/ticket/found'

// #1523, second review — what the command believes of an answer of the ticket tool: a ticket named twice is one ticket (A2, P4), the history of the saves of a body
// is read strictly, and an association is no proof of write access when the permission could not be read.

const raw = (number: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  number,
  state: 'open',
  stateReason: null,
  title: `Ticket ${number}`,
  body: 'text',
  authorAssociation: 'OWNER',
  author: 'maintainer',
  authorPermission: null,
  createdAt: '2026-12-23T05:17:00Z',
  updatedAt: '2026-12-23T06:00:00Z',
  ...extra
})
const answer = (tickets: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({ complete: true, viewer: 'dev', ignoredTotal: 0, ignored: [], tickets, ...extra })

const ticket = (extra: Partial<FoundTicket> = {}): FoundTicket => ({
  number: 7,
  open: true,
  stateReason: null,
  title: 'T',
  body: '',
  association: 'OWNER',
  author: 'maintainer',
  permission: null,
  createdAt: 1,
  updatedAt: 1,
  edits: null,
  ...extra
})

describe('parseFound names a ticket once (A2, P4)', () => {
  it('keeps the first of a ticket the list names twice, in its place, so that a ticket is never its own rival', () => {
    const found = parseFound(answer([raw(9, { title: 'first' }), raw(7), raw(9, { title: 'second' })]))
    expect(found?.tickets.map((entry) => [entry.number, entry.title])).toEqual([
      [9, 'first'],
      [7, 'Ticket 7']
    ])
  })

  it('keeps one entry of an ignored ticket named twice, and counts the total as the tool said', () => {
    const found = parseFound(
      answer([], {
        ignored: [
          { number: 5, author: 'stranger' },
          { number: 5, author: 'stranger' },
          { number: 6, author: null }
        ],
        ignoredTotal: 3
      })
    )
    expect(found?.ignored).toEqual([
      { number: 5, author: 'stranger' },
      { number: 6, author: null }
    ])
    expect(found?.ignoredTotal).toBe(3)
  })
})

describe('parseFound reads the history of the saves of a body, or none', () => {
  it('answers null for a ticket that carries none, and the saves, newest first, for one that does', () => {
    expect(parseFound(answer([raw(7)]))?.tickets[0].edits).toBeNull()
    expect(parseFound(answer([raw(7, { edits: null })]))?.tickets[0].edits).toBeNull()
    const found = parseFound(
      answer([
        raw(7, {
          edits: [
            { at: '2026-12-23T06:10:00Z', editor: 'zoe', diff: 'a plan' },
            { at: '2026-12-23T06:00:00Z', editor: null, diff: null }
          ]
        })
      ])
    )
    expect(found?.tickets[0].edits).toEqual([
      { at: Date.parse('2026-12-23T06:10:00Z'), editor: 'zoe', diff: 'a plan' },
      { at: Date.parse('2026-12-23T06:00:00Z'), editor: null, diff: '' }
    ])
  })

  it.each([
    ['a history that is not a list', { edits: 'zoe' }],
    ['a save with no time', { edits: [{ editor: 'zoe', diff: '' }] }],
    ['a save with a time that is none', { edits: [{ at: 'yesterday', editor: 'zoe', diff: '' }] }],
    ['a save whose editor is no login', { edits: [{ at: '2026-12-23T06:10:00Z', editor: 'a/../b', diff: '' }] }],
    ['a save whose summary is not text', { edits: [{ at: '2026-12-23T06:10:00Z', editor: 'zoe', diff: 7 }] }],
    ['a summary of more than 4000 characters', { edits: [{ at: '2026-12-23T06:10:00Z', editor: 'zoe', diff: 'x'.repeat(4001) }] }],
    ['more than fifty saves', { edits: Array.from({ length: 51 }, () => ({ at: '2026-12-23T06:10:00Z', editor: 'zoe', diff: '' })) }]
  ])('refuses the whole answer for %s', (_what, extra) => {
    expect(parseFound(answer([raw(7, extra)]))).toBeUndefined()
  })
})

describe('trustOf: an association is no proof of write access when the permission could not be read', () => {
  it.each([
    ['OWNER', null, 'yes'],
    ['MEMBER', null, 'unknown'],
    ['COLLABORATOR', null, 'unknown'],
    ['MEMBER', 'write', 'yes'],
    ['COLLABORATOR', 'maintain', 'yes'],
    ['OWNER', 'admin', 'yes'],
    ['MEMBER', 'read', 'no'],
    ['COLLABORATOR', 'triage', 'no'],
    ['OWNER', 'none', 'no'],
    ['NONE', 'admin', 'no'],
    ['CONTRIBUTOR', null, 'no'],
    ['', null, 'no']
  ])('trusts association %j with permission %j: %s', (association, permission, expected) => {
    expect(trustOf(ticket({ association, permission }))).toBe(expected)
  })

  it("reads and links a ticket that may be a maintainer's, and writes to and closes only one that is known to be", () => {
    const unknown = ticket({ association: 'MEMBER', permission: null })
    expect(isMaintainerTicket(unknown)).toBe(true)
    expect(canWriteTicket(unknown)).toBe(false)
    expect(canWriteTicket(ticket({ association: 'OWNER' }))).toBe(true)
    expect(isMaintainerTicket(ticket({ association: 'NONE' }))).toBe(false)
  })
})
