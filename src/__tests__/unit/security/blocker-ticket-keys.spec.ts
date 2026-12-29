import { mergeBody, parseBody } from '../../../security/blocker/ticket/body'
import { parseFound } from '../../../security/blocker/ticket/found'
import { fileBlocker, SEEN_POLL_MS } from '../../../security/blocker/ticket/run'
import { classifiedAdvisory, classifiedAnswer, memoryBoard, type MemoryBoard, type MemoryOptions, runDeps } from '../../helpers/memory-ticket-board'

// #1579 — the decisions of `sf security ticket` on a tool whose tickets are keys: what such a tool cannot say (no history, no permission), what it says
// instead (a ticket its search does not name yet, a ticket that changed, one it cannot write again), and the order of the keys.

const ID = 'GHSA-aaaa-bbbb-cccc'
const bodyOf = (pullRequests = [3]): string => {
  const merged = mergeBody(null, { advisories: [{ id: ID, package: 'lodash', version: '4.17.20', fixedVersion: '4.17.21', surface: 'shipped-runtime', location: 'web' }], pullRequests, earlier: [] })
  if (!merged.ok) throw new Error('not ok')
  return merged.body
}
const keyed = (options: MemoryOptions = {}): MemoryBoard => memoryBoard({ projectKey: 'PROJ', ...options })
const run = async (board: MemoryBoard, shared = [classifiedAdvisory(ID)]) => {
  const deps = runDeps(board, { milestone: async () => null })
  return { answer: await fileBlocker({ classified: classifiedAnswer(shared), dryRun: false }, deps), slept: deps.slept() }
}
const edits = (board: MemoryBoard): string[] => board.calls.filter((call) => call.startsWith('edit'))

describe('the order of the keys', () => {
  it('is the one of their numbers: PROJ-9 is earlier than PROJ-10', async () => {
    const board = keyed()
    for (const number of ['PROJ-10', 'PROJ-9']) board.seed({ number, body: bodyOf([12]) })

    expect((await run(board)).answer).toMatchObject({ outcome: 'reused', ticket: 'PROJ-9', others: ['PROJ-10'] })
  })
})

describe('a ticket that changed since it was read', () => {
  it('is read again, and what was typed meanwhile is kept', async () => {
    const board = keyed({ afterRead: (number, reads, memory) => reads === 1 && memory.save(number, `A note.\n\n${memory.tickets.get(number)?.body}`, null) })
    board.seed({ number: 'PROJ-7', body: bodyOf() })

    const { answer } = await run(board)

    expect(answer).toMatchObject({ outcome: 'reused', ticket: 'PROJ-7', added: { pullRequest: true } })
    expect(board.tickets.get('PROJ-7')?.body).toContain('A note.')
    expect(parseBody(board.tickets.get('PROJ-7')?.body ?? '').pullRequests).toEqual([3, 12])
    expect(edits(board)).toHaveLength(2)
  })

  it('and that changes at every attempt is left as it is', async () => {
    const board = keyed({ afterRead: (number, reads, memory) => memory.save(number, `Note ${reads}.\n\n${bodyOf()}`, null) })
    board.seed({ number: 'PROJ-7', body: bodyOf() })

    const { answer } = await run(board)

    expect(answer).toMatchObject({ outcome: 'failed', reason: 'write-failed' })
    expect(parseBody(board.tickets.get('PROJ-7')?.body ?? '').pullRequests).toEqual([3])
  })
})

