import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import path from 'path'

import { workflowCliMilestoneSource } from '../../../lines/milestones'
import { workflowCliOpenTicketSource } from '../../../lines/open-tickets'
import { execFileSync } from '../../helpers/bounded-child'
import { eachJqCall, once } from '../../helpers/jira-jq-sweep'
import {
  buildSandbox,
  CLASSIC,
  type Manifest,
  manifestOf,
  removeSandbox,
  runOnSite,
  type Run,
  type Sandbox,
  SCOPED,
  type SearchBody,
  seen,
  serveSite,
  type Site,
  type SiteAnswer,
  type SiteIssue,
  type SiteVersion,
  siteOf
} from '../../helpers/jira-site-stub'

jest.setTimeout(300_000)

// FR-BRD-006 (#1580), slice C: the releases of a Jira project are read, and nothing is written: no write is allowed on the site, so one fails the run. The
// index of the search answers with what it holds (`indexed`), which is late, and Jira counts a version apart (`counted`), as on a real site.
let sandbox: Sandbox
const NOTES = (): string => path.join(sandbox.project, '.git/saasfoundry')
beforeAll(async () => {
  sandbox = await buildSandbox()
  execFileSync('git', ['init', '--quiet', sandbox.project])
})
beforeEach(() => rmSync(NOTES(), { recursive: true, force: true }))
afterAll(() => removeSandbox(sandbox))

const VERSIONS = 'GET /rest/api/3/project/PROJ/versions'
const COUNT = 'GET /rest/api/3/version/101/relatedIssueCounts'
const SEARCH = 'POST /rest/api/3/search/jql'
const OF = 'GET /rest/api/3/issue/PROJ-12?fields=fixVersions,project&failFast=true'
const [OPEN, NEXT, RELEASED, OLD, OLDER] = ['101', '102', '103', '104', '105']
const [BACKLOG, PROGRESS, DONE] = ['10001', '10003', '10007']

const VERSION_LIST: SiteVersion[] = [
  { id: OPEN, name: 'v1.6.0', archived: false, releaseDate: '2026-12-31', description: 'The first line.\nThe second one.' },
  { id: NEXT, name: 'v1.7.0', archived: false },
  { id: RELEASED, name: 'v1.5.0', archived: false, released: true, releaseDate: '2026-11-30' },
  { id: OLD, name: 'v1.4.0', archived: true, released: true },
  { id: OLDER, name: 'v1.3.0', archived: true }
]
const issue = (fixVersions: string[], status: string, change: Partial<SiteIssue> = {}): SiteIssue => ({
  summary: 'Sample ticket',
  status,
  type: '10011',
  labels: [],
  properties: {},
  fixVersions,
  ...change
})
/** v1.6.0 holds two open tickets, PROJ-9 and the sub-task PROJ-12, and a finished one. PROJ-20 is in v1.7.0, PROJ-21 in none. */
const siteWith = (issues: Record<string, SiteIssue> = {}): Site => {
  const site = siteOf('team-managed', 'solo')
  site.versions = VERSION_LIST.map((version) => ({ ...version }))
  site.issues = {
    'PROJ-9': issue([OPEN], BACKLOG, { summary: 'The ninth' }),
    'PROJ-12': issue([OPEN], PROGRESS, { summary: 'The twelfth', type: '10014', parent: 'PROJ-9' }),
    'PROJ-10': issue([OPEN], DONE, { summary: 'The tenth' }),
    'PROJ-20': issue([NEXT], PROGRESS),
    'PROJ-21': issue([], PROGRESS),
    ...issues
  }
  return site
}
const jira = (site: Site, args: string[], env: Record<string, string> = CLASSIC, manifest: unknown = manifestOf('solo')): Promise<Run> =>
  runOnSite(sandbox, site, manifest, ['milestone', ...args], env)
