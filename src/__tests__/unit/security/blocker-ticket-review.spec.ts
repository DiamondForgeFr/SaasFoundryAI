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
  ])('never rewrites it when the marker is %s, and, as it cannot tell it from a damaged ticket, creates nothing beside it either (P7)', async (_where, body) => {
    const board = memoryBoard()
    board.seed({ number: 7, title: 'Rework the billing page', body })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'refused', reason: 'ambiguous-block', ticket: 7 })
    expect(result.message).toContain('#7')
    expect(board.tickets.get(7)?.body).toBe(body)
    expect(board.calls.some((call) => call.startsWith('edit') || call === 'create')).toBe(false)
  })

  it('does not link a closed ticket that only quotes a marker, and is not stopped by it', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, open: false, body: `Docs example:\n${markerLine(ID)}\n` })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', linked: [] })
  })
})

describe('P7: a believed open ticket that holds the marker of an advisory and no block this command can read stops a creation, and names the ticket', () => {
  const cases: Record<string, string> = {
    'a fence whose closing line is indented too far swallows the block': `1. step:\n\n   \`\`\`sh\n   npm ls\n    \`\`\`\n\nText.\n\n${bodyOf([ID])}`,
    'a fence left open in a list item swallows the block': `- see\n  \`\`\`\n  code\n\nParagraph out of the list.\n\n${bodyOf([ID])}`,
    'an unclosed fence swallows the block': `\`\`\`\nlog\n\n${bodyOf([ID])}`,
    'a person removed the end marker': bodyOf([ID]).replace('<!-- sf-security-blocker:end -->', '')
  }

  it.each(Object.entries(cases))('refuses, writes nothing and creates nothing when %s', async (_what, body) => {
    const board = memoryBoard()
    board.seed({ number: 7, body })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'refused', reason: 'ambiguous-block', ticket: 7 })
    expect(result.message).toContain('Ticket #7 is the one.')
    expect(board.tickets.get(7)?.body).toBe(body)
    expect(board.calls.some((call) => call.startsWith('edit') || call === 'create')).toBe(false)
  })

  it('refuses in a dry run too: it would not create either', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: bodyOf([ID]).replace('<!-- sf-security-blocker:end -->', '') })
    expect((await run(board, { dryRun: true })).result).toMatchObject({ outcome: 'refused', reason: 'ambiguous-block', ticket: 7, dryRun: true })
  })

  it('names the earliest when two tickets are damaged', async () => {
    const board = memoryBoard()
    board.seed({ number: 9, body: `\`\`\`\n${bodyOf([ID])}`, createdAt: 2000 })
    board.seed({ number: 7, body: `\`\`\`\n${bodyOf([ID])}`, createdAt: 1000 })
    expect((await run(board)).result).toMatchObject({ outcome: 'refused', ticket: 7 })
  })

  it('is not triggered by the ticket of a stranger, whatever it holds: only a believed ticket stops a run', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, author: 'stranger', association: 'NONE', body: `\`\`\`\n${bodyOf([ID])}` })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 8, ignored: [{ ticket: 7, reason: 'author-not-maintainer' }] })
  })

  it('is not triggered by a ticket that is closed, nor by a marker of another advisory', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, open: false, body: `\`\`\`\n${bodyOf([ID])}` })
    board.seed({ number: 8, body: `\`\`\`\n${bodyOf(['GHSA-other'])}` })
    expect((await run(board)).result).toMatchObject({ outcome: 'created', ticket: 9 })
  })

  it('does not stop a run that has a ticket to reuse: the ticket that lists the advisory is the one', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: `\`\`\`\n${bodyOf([ID])}` })
    board.seed({ number: 9, body: bodyOf([ID]) })
    expect((await run(board)).result).toMatchObject({ outcome: 'reused', ticket: 9 })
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

  describe('a run closes no ticket but the one it created itself, in the same run (second review, item 1)', () => {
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
    const closes = (board: MemoryBoard): string[] => board.calls.filter((call) => call.startsWith('close'))

    it('leaves open, on the next run, the ticket a close that failed left behind, and names it: a rerun does not finish the job', async () => {
      const { options, board } = left()
      await run(board)
      expect(board.tickets.get(1)?.open).toBe(true)
      options.fail = {}
      const { result } = await run(board, { pullRequest: 13 })
      expect(result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: null, others: [1] })
      expect(board.tickets.get(1)?.open).toBe(true)
      expect(parseBody(board.tickets.get(30)?.body ?? '').pullRequests).toEqual([3, 12, 13])
      expect(text(result.warnings)).toContain('#1')
      expect(text(result.warnings)).toContain('left open')
      // the close of the first run, which failed: the second run made none
      expect(closes(board)).toEqual(['close 1 of 30'])
      expect(board.creations).toHaveLength(1)
    })

    it('closes no other ticket of its own account, whatever it holds, however it came to exist (P1)', async () => {
      const board = memoryBoard()
      board.seed({ number: 10, author: 'dev', body: bodyOf([ID], [3]), createdAt: 1000 })
      // a second ticket of the same account: the very ticket a run folded into the earlier one, with an advisory of its own the earlier lacks
      board.seed({ number: 11, author: 'dev', body: bodyOf([ID, 'GHSA-two'], [4]), createdAt: 2000 })
      board.seed({ number: 32, author: 'dev', body: `a note of the developer\n${markerLine(ID)}\n`, createdAt: 3000 })
      board.seed({ number: 31, author: 'another-maintainer', body: bodyOf([ID], [40]), createdAt: 4000 })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 10, duplicate: null, others: [11, 31] })
      expect(closes(board)).toEqual([])
      for (const number of [11, 31, 32]) expect(board.tickets.get(number)?.open).toBe(true)
      expect(board.tickets.get(11)?.body).toBe(bodyOf([ID, 'GHSA-two'], [4]))
      expect(advisoriesOf(board.tickets.get(10)?.body ?? '')).toEqual([ID])
      expect(text(result.warnings)).toContain('#11')
      expect(text(result.warnings)).toContain('#31')
    })

    it('says the same in a dry run, which writes nothing and closes nothing (P2)', async () => {
      const two = (): MemoryBoard => {
        const board = memoryBoard()
        board.seed({ number: 10, author: 'dev', body: bodyOf([ID], [3]), createdAt: 1000 })
        board.seed({ number: 11, author: 'dev', body: bodyOf([ID], [4]), createdAt: 2000 })
        return board
      }
      const board = two()
      const real = await run(two())
      const dry = await run(board, { dryRun: true })
      expect(dry.result).toMatchObject({ outcome: 'would-reuse', ticket: 10, others: [11] })
      expect(dry.result.others).toEqual(real.result.others)
      expect(dry.result.duplicate).toBeNull()
      expect(board.calls.some((call) => call.startsWith('edit') || call.startsWith('close') || call === 'create')).toBe(false)
    })

    it('does not close a ticket another run closed, nor one it only found: a recovered creation is not known to be its own', async () => {
      // the creation is cut after the ticket exists; a ticket of a concurrent run was created before it
      const board = memoryBoard({ createCut: true, afterCreate: (ticket, memory) => void memory.seed({ body: bodyOf([ID], [3]), number: 30, createdAt: ticket.createdAt - 1000 }) })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', ticket: 1, others: [30], duplicate: null })
      expect(text(result.warnings)).toContain('not known to be this run')
      expect(closes(board)).toEqual([])
      expect(board.tickets.get(1)?.open).toBe(true)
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

  it('keeps our ticket open when it changes while it is added to the earlier one, once checked: it does not read it again and again', async () => {
    const board = memoryBoard({
      afterCreate: earlierTicket(),
      afterRead: (number, reads, memory) => {
        const ticket = memory.tickets.get(1)
        if (number === 1 && ticket !== undefined) ticket.body += `\nnote ${reads}`
      }
    })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 1 })
    expect(text(result.warnings)).toContain('#1 changed while this run added it to #30')
    expect(board.tickets.get(1)?.open).toBe(true)
    expect(board.calls.some((call) => call.startsWith('close'))).toBe(false)
    expect(board.calls.filter((call) => call === 'read 1')).toHaveLength(2)
  })

  it('answers with the earlier ticket, and says so, when another run closed ours as its duplicate while this one was adding it to the earlier (A4)', async () => {
    const board = memoryBoard({
      afterCreate: earlierTicket(),
      afterRead: (number, _reads, memory) => {
        const ticket = memory.tickets.get(1)
        if (number === 1 && ticket !== undefined) ticket.open = false
      }
    })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: null })
    // it says only what it knows: the ticket was closed meanwhile, not by whom or as what
    expect(result.warnings).toEqual(['Ticket #1, which this run created, was closed meanwhile.'])
    expect(parseBody(board.tickets.get(30)?.body ?? '').pullRequests).toEqual([3, 12])
    expect(board.calls.some((call) => call.startsWith('close'))).toBe(false)
  })

  describe('a ticket this run created is closed only when it holds exactly the body this run rendered (second review, items 1 and 5, round 4)', () => {
    it('keeps it open, writes nothing to the earlier ticket and says why, when a person typed a line inside the generated block', async () => {
      const board = memoryBoard({
        afterCreate: (ticket, memory) => {
          earlierTicket()(ticket, memory)
          ticket.body = ticket.body.replace('### Blocked pull requests', 'Zoe: the vendor answers on Friday, do not bump.\n\n### Blocked pull requests')
        }
      })
      const { result } = await run(board)
      expect(board.tickets.get(1)?.body).toContain('the vendor answers on Friday')
      // it is still one block, and nothing is outside it: the rule is the whole body, not what is around the block
      expect(parseBody(board.tickets.get(1)?.body ?? '').blocks).toHaveLength(1)
      expect(result).toMatchObject({ outcome: 'created', ticket: 1, others: [30], duplicate: null })
      expect(text(result.warnings)).toContain('#1 holds more than this run wrote')
      expect(board.tickets.get(1)?.open).toBe(true)
      expect(board.calls.some((call) => call.startsWith('close') || call === 'edit 30')).toBe(false)
    })

    it('keeps it open when a row of the table was edited, and when the line endings differ only: the second is the same text', async () => {
      const edited = memoryBoard({
        afterCreate: (ticket, memory) => {
          earlierTicket()(ticket, memory)
          ticket.body = ticket.body.replace('lodash', 'lodash-es')
        }
      })
      expect((await run(edited)).result).toMatchObject({ outcome: 'created', duplicate: null })
      expect(edited.tickets.get(1)?.open).toBe(true)
      const stored = memoryBoard({
        afterCreate: (ticket, memory) => {
          earlierTicket()(ticket, memory)
          // a forge may store the body with other line endings and no final newline
          ticket.body = ticket.body.replace(/\n/g, '\r\n').trimEnd()
        }
      })
      expect((await run(stored)).result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: { closed: 1, of: 30 } })
    })

    it('keeps it open, writes nothing to the earlier ticket and says why, when a person typed a note in it', async () => {
      const board = memoryBoard({
        afterCreate: (ticket, memory) => {
          earlierTicket()(ticket, memory)
          ticket.body += '\nPERSON NOTE: the rollout plan is in the wiki\n'
        }
      })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', ticket: 1, others: [30], duplicate: null })
      expect(text(result.warnings)).toContain('#1 holds more than this run wrote')
      expect(board.tickets.get(1)?.body).toContain('PERSON NOTE: the rollout plan is in the wiki')
      expect(board.tickets.get(1)?.open).toBe(true)
      expect(board.calls.some((call) => call.startsWith('close') || call === 'edit 30')).toBe(false)
    })

    it('keeps it open when it holds two generated blocks: which one would be folded?', async () => {
      const board = memoryBoard({
        afterCreate: (ticket, memory) => {
          earlierTicket()(ticket, memory)
          ticket.body += `\n${bodyOf(['GHSA-2'], [99])}`
        }
      })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', ticket: 1, others: [30], duplicate: null })
      expect(text(result.warnings)).toContain('#1 holds more than this run wrote')
      expect(board.calls.some((call) => call.startsWith('close') || call === 'edit 30')).toBe(false)
    })

    it('does not close it when the earlier ticket does not hold what was added, once read back: the write fails, and says so', async () => {
      const board = memoryBoard({
        afterCreate: earlierTicket(),
        afterEdit: (ticket) => {
          if (ticket.number === 30) ticket.body = bodyOf([ID], [3])
        }
      })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'failed', reason: 'write-failed' })
      expect(result.message).toContain('#1 was created')
      expect(board.tickets.get(1)?.open).toBe(true)
      expect(board.calls.some((call) => call.startsWith('close'))).toBe(false)
    })

    it('closes it, as the one close of this command, when it holds one block and nothing else and all of it is in the earlier ticket', async () => {
      const board = memoryBoard({ afterCreate: earlierTicket() })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: { closed: 1, of: 30 } })
      expect(board.calls.filter((call) => call.startsWith('close'))).toEqual(['close 1 of 30'])
      expect(board.calls.lastIndexOf('read 30')).toBeGreaterThan(board.calls.indexOf('edit 30'))
    })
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

  describe('P5: an account that cannot be told is not "no account": nothing is created until it can', () => {
    it('refuses to create, and says what to do, when the ticket tool cannot say which account it runs as', async () => {
      const board = memoryBoard({ viewerUnknown: true })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'refused', reason: 'untrusted-account', ticket: null })
      expect(result.message).toContain('could not be told')
      expect(board.creations).toEqual([])
      expect(board.calls).not.toContain('create')
    })

    it('refuses in a dry run too: it would not create either', async () => {
      const board = memoryBoard({ viewerUnknown: true })
      expect((await run(board, { dryRun: true })).result).toMatchObject({ outcome: 'refused', reason: 'untrusted-account', dryRun: true })
    })

    it('still reuses a ticket of someone who is known to write: an unknown account only stops a creation', async () => {
      const board = memoryBoard({ viewerUnknown: true })
      board.seed({ number: 7, body: bodyOf([ID]) })
      expect((await run(board)).result).toMatchObject({ outcome: 'reused', ticket: 7 })
    })

    it('does not take a failed read of the account for the account of a ticket that already exists: the ticket is the one', async () => {
      const board = memoryBoard({ viewerUnknown: true })
      board.seed({ number: 7, body: bodyOf([ID]), createdAt: 1000 })
      board.seed({ number: 8, body: bodyOf([ID]), createdAt: 2000 })
      expect((await run(board)).result).toMatchObject({ outcome: 'reused', ticket: 7, others: [8] })
    })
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

  describe('P6: what the run adds to the ticket a cut creation made is written, or not claimed', () => {
    // the cut creation made a ticket that lists the advisory and another pull request: the one of this run is not in it
    const cutWithoutThePullRequest = (extra: MemoryOptions = {}): MemoryBoard =>
      memoryBoard({
        createCut: true,
        afterCreate: (ticket) => {
          ticket.body = bodyOf([ID], [99])
        },
        ...extra
      })

    it('writes the pull request into the ticket it found, and claims it only then', async () => {
      const board = cutWithoutThePullRequest()
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', ticket: 1, added: { pullRequest: true } })
      expect(parseBody(board.tickets.get(1)?.body ?? '').pullRequests).toEqual([99, 12])
      expect(board.calls).toContain('edit 1')
      expect(board.creations).toHaveLength(1)
    })

    it('claims nothing, and names the ticket, when the write is refused', async () => {
      const board = cutWithoutThePullRequest({ fail: { edit: true } })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'failed', reason: 'write-failed', ticket: 1 })
      expect(result.message).toContain('#1 was created')
      expect(result.added).toEqual({ advisories: [], pullRequest: false })
      expect(parseBody(board.tickets.get(1)?.body ?? '').pullRequests).toEqual([99])
    })

    it('stops with a failed write that names the ticket, and writes nothing, when it was closed after it was found', async () => {
      const board = cutWithoutThePullRequest({
        afterFind: (memory, finds) => {
          // the search of the open tickets, then the walk of every state, then the search that finds the ticket the cut creation made
          const ticket = memory.tickets.get(1)
          if (finds >= 3 && ticket !== undefined) ticket.open = false
        }
      })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'failed', reason: 'write-failed', ticket: 1 })
      expect(board.calls).not.toContain('edit 1')
    })
  })

  describe('P8: a creation that ends without a number never says that nothing was created', () => {
    it.each([
      ['a creation that fails', { fail: { create: true as const } }],
      ['a creation that fails after the issue exists, its number lost, and a search that does not return it', { createLostNumber: true, hideCreatedFor: Infinity }]
    ])('says the ticket may exist after %s', async (_what, options) => {
      const { result } = await run(memoryBoard(options))
      expect(result).toMatchObject({ outcome: 'failed', reason: 'create-failed' })
      expect(result.message).toContain('may exist')
      expect(result.message).not.toContain('Nothing was created')
    })

    it('finds the ticket whose number was lost, goes on with it, and creates no other', async () => {
      const board = memoryBoard({ createLostNumber: true })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', ticket: 1 })
      expect(board.creations).toHaveLength(1)
    })
  })

  it('names the gate when the creation rules refuse the bug, and does not say to run it again', async () => {
    const board = memoryBoard({ createRefused: true })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'refused', reason: 'ticket-gate', ticket: null })
    expect(result.message).toContain('sf srs ticket-gate status')
    expect(result.message).not.toMatch(/again/i)
  })
})