describe('a ticket the tool cannot write', () => {
  it.each<[string, MemoryOptions, string]>([
    ['holds what it cannot write again', { locked: 'PROJ-7' }, 'ticket-locked'],
    ['would be longer than it takes', { maxHeld: 100 }, 'ticket-full']
  ])('is refused, and no other is created, when it %s', async (_what, options, reason) => {
    const board = keyed(options)
    board.seed({ number: 'PROJ-7', body: bodyOf() })

    const { answer } = await run(board)

    expect(answer).toMatchObject({ outcome: 'refused', reason, ticket: 'PROJ-7' })
    expect(board.creations).toEqual([])
    expect(parseBody(board.tickets.get('PROJ-7')?.body ?? '').pullRequests).toEqual([3])
  })

  it('is not created when its body is longer than the tool takes', async () => {
    const board = keyed({ maxHeld: 100 })

    expect((await run(board)).answer).toMatchObject({ outcome: 'refused', reason: 'too-many-advisories', ticket: null })
    expect(board.creations).toEqual([])
  })

  it('is said to be perhaps written when the answer to the write was lost', async () => {
    const board = keyed({ editCut: true })
    board.seed({ number: 'PROJ-7', body: bodyOf() })

    const { answer } = await run(board)

    expect(answer).toMatchObject({ outcome: 'failed', reason: 'write-failed' })
    expect(answer.message).toContain('PROJ-7 may have been written')
    expect(answer.message).not.toContain('Nothing was created or changed')
  })
})

describe('two runs at once', () => {
  it('waits until the search itself names its ticket: that the tool knows of it proves nothing', async () => {
    const board = keyed({ hideCreatedFor: 2 })

    const { answer, slept } = await run(board)

    expect([answer.outcome, answer.ticket, slept]).toEqual(['created', 'PROJ-1', 2 * SEEN_POLL_MS])
  })

  it('closes its own ticket, which nobody touched, though the tool gives back another text than the one it sent', async () => {
    // the ticket of the other run gets the number before this one, and is the earlier
    const board = keyed({
      next: 2,
      afterCreate: (ticket, memory) => ticket.number === 'PROJ-2' && memory.seed({ number: 'PROJ-1', body: bodyOf(), createdAt: ticket.createdAt - 1000 })
    })

    const { answer } = await run(board)

    expect(answer).toMatchObject({ outcome: 'reused', ticket: 'PROJ-1', duplicate: { closed: 'PROJ-2', of: 'PROJ-1' } })
    expect(board.tickets.get('PROJ-2')).toMatchObject({ open: false, comments: [expect.stringContaining('PROJ-1')] })
  })

  it('and keeps it when somebody wrote in it', async () => {
    const board = keyed({
      next: 2,
      afterCreate: (ticket, memory) => {
        if (ticket.number !== 'PROJ-2') return
        memory.seed({ number: 'PROJ-1', body: bodyOf(), createdAt: ticket.createdAt - 1000 })
        memory.save('PROJ-2', `A note.\n\n${ticket.body}`, null)
      }
    })

    expect((await run(board)).answer).toMatchObject({ outcome: 'created', ticket: 'PROJ-2', duplicate: null, others: ['PROJ-1'] })
    expect(board.tickets.get('PROJ-2')?.open).toBe(true)
  })
})

describe('the answer of the search', () => {
  const KEY = { style: 'key', projectKey: 'PROJ' } as const
  const ticket = (extra: object = {}): object => ({
    number: 'PROJ-7',
    state: 'open',
    stateReason: null,
    title: 'T',
    body: bodyOf(),
    authorAssociation: 'MEMBER',
    author: null,
    authorPermission: null,
    createdAt: '2026-12-23T12:00:00Z',
    updatedAt: '2026-12-23T12:00:00Z',
    ...extra
  })
  const found = (tickets: object[]): string => JSON.stringify({ complete: true, viewer: 'self', ignoredTotal: 0, ignored: [], tickets })

  it('holds keys of the project, and nothing else: a number there would be a pull request', () => {
    expect(parseFound(found([ticket()]), KEY)?.tickets[0].number).toBe('PROJ-7')
    for (const number of [7, '7', 'OTHER-7', 'PROJ-07', 'PROJ-7 ']) expect(parseFound(found([ticket({ number })]), KEY)).toBeUndefined()
    expect(parseFound(found([ticket()]))).toBeUndefined()
  })
})