const openOf = async (site: Site, name = 'v1.6.0'): Promise<string[]> => {
  const run = await jira(site, ['open-tickets', name, '--json'])
  expect([run.code, run.stderr]).toEqual([0, ''])
  return (JSON.parse(run.stdout) as { ticket: string }[]).map(({ ticket }) => ticket)
}
const noted = (...ids: number[]): void => {
  mkdirSync(NOTES(), { recursive: true })
  writeFileSync(path.join(NOTES(), 'jira-created'), ids.map((id) => `${id} PROJ-${id - 20000} ${Math.floor(Date.now() / 1000)}\n`).join(''))
}
const searches = (run: Run): SearchBody[] => run.bodies.map((body) => JSON.parse(JSON.parse(`"${body.slice(1, -1).replace(/\\(?!["\\])/g, '\\\\')}"`) as string) as SearchBody)

describe('milestone list', () => {
  it('gives the open versions, as the lines read them', async () => {
    const run = await jira(siteWith(), ['list', '--json'])

    expect(run).toMatchObject({ code: 0, stderr: '', requests: [VERSIONS] })
    expect(JSON.parse(run.stdout)).toEqual([
      { id: OPEN, title: 'v1.6.0', state: 'open', dueOn: '2026-12-31' },
      { id: NEXT, title: 'v1.7.0', state: 'open', dueOn: null }
    ])
  })

  it.each([
    ['closed', ['v1.5.0', 'v1.4.0', 'v1.3.0']],
    ['all', VERSION_LIST.map(({ name }) => name)]
  ])('--state %s: a released version and an archived one are closed', async (state, titles) => {
    const run = await jira(siteWith(), ['list', '--state', state, '--json'], SCOPED)

    expect((JSON.parse(run.stdout) as { title: string }[]).map(({ title }) => title)).toEqual(titles)
  })

  it('for a reader, says how far each one is, page after page', async () => {
    const site = { ...siteWith(), versionPageSize: 2 }

    const run = await jira(site, ['list', '--state', 'all'])

    expect(run).toMatchObject({
      code: 0,
      stderr: '',
      stdout: 'v1.6.0\topen\t1/3 closed\nv1.7.0\topen\t0/1 closed\nv1.5.0\tclosed\t0/0 closed\nv1.4.0\tclosed\t0/0 closed\nv1.3.0\tclosed\t0/0 closed\n'
    })
    expect(run.requests).toHaveLength(3)
  })

  it('a project with no version gives an empty list, and nothing to a reader', async () => {
    const site = { ...siteWith({}), issues: {}, versions: [] }

    expect(await jira(site, ['list', '--json'])).toMatchObject({ code: 0, stdout: '[]\n', stderr: '' })
    expect(await jira(site, ['list'])).toMatchObject({ code: 0, stdout: '', stderr: '' })
  })

  it('cleans a name, and gives one nobody can see by its id', async () => {
    const site = siteWith()
    site.versions = [
      { id: '1', archived: false, name: 'v1\n\u001b[31m\u202e"2" \\ $(touch hacked)' },
      { id: '2', archived: false, name: '\u200b' }
    ]
    site.issues = {}

    expect((JSON.parse((await jira(site, ['list', '--json'])).stdout) as { title: string }[]).map(({ title }) => title)).toEqual(['v1[31m"2" \\ $(touch hacked)', 'version 2'])
  })

  it.each([[['list']], [['list', '--json']]])('two versions that read as one name are a failure that gives their ids: %j', async (args) => {
    const site = siteWith()
    site.versions.push({ id: '110', archived: false, name: 'v1.6.0\u200b' })

    const run = await jira(site, args)

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('(ids 101, 110)')
  })
})

