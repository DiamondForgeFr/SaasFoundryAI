import path from 'path'

import { hermeticPath } from '../../helpers/hermetic-path'
import {
  allowComments,
  allowMoves,
  buildSandbox,
  CLASSIC,
  expectNoPrivate,
  manifestOf,
  removeSandbox,
  type Sandbox,
  seen,
  serveSite,
  type Site,
  type SiteIssue,
  siteOf
} from '../../helpers/jira-site-stub'
import { syncBuilders } from '../../helpers/number-style-scenarios'
import { NumberStyleWorld, type Scenario, SCENARIO_LIMIT_MS } from '../../helpers/number-style-world'
import { KEY_ADAPTER, keyed } from '../../helpers/ticket-styles'

/**
 * The real workflow-cli.sh and the real jira-cli.sh together (#1578, TC-BRD-016): each has its own specs, with a double for the other one. Jira is the
 * stub site, which fails a run that writes anything a test did not allow, and GitHub is the `gh` double of the workflow specs.
 */
jest.setTimeout(SCENARIO_LIMIT_MS)

const TICKET = 'PROJ-42'
const AT = '2026-12-26T10:00:00Z'
const WORKFLOW = manifestOf('solo').workflow
const STATUS_IDS = Object.fromEntries(Object.entries(WORKFLOW.jira?.statuses ?? {}).map(([name, { id }]) => [name, id]))

let s: Sandbox
let adapter: string
const world = new NumberStyleWorld()
const { review, mergeSync } = syncBuilders(world)
beforeAll(async () => {
  s = await buildSandbox()
  const env = { ...CLASSIC, HOME: path.join(s.dir, 'home'), TMPDIR: path.join(s.dir, 'tmp') }
  const given = Object.entries(env).map(([name, value]) => `${name}='${value}'`)
  adapter = `#!/bin/bash\nexec env ${given.join(' ')} PATH='${s.bin}:${hermeticPath('/usr/bin:/bin')}' /bin/bash '${s.cli}' "$@"\n`
})
afterAll(async () => {
  world.cleanup()
  await removeSandbox(s)
})

/** The site with one ticket, at a status, with the last guarded move the property holds. */
function siteAt(held: string, last?: string, issue: Partial<SiteIssue> = {}): Site {
  const record = last === undefined ? {} : { 'sf.workflow': { status: last, at: AT, by: 'workflow-cli' } }
  const site = siteOf('team-managed', 'solo')
  site.issues = { [TICKET]: { summary: 'Sample ticket', status: STATUS_IDS[held] ?? held, type: '10011', labels: ['complexity:low'], properties: record, ...issue } }
  return allowComments(allowMoves(site, TICKET), TICKET)
}
/** What Jira holds: the status, and the one of the record. */
const now = (site: Site): unknown[] => {
  const { status, properties } = site.issues[TICKET]
  return [status, (properties['sf.workflow'] as { status?: string } | undefined)?.status]
}

interface Run {
  code: number
  text: string
  requests: string[]
  writes: string[]
}
/** Runs a scenario written for ticket 42 on ticket PROJ-42 of the site. */
async function run(site: Site, scenario: Partial<Scenario>, workflow: Record<string, unknown> = {}): Promise<Run> {
  await serveSite(s, site)
  const text = await world.run(
    keyed({ name: 'jira', argv: [], ...scenario, workflow: { ...WORKFLOW, projectUrl: undefined, ...scenario.workflow, ...workflow }, files: { [KEY_ADAPTER]: adapter, ...scenario.files } })
  )
  expectNoPrivate(text)
  const { requests } = seen(s)
  return { code: Number(/\nexit (\S+)\n/.exec(text)?.[1]), text, requests, writes: requests.filter((request) => !request.startsWith('GET ') && !request.endsWith('/search/jql')) }
}
const cli = (site: Site, ...argv: string[]): Promise<Run> => run(site, { argv })

