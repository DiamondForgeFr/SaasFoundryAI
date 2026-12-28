import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { buildSandbox, CLASSIC, type Manifest, manifestOf, removeSandbox, runOnSite, type Run, type Sandbox, type SearchBody, type Site, type SiteIssue, siteOf } from '../../helpers/jira-site-stub'

jest.setTimeout(300_000)

// FR-BRD-006 (#1579), slice 6: `jira-cli.sh find-tickets`. A decision that finds no ticket creates one, so what is checked first is that a ticket is never
// missing from an answer that says it is complete.
let sandbox: Sandbox
const NOTES = (): string => path.join(sandbox.project, '.git/saasfoundry')
beforeAll(async () => {
  sandbox = await buildSandbox()
  execFileSync('git', ['init', '--quiet', sandbox.project])
})
beforeEach(() => rmSync(NOTES(), { recursive: true, force: true }))
afterAll(() => removeSandbox(sandbox))

const SPIKE = '10015'
const TASK = '10012'
const SUBTASK = '10014'
const DONE = '10007'
const MARKER = 'Decided in revision 2 of the brainstorm of spike PROJ-12.'

interface Found {
  complete: boolean
  viewer: string | null
  ignoredTotal: number
  ignored: { number: string; author: null }[]
  tickets: Record<string, unknown>[]
}

const text = (value: string, ...marks: string[]): unknown => ({ type: 'text', text: value, ...(marks.length > 0 ? { marks: marks.map((type) => ({ type })) } : {}) })
const paragraph = (...content: unknown[]): unknown => ({ type: 'paragraph', content })
const doc = (...content: unknown[]): unknown => ({ version: 1, type: 'doc', content })
const holding = (change: Partial<SiteIssue> = {}): SiteIssue => issue({ description: doc(paragraph(text(MARKER)), paragraph(text('Deliver it.'))), ...change })
const issue = (change: Partial<SiteIssue> = {}): SiteIssue => ({ summary: 'Earlier ticket', status: '10001', type: TASK, labels: [], properties: {}, ...change })
const siteWith = (issues: Record<string, SiteIssue>): Site => {
  const site = siteOf('team-managed', 'solo')
  site.types.push({ ...site.types[1], id: SPIKE })
  site.issues = issues
  return site
}
const manifest = (): Manifest => {
  const given = manifestOf('solo')
  given.workflow.issueTypes.push({ name: 'sf-spike' })
  if (given.workflow.jira) given.workflow.jira.types['sf-spike'] = { id: SPIKE }
  return given
}
const run = (site: Site, ...args: string[]): Promise<Run> => runOnSite(sandbox, site, manifest(), ['find-tickets', ...args], CLASSIC)
const answer = (result: Run): Found => {
  expect([result.code, result.stdout.split('\n').length, result.code === 0 ? '' : result.stderr]).toEqual([0, 2, ''])
  return JSON.parse(result.stdout) as Found
}
const find = async (site: Site, ...args: string[]): Promise<Found> => answer(await run(site, ...args))
const numbers = ({ tickets }: Found): unknown[] => tickets.map(({ number }) => number)
const searches = ({ bodies }: Run): SearchBody[] => bodies.map((body) => JSON.parse(JSON.parse(body) as string) as SearchBody)
const note = (name: string, content: string): void => {
  mkdirSync(path.join(NOTES(), 'jira-sent'), { recursive: true })
  writeFileSync(path.join(NOTES(), name), content)
}
const seconds = Math.floor(Date.now() / 1000)

