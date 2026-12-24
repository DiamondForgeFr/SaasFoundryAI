import { advisoriesOf, BLOCK_BEGIN, markerLine, mergeBody, parseBody } from '../../../security/blocker/ticket/body'
import type { TicketAdvisory } from '../../../security/blocker/ticket/contract'
import { fileBlocker, SEEN_POLL_MS, SETTLE_MS } from '../../../security/blocker/ticket/run'
import { classifiedAdvisory, classifiedAnswer, memoryBoard, runDeps, type MemoryBoard, type MemoryOptions } from '../../helpers/memory-ticket-board'

// #1523, review of 72fafce9 — what the independent review found, each with its reproduction: a run that overwrites an edit, a ticket that is no ticket of a blocker,
// a creation that said "nothing was created" when a ticket exists, a duplicate that nobody closes, an account whose tickets nobody believes. The ticket tool is the
// one of `memory-ticket-board.ts`, as strict as the real one: a search is filtered, a ticket changes between the search and the write, a `gh` lacks a flag.

const ID = 'GHSA-aaaa-bbbb-cccc'
const advisory = (id: string): TicketAdvisory => ({ id, package: 'lodash', version: '4.17.20', fixedVersion: '4.17.21', surface: 'shipped-runtime', location: 'web' })
const bodyOf = (ids: string[], pullRequests = [3]): string => {
  const merged = mergeBody(null, { advisories: ids.map(advisory), pullRequests, earlier: [] })
  if (!merged.ok) throw new Error('not ok')
  return merged.body
}
const run = (board: MemoryBoard, options: { ids?: string[]; pullRequest?: number; dryRun?: boolean; milestone?: () => Promise<string | null> } = {}) => {
  const deps = runDeps(board, options.milestone === undefined ? {} : { milestone: options.milestone })
  const shared = (options.ids ?? [ID]).map((id) => classifiedAdvisory(id))
  return fileBlocker({ classified: classifiedAnswer(shared, { pullRequest: options.pullRequest ?? 12 }), dryRun: options.dryRun === true }, deps).then((result) => ({ result, deps }))
}
const text = (value: string[]): string => value.join(' ')
/** A ticket of a concurrent run, created before the one this run creates. */
const earlierTicket =
  (number = 30) =>
  (ticket: { createdAt: number }, memory: MemoryBoard) =>
    void memory.seed({ body: bodyOf([ID], [3]), number, createdAt: ticket.createdAt - 1000 })

describe('B1: the generated block is the one a person leaves, and a write never erases their text', () => {
  const PERSON = 'PERSON NOTE: rollout plan'

  it('keeps the text between a begin marker nobody closed and the block, through the writes of two pull requests', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: `${BLOCK_BEGIN}\n${PERSON}\n\n${bodyOf([ID])}` })
    for (const pullRequest of [12, 13]) {
      const { result } = await run(board, { pullRequest })
      expect(result).toMatchObject({ outcome: 'reused', ticket: 7 })
      expect(board.tickets.get(7)?.body).toContain(PERSON)
    }
    expect(parseBody(board.tickets.get(7)?.body ?? '').pullRequests).toEqual([3, 12, 13])
  })

  it('does not rewrite what lies under a begin marker quoted in a code fence', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: `Do not remove this line:\n\`\`\`\n${BLOCK_BEGIN}\n\`\`\`\n${PERSON}\n\n${bodyOf([ID])}` })
    const { result } = await run(board)
    expect(result.outcome).toBe('reused')
    expect(board.tickets.get(7)?.body).toContain(PERSON)
    expect(board.tickets.get(7)?.body.startsWith(`Do not remove this line:\n\`\`\`\n${BLOCK_BEGIN}\n\`\`\`\n${PERSON}`)).toBe(true)
  })

  it('refuses a ticket with two valid blocks, names it, and writes nothing', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: `${bodyOf([ID])}\nbetween\n${bodyOf(['GHSA-2'], [99])}` })
    const before = board.tickets.get(7)?.body
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'refused', reason: 'ambiguous-block', ticket: 7 })
    expect(board.tickets.get(7)?.body).toBe(before)
    expect(board.calls.some((call) => call.startsWith('edit') || call === 'create')).toBe(false)
  })
})