describe('milestone open-tickets', () => {
  it('gives the tickets outside the Done category, in the order of their numbers', async () => {
    const run = await jira(siteWith(), ['open-tickets', 'v1.6.0', '--json'])

    expect(run).toMatchObject({ code: 0, stderr: '', requests: [VERSIONS, SEARCH, SEARCH, COUNT] })
    expect(JSON.parse(run.stdout)).toEqual([
      { ticket: 'PROJ-9', title: 'The ninth', url: null, parent: null },
      { ticket: 'PROJ-12', title: 'The twelfth', url: null, parent: 'PROJ-9' }
    ])
    expect(await jira(siteWith(), ['open-tickets', 'v1.6.0'])).toMatchObject({ code: 0, stdout: 'PROJ-9\tThe ninth\nPROJ-12\tThe twelfth\n' })
  })

  it('searches the bare id with no filter on the status, then reads each ticket as it is', async () => {
    const [found, read] = searches(await jira(siteWith(), ['open-tickets', 'v1.6.0', '--json']))

    expect(found.jql).toBe('project = "PROJ" AND fixVersion = 101 ORDER BY key')
    expect([read.jql, read.reconcileIssues]).toEqual(['id in (20009,20010,20012)', [20009, 20010, 20012]])
  })

  it('a version with no ticket, and one with none left, give an empty list', async () => {
    expect(await openOf(siteWith(), 'v1.5.0')).toEqual([])
    expect(await openOf(siteWith({ 'PROJ-9': issue([OPEN], DONE), 'PROJ-12': issue([OPEN], DONE) }))).toEqual([])
    expect(await jira(siteWith(), ['open-tickets', 'v1.5.0'])).toMatchObject({ code: 0, stdout: '' })
  })

  it('a ticket the index still calls finished is open once it is reopened, and the other way round', async () => {
    const site = siteWith()
    site.indexed = { 'PROJ-9': { status: DONE }, 'PROJ-10': { status: PROGRESS } }

    expect(await openOf(site)).toEqual(['PROJ-9', 'PROJ-12'])
  })

  it('a ticket the index still puts in the version, and that left it, is not listed', async () => {
    const site = siteWith()
    site.indexed = { 'PROJ-20': { fixVersions: [OPEN] } }

    expect(await openOf(site)).toEqual(['PROJ-9', 'PROJ-12'])
  })

  it('a ticket the index does not know, and this clone noted, is listed', async () => {
    const site = siteWith({ 'PROJ-30': issue([OPEN], BACKLOG) })
    site.indexed = { 'PROJ-30': null }
    noted(20030, 20021)

    expect(await openOf(site)).toEqual(['PROJ-9', 'PROJ-12', 'PROJ-30'])
  })

  it('one that nobody noted is told by the count of Jira: a failure, with nothing on stdout', async () => {
    const site = siteWith({ 'PROJ-30': issue([OPEN], BACKLOG) })
    site.indexed = { 'PROJ-30': null }

    const run = await jira(site, ['open-tickets', 'v1.6.0', '--json'])

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('Jira counts 4 tickets in "v1.6.0" and lists 3')
    expect(run.stderr).toContain('or this account cannot see it')
  })

  it('a lower count changes nothing: it is late', async () => {
    expect(await openOf({ ...siteWith(), counted: { [OPEN]: 0 } })).toEqual(['PROJ-9', 'PROJ-12'])
  })

  it('reads every page, and every ticket, 50 at a time', async () => {
    const site = siteWith(Object.fromEntries(Array.from({ length: 120 }, (_, index) => [`PROJ-${100 + index}`, issue([OPEN], BACKLOG)])))
    site.searchPageSize = 30

    expect(await openOf(site)).toHaveLength(122)
  })

  it.each([2, 3, 4])('page %i of a search that fails gives no part of the list', async (broken) => {
    const site = siteWith()
    site.searchPageSize = 2
    let page = 0
    site.onSearch = ({ answer }) => (++page === broken ? 500 : answer())

    const run = await jira(site, ['open-tickets', 'v1.6.0', '--json'])

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('This is a failure, not an empty list.')
  })

  it('a deleted ticket the search still lists is left out, with a notice', async () => {
    const site = siteWith()
    site.onSearch = ({ asked, answer }) => {
      if (asked?.reconcileIssues) return 400
      const given = answer()
      delete site.issues['PROJ-9']
      return given
    }

    const run = await jira(site, ['open-tickets', 'v1.6.0'])

    expect([run.code, run.stdout]).toEqual([0, 'PROJ-12\tThe twelfth\n'])
    expect(run.stderr).toContain('is not found: it was deleted, or your account cannot see it')
  })

  // The bare id finds the version it is the id of, and between quotes Jira would find the other one
  it('a version named with the id of another one is not mistaken for it', async () => {
    const site = siteWith({ 'PROJ-30': issue(['110'], BACKLOG) })
    site.versions.push({ id: '110', archived: false, name: OPEN })

    expect(await openOf(site)).toEqual(['PROJ-9', 'PROJ-12'])
    expect(await openOf(site, OPEN)).toEqual(['PROJ-30'])
  })

  // Rule 1: an archived version stays on a ticket whatever is asked of Jira
  it('a ticket of an archived version that went to another one belongs to that one alone', async () => {
    const site = siteWith({ 'PROJ-30': issue([OLD, OPEN], BACKLOG), 'PROJ-31': issue([OLD], BACKLOG), 'PROJ-32': issue([OLD, OLDER], BACKLOG) })

    expect(await openOf(site)).toEqual(['PROJ-9', 'PROJ-12', 'PROJ-30'])
    expect(await openOf(site, 'v1.4.0')).toEqual(['PROJ-31', 'PROJ-32'])
  })

  it('a ticket with two versions holds both', async () => {
    const site = siteWith({ 'PROJ-30': issue([OPEN, NEXT], BACKLOG) })

    expect(await openOf(site)).toContain('PROJ-30')
    expect(await openOf(site, 'v1.7.0')).toEqual(['PROJ-20', 'PROJ-30'])
  })

  it.each<[string, string, string]>([
    ['another name', 'v9', 'Existing milestones: v1.6.0, v1.7.0, v1.5.0, v1.4.0, v1.3.0'],
    ['other capitals', 'V1.6.0', 'Jira has "v1.6.0": write it that way.'],
    ['a space after it', 'v1.6.0 ', 'Jira has "v1.6.0": write it that way.'],
    ['its id', OPEN, 'Existing milestones']
  ])('%s is not found, and the message helps', async (_name, asked, said) => {
    const run = await jira(siteWith(), ['open-tickets', asked, '--json'])

    expect([run.code, run.stdout, run.requests]).toEqual([1, '', [VERSIONS]])
    expect(run.stderr).toContain(`no milestone named "${asked}" in project PROJ`)
    expect(run.stderr).toContain(said)
  })
})

