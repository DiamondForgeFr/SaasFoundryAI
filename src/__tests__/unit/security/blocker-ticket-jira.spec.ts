import { rmSync, writeFileSync } from 'fs'
import path from 'path'

import type { ClassifiedAdvisory } from '../../../security/blocker/contract'
import { BoardError, scriptBoard, type TicketBoard } from '../../../security/blocker/ticket/board'
import { advisoriesOf, mergeBody, parseBody } from '../../../security/blocker/ticket/body'
import type { TicketAnswer } from '../../../security/blocker/ticket/contract'
import { fileBlocker } from '../../../security/blocker/ticket/run'
import { sameBody } from '../../../security/blocker/ticket/write'
import { mergeRecord, type UnblockRecord } from '../../../security/blocker/unblock/record'
import type { TicketKeyStyle } from '../../../workflow/ticket-key'
import { execFileSync } from '../../helpers/bounded-child'
import { installCreationScripts } from '../../helpers/creation-scripts'
import {
  allowComments,
  allowCreations,
  allowEdits,
  allowMoves,
  buildSandbox,
  type Kind,
  manifestOf,
  removeSandbox,
  type Sandbox,
  seen,
  serveSite,
  type Site,
  siteOf,
  wordsOf
} from '../../helpers/jira-site-stub'
import { classifiedAdvisory, classifiedAnswer } from '../../helpers/memory-ticket-board'

/**
 * `sf security ticket` on a Jira board (#1579, slice 7): the real run, the real workflow-cli.sh and the real jira-cli.sh, on the stub site. The site keeps a
 * text in its own format, answers an edit with nothing, and its search names a new ticket late. What a mistake costs here is a ticket created twice, one
 * lost, a person's words overwritten, or a pull request read as a ticket.
 */
jest.setTimeout(900_000)

const KEY: TicketKeyStyle = { style: 'key', projectKey: 'PROJ' }
const CREATE = 'POST /rest/api/3/issue'

let s: Sandbox
beforeAll(async () => {
  s = await buildSandbox()
  installCreationScripts(s.project)
  execFileSync('git', ['init', '--quiet', s.project])
  writeFileSync(path.join(s.project, '.saasfoundry.json'), JSON.stringify(manifestOf('solo')))
})
beforeEach(() => rmSync(path.join(s.project, '.git/saasfoundry'), { recursive: true, force: true }))
afterAll(() => removeSandbox(s))

const siteFor = (kind: Kind = 'team-managed', options: Parameters<typeof allowCreations>[1] = {}): Site => {
  const site = allowCreations(siteOf(kind, 'solo'), options)
  site.issues = {}
  for (const key of ['PROJ-1', 'PROJ-2', 'PROJ-3']) allowEdits(allowComments(allowMoves(site, key), key), key)
  return site
}
const boardOn = async (site: Site): Promise<TicketBoard> => scriptBoard({ projectRoot: s.project, tool: 'jira', key: KEY, env: { ...(await serveSite(s, site)) } })
/** The writes the site got since it was last served. */
const writes = (): string[] => seen(s).requests.filter((request) => !request.startsWith('GET ') && !request.endsWith('/search/jql'))

const LODASH = classifiedAdvisory('GHSA-aaaa-bbbb-cccc')
/** Values with everything a Markdown converter may take for its own. */
const ODD = classifiedAdvisory('GO-2026_1234', { package: '@scope/a_b_c*d', version: null, fixedVersion: '<1.2 || ~2', location: 'apps/web (dev) [x]' })
const RUBY = classifiedAdvisory('CVE-2026-1', { package: 'rack', location: 'https://example.com/a_b' })

