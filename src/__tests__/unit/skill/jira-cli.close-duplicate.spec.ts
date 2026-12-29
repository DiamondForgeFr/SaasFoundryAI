import { rmSync } from 'fs'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import {
  allowComments,
  allowMoves,
  buildSandbox,
  type Kind,
  manifestOf,
  removeSandbox,
  type Run,
  runOnSite,
  type Sandbox,
  type Site,
  type SiteIssue,
  siteOf,
  wordsOf
} from '../../helpers/jira-site-stub'

/**
 * `jira-cli.sh close-duplicate` (#1579): what `sf security ticket` does of the ticket it created when another run created one first. No guard of the workflow
 * runs for it, so the command holds its own: of two tickets, one is left open, and a ticket somebody started is never closed.
 */
jest.setTimeout(300_000)

let s: Sandbox
beforeAll(async () => {
  s = await buildSandbox()
  execFileSync('git', ['init', '--quiet', s.project])
})
beforeEach(() => rmSync(path.join(s.project, '.git/saasfoundry'), { recursive: true, force: true }))
afterAll(() => removeSandbox(s))

const issue = (change: Partial<SiteIssue> = {}): SiteIssue => ({ summary: 'Earlier ticket', status: '10001', type: '10013', labels: [], properties: {}, ...change })
const siteWith = (mine: Partial<SiteIssue> = {}, other: Partial<SiteIssue> = {}, kind: Kind = 'team-managed'): Site => {
  const site = siteOf(kind, 'solo')
  site.issues = { 'PROJ-7': issue(other), 'PROJ-12': issue(mine) }
  return allowComments(allowMoves(site))
}
const CLOSE = ['close-duplicate', 'PROJ-12', '--of', 'PROJ-7']
const run = (site: Site, args = CLOSE): Promise<Run> => runOnSite(s, site, manifestOf('solo'), args)
const writes = ({ requests }: Run): string[] => requests.filter((request) => !request.startsWith('GET '))
const comments = (site: Site): string[] => (site.issues['PROJ-12'].comments ?? []).map(({ body }) => wordsOf(body))
const COMMENT = 'POST /rest/api/3/issue/PROJ-12/comment'
const MOVE = 'POST /rest/api/3/issue/PROJ-12/transitions'
const RECORD = 'PUT /rest/api/3/issue/PROJ-12/properties/sf.workflow'
const reasonOf = (site: Site): unknown => (site.issues['PROJ-12'].properties['sf.workflow'] as { reason?: string } | undefined)?.reason

describe('a ticket nobody started is closed as the duplicate of an open one', () => {
  it('comments, moves it to Done and records the reason, and touches nothing of the other ticket', async () => {
    const site = siteWith()
    const before = JSON.stringify(site.issues['PROJ-7'])

    const closed = await run(site, [...CLOSE, '--comment', 'Closed as a duplicate of PROJ-7.'])

    expect(closed).toMatchObject({ code: 0, stdout: expect.stringContaining('PROJ-12 closed as a duplicate of PROJ-7') })
    expect(writes(closed)).toEqual([COMMENT, MOVE, RECORD])
    expect([site.issues['PROJ-12'].status, reasonOf(site), comments(site)]).toEqual(['10007', 'duplicate', ['Closed as a duplicate of PROJ-7.']])
    expect(JSON.stringify(site.issues['PROJ-7'])).toBe(before)
  })

  it('crosses a workflow with no direct transition, status by status', async () => {
    const site = siteWith({}, {}, 'company-managed')

    expect((await run(site)).code).toBe(0)

    expect([site.issues['PROJ-12'].status, reasonOf(site), comments(site)]).toEqual(['10007', 'duplicate', ['Duplicate of PROJ-7.']])
  })

  it('is read as closed for that reason, and a second run writes nothing', async () => {
    const site = siteWith()
    await run(site)

    const again = await run(site)

    expect([again.code, writes(again), again.stdout]).toEqual([0, [], expect.stringContaining('already closed as a duplicate')])
    expect(JSON.parse((await run(site, ['get-ticket', 'PROJ-12', '--json'])).stdout)).toMatchObject({ state: 'CLOSED', stateReason: 'duplicate' })
  })

  it('run again after a stop between the comment and the move, posts no second comment', async () => {
    const site = siteWith()
    site.answers[MOVE] = 500
    const stopped = await run(site)
    expect([stopped.code, stopped.stderr]).toEqual([1, expect.stringContaining('run the same command again: the comment is not posted twice')])
    delete site.answers[MOVE]

    const again = await run(site)

    expect([again.code, writes(again), comments(site)]).toEqual([0, [MOVE, RECORD], ['Duplicate of PROJ-7.']])
  })
})

describe('and otherwise nothing is sent', () => {
  it.each<[string, Site, string[], RegExp]>([
    ['the ticket itself', siteWith(), ['close-duplicate', 'PROJ-12', '--of', 'PROJ-12'], /not the duplicate of itself/],
    ['a ticket somebody started', siteWith({ status: '10003' }), CLOSE, /somebody works on it/],
    ['a ticket closed for another reason', siteWith({ status: '10007' }), CLOSE, /already closed, and not as a duplicate/],
    ['a ticket whose other one is closed', siteWith({}, { status: '10007' }), CLOSE, /stays open/]
  ])('exit 2 for %s', async (_name, site, args, why) => {
    const refused = await run(site, args)

    expect([refused.code, writes(refused), refused.stderr]).toEqual([2, [], expect.stringMatching(why)])
  })

  it.each([
    ['no other ticket', ['close-duplicate', 'PROJ-12']],
    ['a pull request number as the other one', ['close-duplicate', 'PROJ-12', '--of', '7']],
    ['a key of another project', ['close-duplicate', 'PROJ-12', '--of', 'ELSE-7']],
    ['an empty comment', [...CLOSE, '--comment', '']]
  ])('%s is no use of the command', async (_name, args) => {
    const refused = await run(siteWith(), args)

    expect(refused.code).not.toBe(0)
    expect(refused.requests).toEqual([])
  })

  it('the other ticket cannot be read', async () => {
    const site = siteWith()
    delete site.issues['PROJ-7']

    const refused = await run(site)

    expect([refused.code === 0, writes(refused)]).toEqual([false, []])
  })
})

describe('find-tickets says which tickets the search did not name yet', () => {
  it('and says nothing of the ones it did', async () => {
    const site = siteWith({ properties: { sf: { type: 'sf-issue' } } })
    const text = { version: 1, type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a needle here' }] }] }
    for (const key of ['PROJ-7', 'PROJ-12']) site.issues[key].description = text
    const find = async (): Promise<unknown> =>
      (JSON.parse((await run(site, ['find-tickets', '--contains', 'needle'])).stdout) as { tickets: { number: string; indexed?: boolean }[] }).tickets.map(({ number, indexed }) => [number, indexed])
    expect(await find()).toEqual([
      ['PROJ-12', undefined],
      ['PROJ-7', undefined]
    ])
  })
})