/** Every answer of Jira that is not a good one. */
const BAD: [string, SiteAnswer | 'lost'][] = [
  ['400', 400],
  ['401', 401],
  ['403', 403],
  ['404', 404],
  ['500', 500],
  ['503', 503],
  ['a cut connection', 'lost'],
  ['a page of a proxy', { raw: '<html></html>' }],
  ['an empty body', { raw: '' }],
  ['another shape', { body: { values: 'x' } }],
  ['a list of another shape', { body: [{ id: OPEN }] }]
]

// The gate reads exit 2 as a tool with no milestones, and an empty list as nothing left open. Either would let a release out
describe('list and open-tickets never exit 2, and print nothing when they fail', () => {
  const COMMANDS = [['list'], ['list', '--json'], ['open-tickets', 'v1.6.0'], ['open-tickets', 'v1.6.0', '--json']]
  const failsAll = async (site: () => Site, manifest: unknown = manifestOf('solo'), env: Record<string, string> = CLASSIC, commands = COMMANDS): Promise<void> => {
    for (const args of commands) {
      const run = await jira(site(), args, env, manifest)
      expect([args, run.code, run.stdout]).toEqual([args, 1, ''])
      expect(run.stderr).not.toBe('')
    }
  }
  const without = (change: (workflow: Manifest['workflow']) => void): Manifest => {
    const manifest = manifestOf('solo')
    change(manifest.workflow)
    return manifest
  }

  it.each<[string, unknown]>([
    ['no manifest that can be read', '{'],
    ['no project key', without((workflow) => delete workflow.ticketKey)],
    ['no mapping', without((workflow) => delete workflow.jira)],
    ['a broken mapping', without((workflow) => ((workflow.jira as NonNullable<typeof workflow.jira>).statuses.Done.id = 'Done'))]
  ])('%s', (_name, manifest) => failsAll(siteWith, manifest))

  it('no credentials', () => failsAll(siteWith, manifestOf('solo'), {}))

  it.each(BAD)('every call that gets %s', async (_name, gives) => {
    for (const args of COMMANDS) {
      const { requests } = await jira(siteWith(), args)
      for (let broken = 1; broken <= requests.length; broken++) {
        const site = siteWith()
        // A read is made again after a 503, so it has to stay
        site.before = (call) => (call === broken || (gives === 503 && call > broken) ? { gives } : undefined)
        // A search that is refused is made again ticket by ticket, and nothing is lost
        const run = await jira(site, args)
        if (gives === 400 && broken === 3) expect([run.code, run.stdout]).toEqual([0, (await jira(siteWith(), args)).stdout])
        else expect([args, broken, run.code, run.stdout]).toEqual([args, broken, 1, ''])
      }
    }
  })

  it('two versions that read as the name', async () => {
    await failsAll(() => {
      const site = siteWith()
      site.versions.push({ id: '110', archived: false, name: 'v1.6.0\u200b' })
      return site
    })
  })

  it('a list of this clone that cannot be read', async () => {
    mkdirSync(path.join(NOTES(), 'jira-created'), { recursive: true })
    await failsAll(siteWith, manifestOf('solo'), CLASSIC, COMMANDS.slice(2))
  })

  it.each([
    [['list', '--frobnicate']],
    [['list', '--state']],
    [['list', '--state', 'open closed']],
    [['open-tickets']],
    [['open-tickets', '']],
    [['open-tickets', '--json']],
    [['open-tickets', 'v1.6.0', '--yaml']],
    [['open-tickets', 'v1.6.0', '--json', 'x']]
  ])('a wrong usage: %j', async (args) => {
    const run = await jira(siteWith(), args)

    expect([run.code, run.stdout, run.requests]).toEqual([1, '', []])
    // Words the readers of the lines take for an older adapter
    expect(run.stderr).not.toMatch(/unknown/i)
  })

  describe.each(['0', '5'])('jq that breaks at any of its calls, with exit %s', (code) => {
    describe.each([9, 8, 21, 21].map((calls, index) => ({ args: COMMANDS[index], calls })))('$args', ({ args, calls }) => {
      const whole = once(() => jira(siteWith(), args))
      eachJqCall({
        calls,
        count: async () => (await whole()).jqCalls,
        check: async (call) => {
          const run = await jira(siteWith(), args, { ...CLASSIC, BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: code })
          expect([run.code, run.stdout]).toEqual(run.code === 0 ? [0, (await whole()).stdout] : [1, ''])
        }
      })
    })
  })
})

