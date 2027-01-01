import { advisoriesOf, markerLine, MAX_ADVISORIES, mergeBody, parseBody } from '../../../security/blocker/ticket/body'
import type { TicketAdvisory } from '../../../security/blocker/ticket/contract'
import { fileBlocker, SEEN_POLL_MS, SEEN_TIMEOUT_MS, SETTLE_MS } from '../../../security/blocker/ticket/run'
import { classifiedAdvisory, classifiedAnswer, memoryBoard, runDeps, type MemoryBoard } from '../../helpers/memory-ticket-board'

// #1523 — one ticket per shared blocker, found or created through the ticket tool: the decisions of `sf security ticket`, against a ticket tool in memory.
// No real ticket is read, created, edited or closed here.

const advisoryOf = (id: string, extra: Partial<TicketAdvisory> = {}): TicketAdvisory => ({
  id,
  package: 'lodash',
  version: '4.17.20',
  fixedVersion: '4.17.21',
  surface: 'shipped-runtime',
  location: 'web',
  ...extra
})

/** The body of a ticket that lists the advisories and the pull requests, as `sf security ticket` writes it. */
function bodyOf(ids: string[], pullRequests = [3]): string {
  const merged = mergeBody(null, { advisories: ids.map((id) => advisoryOf(id)), pullRequests, earlier: [] })
  if (!merged.ok) throw new Error('not ok')
  return merged.body
}

const SHARED = [classifiedAdvisory('GHSA-aaaa-bbbb-cccc')]
const run = (board: MemoryBoard, shared = SHARED, options: { dryRun?: boolean; milestone?: string | null } = {}, answer = classifiedAnswer(shared)) => {
  const deps = runDeps(board, options.milestone === undefined ? {} : { milestone: async () => options.milestone ?? null })
  return fileBlocker({ classified: answer, dryRun: options.dryRun === true }, deps).then((result) => ({ result, deps }))
}