describe('B2: the write starts from the ticket as it is when it is written, not as the search saw it', () => {
  it('keeps what a person typed between the search and the write', async () => {
    const board = memoryBoard({
      afterFind: (memory, finds) => {
        if (finds === 1) {
          const ticket = memory.tickets.get(7)
          if (ticket !== undefined) ticket.body += '\nPERSON NOTE typed during the walk\n'
        }
      }
    })
    board.seed({ number: 7, body: bodyOf([ID]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'reused', ticket: 7, added: { pullRequest: true } })
    const body = board.tickets.get(7)?.body ?? ''
    expect(body).toContain('PERSON NOTE typed during the walk')
    expect(parseBody(body).pullRequests).toEqual([3, 12])
    expect(board.calls.indexOf('read 7')).toBeGreaterThan(-1)
    expect(board.calls.indexOf('read 7')).toBeLessThan(board.calls.indexOf('edit 7'))
  })

  it('writes nothing, and reads the ticket first, when the ticket it was shown already lists everything', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: bodyOf([ID], [12]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'reused', ticket: 7, added: { advisories: [], pullRequest: false } })
    expect(board.calls).toContain('read 7')
    expect(board.calls.some((call) => call.startsWith('edit'))).toBe(false)
  })

  it('notices that a person removed the pull request it was shown, and adds it', async () => {
    const board = memoryBoard({
      afterFind: (memory, finds) => {
        const ticket = memory.tickets.get(7)
        if (finds === 1 && ticket !== undefined) ticket.body = bodyOf([ID], [3])
      }
    })
    board.seed({ number: 7, body: bodyOf([ID], [3, 12]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'reused', ticket: 7, added: { pullRequest: true } })
    expect(parseBody(board.tickets.get(7)?.body ?? '').pullRequests).toEqual([3, 12])
  })

  it('warns when the text that was in the ticket is gone after the write, and keeps what it wrote', async () => {
    const board = memoryBoard({
      afterEdit: (ticket, edits) => {
        // another writer, who read the body before ours, saves it over ours: it holds what we added (a coincidence of the same pull request) and loses the note
        if (edits === 1) ticket.body = bodyOf([ID], [3, 12])
      }
    })
    board.seed({ number: 7, body: `PERSON NOTE: keep me\n\n${bodyOf([ID], [3])}` })
    const { result } = await run(board)
    expect(result.outcome).toBe('reused')
    expect(text(result.warnings)).toContain('no longer in it')
  })

  describe('L1: a ticket that is no longer the ticket by the time it is written is not reported as reused', () => {
    const closeEarliestAfterFirstFind = (): Pick<MemoryOptions, 'afterFind'> => ({
      afterFind: (memory, finds) => {
        if (finds === 1) {
          const ticket = memory.tickets.get(7)
          if (ticket !== undefined) ticket.open = false
        }
      }
    })

    it('searches again once when the ticket was closed meanwhile, and creates one that links it when none is open', async () => {
      const board = memoryBoard(closeEarliestAfterFirstFind())
      board.seed({ number: 7, body: bodyOf([ID]) })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', ticket: 8, linked: [7] })
      expect(board.calls.filter((call) => call === 'find open')).toHaveLength(2)
      expect(board.tickets.get(7)?.open).toBe(false)
      expect(board.calls).not.toContain('edit 7')
    })

    it('reuses the other open ticket when the earliest was closed meanwhile', async () => {
      const board = memoryBoard(closeEarliestAfterFirstFind())
      board.seed({ number: 7, body: bodyOf([ID]), createdAt: 1000 })
      board.seed({ number: 9, body: bodyOf([ID]), createdAt: 2000 })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 9 })
      expect(parseBody(board.tickets.get(9)?.body ?? '').pullRequests).toEqual([3, 12])
    })

    it('searches again when the author of the ticket is no longer one who can write', async () => {
      const board = memoryBoard({
        afterFind: (memory, finds) => {
          const ticket = memory.tickets.get(7)
          if (finds === 1 && ticket !== undefined) ticket.association = 'NONE'
        }
      })
      board.seed({ number: 7, body: bodyOf([ID]) })
      const { result } = await run(board)
      expect(result.outcome).toBe('created')
      expect(board.calls).not.toContain('edit 7')
    })

    it('searches again when the ticket no longer lists the advisory', async () => {
      const board = memoryBoard({
        afterFind: (memory, finds) => {
          const ticket = memory.tickets.get(7)
          if (finds === 1 && ticket !== undefined) ticket.body = 'Rewritten: this was about something else.'
        }
      })
      board.seed({ number: 7, body: bodyOf([ID]) })
      const { result } = await run(board)
      expect(result.outcome).toBe('created')
      expect(board.tickets.get(7)?.body).toBe('Rewritten: this was about something else.')
    })

    it('searches again once, and no more: a ticket gone again is a failed write that names it', async () => {
      const board = memoryBoard({
        afterFind: (memory) => {
          const open = [...memory.tickets.values()].filter((ticket) => ticket.open)
          if (open.length > 0) open[0].open = false
        }
      })
      board.seed({ number: 7, body: bodyOf([ID]), createdAt: 1000 })
      board.seed({ number: 9, body: bodyOf([ID]), createdAt: 2000 })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'failed', reason: 'write-failed' })
      expect(board.calls.filter((call) => call === 'find open')).toHaveLength(2)
      expect(board.creations).toEqual([])
    })
  })
})