// What `sf workflow line gate` runs: the sources of src/lines, on the real output, through a script that stands for workflow-cli.sh
describe('the readers of the lines', () => {
  const read = async (site: Site, manifest: unknown = manifestOf('solo')): Promise<[unknown, unknown]> => {
    const env = await serveSite(sandbox, site)
    const skill = path.join(sandbox.project, '.claude/skills/sf-workflow')
    writeFileSync(path.join(sandbox.project, '.saasfoundry.json'), JSON.stringify(manifest))
    mkdirSync(skill, { recursive: true })
    writeFileSync(path.join(skill, 'workflow-cli.sh'), `exec /bin/bash "${sandbox.cli}" "$@"\n`)
    try {
      const options = { env, timeoutMs: 60_000 }
      const answers: [unknown, unknown] = [await workflowCliMilestoneSource(sandbox.project, options).list('all'), await workflowCliOpenTicketSource(sandbox.project, options).openTickets('v1.6.0')]
      seen(sandbox)
      return answers
    } finally {
      rmSync(skill, { recursive: true, force: true })
    }
  }

  it('take the milestones and the open tickets', async () => {
    const [milestones, tickets] = await read(siteWith())

    expect(milestones).toEqual({
      ok: true,
      milestones: [
        { id: OPEN, title: 'v1.6.0', state: 'open', dueOn: '2026-12-31' },
        { id: NEXT, title: 'v1.7.0', state: 'open', dueOn: null },
        { id: RELEASED, title: 'v1.5.0', state: 'closed', dueOn: '2026-11-30' },
        { id: OLD, title: 'v1.4.0', state: 'closed', dueOn: null },
        { id: OLDER, title: 'v1.3.0', state: 'closed', dueOn: null }
      ]
    })
    expect(tickets).toEqual({
      ok: true,
      tickets: [
        { ticket: 'PROJ-9', title: 'The ninth', url: null, parent: null },
        { ticket: 'PROJ-12', title: 'The twelfth', url: null, parent: 'PROJ-9' }
      ]
    })
  })

  it.each<[string, (manifest: Manifest, site: Site) => void]>([
    ['no project key', ({ workflow }) => delete workflow.ticketKey],
    ['no mapping', ({ workflow }) => delete workflow.jira],
    ['a token Jira does not take', (_manifest, site) => (site.answers = { [VERSIONS]: 401 })]
  ])('%s is a failed read, never a tool with no milestones', async (_name, change) => {
    const [manifest, site] = [manifestOf('solo'), siteWith()]
    change(manifest, site)

    for (const answer of await read(site, manifest)) expect(answer).toMatchObject({ ok: false, reason: 'failed' })
  })
})