describe('find-tickets --contains', () => {
  it('gives the tickets whose description holds the text, newest first, in the words of the contract', async () => {
    const site = siteWith({
      'PROJ-3': holding({
        created: '2026-12-20T09:30:00.000+0530',
        updated: '2026-12-21T23:30:00.000-0200',
        status: DONE,
        properties: { 'sf.workflow': { status: 'Done', at: '2026-12-22T10:00:00Z', by: 'workflow-cli', reason: 'not_planned' } }
      }),
      'PROJ-4': holding({ created: '2026-12-24T10:00:00.000+0100', creator: 'atlassian' }),
      // A comment is not the description
      'PROJ-5': issue({ comments: [{ id: '1', body: doc(paragraph(text(MARKER))) }] }),
      'PROJ-6': issue({ description: doc(paragraph(text('Decided in revision 3 of the brainstorm of spike PROJ-12.'))) })
    })

    const result = await run(site, '--contains', MARKER)

    expect(answer(result)).toEqual({
      complete: true,
      viewer: 'self',
      ignoredTotal: 0,
      ignored: [],
      tickets: [
        expect.objectContaining({ number: 'PROJ-4', state: 'open', stateReason: null, author: null, authorAssociation: 'MEMBER', createdAt: '2026-12-24T09:00:00Z' }),
        {
          number: 'PROJ-3',
          state: 'closed',
          stateReason: 'not_planned',
          title: 'Earlier ticket',
          body: `${MARKER}\n\nDeliver it.`,
          authorAssociation: 'MEMBER',
          author: 'self',
          authorPermission: null,
          createdAt: '2026-12-20T04:00:00Z',
          updatedAt: '2026-12-22T01:30:00Z'
        }
      ]
    })
    // The text is matched here: Jira would read it as words
    expect(searches(result)[0].jql).toBe('project = "PROJ" ORDER BY created DESC')
    // Only the tickets that have its words are read whole
    expect(searches(result)[1].reconcileIssues).toEqual([20003, 20004, 20006])
  })

  it.each<[string, unknown]>([
    ['cut in two texts', paragraph(text('Decided in revi'), text('sion 2 of the brainstorm of spike PROJ-12.'))],
    ['with words typed after it', paragraph(text(`${MARKER} See the thread.`))],
    ['with a mark nobody sees', paragraph(text('Decided in rev\u200bision 2 of the brainstorm of spike PROJ-12.'))],
    ['in a table', { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [paragraph(text(MARKER))] }] }] }]
  ])('finds the text %s', async (_name, node) => {
    expect(numbers(await find(siteWith({ 'PROJ-3': issue({ description: doc(node) }) }), '--contains', MARKER))).toEqual(['PROJ-3'])
  })

  it('reads whole a description that holds a node with a text of its own', async () => {
    const status = { type: 'status', attrs: { text: 'DONE', color: 'green' } }
    expect(numbers(await find(siteWith({ 'PROJ-3': issue({ description: doc(paragraph(text('all'), status, text('here'))) }) }), '--contains', 'allDONEhere'))).toEqual(['PROJ-3'])
  })

  it.each<[string, Partial<SiteIssue>, boolean]>([
    ['a person of the site', { creator: 'atlassian' }, true],
    ['an app', { creator: 'app' }, false],
    ['a customer', { creator: 'customer' }, false],
    ['nobody', { creator: null }, false]
  ])('a ticket %s created', async (_name, change, given) => {
    const found = await find(siteWith({ 'PROJ-3': holding(change) }), '--contains', MARKER)
    expect(found).toMatchObject(given ? { ignoredTotal: 0, tickets: [{ number: 'PROJ-3', author: null }] } : { ignoredTotal: 1, ignored: [{ number: 'PROJ-3', author: null }], tickets: [] })
    expect(found.complete).toBe(true)
  })

  it('finds a ticket this clone just created, which the search does not know yet', async () => {
    const site = siteWith({ 'PROJ-3': holding() })
    site.indexed['PROJ-3'] = null
    expect(numbers(await find(site, '--contains', MARKER))).toEqual([])

    note('jira-created', `20003 PROJ-3 ${seconds}\n`)
    expect(await find(site, '--contains', MARKER)).toMatchObject({ complete: true, tickets: [{ number: 'PROJ-3' }] })
  })

  it('reads each ticket as Jira holds it now, not as the search does', async () => {
    const site = siteWith({ 'PROJ-3': issue(), 'PROJ-4': holding({ status: DONE }) })
    site.indexed = { 'PROJ-3': { description: holding().description }, 'PROJ-4': { status: '10001' } }
    expect((await find(site, '--contains', MARKER)).tickets).toMatchObject([{ number: 'PROJ-4', state: 'closed' }])
    expect(numbers(await find(site, '--contains', MARKER, '--state', 'open'))).toEqual([])
    expect(numbers(await find(site, '--contains', MARKER, '--state', 'closed'))).toEqual(['PROJ-4'])
  })

  it.each<[string, () => void]>([
    ['a creation got no answer', () => note(`jira-sent/${'a'.repeat(32)}`, `${seconds}\n`)],
    ['the list of the clone is damaged', () => note('jira-created', '20003 PROJ-\n')]
  ])('does not say that the answer is complete when %s', async (_name, prepare) => {
    prepare()
    const result = await run(siteWith({ 'PROJ-4': holding() }), '--contains', MARKER)
    expect(answer(result)).toMatchObject({ complete: false, tickets: [{ number: 'PROJ-4' }] })
    expect(result.stderr).toContain('Notice: ')
  })

  it('does not say so either past the last page it reads', async () => {
    const site = siteWith(Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`PROJ-${index + 1}`, issue()])))
    site.searchPageSize = 1
    const result = await run(site, '--contains', MARKER)
    expect(answer(result)).toMatchObject({ complete: false, tickets: [] })
    expect(searches(result)).toHaveLength(50)
  })

  it('looks from a date on, in minutes, which no time zone changes', async () => {
    const at = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString().replace('Z', '+0000')
    const site = siteWith({ 'PROJ-3': holding({ created: at(50) }), 'PROJ-4': holding({ created: at(50), updated: at(2) }) })
    const since = `${new Date(Date.now() - 24 * 3_600_000).toISOString().slice(0, 19)}Z`

    const result = await run(site, '--contains', MARKER, '--since', since)

    expect(numbers(answer(result))).toEqual(['PROJ-4'])
    expect(searches(result)[0].jql).toMatch(/^project = "PROJ" AND updated >= "-144[123]m" ORDER BY created DESC$/)
  })

  it('leaves out a ticket that is now in another project', async () => {
    expect(await find(siteWith({ 'PROJ-3': holding({ project: 'ELSE' }) }), '--contains', MARKER)).toMatchObject({ complete: true, tickets: [] })
  })

  it.each([
    ['a page of the search', (site: Site) => (site.onSearch = () => 500)],
    ['the tickets it named', (site: Site) => (site.onSearch = ({ asked, answer: page }) => (asked?.jql.startsWith('id in') ? 500 : page()))],
    ['a field of one of them', (site: Site) => (site.issues['PROJ-3'].failing = ['creator'])],
    ['the account', (site: Site) => (site.answers['GET /rest/api/3/myself'] = 401)]
  ])('fails, and gives no list, when Jira does not give %s', async (what, breaks) => {
    const site = siteWith({ 'PROJ-3': holding() })
    breaks(site)
    if (what === 'a field of one of them') site.onSearch = ({ asked, answer: page }) => (asked?.jql.startsWith('id in') ? 400 : page())
    const result = await run(site, '--contains', MARKER)
    expect([result.code, result.stdout]).toEqual([1, ''])
    expect(result.stderr).toContain('Error: ')
  })
})