describe('B4: a marker pasted in a ticket about something else makes it no ticket of a blocker', () => {
  it.each([
    ['in a code fence', `Docs example:\n\`\`\`\n${markerLine(ID)}\n\`\`\`\nBilling spec`],
    ['on a line of its own, outside any block', `Docs example:\n\n${markerLine(ID)}\n\nBilling spec`]
  ])('does not rewrite it when the marker is %s, and creates the ticket', async (_where, body) => {
    const board = memoryBoard()
    board.seed({ number: 7, title: 'Rework the billing page', body })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 8, others: [], linked: [] })
    expect(board.tickets.get(7)?.body).toBe(body)
    expect(board.calls).not.toContain('edit 7')
  })

  it('does not link a closed ticket that only quotes a marker either', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, open: false, body: `Docs example:\n${markerLine(ID)}\n` })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', linked: [] })
  })
})

describe('M1: a gh that cannot close as a duplicate, and a run that finishes a job another left half done', () => {
  it('closes with a comment as not planned, and says so, when the gh has no --duplicate-of', async () => {
    const board = memoryBoard({ oldGh: true, afterCreate: earlierTicket() })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: { closed: 1, of: 30 } })
    expect(board.tickets.get(1)).toMatchObject({ open: false, stateReason: 'not_planned' })
    expect(text(result.warnings)).toContain('not planned')
  })

  it('answers with the earlier ticket and a warning that names the one left open when the close fails too', async () => {
    const board = memoryBoard({ fail: { close: true }, afterCreate: earlierTicket() })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'reused', reason: null, ticket: 30, duplicate: null, others: [1] })
    expect(text(result.warnings)).toContain('#1')
    expect(text(result.warnings)).toMatch(/could not be closed/)
    expect(parseBody(board.tickets.get(30)?.body ?? '').pullRequests).toEqual([3, 12])
    expect(board.tickets.get(1)?.open).toBe(true)
  })

  describe('a rerun finishes the job for a ticket this command created, and closes no other', () => {
    const left = (extra: MemoryOptions = {}) => {
      let seeded = false
      const options: MemoryOptions = {
        fail: { close: true },
        afterCreate: (ticket, memory) => {
          if (!seeded) {
            seeded = true
            earlierTicket()(ticket, memory)
          }
        },
        ...extra
      }
      return { options, board: memoryBoard(options) }
    }

    it('folds the ticket it created into the earliest and closes it, on the next run', async () => {
      const { options, board } = left()
      await run(board)
      expect(board.tickets.get(1)?.open).toBe(true)
      options.fail = {}
      const { result } = await run(board, { pullRequest: 13 })
      expect(result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: { closed: 1, of: 30 }, others: [] })
      expect(board.tickets.get(1)).toMatchObject({ open: false, stateReason: 'duplicate', duplicateOf: 30 })
      expect(parseBody(board.tickets.get(30)?.body ?? '').pullRequests).toEqual([3, 12, 13])
      expect(board.creations).toHaveLength(1)
    })

    it('never closes the ticket of someone else, a ticket of its account that has no generated block, or a ticket it cannot prove it created', async () => {
      const { options, board } = left()
      await run(board)
      options.fail = {}
      board.seed({ number: 31, author: 'another-maintainer', body: bodyOf([ID], [40]), createdAt: board.clock.time + 5000 })
      board.seed({ number: 32, author: 'dev', body: `a note of the developer\n${markerLine(ID)}\n`, createdAt: board.clock.time + 6000 })
      await run(board, { pullRequest: 13 })
      expect(board.tickets.get(1)?.open).toBe(false)
      expect(board.tickets.get(31)?.open).toBe(true)
      expect(board.tickets.get(32)?.open).toBe(true)
      // the failed close of the first run, and the one that worked: both on its own ticket, none on another
      expect(board.calls.filter((call) => call.startsWith('close'))).toEqual(['close 1 of 30', 'close 1 of 30'])
    })

    it('closes nothing when it cannot tell which account it runs as', async () => {
      const { options, board } = left({ viewerUnknown: true })
      await run(board)
      options.fail = {}
      const { result } = await run(board, { pullRequest: 13 })
      expect(result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: null })
      expect(board.tickets.get(1)?.open).toBe(true)
      expect(board.calls.filter((call) => call.startsWith('close'))).toHaveLength(1)
    })
  })
})