describe('milestone of', () => {
  const of = (fixVersions: string[], env?: Record<string, string>): Promise<Run> => jira(siteWith({ 'PROJ-12': issue(fixVersions, PROGRESS) }), ['of', 'PROJ-12'], env)

  it.each<[string, string[], string]>([
    ['none', [], ''],
    ['one', [OPEN], 'v1.6.0\n'],
    ['a released one', [RELEASED], 'v1.5.0\n'],
    ['an archived one alone', [OLD], 'v1.4.0\n'],
    ['one beside an archived one Jira kept', [OLD, OPEN], 'v1.6.0\n'],
    ['one beside several archived ones', [NEXT, OLD, OLDER], 'v1.7.0\n']
  ])('%s', async (_name, held, stdout) => {
    expect(await of(held)).toMatchObject({ code: 0, stdout, stderr: '', requests: [OF] })
  })

  it.each<[string, string[], string, string]>([
    ['two', [OPEN, NEXT], '"v1.6.0", "v1.7.0"', 'keep the one this ticket ships in'],
    ['an open one and a released one', [RELEASED, OPEN], '"v1.5.0", "v1.6.0"', 'keep the one this ticket ships in'],
    ['two beside an archived one, which is not named', [OPEN, OLD, NEXT], '"v1.6.0", "v1.7.0"\n', 'keep the one this ticket ships in'],
    ['several archived ones', [OLD, OLDER], '"v1.4.0", "v1.3.0"', 'once it is no longer archived']
  ])('%s: refused with exit 2, and what to do', async (_name, held, names, said) => {
    const run = await of(held)

    expect([run.code, run.stdout]).toEqual([2, ''])
    expect(run.stderr).toContain(`Error: PROJ-12 has several Fix versions: ${names}`)
    expect(run.stderr).toContain(said)
    expect(run.stderr).toContain('Nothing was changed.')
  })

  it.each([...BAD, ['no field fixVersions', { body: { id: '20012', key: 'PROJ-12', fields: { project: { key: 'PROJ', projectTypeKey: 'software' } } } }] as [string, SiteAnswer]])(
    'exits 1 on %s: that is not "none"',
    async (_name, gives) => {
      const site = siteWith()
      site.before = () => ({ gives })

      expect(await jira(site, ['of', 'PROJ-12'])).toMatchObject({ code: 1, stdout: '' })
    }
  )

  describe.each(['0', '5'])('jq that breaks at any of its calls, with exit %s, is never "none"', (code) => {
    eachJqCall({
      calls: 4,
      count: async () => (await of([OPEN])).jqCalls,
      check: async (call) => {
        const run = await of([OPEN], { ...CLASSIC, BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: code })
        expect(run.stdout).toBe(run.code === 0 ? 'v1.6.0\n' : '')
      }
    })
  })

  it.each([[['of']], [['of', '12']], [['of', 'OTHER-1']], [['of', 'PROJ-12', 'x']]])('refuses %j before any call', async (args) => {
    expect(await jira(siteWith(), args)).toMatchObject({ code: 1, stdout: '', requests: [] })
  })
})