describe('what Jira has no command for yet is refused by name, and nothing is sent', () => {
  it.each<[string, string[]]>([
    ['create-ticket', ['create-ticket', 'task', 'Sample']],
    ['create-ticket', ['create-ticket', 'spike', 'Sample']],
    ['create-subtask', ['create-subtask', '42', 'Sample']],
    ['create-epic', ['create-epic', 'Sample']],
    ['edit-ticket', ['edit-ticket', '42', '--title', 'Sample']],
    ['add-to-project', ['add-to-project', '42', '--status', 'Backlog']],
    ['link-subtask', ['link-subtask', '42', '43']],
    ['unlink-subtask', ['unlink-subtask', '42', '43']],
    ['inspect-srs-tickets', ['inspect-srs-tickets', '42']],
    ['milestone', ['milestone', 'list']],
    ['milestone', ['milestone', 'create', 'v1.0.0']],
    ['milestone', ['milestone', 'assign', '42', 'v1.0.0']],
    ['milestone', ['milestone', 'of', '42']],
    ['ensure-label', ['label', 'ensure', 'area:docs']],
    ['set-ui', ['set-ui', '42']],
    ['clear-ui', ['clear-ui', '42']],
    ['record-ui-validation', ['record-ui-validation', '42', 'record.md']],
    ['get-ui-validation', ['get-ui-validation', '42']],
    ['create-ticket', ['spike', 'show', '42']],
    ['create-ticket', ['spike', 'record', '42', '--empty']],
    ['find-tickets', ['spike', 'search', 'offline']],
    ['create-ticket', ['spike', 'revive', '42', '--from', '1']],
    ['list-children', ['spike', 'convert', '42', '--reason', 'Sample']],
    ['create-ticket', ['decide', '42', 'go', '--reason', 'Sample', '--revision', '1']],
    ['create-ticket', ['decide', '42', 'answered', '--reason', 'Sample', '--revision', '1']],
    ['create-ticket', ['decide', '42', 'park', '--reason', 'Sample', '--revision', '1', '--until', 'Sample']],
    ['create-ticket', ['decide', '42', 'drop', '--reason', 'Sample', '--revision', '1']],
    ['milestone', ['ticket-facts', '42']]
  ])('%s: %j', async (missing, argv) => {
    const spikes = { issueTypes: [...WORKFLOW.issueTypes, { name: 'sf-spike' }] }

    const refused = await run(siteAt('In Progress', 'In Progress'), { argv }, spikes)

    expect(refused.text).toMatch(/The 'jira' adapter does not (implement|declare|read) /)
    expect(refused.text).toContain(`'${missing}'`)
    expect([refused.code, refused.requests]).toEqual([2, []])
  })

  // The guard of the review reads the validation of the mockup, which the adapter does not hold (#1580)
  it('a ticket labelled ui, on its way to the review', async () => {
    const site = siteAt('AI Testing', 'AI Testing', { labels: ['complexity:low', 'ui'] })

    const refused = await cli(site, 'update-status', '42', 'In review')

    expect(refused.text).toContain("the 'jira' adapter keeps no mockup validation record yet")
    expect([refused.code, refused.writes]).toEqual([2, []])
  })
})