interface Filed {
  answer: TicketAnswer
  writes: string[]
}
/** One run. Its waits move no clock but its own, and the search of the site names every ticket once `seenAfter` of them have passed. */
async function file(site: Site, shared: ClassifiedAdvisory[] = [LODASH, ODD], { pullRequest = 12, dryRun = false, seenAfter = 1 } = {}): Promise<Filed> {
  const board = await boardOn(site)
  let [clock, waits] = [Date.now(), 0]
  const answer = await fileBlocker(
    { classified: classifiedAnswer(shared, { pullRequest }), dryRun },
    {
      board,
      milestone: async () => null,
      sleep: async (ms) => {
        clock += ms
        if (++waits >= seenAfter) site.indexed = {}
      },
      now: () => clock,
      statuses: ['Backlog', 'In Progress', 'AI Testing', 'In Review', 'Done']
    }
  )
  return { answer, writes: writes() }
}
/** The body of a ticket as the tool gives it back. */
async function bodyOf(site: Site, ticket: string): Promise<string> {
  const read = await (await boardOn(site)).read(ticket)
  return read?.body ?? ''
}
const paragraph = (text: string): unknown => ({ type: 'paragraph', content: [{ type: 'text', text }] })
/** What a person does in the editor of Jira: a paragraph before what is there. */
const typeIn = (site: Site, ticket: string, node: unknown): void => {
  const document = site.issues[ticket].description as { content: unknown[] }
  site.issues[ticket].description = { ...document, content: [node, ...document.content] }
}
const failure = async (call: Promise<unknown>): Promise<unknown> => call.then(() => 'no error').catch((error: unknown) => (error instanceof BoardError ? [error.message, error.detail] : error))

describe('the generated block, in the format Jira keeps', () => {
  it('is given back whole, with every value it was written with', async () => {
    const board = await boardOn(siteFor())
    await board.capabilities()
    const merged = mergeBody(null, { advisories: [LODASH, ODD, RUBY], pullRequests: [12, 7], earlier: ['PROJ-3', 'PROJ-10'] })
    if (!merged.ok) throw new Error('not ok')

    const held = await board.held(merged.body)

    const [sent, kept] = [parseBody(merged.body), parseBody(held ?? '')]
    expect(kept).toMatchObject({ advisories: sent.advisories, rows: sent.rows, pullRequests: [12, 7], earlier: ['PROJ-3', 'PROJ-10'] })
    // and there it stays: the same text read and sent again is the same text
    expect(await board.held(held ?? '')).toBe(held)
  })

  it('keeps the record of sf security unblock as well: the same facts are not written twice', async () => {
    const board = await boardOn(siteFor())
    await board.capabilities()
    const ticket = mergeBody(null, { advisories: [LODASH], pullRequests: [12, 14], earlier: [] })
    if (!ticket.ok) throw new Error('not ok')
    const record: UnblockRecord = {
      fix: 20,
      base: 'develop',
      listed: new Set([LODASH.id]),
      respaced: true,
      rows: [
        { pullRequest: 12, state: 'green', head: '2'.repeat(40), run: 1201, advisories: [] },
        { pullRequest: 14, state: 'needs-new-run', head: null, run: null, advisories: [LODASH.id] }
      ]
    }
    const written = mergeRecord((await board.held(ticket.body)) ?? '', record)
    if (!written.ok) throw new Error('not ok')
    expect(written.changed).toBe(true)

    const held = (await board.held(written.body)) ?? ''

    expect(mergeRecord(held, record)).toMatchObject({ ok: true, changed: false })
    expect(parseBody(held).pullRequests).toEqual([12, 14])
  })

  it('says of a text Jira cannot hold that it cannot', async () => {
    const board = await boardOn(siteFor())
    await board.capabilities()

    expect(await board.held(`${'word '.repeat(12_000)}\n`)).toBeNull()
  })
})