describe('milestone show and scope', () => {
  it('scope gives every ticket, with whether it is open', async () => {
    expect(await jira(siteWith(), ['scope', 'v1.6.0'])).toMatchObject({ code: 0, stderr: '', stdout: 'PROJ-9\topen\tThe ninth\nPROJ-10\tclosed\tThe tenth\nPROJ-12\topen\tThe twelfth\n' })
  })

  it('show gives the state, the progress, the date, the SRS pages and the description', async () => {
    const site = siteWith()
    site.projectProperties = { 'sf.milestone.101': { pages: ['https://example.com/v1.6.0', 'srs/v1\u001b[31m.md', 7], framed: 3 } }

    expect(await jira(site, ['show', 'v1.6.0'])).toMatchObject({
      code: 0,
      stderr: '',
      stdout: 'Milestone: v1.6.0\nState:     open\nProgress:  1/3 closed (33%)\nDue:       2026-12-31\nSRS pages: https://example.com/v1.6.0, srs/v1[31m.md\n\nThe first line.\nThe second one.\n'
    })
  })

  it.each([
    ['v1.7.0', 'Milestone: v1.7.0\nState:     open\nProgress:  0/1 closed (0%)\n'],
    ['v1.5.0', 'Milestone: v1.5.0\nState:     closed (released)\nProgress:  0/0 closed (empty)\nDue:       2026-11-30\n'],
    ['v1.4.0', 'Milestone: v1.4.0\nState:     closed (archived)\nProgress:  0/0 closed (empty)\n']
  ])('show %s, with nothing recorded', async (name, stdout) => {
    expect(await jira(siteWith(), ['show', name])).toMatchObject({ code: 0, stdout, stderr: '' })
  })

  it.each<[unknown]>([['x'], [[]], [{ pages: 'x' }]])('a record that is %j shows no page, and says so', async (value) => {
    const run = await jira({ ...siteWith(), projectProperties: { 'sf.milestone.102': value } }, ['show', 'v1.7.0'])

    expect([run.code, run.stdout]).toEqual([0, 'Milestone: v1.7.0\nState:     open\nProgress:  0/1 closed (0%)\n'])
    expect(run.stderr).toContain('Notice: the property sf.milestone.102 of project PROJ is not a whole record')
  })

  it.each([401, 403, 500])('a record that cannot be read (%i) is a failure', async (status) => {
    const site = siteWith()
    site.answers = { 'GET /rest/api/3/project/PROJ/properties/': status }

    expect(await jira(site, ['show', 'v1.6.0'])).toMatchObject({ code: 1, stdout: '' })
  })

  it.each([['show'], ['scope']])('%s refuses two versions that read as the name, with both ids', async (sub) => {
    const site = siteWith()
    site.versions.push({ id: '110', archived: false, name: 'v1.6.0\u200b' })

    const run = await jira(site, [sub, 'v1.6.0'])

    expect([run.code, run.stdout]).toEqual([2, ''])
    expect(run.stderr).toContain('(ids 101, 110)')
  })
})