describe('find-tickets --type', () => {
  it('lists the spikes, whoever created them, and no sub-task', async () => {
    const site = siteWith({
      'PROJ-3': issue({ type: SPIKE, status: DONE }),
      'PROJ-4': issue({ type: SPIKE, creator: 'customer' }),
      'PROJ-5': issue(),
      'PROJ-6': issue({ type: SUBTASK, parent: 'PROJ-5', properties: { sf: { type: 'sf-spike' } } })
    })
    const result = await run(site, '--type', 'sf-spike', '--state', 'all')
    expect(answer(result)).toMatchObject({ complete: true, viewer: null, ignoredTotal: 0 })
    expect(numbers(answer(result)).sort()).toEqual(['PROJ-3', 'PROJ-4'])
    expect(searches(result)[0].jql).toBe('project = "PROJ" AND issuetype in (10015) ORDER BY created DESC')
  })

  it('reads the type of the workflow where two of them share a Jira type', async () => {
    const shared = manifest()
    if (shared.workflow.jira) shared.workflow.jira.types['sf-issue'] = { id: TASK }
    const site = siteWith({ 'PROJ-3': issue({ properties: { sf: { type: 'sf-issue' } } }), 'PROJ-4': issue(), 'PROJ-5': issue({ properties: { sf: { type: 'sf-task' } } }) })
    const result = await runOnSite(sandbox, site, shared, ['find-tickets', '--type', 'sf-issue'], CLASSIC)
    expect(numbers(answer(result))).toEqual(['PROJ-3'])
  })

  it('refuses a type the project does not map, and sends nothing', async () => {
    const result = await runOnSite(sandbox, siteWith({}), manifestOf('solo'), ['find-tickets', '--type', 'sf-spike'], CLASSIC)
    expect([result.code, result.stdout, result.requests]).toEqual([2, '', []])
  })

  it('says that there are more than it gives', async () => {
    const site = siteWith(Object.fromEntries(Array.from({ length: 505 }, (_, index) => [`PROJ-${index + 1}`, issue({ type: SPIKE })])))
    const found = await find(site, '--type', 'sf-spike')
    expect([found.complete, found.tickets.length]).toEqual([false, 500])
  })
})