describe('M5, M1: a fold that cannot be finished leaves our ticket open, says why, and never closes it on a guess', () => {
  it('keeps our ticket open and says so when the earlier ticket is closed while it is being written to', async () => {
    const board = memoryBoard({
      afterCreate: earlierTicket(),
      afterRead: (number, _reads, memory) => {
        const ticket = memory.tickets.get(30)
        if (number === 30 && ticket !== undefined) ticket.open = false
      }
    })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 1, duplicate: null, others: [30] })
    expect(text(result.warnings)).toContain('#30 was closed while this run was using it: #1 was kept open')
    expect(board.calls.some((call) => call.startsWith('close'))).toBe(false)
  })

  it('keeps our ticket open and says so when the earlier ticket holds two generated blocks', async () => {
    const twoBlocks = `${bodyOf([ID], [3])}\nbetween\n${bodyOf(['GHSA-2'], [99])}`
    const board = memoryBoard({
      afterCreate: (ticket, memory) => void memory.seed({ number: 30, body: twoBlocks, createdAt: ticket.createdAt - 1000 })
    })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 1, others: [30] })
    expect(text(result.warnings)).toContain('#30 holds more than one generated block')
    expect(board.tickets.get(30)?.body).toBe(twoBlocks)
    expect(board.tickets.get(1)?.open).toBe(true)
  })

  it('keeps our ticket open when it changes on every pass, and says what the earlier ticket holds', async () => {
    const board = memoryBoard({
      afterCreate: earlierTicket(),
      afterRead: (number, reads, memory) => {
        const ticket = memory.tickets.get(1)
        if (number === 1 && ticket !== undefined) ticket.body += `\nnote ${reads}`
      }
    })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 1 })
    expect(text(result.warnings)).toContain('#1 kept changing')
    expect(board.tickets.get(1)?.open).toBe(true)
    expect(board.calls.some((call) => call.startsWith('close'))).toBe(false)
  })

  it('does not close our ticket when someone closed it first, and says so', async () => {
    const board = memoryBoard({
      afterCreate: earlierTicket(),
      afterRead: (number, _reads, memory) => {
        const ticket = memory.tickets.get(1)
        if (number === 1 && ticket !== undefined) ticket.open = false
      }
    })
    const { result } = await run(board)
    expect(result.outcome).toBe('created')
    expect(text(result.warnings)).toContain('#1 was closed while this run was using it')
    expect(board.calls.some((call) => call.startsWith('close'))).toBe(false)
  })

  it('says nothing was created or changed when it refuses, and what was done when it stops after a write', async () => {
    const refused = memoryBoard({ incomplete: true })
    expect((await run(refused)).result.message).toContain('Nothing was created or changed')
    const failed = memoryBoard({ fail: { edit: true } })
    failed.seed({ number: 7, body: bodyOf([ID]) })
    const { result } = await run(failed)
    expect(result).toMatchObject({ outcome: 'failed', reason: 'write-failed', ticket: 7 })
  })

  it('refuses a dry run on a ticket with two generated blocks, as the write would', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: `${bodyOf([ID])}\nbetween\n${bodyOf(['GHSA-2'], [99])}` })
    const { result } = await run(board, { dryRun: true })
    expect(result).toMatchObject({ outcome: 'refused', reason: 'ambiguous-block', ticket: 7, dryRun: true })
  })
})