describe('milestone progress: said at each quarter, silent on any doubt, and never a failure', () => {
  const holding = (finished: number, open: number): Site => {
    const site = siteWith()
    const all = Array.from({ length: finished + open }, (_, index) => [`PROJ-${100 + index}`, issue([OPEN], index < finished ? DONE : BACKLOG)] as const)
    site.issues = Object.fromEntries(all)
    return site
  }
  const progress = (site: Site, ticket = 'PROJ-100'): Promise<Run> => jira(site, ['progress', ticket])

  it.each<[number, number, string]>([
    [3, 0, '\n◆ « v1.6.0 » is complete — 3/3.\n  Everything this release contains is merged. The next step is the cut.\n'],
    [2, 2, '\n◆ « v1.6.0 » — 2/4 closed (50%), 2 still open.\n'],
    [6, 4, ''],
    [0, 2, '']
  ])('%i finished and %i open', async (finished, open, stdout) => {
    expect(await progress(holding(finished, open))).toMatchObject({ code: 0, stdout, stderr: '' })
  })

  it('reads the ticket as it is: the index still calls it open', async () => {
    const site = holding(3, 0)
    site.indexed = { 'PROJ-100': { status: PROGRESS } }

    const run = await progress(site)

    expect(run.stdout).toContain('is complete — 3/3.')
    expect(searches(run)[0]).toMatchObject({ jql: 'project = "PROJ" AND fixVersion = 101 ORDER BY key', reconcileIssues: [20100] })
  })

  it.each<[string, (site: Site) => void]>([
    ['the ticket has no version', (site) => (site.issues['PROJ-100'].fixVersions = [])],
    ['it has two', (site) => (site.issues['PROJ-100'].fixVersions = [OPEN, NEXT])],
    ['the search does not give it', (site) => (site.onSearch = () => ({ body: { isLast: true, issues: [] } }))],
    ['Jira is busy, which is not waited for', (site) => (site.before = () => ({ gives: { status: 429, body: {}, headers: { 'retry-after': '1' } } }))],
    ['the token is refused', (site) => (site.before = () => ({ gives: 401 }))]
  ])('nothing when %s', async (_name, change) => {
    const site = holding(3, 0)
    change(site)

    const run = await progress(site)

    expect(run).toMatchObject({ code: 0, stdout: '', stderr: '' })
    expect(run.requests.length).toBeLessThan(3)
  })

  it('nothing past 500 tickets', async () => {
    const run = await progress(holding(501, 0))

    expect(run).toMatchObject({ code: 0, stdout: '', stderr: '' })
    expect(run.requests).toHaveLength(6)
  })

  it('nothing without a ticket, a key or a manifest', async () => {
    for (const [args, manifest] of [[['progress']], [['progress', '12']], [['progress', 'PROJ-9'], '{']] as [string[], unknown?][]) {
      expect(await jira(siteWith(), args, CLASSIC, manifest ?? manifestOf('solo'))).toMatchObject({ code: 0, stdout: '', stderr: '', requests: [] })
    }
  })
})

describe('the word milestone', () => {
  it('an unknown subcommand exits 2 with the words the lines look for', async () => {
    const run = await jira(siteWith(), ['frobnicate'])

    expect([run.code, run.stdout, run.requests]).toEqual([2, '', []])
    expect(run.stderr).toContain('Unknown milestone subcommand: frobnicate')
  })

  // The declaration promises every subcommand workflow-cli.sh sends: one that answered "unknown" would be read as a tool with no milestones
  it('is declared, and every subcommand of the GitHub adapter is known and in the help', async () => {
    const run = (args: string[]): Promise<Run> => runOnSite(sandbox, siteWith(), manifestOf('solo'), args)
    const github = readFileSync(path.resolve(__dirname, '../../../../scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh'), 'utf8')
    const subcommands = [...(/^cmd_milestone\(\) \{[\s\S]*?^\}/m.exec(github)?.[0] ?? '').matchAll(/^ {4}([a-z][a-z-]*)\)$/gm)].map(([, name]) => name)
    expect(subcommands).toEqual(expect.arrayContaining(['create', 'list', 'show', 'scope', 'assign', 'associate', 'of', 'open-tickets', 'readiness', 'progress']))

    expect((JSON.parse((await run(['capabilities'])).stdout) as { optional: object }).optional).toMatchObject({ milestone: ['milestone'] })
    const help = (await run(['help'])).stdout
    for (const sub of subcommands) {
      expect(help).toContain(`  milestone ${sub} `)
      const { code, stderr } = await jira(siteWith(), [sub])
      expect([sub, code]).toEqual([sub, ['list', 'progress'].includes(sub) ? 0 : 1])
      expect(stderr).not.toMatch(/unknown/i)
    }
  })

  it('no name of a version is in an argument of a command', async () => {
    for (const args of [['list'], ['show', 'v1.6.0'], ['scope', 'v1.6.0'], ['open-tickets', 'v1.6.0', '--json']]) {
      await jira(siteWith(), args)
      expect(readFileSync(path.join(sandbox.log, 'argv'), 'utf8')).not.toMatch(/v1\.\d/)
    }
  })
})