describe('find-tickets --ticket', () => {
  it('gives the one ticket, whoever created it, and no history of its edits', async () => {
    const site = siteWith({ 'PROJ-3': holding({ creator: 'app' }) })
    const result = await run(site, '--ticket', 'PROJ-3', '--with-edits')
    expect(answer(result)).toMatchObject({ complete: true, viewer: null, tickets: [{ number: 'PROJ-3', authorAssociation: 'NONE', edits: null }] })
    expect(result.requests).toHaveLength(1)
  })

  it('gives an empty list for a ticket that does not exist, and an error when the token is what is wrong', async () => {
    expect(await find(siteWith({}), '--ticket', 'PROJ-3')).toEqual({ complete: true, viewer: null, ignoredTotal: 0, ignored: [], tickets: [] })
    const site = siteWith({})
    site.answers['GET /rest/api/3/myself'] = 401
    expect(await run(site, '--ticket', 'PROJ-3')).toMatchObject({ code: 1, stdout: '' })
  })
})

it.each([
  [[]],
  [['--contains', MARKER, '--type', 'sf-spike']],
  [['--contains', '']],
  [['--contains', 'x'.repeat(201)]],
  [['--contains']],
  [['--type', 'sf spike']],
  [['--type', 'sf-spike', '--state', 'some']],
  [['--type', 'sf-spike', '--since', 'yesterday']],
  [['--type', 'sf-spike', '--with-edits']],
  [['--ticket', 'PROJ-3', '--state', 'open']],
  [['--ticket', '3']],
  [['--every']]
])('refuses %j, and sends nothing', async (args) => {
  const result = await run(siteWith({}), ...args)
  expect([result.code, result.stdout, result.requests]).toEqual([1, '', []])
  expect(existsSync(NOTES())).toBe(false)
})

it('takes a text of 200 characters, whatever the locale', async () => {
  expect(await find(siteWith({}), '--contains', 'é'.repeat(200))).toMatchObject({ complete: true, tickets: [] })
})
