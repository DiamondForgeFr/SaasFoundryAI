import { readdirSync, rmSync } from 'fs'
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

/** The site changes at the first request that starts so, just before it is answered. */
const at = (site: Site, start: string, change: (site: Site) => void): Site => {
  let done = false
  site.before = (_call, current, request) => {
    if (done || !request.startsWith(start)) return
    done = true
    change(current)
  }
  return site
}
/** Every write moves the date of the ticket but the one of a property, as on Jira. */
const dated = (site: Site): Site => {
  let ticks = 0
  for (const write of [COMMENT, MOVE]) {
    const sent = site.writes[write]
    site.writes[write] = (body, current) => {
      current.issues['PROJ-12'].updated = `2026-12-28T10:00:0${++ticks}.000+0100`
      return sent(body, current)
    }
  }
  return site
}

describe('both tickets are judged again just before the move', () => {
  it.each<[string, (site: Site) => void, RegExp]>([
    ['the ticket was started', (site) => (site.issues['PROJ-12'].status = '10003'), /PROJ-12 is at 'In progress' now: somebody moved it/i],
    ['the other one was closed', (site) => (site.issues['PROJ-7'].status = '10007'), /PROJ-7 is closed, so PROJ-12 is the only open one/]
  ])('nothing is moved when %s while the comment was sent', async (_what, change, why) => {
    const site = at(siteWith(), COMMENT, change)

    const stopped = await run(site)

    expect([stopped.code, writes(stopped), stopped.stderr]).toEqual([1, [COMMENT], expect.stringMatching(why)])
    expect(stopped.stderr).toContain('The comment that names PROJ-7 is on PROJ-12')
    expect(site.issues['PROJ-12'].status).not.toBe('10007')
  })

  it.each<[string, (site: Site) => void, string]>([
    ['the ticket was moved', (site) => (site.issues['PROJ-12'].status = '10004'), 'somebody moved it'],
    ['the other one was closed', (site) => (site.issues['PROJ-7'].status = '10007'), "Move PROJ-12 back to 'Backlog'"]
  ])('nor on the way, when %s after the first of two moves', async (_what, change, why) => {
    const site = at(siteWith({}, {}, 'company-managed'), RECORD, change)

    const stopped = await run(site)

    expect([stopped.code, writes(stopped), stopped.stderr]).toEqual([1, [COMMENT, MOVE, RECORD], expect.stringContaining(why)])
    expect(site.issues['PROJ-12'].status).not.toBe('10007')
  })
})

describe('a closing that was cut is finished by the same command', () => {
  /** The nth request that starts so gets no good answer, and changes nothing. */
  const cut = (site: Site, start: string, nth: number): Site => {
    let seen = 0
    site.before = (_call, _site, request) => (request === start && ++seen === nth ? { gives: 500 } : undefined)
    return site
  }
  const cuts: [string, Kind, string, number, string[]][] = [
    ['the record of the first move', 'company-managed', RECORD, 1, [MOVE, RECORD]],
    ['the second move', 'company-managed', MOVE, 2, [MOVE, RECORD]],
    ['the last record', 'company-managed', RECORD, 2, [RECORD]],
    ['the only record', 'team-managed', RECORD, 1, [RECORD]]
  ]

  it.each(cuts)('after %s failed (%s)', async (_what, kind, start, nth, left) => {
    const site = cut(dated(siteWith({}, {}, kind)), start, nth)
    const stopped = await run(site)
    expect([stopped.code, reasonOf(site), stopped.stderr]).toEqual([1, undefined, expect.stringContaining('run the same command again')])
    site.before = undefined

    const again = await run(site)

    expect([again.code, writes(again)]).toEqual([0, left])
    expect(again.stderr).not.toContain('outside the workflow')
    expect(readdirSync(path.join(s.project, '.git/saasfoundry/jira-closing'))).toEqual([])
    expect([site.issues['PROJ-12'].status, reasonOf(site), comments(site)]).toEqual(['10007', 'duplicate', ['Duplicate of PROJ-7.']])
  })

  it.each<[string, (site: Site) => void]>([
    ['the ticket changed since', (site) => (site.issues['PROJ-12'].updated = '2026-12-28T11:00:00.000+0100')],
    ['a guarded move was recorded since', (site) => (site.issues['PROJ-12'].properties['sf.workflow'] = { status: 'In progress', at: '2026-12-28T11:00:00Z', by: 'workflow-cli' })],
    ['this clone does not know of it', () => rmSync(path.join(s.project, '.git/saasfoundry'), { recursive: true })]
  ])('but not when %s: it may be the work of somebody, and the message says what to do', async (_what, change) => {
    for (const [, kind, start, nth] of cuts) {
      const site = cut(dated(siteWith({}, {}, kind)), start, nth)
      await run(site)
      site.before = undefined
      change(site)

      const again = await run(site)

      expect([again.code, writes(again), again.stderr]).toEqual([2, [], expect.stringContaining("move it back to 'Backlog' in Jira, then run the same command again")])
    }
  })

  it('nor for another ticket than the one it was closed for', async () => {
    const site = cut(dated(siteWith()), RECORD, 1)
    site.issues['PROJ-8'] = issue()
    await run(site)
    site.before = undefined

    expect((await run(site, ['close-duplicate', 'PROJ-12', '--of', 'PROJ-8'])).code).toBe(2)
  })

  it('and says that both are closed when the other one was closed meanwhile', async () => {
    const site = cut(dated(siteWith()), RECORD, 1)
    await run(site)
    site.before = undefined
    site.issues['PROJ-7'].status = '10007'

    const again = await run(site)

    expect([again.code, writes(again), again.stderr]).toEqual([2, [], expect.stringContaining('Reopen one of the two')])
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