describe('what Jira has a command for', () => {
  it('reads, labels and comments, by hand', async () => {
    const site = siteAt('Backlog', 'Backlog', { description: { version: 1, type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A small fix.' }] }] } })

    expect(await cli(site, 'status', '42')).toMatchObject({ code: 0, text: expect.stringContaining(`Ticket ${TICKET} is currently in status: Backlog`) })
    expect(await cli(site, 'next', '42')).toMatchObject({ code: 0, text: expect.stringContaining('Next: In Progress') })
    expect(await cli(site, 'get-labels', '42')).toMatchObject({ code: 0, text: expect.stringContaining('complexity: low') })
    expect(await cli(site, 'get-ticket', '42')).toMatchObject({ code: 0, text: expect.stringContaining('A small fix.') })
    expect(await cli(site, 'list')).toMatchObject({ code: 0, text: expect.stringContaining(`${TICKET} [Backlog] Sample ticket`) })
    expect(await cli(site, 'detect-complexity', '42')).toMatchObject({ code: 0, writes: [] })

    expect((await cli(site, 'retag', '42', 'medium')).code).toBe(0)
    expect(site.issues[TICKET].labels).toEqual(['complexity:medium'])

    const said = await run(site, { argv: ['comment', '42', '-'], stdin: '**Tested** on its head.\n' })
    expect(said.code).toBe(0)
    expect(site.issues[TICKET].comments).toHaveLength(1)
  })

  it('goes from Backlog to Done, each guard on its way, and records each move', async () => {
    const site = siteAt('Backlog', undefined, { labels: [] })
    const refused = await cli(site, 'update-status', '42', 'In progress')
    expect([refused.code, refused.writes]).toEqual([2, []])
    expect(refused.text).toContain('complexity')
    site.issues[TICKET].labels = ['complexity:low']

    const moves: [string, string, Partial<Scenario>][] = [
      ['In progress', 'In Progress', {}],
      ['AI testing', 'AI Testing', {}],
      ['In review', 'In Review', { prs: [{ number: 100, headRefName: 'feature/42-work' }] }],
      ['Done', 'Done', { prs: [{ number: 100, headRefName: 'feature/42-work', state: 'MERGED', mergedAt: AT, mergeCommit: { oid: 'c'.repeat(40) } }] }]
    ]
    for (const [target, name, rest] of moves) {
      const moved = await run(site, { argv: ['update-status', '42', target], ...rest })
      expect([moved.code, target, now(site), moved.writes.length]).toEqual([0, target, [STATUS_IDS[name], name], 2])
    }
  })

  it('holds a parent whose child is open, which is asked of Jira', async () => {
    const site = siteAt('In Review', 'In Review')
    site.issues['PROJ-43'] = { summary: 'Sample child', status: STATUS_IDS.Backlog, type: '10014', labels: [], parent: TICKET, properties: {} }

    const held = await cli(site, 'update-status', '42', 'Done')

    expect([held.code, held.writes]).toEqual([2, []])
    expect(held.text).toContain('PROJ-43')
  })

  it('takes the Epic of a ticket along, to In progress and to Done', async () => {
    const site = siteAt('Backlog', 'Backlog', { parent: 'PROJ-7' })
    site.issues['PROJ-7'] = { summary: 'Sample epic', status: STATUS_IDS.Backlog, type: '10010', labels: [], properties: {} }
    allowMoves(site, 'PROJ-7')

    const started = await cli(site, 'update-status', '42', 'In progress')
    expect(started.code).toBe(0)
    expect(site.issues['PROJ-7'].status).toBe(STATUS_IDS['In Progress'])

    site.issues[TICKET].status = STATUS_IDS['In Review']
    site.issues[TICKET].properties = { 'sf.workflow': { status: 'In Review', at: AT, by: 'workflow-cli' } }
    const done = await run(site, {
      argv: ['update-status', '42', 'Done'],
      prs: [{ number: 100, headRefName: 'feature/42-work', state: 'MERGED', mergedAt: AT, mergeCommit: { oid: 'c'.repeat(40) } }]
    })
    expect(done.code).toBe(0)
    expect(site.issues['PROJ-7'].status).toBe(STATUS_IDS.Done)
  })

  it('takes the pull request of a ticket out of draft once the local CI of its head is green, and sends Jira no write', async () => {
    for (const [state, code] of [
      ['pending', 1],
      ['success', 0]
    ] as const) {
      const ready = await run(siteAt('AI Testing', 'AI Testing'), {
        argv: ['ready-pr', '42'],
        prs: [{ number: 100, headRefName: 'feature/42-work', isDraft: true }],
        rules: [{ on: 'commits/[0-9a-f]+/status', out: { statuses: [{ context: 'AI testing / Local CI', state, description: 'npm test' }] } }],
        files: { 'package.json': '{"scripts":{"test":"jest"}}' }
      })
      expect([state, ready.code, ready.writes]).toEqual([state, code, []])
      expect(ready.text.includes('gh pr ready')).toBe(code === 0)
    }
  })

  it('creates the pull request of a ticket from the title Jira gives, and none for an Epic', async () => {
    const created = await cli(siteAt('In Progress', 'In Progress'), 'create-pr', '42', '--draft')
    expect([created.code, created.writes]).toEqual([0, []])
    expect(created.text).toContain('gh pr create')
    expect(created.text).toContain('Sample ticket')

    const epic = await cli(siteAt('In Progress', 'In Progress', { type: '10010' }), 'create-pr', '42', '--draft')
    expect(epic.code).toBe(2)
    expect(epic.text).toContain('owns no branch or pull request')
    expect(epic.text).not.toContain('gh pr create')
  })
})

// The decision of a spike needs a command Jira has not: one made by hand there entered In progress and could never leave it
describe('a spike made by hand in Jira, which has no spike decision yet', () => {
  const SPIKE = { type: '10015', labels: [] }
  const spikes = { issueTypes: [...WORKFLOW.issueTypes, { name: 'sf-spike' }], jira: { ...WORKFLOW.jira, types: { ...WORKFLOW.jira?.types, 'sf-spike': { id: '10015' } } } }
  const spike = (site: Site, ...argv: string[]): Promise<Run> => run(site, { argv }, spikes)

  it('does not enter In progress, and the refusal names the limit and what to do', async () => {
    const refused = await spike(siteAt('Backlog', 'Backlog', SPIKE), 'update-status', '42', 'In progress')

    expect([refused.code, refused.writes]).toEqual([2, []])
    expect(refused.text).toContain("The 'jira' adapter has no spike decision yet (its capabilities do not declare 'create-ticket', 'close-ticket', 'find-tickets')")
    expect(refused.text).toContain('write the decision in a comment and close the ticket there')
    expect(refused.text).not.toContain('workflow-cli.sh decide')
  })

  it.each([
    ['AI testing', 'AI Testing'],
    ['Done', 'In Progress']
  ])('does not enter %s either', async (target, held) => {
    const refused = await spike(siteAt(held, held, SPIKE), 'update-status', '42', target)
    expect([refused.code, refused.writes]).toEqual([2, []])
    expect(refused.text).toContain('no spike decision yet')
  })

  it.each([
    ['Backlog', 'Backlog'],
    ['In Progress', 'In Progress']
  ])('is told so by next, in %s, which names no command Jira has not', async (held, last) => {
    const next = await spike(siteAt(held, last, SPIKE), 'next', '42')
    expect([next.code, next.writes]).toEqual([0, []])
    expect(next.text).toContain('Next: nothing through this workflow for a spike')
    expect(next.text).toContain(`update-status ${TICKET} "Backlog"`)
    expect(next.text).not.toMatch(/workflow-cli\.sh (decide|spike show)/)
  })

  it.each([
    ['taken there before', 'In Progress', 'In Progress'],
    ['dragged there', 'In Progress', 'Backlog'],
    ['dragged there with no record', 'In Progress', undefined],
    ['dragged out of it', 'AI Testing', 'In Progress']
  ])('goes back to Backlog when it was %s: the way out the messages name', async (_name, held, last) => {
    const site = siteAt(held, last, SPIKE)
    // A ticket the board moved is told the same way back by the drift warning
    if (last !== undefined && last !== held) expect((await spike(site, 'status', '42')).text).toContain(`update-status ${TICKET} "Backlog"`)
    const back = await spike(site, 'update-status', '42', 'Backlog')
    expect([back.code, now(site)]).toEqual([0, [STATUS_IDS.Backlog, 'Backlog']])
  })

  it.each([
    ['status', 'Backlog'],
    ['next', 'Backlog'],
    ['status', undefined]
  ])('stays closed once Jira closed it, as the messages say to: %s, last guarded %s, advises no command', async (command, last) => {
    const told = await spike(siteAt('Done', last, SPIKE), command, '42')
    expect([told.code, told.writes]).toEqual([0, []])
    expect(told.text).toContain('It is a spike, closed in Jira itself: it stays there, and nothing is left to do.')
    expect(told.text).not.toMatch(/To keep it|To go back|Otherwise record|If the board offers|update-status/)
  })

  it('follows the ordinary guards once Jira gives it another type: the other way out', async () => {
    const site = siteAt('In Progress', 'In Progress', { ...SPIKE, type: '10011' })
    const unlabelled = await spike(site, 'update-status', '42', 'AI testing')
    expect([unlabelled.code, unlabelled.writes]).toEqual([2, []])
    expect(unlabelled.text).toContain('has no complexity label')
    site.issues[TICKET].labels = ['complexity:low']
    expect((await spike(site, 'update-status', '42', 'AI testing')).code).toBe(0)
  })
})

describe('the syncs of a pull request', () => {
  const ready = (): Scenario => review('ready', { closes: [], body: 'Resolves #42' }, {}, { defaultBranch: 'master' })
  const merged = (): Scenario => mergeSync('merged', { body: 'Resolves #42' })

  it.each([
    ['In review', 'AI Testing', 'In Review', ready],
    ['Done', 'In Review', 'Done', merged]
  ])('take a guarded ticket to %s', async (_target, from, to, scenario) => {
    const site = siteAt(from, from)
    const synced = await run(site, scenario())
    expect([synced.code, now(site)]).toEqual([0, [STATUS_IDS[to], to]])
  })

  it.each([
    ['dragged to where the sync acts', 'AI Testing', 'In Progress', ready, 'was moved outside the workflow'],
    ['dragged to where the sync acts', 'In Review', 'In Progress', merged, 'was moved outside the workflow'],
    ['dragged past its guards', 'Done', 'In Review', merged, 'was moved outside the workflow'],
    ['with no record', 'AI Testing', undefined, ready, 'has no guarded move on record'],
    ['with no record', 'In Review', undefined, merged, 'has no guarded move on record']
  ])('refuse a ticket %s (%s, last guarded %s), and write nothing', async (_name, held, last, scenario, why) => {
    const site = siteAt(held, last)
    const before = now(site)
    const refused = await run(site, scenario())
    expect([refused.code, refused.writes, now(site)]).toEqual([2, [], before])
    expect(refused.text).toContain(why)
  })

  it.each([
    ['ready', 'AI Testing', ready],
    ['merged', 'In Review', merged]
  ])('refuse a ticket that is dragged after the sync (%s) looked at it: the adapter reads it again', async (_event, from, scenario) => {
    const site = siteAt(from, from)
    let reads = 0
    site.before = (_call, { issues }, request) => {
      // The read of the move itself is the one that asks for the transitions
      if (!request.includes('transitions')) return
      reads += 1
      issues[TICKET].status = STATUS_IDS.Backlog
    }
    const refused = await run(site, scenario())
    expect(reads).toBe(1)
    expect([refused.code, refused.writes]).toEqual([2, []])
    expect(refused.text).toContain('No ticket changed.')
  })
})
