import path from 'path'

import { hermeticPath } from '../../helpers/hermetic-path'
import {
  allowComments,
  allowCreations,
  allowEdits,
  allowMoves,
  allowReleases,
  allowUi,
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
import { BOARD_RULES, syncBuilders } from '../../helpers/number-style-scenarios'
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

// #1580: what the declaration of `milestone` turns on in the workflow. The one command Jira still lacks, `spike convert`, is in workflow-cli.jira-spike.spec.ts
describe('the releases of the project, through workflow-cli.sh', () => {
  const released = (fixVersions: string[] = [], held = 'In Progress'): Site => {
    const site = siteAt(held, held, { fixVersions })
    site.versions = [
      { id: '101', name: 'v1.6.0', archived: false },
      { id: '102', name: 'v1.7.0', archived: false },
      { id: '104', name: 'v1.4.0', archived: true }
    ]
    return allowReleases(site, [TICKET])
  }

  it('one is created, given a ticket, read, and refused while a ticket is open', async () => {
    const site = released()

    expect(await cli(site, 'milestone', 'create', 'v1.8.0')).toMatchObject({ code: 0, text: expect.stringContaining('✓ Milestone "v1.8.0" created') })
    expect((await cli(site, 'milestone', 'create', 'V1.8.0')).code).toBe(2)
    expect(await cli(site, 'milestone', 'assign', '42', 'v1.8.0')).toMatchObject({ code: 0, text: expect.stringContaining(`✓ ${TICKET} → milestone "v1.8.0"`) })
    expect(site.issues[TICKET].fixVersions).toEqual(['201'])
    expect((await cli(site, 'milestone', 'of', '42')).text).toMatch(/^v1\.8\.0$/m)
    expect((await cli(site, 'milestone', 'open-tickets', 'v1.8.0', '--json')).text).toContain(`"ticket":"${TICKET}"`)
    expect((await cli(site, 'milestone', 'readiness', 'v1.8.0')).code).toBe(2)
    expect((await cli(site, 'milestone', 'readiness', 'v1.8.0', '--acknowledge', 'It can wait')).code).toBe(0)
    expect((await cli(site, 'milestone', 'associate', 'v1.8.0', 'docs/v1.8.0.md')).code).toBe(0)
  })

  // Exit 2 with the words of an adapter that has no milestones is the one answer that lets a gate pass
  it('a list that cannot be read is exit 1, and never the words of a tool with no milestones', async () => {
    for (const argv of [
      ['milestone', 'list', '--state', 'open', '--json'],
      ['milestone', 'open-tickets', 'v1.6.0', '--json']
    ]) {
      const site = released()
      site.before = () => ({ gives: 401 })
      const failed = await cli(site, ...argv)
      expect(failed.code).toBe(1)
      expect(failed.text).not.toContain('does not implement')
    }
  })

  it('ticket-facts gives the milestone of the ticket, and none of an archived one beside it', async () => {
    const facts = await cli(released(['104', '101']), 'ticket-facts', '42')

    expect(facts.code).toBe(0)
    expect(facts.text).toMatch(/"milestone":\s*"v1\.6\.0"/)
  })

  it('a ticket in two releases has no line: ticket-facts and base-branch exit 2, and name them', async () => {
    for (const command of ['ticket-facts', 'base-branch']) {
      const refused = await cli(released(['101', '102']), command, '42')
      expect([command, refused.code]).toEqual([command, 2])
      expect(refused.text).toContain('has several Fix versions: "v1.6.0", "v1.7.0"')
    }
  })

  it('a child takes the milestone of its parent, and one that is archived is said', async () => {
    const child = ['create-subtask', '42', 'Sample', '--type', 'issue']
    const taken = allowComments(allowCreations(released(['101'])), 'PROJ-43')
    expect(await cli(taken, ...child)).toMatchObject({ code: 0, text: expect.stringContaining(`✓ PROJ-43 → milestone "v1.6.0" (inherited from ${TICKET})`) })
    expect(taken.issues['PROJ-43'].fixVersions).toEqual(['101'])

    const none = allowComments(allowCreations(released(['104'])), 'PROJ-43')
    expect(await cli(none, ...child)).toMatchObject({ code: 0, text: expect.stringContaining('the milestone "v1.4.0" is archived') })
    expect(none.issues['PROJ-43'].fixVersions).toBeUndefined()
  })
})

// AC-5 (#1580): the guard of the review itself, on what the adapter reads from the property of the ticket
describe('a ticket that changes the user interface, on its way to the review', () => {
  const HELD = { kind: 'mockup', mockup: 'docs/mockups/login.html', approvedBy: 'Ada Lovelace', date: '2026-12-01' }
  const PROPERTY = 'sf.ui-validation'
  const waiting = (held?: unknown, label = 'ui'): Site => {
    const site = siteAt('AI Testing', 'AI Testing', { labels: ['complexity:low', label] })
    if (held !== undefined) site.issues[TICKET].properties[PROPERTY] = held
    return allowUi(site, TICKET)
  }
  const toReview = (site: Site): Promise<Run> => run(site, { argv: ['update-status', '42', 'In review'], prs: [{ number: 100, headRefName: 'feature/42-work' }] })

  it('is refused with no record, and passes once the validation is recorded through workflow-cli.sh', async () => {
    const site = waiting()

    const refused = await toReview(site)
    expect([refused.code, refused.writes, now(site)[1]]).toEqual([2, [], 'AI Testing'])
    expect(refused.text).toContain('has no mockup validation record')

    const recorded = await cli(site, 'record-ui-validation', '42', '--mockup', HELD.mockup, '--approved-by', HELD.approvedBy, '--date', HELD.date)
    expect([recorded.code, site.issues[TICKET].properties[PROPERTY]]).toEqual([0, HELD])
    expect((await cli(site, 'get-ui-validation', '42')).text).toContain(JSON.stringify(HELD))

    expect((await toReview(site)).code).toBe(0)
    expect(now(site)).toEqual([STATUS_IDS['In Review'], 'In Review'])
  })

  it('passes with what the developer supplied, and reads a label UI as the marker', async () => {
    const supplied = { kind: 'supplied', supplied: 'an exact target screenshot', date: '2026-12-02' }

    expect((await toReview(waiting(supplied, 'UI'))).code).toBe(0)
    expect((await toReview(waiting(undefined, 'UI'))).code).toBe(2)
  })

  it.each<[string, unknown]>([
    ['with no approver', { ...HELD, approvedBy: '' }],
    ['of an unknown kind', { ...HELD, kind: 'verbal' }],
    ['that is a text', 'approved']
  ])('is refused with a record %s', async (_name, held) => {
    const refused = await toReview(waiting(held))

    expect([refused.code, refused.writes]).toEqual([2, []])
    expect(refused.text).toContain('has no mockup validation record')
  })

  it.each([401, 503])('is refused when the record cannot be read (%i), whole as it is', async (status) => {
    const site = waiting(HELD)
    site.before = (_call, _site, request) => (request.includes(`properties=${PROPERTY}`) ? { gives: status } : undefined)

    const refused = await toReview(site)

    expect([refused.code, refused.writes]).toEqual([2, []])
    expect(refused.text).toContain('its mockup validation could not be read')
    expect(refused.text).toContain('Retry once the ticket can be read.')
  })

  const LABELS_READ = '?fields=labels,project&'
  const LABELS_UNREAD = /The labels of ticket PROJ-42 could not be read.*\n.*Retry once the ticket can be read\./

  // #1633: a ticket whose labels were not read may carry the marker
  it.each([401, 503])('is refused when its labels cannot be read (%i), whole as it is', async (status) => {
    const site = waiting(HELD)
    site.before = (_call, _site, request) => (request.includes(LABELS_READ) ? { gives: status } : undefined)

    const refused = await toReview(site)

    expect([refused.code, refused.writes, now(site)[1]]).toEqual([2, [], 'AI Testing'])
    expect(refused.text).toMatch(LABELS_UNREAD)
  })

  // Each guard reads the labels for itself, the mockup guard fourth. A 401, since the adapter sends a call again after a 503
  it.each([1, 2, 3, 4, 5])('with no record, is refused when read %i of its labels fails alone', async (rank) => {
    const site = waiting()
    let read = 0
    site.before = (_call, _site, request) => (request.includes(LABELS_READ) && ++read === rank ? { gives: 401 } : undefined)

    const refused = await toReview(site)

    expect([refused.code, refused.writes, now(site)[1]]).toEqual([2, [], 'AI Testing'])
    expect(refused.text).toMatch(rank === 4 ? LABELS_UNREAD : /has no mockup validation record/)
  })

  it('takes the marker away, and puts it back', async () => {
    const site = waiting(undefined, 'UI')

    expect((await cli(site, 'clear-ui', '42')).code).toBe(0)
    expect(site.issues[TICKET].labels).toEqual(['complexity:low'])
    expect((await cli(site, 'set-ui', '42')).code).toBe(0)
    expect(site.issues[TICKET].labels).toEqual(['complexity:low', 'ui'])
  })

  // `sf workflow line create` reads the word, the exit code and the first line of the error (src/lines/stream-declare.ts)
  it('a label is there already, and one Jira cannot hold is exit 2', async () => {
    const made = await cli(waiting(), 'label', 'ensure', 'stream:sky', '--description', 'Tickets of the sky stream')
    expect([made.code, made.requests]).toEqual([0, []])
    expect(made.text).toMatch(/^already$/m)

    const refused = await cli(waiting(), 'label', 'ensure', 'Sky lode')
    expect([refused.code, refused.requests]).toEqual([2, []])
    expect(refused.text).toContain('Jira takes no label with a space')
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

    allowEdits(site, TICKET)
    const { revision } = JSON.parse(/^\{.*\}$/m.exec((await cli(site, 'get-ticket', '42', '--json')).text)![0]) as { revision: string }
    // The options of the adapter alone go through the CLI too, which the re-sync of a Story needs
    const edited = await run(site, { argv: ['edit-ticket', '42', '--title', 'Another title', '--body-file', '-', '--if-revision', revision], stdin: 'A smaller fix.\n' })
    expect(edited).toMatchObject({ code: 0, text: expect.stringContaining(`title and body of ${TICKET} rewritten`), writes: [`PUT /rest/api/3/issue/${TICKET}`] })
    expect(await run(site, { argv: ['edit-ticket', '42', '--body-file', '-', '--if-revision', revision], stdin: 'Too late.\n' })).toMatchObject({ code: 2, writes: [] })
    expect(site.issues[TICKET].summary).toBe('Another title')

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

  // The guard reads the list with its stderr closed: a notice there would be seen by nobody (#1579)
  describe('an Epic whose open child only this clone knows of', () => {
    const LIST = '.git/saasfoundry/jira-created'
    const seconds = Math.floor(Date.now() / 1000)
    /** PROJ-42 is the Epic, and the index does not know PROJ-43, its child in Backlog. */
    const close = async (list?: string): Promise<[Run, Site]> => {
      const site = siteAt('In Review', 'In Review', { type: '10010' })
      site.issues['PROJ-43'] = { summary: 'Sample child', status: STATUS_IDS.Backlog, type: '10011', labels: [], properties: {}, parent: TICKET }
      site.indexed['PROJ-43'] = null
      return [await run(site, { argv: ['update-status', '42', 'Done'], files: list === undefined ? {} : { [LIST]: list } }), site]
    }

    it.each<[string, string, string]>([
      ['its line is right', `20043 PROJ-43 ${seconds}\n`, 'PROJ-43'],
      ['its line is of tomorrow', `20043 PROJ-43 ${seconds + 86_400}\n`, 'PROJ-43'],
      ['its line is damaged', `20043 PROJ-43 17000\n`, 'unable to verify child issue statuses'],
      ['a right line comes with a damaged one', `20099 PROJ-99 ${seconds}\n20043 PROJ-\n`, 'unable to verify child issue statuses']
    ])('does not go to Done: %s', async (_name, list, said) => {
      const [held, site] = await close(list)

      expect([held.code, held.writes, site.issues[TICKET].status]).toEqual([2, [], STATUS_IDS['In Review']])
      expect(held.text).toContain(said)
    })

    it('goes to Done with no list: the tests above hold by the list alone', async () => {
      const [done, site] = await close()

      expect([done.code, site.issues[TICKET].status]).toEqual([0, STATUS_IDS.Done])
    })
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

// TC-BRD-020 and TC-BRD-022 (#1579): the rules of workflow-cli.sh first, then the ticket, then its first move
describe('a ticket created through workflow-cli.sh', () => {
  const siteFor = (type = '10011'): Site => allowCreations(siteAt('In Progress', 'In Progress', { type }))
  const cli = (site: Site, ...argv: string[]): Promise<Run> => run(site, { argv, manifest: { tools: { srs: { backend: 'notion' } } } })

  it.each<[string, string[], string, Partial<SiteIssue>]>([
    ['a ticket', ['create-ticket', 'task', 'Sample', '--complexity', 'low'], '✓ Ticket PROJ-43 created', { type: '10012', labels: ['complexity:low'] }],
    ['a child', ['create-subtask', '42', 'Sample', 'Its body', '--type', 'task'], `✓ Subtask PROJ-43 linked to parent ${TICKET}`, { type: '10014', parent: TICKET }],
    ['an Epic', ['create-epic', 'Sample'], '✓ Epic PROJ-43 created', { type: '10010' }]
  ])('%s: refused by rule 8 with nothing sent, then created with the reason on it', async (_name, argv, said, expected) => {
    const site = allowComments(siteFor(), 'PROJ-43')

    const refused = await cli(site, ...argv)
    expect([refused.code === 0, refused.writes, Object.keys(site.issues)]).toEqual([false, [], [TICKET]])

    const created = await cli(site, ...argv, '--bypass-srs', 'Sample reason')
    expect(created.text).toContain(said)
    expect([created.code, created.writes]).toEqual([0, ['POST /rest/api/3/issue', 'POST /rest/api/3/issue/PROJ-43/comment']])
    expect(site.issues['PROJ-43']).toMatchObject({ summary: 'Sample', ...expected })
    expect(JSON.stringify(site.issues['PROJ-43'].comments)).toContain('Sample reason')
  })

  it('a drafting ticket passes rule 8, and its first move is that of a ticket the workflow made', async () => {
    const site = siteFor()

    const created = await cli(site, 'create-ticket', 'task', 'Sample', '--drafting', 'new')
    expect([created.code, site.issues['PROJ-43'].labels]).toEqual([0, ['srs:new']])

    site.issues['PROJ-43'].labels = ['complexity:low']
    allowMoves(site, 'PROJ-43')
    const moved = await cli(site, 'update-status', 'PROJ-43', 'In progress')
    expect(moved.code).toBe(0)
    expect(moved.text).not.toMatch(/outside the workflow|no guarded move/)
    expect(site.issues['PROJ-43'].status).toBe(STATUS_IDS['In Progress'])
  })

  // ticket-rules.sh judges what it reads as an option. One only the adapter took for an option would be on the ticket without having been judged
  describe('every option is read by both adapters as the rules read it, alone, with a value and after a =', () => {
    const OPTIONS: [string, string?][] = [
      ['--json'],
      ['--ui'],
      ['--internal'],
      ['--milestone', 'v1.0.0'],
      ['--bypass-srs', 'why'],
      ['--drafting', 'new'],
      ['--body-file', 'README.md'],
      ['--complexity', 'low'],
      ['--nature', 'internal'],
      // Not the type every command below is given first
      ['--type', 'issue']
    ]
    const words = (node: { text?: string; content?: never[] }): string => (node.text ?? '') + (node.content ?? []).map(words).join(' ')
    /** What became of the option: read, or a text of the ticket, or a refusal that created nothing. With the type and the labels of the ticket. */
    const outcome = (created: boolean, body: string, option: string, type: string | undefined, labels: string[]): string => {
      if (!created) return 'refused'
      return [body.includes(option) ? 'a text' : 'an option', type, ...labels.filter((label) => /^((srs|complexity|nature):.*|internal|ui)$/.test(label)).sort()].join(', ')
    }
    const onGithub = async (argv: string[], option: string): Promise<string> => {
      const text = await world.run({ name: 'github', argv, board: 'real', rules: BOARD_RULES, workflow: { issueTypes: WORKFLOW.issueTypes } })
      const sent = /^gh issue create (.*)$/m.exec(text)?.[1]
      const file = /^gh issue create .*\n((?: {2}\| .*\n)*)/m.exec(text)?.[1] ?? ''
      const body = `${/--body (.*?)(?: --label |$)/.exec(sent ?? '')?.[1] ?? ''}${file}`
      return outcome(
        sent !== undefined,
        body,
        option,
        /issue type '(sf-\w+)' not assigned/.exec(text)?.[1],
        // A level and a nature are put on it after its creation, and GitHub writes `complexity: low` where Jira takes no space
        [...(sent ?? '').matchAll(/--label (\S+)/g), ...text.matchAll(/^gh issue edit .*--add-label (.+)$/gm)].map(([, label]) => label.replace(': ', ':'))
      )
    }
    const onJira = async (argv: string[], option: string): Promise<string> => {
      const site = allowComments(siteFor('10010'), 'PROJ-43')
      site.versions = [{ id: '1', archived: false, name: 'v1.0.0' }]
      const { writes } = await run(site, { argv })
      const made = site.issues['PROJ-43']
      expect(writes.length > 0).toBe(made !== undefined)
      const type = Object.entries(WORKFLOW.jira?.types ?? {}).find(([, { id }]) => id === made?.type)?.[0]
      return outcome(made !== undefined, made ? words(made.description as never) : '', option, type, made?.labels ?? [])
    }

    it.each<[string, string[], Record<string, string>]>([
      ['create-ticket', ['create-ticket', 'task', 'Sample'], {}],
      [
        'create-subtask',
        ['create-subtask', '42', 'Sample', '--type', 'task'],
        {
          // One text too many: GitHub leaves it out, Jira refuses
          '--body-file README.md': 'a text, sf-task is refused',
          '--complexity low': 'a text, sf-task is refused',
          '--nature internal': 'a text, sf-task is refused'
        }
      ],
      [
        'create-epic',
        ['create-epic', 'Sample'],
        Object.fromEntries(
          // GitHub takes the first three for the text of the Epic. Jira names what it lacks (AC-6), and the others are one text too many
          ['--ui', '--milestone=v1.0.0', '--milestone v1.0.0', '--drafting new', '--body-file README.md', '--complexity low', '--nature internal', '--type issue'].map((option) => [
            option,
            'a text, sf-epic is refused'
          ])
        )
      ]
    ])('%s', async (_command, argv, expected) => {
      const differences: Record<string, string> = {}
      const read: string[] = []
      for (const [name, value] of OPTIONS) {
        for (const given of [value === undefined ? [name] : [name, value], [`${name}=${value ?? '1'}`]]) {
          const [github, jira] = [await onGithub([...argv, ...given], name), await onJira([...argv, ...given], name)]
          if (github !== jira) differences[given.join(' ')] = `${github} is ${jira}`
          if (jira.startsWith('an option')) read.push(given.join(' '))
        }
      }

      expect(differences).toEqual(expected)
      // The comparison saw options that were read: two adapters that refuse everything would agree too
      expect(read).toContain('--bypass-srs=why')
    })

    it('--drafting=new on a bug is no way around rule 8: it is a text on both, and the ticket has no label of a draft', async () => {
      const argv = ['create-subtask', '42', 'Sample', '--type', 'issue', '--drafting=new']
      const site = allowComments(siteFor(), 'PROJ-43')

      const created = await cli(site, ...argv)

      expect([created.code, site.issues['PROJ-43'].labels]).toEqual([0, []])
      expect(JSON.stringify(site.issues['PROJ-43'].comments)).toContain('srs-exempt: bug')
      expect(await onGithub(argv, '--drafting')).toBe('a text, sf-issue')
    })
  })

  it('nothing is created under a sub-task, and the exit code says so', async () => {
    const site = siteFor('10014')
    site.issues['PROJ-7'] = { summary: 'Sample parent', status: STATUS_IDS.Backlog, type: '10011', labels: [], properties: {} }
    site.issues[TICKET].parent = 'PROJ-7'

    const refused = await cli(site, 'create-subtask', '42', 'Other', '--bypass-srs', 'Sample reason')

    expect([refused.code, refused.writes]).toEqual([2, []])
    expect(refused.text).toContain('a sub-task has no children in Jira. Nothing was created.')
  })

  it('puts a ticket on the board it is on already', async () => {
    const added = await cli(siteFor(), 'add-to-project', '42', '--status', 'Backlog')

    expect([added.code, added.writes]).toEqual([0, []])
    expect(added.text).toContain(`✓ Ticket ${TICKET} is already in project PROJ (status kept: In Progress)`)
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