describe('M4, A1, round 4: the absence of an open ticket is read from the open issues by cursor, and the closed tickets are best effort', () => {
  it('stops at the open tickets when one lists the advisory, and reads no closed ticket', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: bodyOf([ID]) })
    board.seed({ number: 3, open: false, body: bodyOf([ID]) })
    await run(board)
    expect(board.calls).toContain('find open')
    expect(board.calls).not.toContain('find closed')
    expect(board.calls).not.toContain('find all')
  })

  it('reads the open tickets once, and no list of every state, before the creation: a repository with thousands of issues and pull requests files its ticket', async () => {
    const board = memoryBoard()
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 1 })
    expect(board.calls.filter((call) => call === 'find open')).toHaveLength(1)
    // the walk of every state is gone: what remains of "all" is the search that waits for the ticket this run created, narrowed to what changed since the run began
    expect(board.calls.filter((call) => call === 'find all')).toEqual([])
    expect(board.calls).toContain('find all since')
    expect(board.calls.indexOf('find open')).toBeLessThan(board.calls.indexOf('create'))
  })

  it('links the closed tickets, read after the open ones and before the creation, never reopened', async () => {
    const board = memoryBoard()
    board.seed({ number: 3, open: false, body: bodyOf([ID]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', linked: [3] })
    const calls = board.calls
    expect(calls.indexOf('find open')).toBeLessThan(calls.indexOf('find closed'))
    expect(calls.indexOf('find closed')).toBeLessThan(calls.indexOf('create'))
    expect(parseBody(board.creations[0].body).earlier).toEqual([3])
    expect(board.tickets.get(3)?.open).toBe(false)
  })

  it.each([
    ['does not reach the end', { incompleteClosed: true }, 'The closed tickets could not be read to the end'],
    ['cannot be read', { fail: { findClosed: true as const } }, 'The closed tickets could not be read, so']
  ] as const)('creates the ticket, with no link and a warning, when the list of the closed tickets %s', async (_what, options, warning) => {
    const board = memoryBoard(options)
    board.seed({ number: 3, open: false, body: bodyOf([ID]) })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 4, linked: [] })
    expect(text(result.warnings)).toContain(warning)
    expect(text(result.warnings)).toContain('not linked in the new ticket')
    expect(parseBody(board.creations[0].body).earlier).toEqual([])
  })

  it('says the same in a dry run: it would create, and the earlier tickets would not be linked', async () => {
    const board = memoryBoard({ incompleteClosed: true })
    board.seed({ number: 3, open: false, body: bodyOf([ID]) })
    const { result } = await run(board, { dryRun: true })
    expect(result).toMatchObject({ outcome: 'would-create', linked: [], dryRun: true })
    expect(text(result.warnings)).toContain('could not be read to the end')
    expect(board.creations).toEqual([])
  })

  it('names the open ticket that holds a damaged listing, and creates nothing, before it reads a closed ticket', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, body: `\`\`\`\n${bodyOf([ID])}` })
    expect((await run(board)).result).toMatchObject({ outcome: 'refused', reason: 'ambiguous-block', ticket: 7 })
    expect(board.creations).toEqual([])
    expect(board.calls).not.toContain('find closed')
  })

  it('creates nothing when the search of the open tickets does not reach the end, and reads nothing else', async () => {
    const board = memoryBoard({ incomplete: true })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'refused', reason: 'search-incomplete' })
    expect(board.calls).not.toContain('find closed')
    expect(board.creations).toEqual([])
  })

  it('says, in a dry run too, that it would not create when the open tickets cannot be read to their end', async () => {
    const board = memoryBoard({ incomplete: true })
    expect((await run(board, { dryRun: true })).result).toMatchObject({ outcome: 'refused', reason: 'search-incomplete', dryRun: true })
  })
})

