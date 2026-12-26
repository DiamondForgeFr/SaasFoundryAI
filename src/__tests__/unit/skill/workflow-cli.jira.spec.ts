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
  type SiteEvent,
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
const UNMAPPED = '10099'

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
  site.statuses.push({ ...site.statuses[0], id: UNMAPPED })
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
/** What happens to the calls `what` names. */
const event =
  (what: RegExp, gives: SiteEvent['gives'], applied = false): Site['before'] =>
  (_call, _site, request) =>
    what.test(request as string) ? { applied, gives } : undefined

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

describe('a ticket moved outside the workflow', () => {
  it('a drag is told with both statuses and the date, and kept by a move by hand', async () => {
    const site = siteAt('Backlog', 'In Progress')
    const told = await cli(site, 'status', '42')
    expect(told.code).toBe(0)
    expect(told.text).toContain(`Jira holds 'Backlog', the last guarded move was to 'In Progress' (${AT})`)

    const kept = await cli(site, 'update-status', '42', 'Backlog')
    expect([kept.code, kept.writes.length, now(site)]).toEqual([0, 1, [STATUS_IDS.Backlog, 'Backlog']])
    expect((await cli(site, 'status', '42')).text).not.toContain('moved outside')
  })

  it('no record, and a status that is not mapped, are told too', async () => {
    expect(await cli(siteAt('In Progress'), 'status', '42')).toMatchObject({ code: 0, text: expect.stringContaining('has no guarded move on record') })
    for (const last of ['In Progress', undefined]) {
      expect(await cli(siteAt(UNMAPPED, last), 'status', '42')).toMatchObject({ code: 0, text: expect.stringContaining(`holds a status the workflow does not map (${UNMAPPED})`) })
    }
  })

  it.each([
    ['refused', 403],
    ['lost', 'lost']
  ] as const)('a move whose record was %s exits 1, reads as a drift, and the same command writes the record alone', async (_name, gives) => {
    const site = siteAt('Backlog', 'Backlog')
    site.before = event(/properties\/sf\.workflow$/, gives)
    const cut = await cli(site, 'update-status', '42', 'In progress')
    expect([cut.code, now(site)]).toEqual([1, [STATUS_IDS['In Progress'], 'Backlog']])
    expect(cut.text).toContain('did not confirm its record')

    site.before = undefined
    expect((await cli(site, 'status', '42')).text).toContain('was moved outside the workflow')
    const again = await cli(site, 'update-status', '42', 'In progress')
    expect([again.code, again.writes.length, now(site)]).toEqual([0, 1, [STATUS_IDS['In Progress'], 'In Progress']])
  })

  it('a move Jira refuses changes and records nothing', async () => {
    const site = siteAt('Backlog', 'Backlog')
    site.before = event(/\/transitions$/, 403)
    const cut = await cli(site, 'update-status', '42', 'In progress')
    expect([cut.code, now(site)]).toEqual([1, [STATUS_IDS.Backlog, 'Backlog']])
  })

  it('a status that cannot be read is exit 1, and a mapping that is missing exit 2 with no request', async () => {
    const site = siteAt('Backlog', 'Backlog')
    site.before = event(/fields=summary/, 403)
    expect(await cli(site, 'status', '42')).toMatchObject({ code: 1, text: expect.stringContaining('could not be read from Jira') })

    const none = await run(siteAt('Backlog', 'Backlog'), { argv: ['status', '42'] }, { jira: undefined })
    expect(none).toMatchObject({ code: 2, requests: [], text: expect.stringContaining('The adapter refuses to answer until that is fixed') })
  })
})