describe('sf security ticket on Jira', () => {
  it.each<Kind>(['team-managed', 'company-managed'])('creates one bug on a %s project, then finds it again and writes nothing', async (kind) => {
    const site = siteFor(kind)

    const first = await file(site)

    expect(first.answer).toMatchObject({ outcome: 'created', ticket: 'PROJ-1', milestone: null, others: [], duplicate: null, securityTicketVersion: 1 })
    expect(first.answer.warnings).toEqual([expect.stringContaining('No milestone')])
    expect(first.writes).toEqual([CREATE])
    expect(site.issues['PROJ-1']).toMatchObject({ type: '10013', labels: ['complexity:bug'], summary: expect.stringContaining('Shared dependency blocker') })

    const second = await file(site)

    expect(second.answer).toMatchObject({ outcome: 'reused', ticket: 'PROJ-1', added: { advisories: [], pullRequest: false }, ticketStatus: 'Backlog', fixUnderWay: false })
    expect(second.writes).toEqual([])
    expect(Object.keys(site.issues)).toEqual(['PROJ-1'])
  })

  it('finds the ticket of the run before even when the search of Jira does not name it yet', async () => {
    const site = siteFor()
    await file(site, [LODASH], { seenAfter: Infinity })
    expect(site.indexed['PROJ-1']).toBeNull()

    expect((await file(site, [LODASH], { seenAfter: Infinity })).answer).toMatchObject({ outcome: 'reused', ticket: 'PROJ-1' })
    expect(Object.keys(site.issues)).toEqual(['PROJ-1'])
  })

  it('does not say that no concurrent run created another one while the search does not name its own', async () => {
    const { answer } = await file(siteFor(), [LODASH], { seenAfter: Infinity })

    expect(answer).toMatchObject({ outcome: 'created', ticket: 'PROJ-1' })
    expect(answer.message).toContain('could not check')
  })

  it('adds what another pull request brings, and keeps what a person typed', async () => {
    const site = siteFor()
    await file(site, [LODASH])
    typeIn(site, 'PROJ-1', paragraph('Ask *before* you touch PROJ-9 or #9.'))

    const { answer, writes: sent } = await file(site, [LODASH, RUBY], { pullRequest: 34 })

    expect(answer).toMatchObject({ outcome: 'reused', ticket: 'PROJ-1', added: { advisories: ['CVE-2026-1'], pullRequest: true }, warnings: [] })
    expect(sent).toEqual(['PUT /rest/api/3/issue/PROJ-1'])
    expect(wordsOf(site.issues['PROJ-1'].description)).toContain('Ask *before* you touch PROJ-9 or #9.')
    const body = await bodyOf(site, 'PROJ-1')
    expect(advisoriesOf(body)).toEqual(['GHSA-aaaa-bbbb-cccc', 'CVE-2026-1'])
    expect(parseBody(body).pullRequests).toEqual([12, 34])
  })

  it('writes nothing over an image, which it could not write again', async () => {
    const site = siteFor()
    await file(site, [LODASH])
    typeIn(site, 'PROJ-1', { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'x', type: 'file', collection: '' } }] })
    const before = JSON.stringify(site.issues['PROJ-1'].description)

    const { answer, writes: sent } = await file(site, [LODASH, RUBY])

    expect(answer).toMatchObject({ outcome: 'refused', reason: 'ticket-locked', ticket: 'PROJ-1' })
    expect(answer.message).toContain('It holds: an image or a file.')
    expect(answer.message).toContain('PROJ-1')
    expect([sent, JSON.stringify(site.issues['PROJ-1'].description)]).toEqual([[], before])
  })

  it('links the closed ticket that listed the advisory, by its key, and opens a new one', async () => {
    const site = siteFor()
    await file(site, [LODASH])
    site.issues['PROJ-1'].status = '10007'

    const { answer } = await file(site, [LODASH])

    expect(answer).toMatchObject({ outcome: 'created', ticket: 'PROJ-2', linked: ['PROJ-1'] })
    expect(parseBody(await bodyOf(site, 'PROJ-2'))).toMatchObject({ earlier: ['PROJ-1'], pullRequests: [12] })
    expect(site.issues['PROJ-1'].status).toBe('10007')
  })

  it('closes its own ticket as the duplicate of an earlier one a concurrent run created', async () => {
    const site = siteFor()
    await file(site, [LODASH])
    const earlier = site.issues['PROJ-1']
    delete site.issues['PROJ-1']
    // the ticket of the other run appears between the search of this one and its creation; the key it gives then is the next one
    const create = site.writes[CREATE]
    site.writes[CREATE] = (body, current) => {
      current.issues['PROJ-1'] = { ...earlier, created: new Date(Date.now() - 20_000).toISOString().replace('Z', '+0000') }
      return create(body, current)
    }

    const { answer, writes: sent } = await file(site, [LODASH], { pullRequest: 34 })

    expect(answer).toMatchObject({ outcome: 'reused', ticket: 'PROJ-1', duplicate: { closed: 'PROJ-2', of: 'PROJ-1' } })
    expect(answer.warnings).toEqual([expect.stringContaining('No milestone')])
    expect(sent.filter((request) => request === CREATE)).toHaveLength(1)
    expect(site.issues['PROJ-2']).toMatchObject({ status: '10007', properties: { 'sf.workflow': { status: 'Done', reason: 'duplicate' } } })
    expect(wordsOf(site.issues['PROJ-2'].comments?.[0].body)).toContain('Closed as a duplicate of PROJ-1')
    expect(parseBody(await bodyOf(site, 'PROJ-1')).pullRequests).toEqual([12, 34])
  })

  it('a creation Jira did not answer is looked for, and no second one is sent', async () => {
    const site = siteFor()
    site.before = (_call, _site, request) => (request === CREATE ? { applied: true, gives: 'lost' } : undefined)

    const { answer, writes: sent } = await file(site, [LODASH])

    expect(answer).toMatchObject({ outcome: 'created', ticket: 'PROJ-1' })
    expect(sent.filter((request) => request === CREATE)).toHaveLength(1)
  })

  it('a search that failed is never "no ticket": nothing is created', async () => {
    const site = siteFor()
    site.onSearch = () => 500

    const { answer, writes: sent } = await file(site)

    expect([answer.outcome, answer.reason, answer.ticket, sent]).toEqual(['failed', 'search-failed', null, []])
  })

  it('a dry run writes nothing', async () => {
    const { answer, writes: sent } = await file(siteFor(), [LODASH], { dryRun: true })

    expect([answer.outcome, sent]).toEqual(['would-create', []])
  })
})