describe('sf security ticket, the decisions (#1523)', () => {
  describe('with no ticket for the blocker, it creates one bug (AC-3)', () => {
    it('creates one ticket that lists the advisory, the pull request, and the fields of the table, and says so', async () => {
      const board = memoryBoard()
      const { result } = await run(board, [classifiedAdvisory('GHSA-aaaa-bbbb-cccc'), classifiedAdvisory('GO-2026-1234', { package: 'golang.org/x/net', ecosystem: 'go', location: 'api' })])
      expect(result).toMatchObject({
        securityTicketVersion: 1,
        outcome: 'created',
        reason: null,
        ticket: 1,
        milestone: 'v1.6.0',
        added: { advisories: ['GHSA-aaaa-bbbb-cccc', 'GO-2026-1234'], pullRequest: true },
        linked: [],
        duplicate: null,
        dryRun: false,
        pullRequest: 12
      })
      expect(board.creations).toHaveLength(1)
      const [creation] = board.creations
      expect(creation.milestone).toBe('v1.6.0')
      expect(creation.title).toBe('Shared dependency blocker: GHSA-aaaa-bbbb-cccc, GO-2026-1234')
      expect(advisoriesOf(creation.body)).toEqual(['GHSA-aaaa-bbbb-cccc', 'GO-2026-1234'])
      expect(parseBody(creation.body).pullRequests).toEqual([12])
      expect(creation.body).toContain('| `GO-2026-1234` | `golang.org/x/net` |')
    })

    it('puts only advisory ids in the title, and shortens a long list', async () => {
      const board = memoryBoard()
      const shared = ['GHSA-1', 'GHSA-2', 'GHSA-3', 'GHSA-4', 'GHSA-5'].map((id) => classifiedAdvisory(id))
      await run(board, shared)
      expect(board.creations[0].title).toBe('Shared dependency blocker: GHSA-1, GHSA-2, GHSA-3 and 2 more')
    })

    it('creates it in the milestone being prepared, and says when the project has none', async () => {
      const withMilestone = memoryBoard()
      expect((await run(withMilestone)).result.milestone).toBe('v1.6.0')
      expect(withMilestone.creations[0].milestone).toBe('v1.6.0')

      const without = memoryBoard()
      const { result } = await run(without, SHARED, { milestone: null })
      expect(result).toMatchObject({ outcome: 'created', milestone: null })
      expect(without.creations[0].milestone).toBeNull()
      expect(result.warnings.join(' ')).toContain('No milestone is being prepared')
    })

    it('does not create a second one when it is run again: the ticket it created is the open ticket that lists the advisory', async () => {
      const board = memoryBoard()
      await run(board)
      const again = await run(board)
      expect(again.result).toMatchObject({ outcome: 'reused', ticket: 1, added: { advisories: [], pullRequest: false } })
      expect(board.creations).toHaveLength(1)
      expect(board.calls.filter((call) => call.startsWith('edit'))).toEqual([])
    })

    it('says when a step after the creation failed, and goes on with the ticket that exists', async () => {
      const board = memoryBoard({ incompleteCreation: true })
      const { result } = await run(board)
      expect(result.outcome).toBe('created')
      expect(result.ticket).toBe(1)
      expect(result.warnings.join(' ')).toContain('a step after its creation')
    })
  })

  describe('an open ticket that lists an advisory is reused (AC-2)', () => {
    it('adds the advisory it lacks and the pull request to it, writes once, and creates nothing', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc'], [3]), number: 7 })
      const { result } = await run(board, [classifiedAdvisory('GHSA-aaaa-bbbb-cccc'), classifiedAdvisory('GHSA-dddd-eeee-ffff', { package: 'minimist' })])
      expect(result).toMatchObject({ outcome: 'reused', ticket: 7, added: { advisories: ['GHSA-dddd-eeee-ffff'], pullRequest: true }, duplicate: null })
      expect(board.creations).toEqual([])
      expect(board.calls.filter((call) => call.startsWith('edit'))).toEqual(['edit 7'])
      const body = board.tickets.get(7)?.body ?? ''
      expect(advisoriesOf(body)).toEqual(['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff'])
      expect(parseBody(body).pullRequests).toEqual([3, 12])
    })

    it('writes nothing when the ticket lists the advisories and the pull request already', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc'], [12]), number: 7 })
      const before = board.tickets.get(7)?.body
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 7, added: { advisories: [], pullRequest: false } })
      expect(board.calls.some((call) => call.startsWith('edit') || call === 'create')).toBe(false)
      expect(board.tickets.get(7)?.body).toBe(before)
    })

    it('reuses a ticket that lists any one of the advisories, not all of them', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-other', 'GHSA-aaaa-bbbb-cccc']), number: 7 })
      const { result } = await run(board)
      expect(result.outcome).toBe('reused')
      expect(result.ticket).toBe(7)
    })

    it('keeps the text a person wrote in the ticket', async () => {
      const board = memoryBoard()
      board.seed({ body: `Owner note: do not close.\n\n${bodyOf(['GHSA-aaaa-bbbb-cccc'])}\nMore notes.\n`, number: 7 })
      await run(board, [classifiedAdvisory('GHSA-aaaa-bbbb-cccc'), classifiedAdvisory('GHSA-zzzz')])
      const body = board.tickets.get(7)?.body ?? ''
      expect(body.startsWith('Owner note: do not close.\n\n')).toBe(true)
      expect(body.endsWith('\nMore notes.\n')).toBe(true)
      expect(advisoriesOf(body)).toEqual(['GHSA-aaaa-bbbb-cccc', 'GHSA-zzzz'])
    })

    it('takes the earliest of several open tickets, and leaves the others alone', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 9, createdAt: 2000 })
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 5, createdAt: 1000 })
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 6, createdAt: 1000 })
      const { result } = await run(board)
      expect(result.ticket).toBe(5)
      expect(result.others).toEqual([6, 9])
      expect(board.calls).not.toContain('edit 6')
      expect(board.calls).not.toContain('edit 9')
    })

    it('reuses an open ticket, not a closed one that lists the advisory too', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 3, open: false, stateReason: 'completed', createdAt: 100 })
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 8, createdAt: 200 })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 8, linked: [] })
    })

    it('reads the ticket back after writing it, and writes again over a concurrent edit that took its place', async () => {
      const board = memoryBoard({
        afterEdit: (ticket, edits) => {
          // the first write of this run is overwritten by another writer's, which added pull request 99 to the body it had read before
          if (edits === 1) ticket.body = bodyOf(['GHSA-aaaa-bbbb-cccc'], [3, 99])
        }
      })
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc'], [3]), number: 7 })
      const { result } = await run(board, [classifiedAdvisory('GHSA-aaaa-bbbb-cccc'), classifiedAdvisory('GHSA-dddd-eeee-ffff')])
      expect(result.outcome).toBe('reused')
      const body = board.tickets.get(7)?.body ?? ''
      expect(advisoriesOf(body)).toEqual(['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff'])
      expect(parseBody(body).pullRequests).toEqual([3, 99, 12])
      expect(board.calls.filter((call) => call === 'edit 7')).toHaveLength(2)
    })

    it('says the write failed when the ticket does not hold what was written, however often it tries', async () => {
      const board = memoryBoard({
        afterEdit: (ticket) => {
          ticket.body = bodyOf(['GHSA-aaaa-bbbb-cccc'], [3])
        }
      })
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc'], [3]), number: 7 })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'failed', reason: 'write-failed', ticket: 7 })
      expect(board.calls.filter((call) => call === 'edit 7')).toHaveLength(3)
    })

    it('says the write failed when the tool refuses it', async () => {
      const board = memoryBoard({ fail: { edit: true } })
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc'], [3]), number: 7 })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'failed', reason: 'write-failed' })
    })
  })

  describe('a closed ticket is linked, never reopened (AC-4)', () => {
    it('creates a new ticket that links the closed one, and does not touch the closed one', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 3, open: false, stateReason: 'completed', createdAt: 100 })
      const closedBefore = { ...board.tickets.get(3) }
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', linked: [3], ticket: 4 })
      expect(parseBody(board.creations[0].body).earlier).toEqual([3])
      expect(board.creations[0].body).toContain('- #3 (closed)')
      expect(board.tickets.get(3)).toEqual(closedBefore)
      expect(board.calls).not.toContain('edit 3')
      expect(board.calls.some((call) => call.includes('close 3'))).toBe(false)
    })

    it('links every closed ticket that lists one of the advisories, newest first', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 3, open: false })
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 6, open: false })
      board.seed({ body: bodyOf(['GHSA-unrelated']), number: 5, open: false })
      const { result } = await run(board)
      expect(result.linked).toEqual([6, 3])
    })
  })

  describe('only the tickets of someone who can write to the repository count', () => {
    it.each(['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'MANNEQUIN', ''])(
      'ignores an open ticket of association %j: it is reported, not reused, and the ticket is created',
      async (association) => {
        const board = memoryBoard()
        board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 5, association, createdAt: 1 })
        const { result } = await run(board)
        expect(result).toMatchObject({ outcome: 'created', ticket: 6, ignored: [{ ticket: 5, reason: 'author-not-maintainer' }], others: [] })
        expect(board.calls).not.toContain('edit 5')
        expect(board.tickets.get(5)?.open).toBe(true)
      }
    )

    it('trusts an open ticket of an owner, whose permission needs no proof', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 5, association: 'OWNER' })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 5, ignored: [] })
    })

    it.each(['MEMBER', 'COLLABORATOR'])('trusts an open ticket of association %j when the permission of its author is one that writes', async (association) => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 5, association, permission: 'write' })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 5, ignored: [] })
    })

    it('does not link a closed ticket of a stranger', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 5, association: 'NONE', open: false })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', linked: [], ignored: [{ ticket: 5, reason: 'author-not-maintainer' }] })
      expect(board.creations[0].body).not.toContain('#5')
    })

    it('never closes its ticket as the duplicate of a stranger, whoever was first', async () => {
      const board = memoryBoard({
        afterCreate: (_ticket, memory) => {
          // an issue of someone with no write access, with the marker, dated before ours: it appears in the search that follows the creation
          memory.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 40, association: 'NONE', createdAt: memory.clock.time - 60_000 })
        }
      })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', duplicate: null })
      expect(board.calls.some((call) => call.startsWith('close'))).toBe(false)
      expect(board.tickets.get(1)?.open).toBe(true)
    })

    it('does not take a marker anyone typed anywhere but on a line of its own, and not as another id', async () => {
      const board = memoryBoard()
      board.seed({ body: 'See <!-- sf-security-advisory: GHSA-aaaa-bbbb-cccc --> and `<!-- sf-security-advisory: GHSA-aaaa-bbbb-cccc -->`.', number: 5 })
      board.seed({ body: markerLine('GHSA-aaaa-bbbb-cccc-extra'), number: 6 })
      const { result } = await run(board)
      expect(result.outcome).toBe('created')
    })

    it('matches an advisory id exactly: a ticket of GHSA-12 is no ticket of GHSA-1', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-12']), number: 5 })
      const { result } = await run(board, [classifiedAdvisory('GHSA-1')])
      expect(result.outcome).toBe('created')
      expect(board.calls).not.toContain('edit 5')
    })
  })

  describe('a concurrent run ends with one open ticket (AC-5)', () => {
    it('two runs that both found nothing create one ticket each, and the later closes its own as a duplicate of the earlier, with a comment', async () => {
      const board = memoryBoard({ holdFirstFinds: 2 })
      const [first, second] = await Promise.all([run(board), run(board)])
      const open = [...board.tickets.values()].filter((ticket) => ticket.open)
      expect(open.map((ticket) => ticket.number)).toEqual([1])
      expect(board.creations).toHaveLength(2)
      const closed = board.tickets.get(2)
      expect(closed).toMatchObject({ open: false, stateReason: 'duplicate', duplicateOf: 1 })
      expect(closed?.comments.join(' ')).toContain('#1')
      const results = [first.result, second.result]
      expect(results.filter((result) => result.outcome === 'created')).toHaveLength(1)
      const reused = results.find((result) => result.outcome === 'reused')
      expect(reused).toMatchObject({ ticket: 1, duplicate: { closed: 2, of: 1 } })
      expect(results.every((result) => result.ticket === 1)).toBe(true)
      expect(advisoriesOf(board.tickets.get(1)?.body ?? '')).toEqual(['GHSA-aaaa-bbbb-cccc'])
    })

    it('merges what the closed ticket held into the earlier one before it closes it', async () => {
      const board = memoryBoard({
        afterCreate: (ticket, memory) => {
          if (ticket.number !== 1) return
          // a concurrent run's ticket, created before ours, for another pull request and another advisory too
          memory.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc', 'GHSA-other'], [3]), number: 30, createdAt: memory.clock.time - 1000 })
        }
      })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: { closed: 1, of: 30 }, added: { advisories: [], pullRequest: true } })
      expect(parseBody(board.tickets.get(30)?.body ?? '').pullRequests).toEqual([3, 12])
      expect(board.tickets.get(1)).toMatchObject({ open: false, duplicateOf: 30 })
      expect(board.calls.indexOf('edit 30')).toBeLessThan(board.calls.indexOf('close 1 of 30'))
    })

    it('keeps its own ticket, and leaves a later one alone: it closes only what it created', async () => {
      const board = memoryBoard({
        afterCreate: (ticket, memory) => {
          memory.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: Number(ticket.number) + 1, createdAt: memory.clock.time + 5000 })
        }
      })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', ticket: 1, duplicate: null, others: [2] })
      expect(board.calls.some((call) => call.startsWith('close'))).toBe(false)
      expect(board.tickets.get(2)?.open).toBe(true)
    })

    it('breaks a tie of the creation time by the number of the ticket', async () => {
      const board = memoryBoard({
        afterCreate: (ticket, memory) => {
          memory.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: Number(ticket.number) + 10, createdAt: ticket.createdAt })
        }
      })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', ticket: 1, others: [11] })
    })

    it('keeps its ticket and says so when the earlier ticket was closed while it used it', async () => {
      const board = memoryBoard({
        afterCreate: (ticket, memory) => {
          memory.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc'], [3]), number: 30, createdAt: ticket.createdAt - 1000 })
        },
        afterEdit: (ticket) => {
          if (ticket.number === 30) ticket.open = false
        }
      })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'created', ticket: 1, duplicate: null })
      expect(result.warnings.join(' ')).toContain('#30 was closed')
      expect(board.calls.some((call) => call.startsWith('close'))).toBe(false)
    })

    it('waits for the search to return the ticket it created, a few seconds at most, and then looks for the earlier one', async () => {
      const board = memoryBoard({
        hideCreatedFor: 3,
        afterCreate: (ticket, memory) => {
          memory.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 30, createdAt: ticket.createdAt - 1000 })
        }
      })
      const { result, deps } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 30, duplicate: { closed: 1, of: 30 } })
      // three polls of two seconds while the search lags, then the second reading of the ticket it wrote into
      expect(deps.slept()).toBe(3 * SEEN_POLL_MS + SETTLE_MS)
    })

    it('says, after 30 seconds, that it could not check, instead of guessing: the ticket stays, nothing is closed', async () => {
      const board = memoryBoard({ hideCreatedFor: Infinity })
      const { result, deps } = await run(board)
      expect(result.outcome).toBe('created')
      expect(result.ticket).toBe(1)
      expect(result.duplicate).toBeNull()
      expect(result.warnings.join(' ')).toContain('was not returned by the search within 30 s')
      expect(deps.slept()).toBeGreaterThanOrEqual(SEEN_TIMEOUT_MS)
      expect(deps.slept()).toBeLessThan(SEEN_TIMEOUT_MS + 2000)
      expect(board.calls.some((call) => call.startsWith('close'))).toBe(false)
    })

    it('answers with the earlier ticket, once the content was merged, and names the one it could not close (M1: it was a failure that sent a person to run it again)', async () => {
      const board = memoryBoard({
        fail: { close: true },
        afterCreate: (ticket, memory) => {
          memory.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc']), number: 30, createdAt: ticket.createdAt - 1000 })
        }
      })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'reused', reason: null, ticket: 30, duplicate: null, others: [1] })
      expect(result.warnings.join(' ')).toContain('#1 could not be closed')
    })
  })

  describe('what is not a shared blocker gets no ticket, and no question to the ticket tool', () => {
    it.each([
      ['own', 'own'],
      ['not-scan', 'check-not-declared'],
      ['not-classified', 'no-report']
    ] as const)('verdict %s', async (verdict, reason) => {
      const board = memoryBoard()
      const answer = classifiedAnswer([], {
        verdict,
        reason: verdict === 'own' ? null : reason,
        classified: verdict === 'own',
        message: 'Treat it as an ordinary red check.',
        own: verdict === 'own' ? SHARED : []
      })
      const { result } = await run(board, [], {}, answer)
      expect(result).toMatchObject({ outcome: 'not-shared', verdict, ticket: null, advisories: [] })
      expect(result.reason).toBe(verdict === 'own' ? 'own' : reason)
      expect(result.message).toBe('Treat it as an ordinary red check.')
      expect(board.calls).toEqual([])
    })

    it('files only the shared advisories of a split verdict', async () => {
      const board = memoryBoard()
      const answer = classifiedAnswer([classifiedAdvisory('GHSA-shared')], { verdict: 'split', own: [classifiedAdvisory('GHSA-own', { reason: 'lockfile-entry-changed' })] })
      const { result } = await run(board, [], {}, answer)
      expect(result.outcome).toBe('created')
      expect(advisoriesOf(board.creations[0].body)).toEqual(['GHSA-shared'])
      expect(board.creations[0].body).not.toContain('GHSA-own')
    })
  })

  describe('a ticket tool that cannot do it creates nothing, lists the advisories, and says what is missing (AC-6)', () => {
    it.each([
      ['no-ticket-tool', ['create-ticket', 'edit-ticket', 'comment', 'find-tickets', 'close-duplicate']],
      ['no-contract', ['create-ticket', 'edit-ticket', 'comment', 'find-tickets', 'close-duplicate']],
      ['missing-capability', ['find-tickets', 'close-duplicate']]
    ] as const)('reason %s', async (reason, missing) => {
      const board = memoryBoard({ capabilities: { ok: false, reason, missing: [...missing] } })
      const { result } = await run(board, [classifiedAdvisory('GHSA-aaaa-bbbb-cccc'), classifiedAdvisory('GO-2026-1234')])
      expect(result).toMatchObject({ outcome: 'unsupported', reason, missing, ticket: null })
      expect(result.advisories.map((advisory) => advisory.id)).toEqual(['GHSA-aaaa-bbbb-cccc', 'GO-2026-1234'])
      expect(result.advisories[0]).toMatchObject({ package: 'lodash', version: '4.17.20', fixedVersion: '4.17.21', location: 'web' })
      expect(board.calls).toEqual(['capabilities'])
      expect(board.creations).toEqual([])
    })
  })

  describe('it refuses, and creates nothing, when it cannot do it safely', () => {
    it('refuses a search that did not reach the end of the list: the ticket looked for could be in the rest', async () => {
      const board = memoryBoard({ incomplete: true })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'refused', reason: 'search-incomplete', ticket: null })
      expect(board.creations).toEqual([])
      expect(board.calls.some((call) => call.startsWith('edit'))).toBe(false)
    })

    it('refuses an advisory whose id is not an advisory id, before it asks the ticket tool anything', async () => {
      const board = memoryBoard()
      const { result } = await run(board, [classifiedAdvisory('GHSA-ok'), classifiedAdvisory('GHSA-1 --> <!-- sf-security-advisory: GHSA-forged')])
      expect(result).toMatchObject({ outcome: 'refused', reason: 'invalid-advisory' })
      expect(board.calls).toEqual([])
      expect(JSON.stringify(result)).not.toContain('<!--')
    })

    it('refuses more advisories than a ticket holds', async () => {
      const board = memoryBoard()
      const shared = Array.from({ length: MAX_ADVISORIES + 1 }, (_, index) => classifiedAdvisory(`GHSA-${index}`))
      const { result } = await run(board, shared)
      expect(result).toMatchObject({ outcome: 'refused', reason: 'too-many-advisories' })
      expect(board.calls).toEqual([])
    })

    it('refuses to add to a ticket that cannot hold more, and changes nothing', async () => {
      const board = memoryBoard()
      const ids = Array.from({ length: MAX_ADVISORIES }, (_, index) => `GHSA-${index}`)
      board.seed({ body: bodyOf(ids), number: 7 })
      const before = board.tickets.get(7)?.body
      const { result } = await run(board, [classifiedAdvisory('GHSA-0'), classifiedAdvisory('GHSA-extra')])
      expect(result).toMatchObject({ outcome: 'refused', reason: 'ticket-full', ticket: 7 })
      expect(board.tickets.get(7)?.body).toBe(before)
    })

    it('says the search failed when the tool does not answer, and creates nothing', async () => {
      const board = memoryBoard({ fail: { find: true } })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'failed', reason: 'search-failed' })
      expect(board.creations).toEqual([])
    })

    it('says the creation failed when the tool refuses it', async () => {
      const board = memoryBoard({ fail: { create: true } })
      const { result } = await run(board)
      expect(result).toMatchObject({ outcome: 'failed', reason: 'create-failed', ticket: null })
    })
  })

  describe('--dry-run writes nothing', () => {
    it('says what it would create', async () => {
      const board = memoryBoard()
      const { result } = await run(board, SHARED, { dryRun: true })
      expect(result).toMatchObject({ outcome: 'would-create', dryRun: true, ticket: null, milestone: 'v1.6.0', added: { advisories: ['GHSA-aaaa-bbbb-cccc'], pullRequest: true } })
      expect(board.creations).toEqual([])
      // it asks, and it does not read a ticket or write one
      expect(board.calls.every((call) => call === 'capabilities' || call.startsWith('find'))).toBe(true)
    })

    it('says what it would add to the ticket it would reuse', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc'], [3]), number: 7 })
      const before = board.tickets.get(7)?.body
      const { result } = await run(board, SHARED, { dryRun: true })
      expect(result).toMatchObject({ outcome: 'would-reuse', ticket: 7, added: { advisories: [], pullRequest: true } })
      expect(board.tickets.get(7)?.body).toBe(before)
      expect(board.calls.some((call) => call.startsWith('edit') || call === 'create')).toBe(false)
    })

    it('says that nothing would be written when the ticket lists everything', async () => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc'], [12]), number: 7 })
      const { result } = await run(board, SHARED, { dryRun: true })
      expect(result).toMatchObject({ outcome: 'would-reuse', ticket: 7, added: { advisories: [], pullRequest: false } })
      expect(result.message).toContain('nothing would be written')
    })
  })

  describe('it says whether a fix is under way, so that a session does not start a second one (#1524, AC-2)', () => {
    const reused = async (column: string, deps: Partial<Parameters<typeof runDeps>[1]> = {}) => {
      const board = memoryBoard()
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc'], [3]), number: 7, column })
      const result = await fileBlocker({ classified: classifiedAnswer(SHARED), dryRun: false }, runDeps(board, deps))
      return { board, result }
    }

    it.each(['In progress', 'AI testing', 'Human testing', 'In review', 'in  PROGRESS'])('a reused ticket in %s has a fix under way', async (column) => {
      const { board, result } = await reused(column)
      expect(result).toMatchObject({ outcome: 'reused', ticket: 7, ticketStatus: column, fixUnderWay: true })
      // the pull request is still added to the ticket: that is the one thing the session does
      expect(parseBody(board.tickets.get(7)?.body ?? '').pullRequests).toEqual([3, 12])
    })

    it.each(['Backlog', 'Ready'])('a reused ticket in %s has none yet', async (column) => {
      expect((await reused(column)).result).toMatchObject({ outcome: 'reused', ticketStatus: column, fixUnderWay: false })
    })

    it('a ticket on no column of the board has none yet', async () => {
      expect((await reused('')).result).toMatchObject({ ticketStatus: null, fixUnderWay: false })
    })

    // an open ticket in the last column while the check is red: nobody is delivering its fix
    it('a ticket still open in the last column has none under way', async () => {
      expect((await reused('Done')).result).toMatchObject({ ticketStatus: 'Done', fixUnderWay: false })
    })

    it('judges "In progress or later" by the columns of the project, in their order, the last one apart', async () => {
      const statuses = ['To do', 'Refine', 'In progress', 'Ship', 'Shipped']
      expect((await reused('Refine', { statuses })).result.fixUnderWay).toBe(false)
      expect((await reused('Ship', { statuses })).result.fixUnderWay).toBe(true)
      expect((await reused('Shipped', { statuses })).result.fixUnderWay).toBe(false)
    })

    it('cannot tell for a column the workflow does not name', async () => {
      expect((await reused('Parked')).result).toMatchObject({ ticketStatus: 'Parked', fixUnderWay: null })
    })

    it('says that it cannot tell, and why, when the board cannot be read, and still answers what it did', async () => {
      const board = memoryBoard({ fail: { status: true } })
      board.seed({ body: bodyOf(['GHSA-aaaa-bbbb-cccc'], [3]), number: 7 })
      const result = await fileBlocker({ classified: classifiedAnswer(SHARED), dryRun: false }, runDeps(board))
      expect(result).toMatchObject({ outcome: 'reused', ticket: 7, ticketStatus: null, fixUnderWay: null })
      expect(result.warnings.join(' ')).toContain('The board status of #7 could not be read')
    })

    it('reads it for the ticket it creates too, and for the ticket a dry run would reuse', async () => {
      const board = memoryBoard()
      expect((await run(board)).result).toMatchObject({ outcome: 'created', ticket: 1, ticketStatus: 'Backlog', fixUnderWay: false })
      expect((await run(board, SHARED, { dryRun: true })).result).toMatchObject({ outcome: 'would-reuse', fixUnderWay: false })
    })

    it('reads nothing when there is no ticket, or the run did not answer one to work on', async () => {
      const dry = memoryBoard()
      expect((await run(dry, SHARED, { dryRun: true })).result).toMatchObject({ outcome: 'would-create', ticketStatus: null, fixUnderWay: null })
      const refused = memoryBoard({ incomplete: true })
      expect((await run(refused)).result).toMatchObject({ outcome: 'refused', ticketStatus: null, fixUnderWay: null })
      expect([...dry.calls, ...refused.calls].filter((call) => call.startsWith('status'))).toEqual([])
    })
  })

  describe('the words it prints come from the report, and are clean', () => {
    it('cleans what a report says of a package, and keeps the id as it is', async () => {
      const board = memoryBoard()
      const { result } = await run(board, [classifiedAdvisory('GHSA-aaaa-bbbb-cccc', { package: 'x\u001b]0;pwn\u0007\u202e', location: 'web\nnext' })])
      expect(result.advisories[0].id).toBe('GHSA-aaaa-bbbb-cccc')
      expect(JSON.stringify(result)).not.toMatch(/\\u001b|\\u0007|\\u202e/)
      expect(result.advisories[0].package).toBe('x?]0;pwn??')
      expect(result.advisories[0].location).toBe('web?next')
    })
  })
})