describe('M2: an account the repository does not believe makes one ticket per pull request', () => {
  it('says, when it creates a ticket its own account is not believed for, that the next run will not find it', async () => {
    const board = memoryBoard({ creator: 'NONE' })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 1 })
    expect(text(result.warnings)).toMatch(/will not find it/)
  })

  it('refuses before it creates another when a ticket of its own account for the advisory is not believed', async () => {
    const board = memoryBoard({ creator: 'NONE' })
    await run(board)
    for (const pullRequest of [13, 14]) {
      const { result } = await run(board, { pullRequest })
      expect(result).toMatchObject({ outcome: 'refused', reason: 'untrusted-account', ticket: 1 })
      expect(result.ignored).toEqual([{ ticket: 1, reason: 'author-not-maintainer' }])
    }
    expect(board.creations).toHaveLength(1)
  })

  it('does not believe a stranger even when the adapter did not drop its ticket: the command checks too', async () => {
    const board = memoryBoard({ keepStrangers: true })
    board.seed({ number: 5, author: 'stranger', association: 'NONE', body: bodyOf([ID]) })
    board.seed({ number: 6, open: false, author: 'stranger', association: 'FIRST_TIME_CONTRIBUTOR', body: bodyOf([ID]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 7, linked: [], others: [] })
    expect(result.ignored.map((entry) => entry.ticket)).toEqual([5, 6])
    expect(board.calls).not.toContain('edit 5')
  })

  it('is not stopped by a ticket a stranger wrote: only its own account counts', async () => {
    const board = memoryBoard()
    board.seed({ number: 5, author: 'stranger', association: 'NONE', body: bodyOf([ID]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 6, ignored: [{ ticket: 5, reason: 'author-not-maintainer' }] })
  })

  it('warns after a creation it cannot attribute to a believed account when it does not know which account it is', async () => {
    const board = memoryBoard({ creator: 'NONE', viewerUnknown: true })
    const { result } = await run(board)
    expect(result.outcome).toBe('created')
    expect(text(result.warnings)).toMatch(/will not find it/)
  })
})

describe('M3: an answer never says that nothing was created when a ticket exists, or may', () => {
  it('names the ticket it created when it cannot read a ticket afterwards', async () => {
    const board = memoryBoard({ fail: { read: true }, afterCreate: earlierTicket() })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'failed', reason: 'search-failed', ticket: 1 })
    expect(result.message).toContain('#1 was created')
    expect(result.message).not.toContain('Nothing was created')
  })

  it('finds the ticket whose creation was cut by its time limit, and goes on with it instead of creating another', async () => {
    const board = memoryBoard({ createCut: true })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 1 })
    expect(board.creations).toHaveLength(1)
    expect(text(result.warnings)).toContain('did not answer')
  })

  it('says the ticket may exist when its creation was cut and the search does not return it', async () => {
    const board = memoryBoard({ createCut: true, hideCreatedFor: Infinity })
    const { result, deps } = await run(board)
    expect(result).toMatchObject({ outcome: 'failed', reason: 'create-failed' })
    expect(result.message).toContain('may exist')
    expect(result.message).not.toContain('Nothing was created')
    expect(deps.slept()).toBeGreaterThan(0)
  })

  it('names the gate when the creation rules refuse the bug, and does not say to run it again', async () => {
    const board = memoryBoard({ createRefused: true })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'refused', reason: 'ticket-gate', ticket: null })
    expect(result.message).toContain('sf srs ticket-gate status')
    expect(result.message).not.toMatch(/again/i)
  })
})