describe('the board on the scripts of a Jira project', () => {
  /** A site with one ticket, its board, and the body the board reads. */
  const ticketOn = async (): Promise<{ site: Site; board: TicketBoard; body: string }> => {
    const site = siteFor()
    await file(site, [LODASH])
    const board = await boardOn(site)
    await board.capabilities()
    return { site, board, body: (await board.read('PROJ-1'))?.body ?? '' }
  }

  it('rewrites a ticket only while it holds the body that was read', async () => {
    const { site, board, body } = await ticketOn()
    typeIn(site, 'PROJ-1', paragraph('A note.'))
    const before = JSON.stringify(site.issues['PROJ-1'].description)

    expect(await failure(board.edit('PROJ-1', `${body}\nMore.\n`, body))).toEqual([expect.anything(), { changed: true }])
    expect([writes(), JSON.stringify(site.issues['PROJ-1'].description)]).toEqual([[], before])
  })

  it('and refuses when the ticket changed after that check too', async () => {
    const { site, board, body } = await ticketOn()
    let reads = 0
    site.before = (_call, current, request) => {
      if (request.startsWith('GET /rest/api/3/issue/PROJ-1') && ++reads === 2) {
        typeIn(current, 'PROJ-1', paragraph('A note.'))
        current.issues['PROJ-1'].updated = '2030-01-01T00:00:00.000+0000'
      }
    }

    expect(await failure(board.edit('PROJ-1', `${body}\nMore.\n`, body))).toEqual([expect.anything(), { changed: true }])
    expect(writes()).toEqual([])
  })

  it('does not say that nothing was written when the answer to the write was lost', async () => {
    const { site, board, body } = await ticketOn()
    site.before = (_call, _site, request) => (request.startsWith('PUT ') ? { applied: false, gives: 500 } : undefined)

    expect(await failure(board.edit('PROJ-1', `${body}\nMore.\n`, body))).toEqual([expect.anything(), { uncertain: true }])
  })

  it('writes the body it is given', async () => {
    const { site, board, body } = await ticketOn()

    await board.edit('PROJ-1', `${body}\n\nMore.\n`, body)

    expect(sameBody(await bodyOf(site, 'PROJ-1'), (await board.held(`${body}\n\nMore.\n`)) ?? '')).toBe(true)
  })

  it('reads the status of a ticket by its key, and none in a status the workflow does not map', async () => {
    const { site, board } = await ticketOn()
    expect(await board.status('PROJ-1')).toBe('Backlog')

    site.statuses.push({ id: '10099', name: 'Ailleurs', category: 'IN_PROGRESS' })
    site.issues['PROJ-1'].status = '10099'
    expect(await failure(board.status('PROJ-1'))).toEqual([expect.anything(), {}])
  })

  it('creates the ticket in the milestone being prepared, and sends none to an adapter that does not declare them', async () => {
    const site = siteFor()
    site.versions = [{ id: '101', archived: false, name: 'v1.6.0' }]
    const board = await boardOn(site)

    expect(await board.create({ title: 'Before', body: 'Body.\n', milestone: 'v1.6.0' })).toEqual({ ticket: 'PROJ-1', complete: true })
    await board.capabilities()
    expect(await board.create({ title: 'Shared', body: 'Body.\n', milestone: 'v1.6.0' })).toEqual({ ticket: 'PROJ-2', complete: true })

    expect([site.issues['PROJ-1'].fixVersions, site.issues['PROJ-2'].fixVersions]).toEqual([undefined, ['101']])
  })
})