describe('M5: a duplicate is closed after what it holds is in the earlier ticket', () => {
  it('reads its own ticket again before it closes it', async () => {
    const board = memoryBoard({ afterCreate: earlierTicket() })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: { closed: 1, of: 30 } })
    expect(board.calls.lastIndexOf('read 1')).toBeLessThan(board.calls.indexOf('close 1 of 30'))
    expect(board.calls.indexOf('edit 30')).toBeLessThan(board.calls.indexOf('close 1 of 30'))
  })

  it('keeps it open, and says so, when another run added to it meanwhile: it holds more than this run wrote, so it is not closed on a guess', async () => {
    const board = memoryBoard({
      afterCreate: (ticket, memory) => {
        earlierTicket()(ticket, memory)
        // another run, for another advisory, reuses ours (it is the only one it saw) before we close it
        const merged = mergeBody(ticket.body, { advisories: [advisory('GHSA-two'), advisory('GHSA-three')], pullRequests: [77], earlier: [] })
        if (merged.ok) ticket.body = merged.body
      }
    })
    const { result } = await run(board)
    expect(result).toMatchObject({ outcome: 'created', ticket: 1, duplicate: null, others: [30] })
    expect(text(result.warnings)).toContain('#1 holds more than this run wrote')
    expect(board.tickets.get(1)?.open).toBe(true)
    expect(parseBody(board.tickets.get(1)?.body ?? '').advisories).toEqual([ID, 'GHSA-two', 'GHSA-three'])
    expect(board.calls.some((call) => call.startsWith('close') || call === 'edit 30')).toBe(false)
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

  it('lets an owner stand when the tool could not read the permission: an owner writes whatever else is unknown', async () => {
    const board = memoryBoard()
    board.seed({ number: 7, association: 'OWNER', permission: null, body: bodyOf([ID]) })
    expect((await run(board)).result).toMatchObject({ outcome: 'reused', ticket: 7 })
    expect(parseBody(board.tickets.get(7)?.body ?? '').pullRequests).toEqual([3, 12])
  })

  describe('a member or a collaborator whose permission could not be read: read and linked, never written to or closed', () => {
    it.each(['MEMBER', 'COLLABORATOR'])('stops before any write when the ticket to reuse is the ticket of a %s whose permission is unknown, and says the search failed', async (association) => {
      const board = memoryBoard()
      board.seed({ number: 7, association, permission: null, body: bodyOf([ID]) })
      const before = board.tickets.get(7)?.body
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'failed', reason: 'search-failed', ticket: 7 })
      expect(board.tickets.get(7)?.body).toBe(before)
      expect(board.calls.some((call) => call.startsWith('edit') || call.startsWith('close') || call === 'create')).toBe(false)
    })

    it('still links its closed ticket in the ticket it creates, and does not stop a creation for it', async () => {
      const board = memoryBoard()
      board.seed({ number: 3, open: false, association: 'MEMBER', permission: null, body: bodyOf([ID]) })
      expect((await run(board)).result).toMatchObject({ outcome: 'created', linked: [3] })
    })

    it('says it would reuse the ticket in a dry run, which writes nothing', async () => {
      const board = memoryBoard()
      board.seed({ number: 7, association: 'MEMBER', permission: null, body: bodyOf([ID]) })
      expect((await run(board, { dryRun: true })).result).toMatchObject({ outcome: 'would-reuse', ticket: 7 })
    })

    it('writes to it once the tool read a permission that writes', async () => {
      const board = memoryBoard()
      board.seed({ number: 7, association: 'MEMBER', permission: 'write', body: bodyOf([ID]) })
      expect((await run(board)).result).toMatchObject({ outcome: 'reused', ticket: 7 })
    })
  })

  describe('P3: a text saved between the read and the write is said to be replaced, with the ticket and the time, and where to look', () => {
    /** Someone saves the ticket right after the run read it: the run then writes a body made from the one it read. */
    const savedAfterTheRead = (editor: string | null, extra: MemoryOptions = {}, note = 'PERSON NOTE: the rollout plan'): MemoryBoard =>
      memoryBoard({
        afterRead: (number, reads, memory) => {
          const ticket = memory.tickets.get(7)
          if (number === 7 && reads === 1 && ticket !== undefined) memory.save(7, `${ticket.body}\n${note}\n`, editor)
        },
        ...extra
      })
    const lostWarnings = (warnings: string[]): string[] => warnings.filter((line) => line.includes('edit history'))

    // the history is the one GitHub records, read on real issues: `diff` is the whole body of the save, and the first save of a ticket is recorded twice
    it('says it once, with the ticket and the time of the save, and where to look: the edit history of the ticket', async () => {
      const board = savedAfterTheRead('zoe')
      board.seed({ number: 7, body: bodyOf([ID]) })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 7 })
      // the note is gone from the ticket: the write was made from the body read before it
      expect(board.tickets.get(7)?.body).not.toContain('PERSON NOTE')
      expect(lostWarnings(result.warnings)).toEqual([
        'A text saved in #7 at 2026-12-23T12:00:01.000Z, after this run read the ticket and before it wrote, was replaced by this write: look at the edit history of the ticket to restore it.'
      ])
    })

    it.each([
      ['another account', 'zoe'],
      ['the account this run writes as (a developer and their agent share one login)', 'dev'],
      ['an account that is gone', null]
    ])('says it whoever saved: %s', async (_who, editor) => {
      const board = savedAfterTheRead(editor)
      board.seed({ number: 7, body: bodyOf([ID]) })
      expect(lostWarnings((await run(board)).result.warnings)).toHaveLength(1)
    })

    it('says it when it does not know which account it runs as: the account tells nothing', async () => {
      const board = savedAfterTheRead('zoe', { viewerUnknown: true })
      board.seed({ number: 7, body: bodyOf([ID]) })
      expect(lostWarnings((await run(board)).result.warnings)).toHaveLength(1)
    })

    it('prints no account and no text of the save: what the forge recorded is untrusted, and a person can type anything in it', async () => {
      const hostile = 'mail zoe@example.com @someone ![x](https://evil.invalid/p.png) \u001b[31m'
      const board = memoryBoard({
        afterRead: (number, reads, memory) => {
          const ticket = memory.tickets.get(7)
          // at the top of the body, where a summary of the save would start
          if (number === 7 && reads === 1 && ticket !== undefined) memory.save(7, `${hostile}\n${ticket.body}`, 'zoe')
        }
      })
      board.seed({ number: 7, body: bodyOf([ID]) })
      const { result } = await run(board)
      const said = text(result.warnings)
      expect(lostWarnings(result.warnings)).toHaveLength(1)
      for (const part of ['zoe', 'example.com', '@someone', 'evil.invalid', 'mail', '\u001b']) expect([part, said.includes(part)]).toEqual([part, false])
    })

    it('says it once for several saves, with the time of the first', async () => {
      const board = memoryBoard({
        afterRead: (number, reads, memory) => {
          const ticket = memory.tickets.get(7)
          if (number !== 7 || reads !== 1 || ticket === undefined) return
          memory.save(7, `${ticket.body}\nFIRST NOTE\n`, 'zoe')
          memory.save(7, `${memory.tickets.get(7)?.body}\nSECOND NOTE\n`, 'amir')
        }
      })
      board.seed({ number: 7, body: bodyOf([ID]) })
      const warnings = lostWarnings((await run(board)).result.warnings)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('2026-12-23T12:00:01.000Z')
    })

    it('counts a save made in the same second as the last change it read: the times of the forge are whole seconds', async () => {
      const board = memoryBoard({
        afterRead: (number, reads, memory) => {
          const ticket = memory.tickets.get(7)
          if (number !== 7 || reads !== 1 || ticket === undefined) return
          // saved at the very time of the change the run read, after the run read it: the forge's `updatedAt` does not move
          ticket.body += '\nSAME SECOND NOTE\n'
          ticket.history.unshift({ at: ticket.updatedAt, editor: 'zoe', diff: ticket.body })
        }
      })
      board.seed({ number: 7, body: bodyOf([ID]) })
      expect(lostWarnings((await run(board)).result.warnings)).toHaveLength(1)
    })

    it('says nothing of its own first write on a ticket another maintainer opened: the forge records the body it replaced, with the time the ticket was created', async () => {
      const board = memoryBoard()
      board.seed({ number: 7, author: 'zoe', body: `Notes of zoe.\n\n${bodyOf([ID])}` })
      const { result } = await run(board)
      expect(result.outcome).toBe('reused')
      expect(board.tickets.get(7)?.history).toHaveLength(2)
      expect(result.warnings).toEqual([])
    })

    it('says nothing when the text that was saved is in the ticket after the write: a person typed it again', async () => {
      const board = memoryBoard({
        afterRead: (number, reads, memory) => {
          const ticket = memory.tickets.get(7)
          if (number === 7 && reads === 1 && ticket !== undefined) memory.save(7, `${ticket.body}\nPERSON NOTE: typed twice\n`, 'zoe')
        },
        afterEdit: (ticket, _edits, memory) => memory.save(ticket.number, `${ticket.body}\nPERSON NOTE: typed twice\n`, 'zoe')
      })
      board.seed({ number: 7, body: bodyOf([ID]) })
      const { result } = await run(board)
      expect(board.tickets.get(7)?.body).toContain('PERSON NOTE: typed twice')
      expect(lostWarnings(result.warnings)).toEqual([])
    })

    it('says nothing of a save made before the run read the ticket, nor of its own', async () => {
      const board = memoryBoard()
      board.seed({ number: 7, body: bodyOf([ID]) })
      board.save(7, `${board.tickets.get(7)?.body}\nPERSON NOTE: kept, it was read\n`, 'zoe')
      const { result } = await run(board)
      expect(result.outcome).toBe('reused')
      expect(board.tickets.get(7)?.body).toContain('PERSON NOTE: kept, it was read')
      expect(result.warnings).toEqual([])
    })

    it('says nothing when the forge gives no history, and does not claim a window that is closed', async () => {
      const board = savedAfterTheRead('zoe', { noHistory: true })
      board.seed({ number: 7, body: bodyOf([ID]) })
      expect((await run(board)).result.warnings).toEqual([])
    })

    it('asks for the history of the ticket after the write, and not for the reads that come before it', async () => {
      const board = memoryBoard()
      board.seed({ number: 7, body: bodyOf([ID]) })
      await run(board)
      const calls = board.calls
      expect(calls.filter((call) => call.endsWith('with edits'))).toEqual(['read 7 with edits'])
      expect(calls.indexOf('edit 7')).toBeLessThan(calls.indexOf('read 7 with edits'))
      expect(calls.indexOf('read 7')).toBeLessThan(calls.indexOf('edit 7'))
    })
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