describe('M4: the closed tickets are read only when a ticket is going to be created', () => {
  it('stops at the open tickets when one lists the advisory', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: bodyOf([ID]) })
    board.seed({ number: 3, open: false, body: bodyOf([ID]) })
    await run(board)
    expect(board.calls).toContain('find open')
    expect(board.calls).not.toContain('find closed')
  })

  it('reads the closed tickets after the open ones and before the creation, to link them', async () => {
    const board = memoryBoard()
    board.seed({ number: 3, open: false, body: bodyOf([ID]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', linked: [3] })
    const calls = board.calls
    expect(calls.indexOf('find open')).toBeLessThan(calls.indexOf('find closed'))
    expect(calls.indexOf('find closed')).toBeLessThan(calls.indexOf('create'))
  })

  it.each([
    ['fails', { fail: { findClosed: true as const } }],
    ['does not reach the end', { incompleteClosed: true }]
  ] as const)('creates the ticket without its links, and says so, when the search of the closed tickets %s', async (_what, options) => {
    const board = memoryBoard(options)
    board.seed({ number: 3, open: false, body: bodyOf([ID]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', linked: [] })
    expect(text(result.warnings)).toContain('earlier tickets')
    expect(parseBody(board.creations[0].body).earlier).toEqual([])
  })

  it('still creates nothing when the search of the open tickets does not reach the end, and never reads the closed ones', async () => {
    const board = memoryBoard({ incomplete: true })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'refused', reason: 'search-incomplete' })
    expect(board.calls).not.toContain('find closed')
    expect(board.creations).toEqual([])
  })
})

describe('M5: a duplicate is closed after what it holds is in the earlier ticket', () => {
  it('reads its own ticket again before it closes it, and folds into the earlier one what others added to it meanwhile', async () => {
    const board = memoryBoard({
      afterCreate: (ticket, memory) => {
        earlierTicket()(ticket, memory)
        // another run, for another advisory, reuses ours (it is the only one it saw) before we close it
        const merged = mergeBody(ticket.body, { advisories: [advisory('GHSA-two'), advisory('GHSA-three')], pullRequests: [77], earlier: [] })
        if (merged.ok) ticket.body = merged.body
      }
    })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: { closed: 1, of: 30 } })
    const earlier = parseBody(board.tickets.get(30)?.body ?? '')
    expect(earlier.advisories).toEqual([ID, 'GHSA-two', 'GHSA-three'])
    expect(earlier.pullRequests).toEqual([3, 12, 77])
    expect(board.calls.lastIndexOf('read 1')).toBeLessThan(board.calls.indexOf('close 1 of 30'))
    expect(board.calls.indexOf('edit 30')).toBeLessThan(board.calls.indexOf('close 1 of 30'))
  })

  it('waits for the search and one more reading of what it wrote, as before', async () => {
    const board = memoryBoard({ hideCreatedFor: 3, afterCreate: earlierTicket() })
    const { result, deps } = await run(board)
    expect(result).toMatchObject({ outcome: 'reused', ticket: 30 })
    expect(deps.slept()).toBe(3 * SEEN_POLL_MS + SETTLE_MS)
  })
})

describe('L2: a milestone that could not be read is not a project with none', () => {
  it('refuses to create, and says so', async () => {
    const board = memoryBoard()
    const { result } = await run(board, {
      milestone: async () => {
        throw new Error('the forge did not answer')
      }
    })
    expect(result).toMatchObject({ outcome: 'refused', reason: 'milestone-unreadable' })
    expect(result.message).toContain('milestone')
    expect(board.creations).toEqual([])
  })

  it('refuses in a dry run too: it would not create either', async () => {
    const board = memoryBoard()
    const { result } = await run(board, {
      dryRun: true,
      milestone: async () => {
        throw new Error('the forge did not answer')
      }
    })
    expect(result).toMatchObject({ outcome: 'refused', reason: 'milestone-unreadable' })
  })

  it('does not read the milestone when it reuses a ticket: it needs none', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: bodyOf([ID], [12]) })
    const { result } = await run(board, {
      milestone: async () => {
        throw new Error('not asked')
      }
    })
    expect(result.outcome).toBe('reused')
  })
})

describe('L3: an association is no proof of write access: the permission of the author is, when the tool read it', () => {
  it.each(['read', 'triage', 'none'])('does not believe a collaborator whose permission is %s', async (permission) => {
    const board = memoryBoard()
    board.seed({ number: 7, association: 'COLLABORATOR', permission, body: bodyOf([ID]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ignored: [{ ticket: 7, reason: 'author-not-maintainer' }] })
    expect(board.calls).not.toContain('edit 7')
  })

  it.each(['write', 'maintain', 'admin'])('believes a member whose permission is %s', async (permission) => {
    const board = memoryBoard()
    board.seed({ number: 7, association: 'MEMBER', permission, body: bodyOf([ID]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'reused', ticket: 7, ignored: [] })
  })

  it('goes by the association when the tool could not read the permission', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, association: 'COLLABORATOR', permission: null, body: bodyOf([ID]) })
    expect((await run(board)).result).toMatchObject({ outcome: 'reused', ticket: 7 })
  })

  it('never believes more than the association: a permission cannot make a stranger a maintainer', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, association: 'NONE', permission: 'admin', body: bodyOf([ID]) })
    expect((await run(board)).result.outcome).toBe('created')
  })
})

describe('the ids of the advisories are read from the blocks only', () => {
  it('lists what the block of the created ticket holds', async () => {
    const board = memoryBoard()
    await run(board, { ids: ['GHSA-1', 'GHSA-2'] })
    expect(advisoriesOf(board.creations[0].body)).toEqual(['GHSA-1', 'GHSA-2'])
  })
})
