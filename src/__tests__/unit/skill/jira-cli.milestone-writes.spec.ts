import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { eachJqCall, once } from '../../helpers/jira-jq-sweep'
import {
  allowCreations,
  allowReleases,
  buildSandbox,
  CLASSIC,
  type CreationBody,
  manifestOf,
  removeSandbox,
  runOnSite,
  type Run,
  type Sandbox,
  SCOPED,
  type Site,
  type SiteAnswer,
  type SiteEvent,
  type SiteIssue,
  siteOf
} from '../../helpers/jira-site-stub'

jest.setTimeout(300_000)

// FR-BRD-006 (#1580), slice D: the writes of a release. The site takes the four writes of allowReleases, refuses what Jira refuses, keeps an archived version on
// a ticket with a 204, and fails the run on anything else. runOnSite checks in every run that no private value came out: no `self`, `driver` or message of Jira.
let sandbox: Sandbox
const NOTES = (file = ''): string => path.join(sandbox.project, '.git/saasfoundry', file)
beforeAll(async () => {
  sandbox = await buildSandbox()
  execFileSync('git', ['init', '--quiet', sandbox.project])
})
beforeEach(() => rmSync(NOTES(), { recursive: true, force: true }))
afterAll(() => removeSandbox(sandbox))

const PROJECT = 'GET /rest/api/3/project/PROJ'
const VERSIONS = 'GET /rest/api/3/project/PROJ/versions'
const CREATE_VERSION = 'POST /rest/api/3/version'
const CREATE_TICKET = 'POST /rest/api/3/issue'
const PLACE = 'GET /rest/api/3/issue/PROJ-12?fields=fixVersions,project&failFast=true'
const PUT_PLACE = 'PUT /rest/api/3/issue/PROJ-12'
const RECORD = (id = '101'): string => `/rest/api/3/project/PROJ/properties/sf.milestone.${id}`
const WORKFLOW = '.claude/skills/sf-workflow/workflow-cli.sh'
const NEEDS = 'That takes the Jira permission Administer projects on PROJ, or Administer Jira, and a scoped token the scope manage:jira-project.'
const [OPEN, NEXT, RELEASED, OLD, OLDER] = ['101', '102', '103', '104', '105']
const [BACKLOG, DONE] = ['10001', '10007']

const issue = (fixVersions: string[], status = BACKLOG, change: Partial<SiteIssue> = {}): SiteIssue => ({
  summary: 'Sample ticket',
  status,
  type: '10011',
  labels: [],
  properties: {},
  fixVersions,
  ...change
})
/** v1.6.0 holds an open ticket, PROJ-9, and a finished one, PROJ-10. PROJ-12 is in no version. */
const siteWith = (issues: Record<string, SiteIssue> = {}): Site => {
  const site = siteOf('team-managed', 'solo')
  site.versions = [
    { id: OPEN, name: 'v1.6.0', archived: false },
    { id: NEXT, name: 'v1.7.0', archived: false },
    { id: RELEASED, name: 'v1.5.0', archived: false, released: true },
    { id: OLD, name: 'v1.4.0', archived: true, released: true },
    { id: OLDER, name: 'v1.3.0', archived: true }
  ]
  site.issues = { 'PROJ-9': issue([OPEN], BACKLOG, { summary: 'The ninth' }), 'PROJ-10': issue([OPEN], DONE, { summary: 'The tenth' }), 'PROJ-12': issue([]), ...issues }
  return allowReleases(site)
}
const jira = (site: Site, args: string[], env: Record<string, string> = {}): Promise<Run> => runOnSite(sandbox, site, manifestOf('solo'), ['milestone', ...args], { ...CLASSIC, ...env })
const writesOf = ({ requests }: Run): string[] => requests.filter((request) => !request.startsWith('GET ') && !request.endsWith('/search/jql'))
const count = ({ requests }: Run, wanted: string): number => requests.filter((request) => request === wanted).length
const bodyOf = (run: Run, index = 0): unknown => JSON.parse(JSON.parse(run.bodies[index]) as string)
const named = (site: Site, name: string): Site['versions'] => site.versions.filter((version) => version.name === name)
/** What happens to one request, the first time or each time. */
const on = (site: Site, wanted: string, event: SiteEvent, times = Infinity): Site => {
  let seen = 0
  site.before = (_call, _site, request) => (request === wanted && ++seen <= times ? event : undefined)
  return site
}
/** Everything Jira can say that leaves unknown whether the write was made. */
const LOST: [string, SiteEvent['gives']][] = [
  ['408', 408],
  ['409', 409],
  ['500', 500],
  ['503 that asks to try again', { status: 503, body: {}, headers: { 'retry-after': '1' } }],
  ['a cut connection', 'lost'],
  ['the page of a proxy', { raw: '<html></html>' }],
  ['an empty body', { raw: '' }]
]

describe('milestone create', () => {
  const CREATE = ['create', 'v1.8.0', '--due', '2028-02-29', '--description', 'The first line.\n"quoted" \\ $(x)']
  const sameAs = { name: 'v1.8.0', releaseDate: '2028-02-29', description: 'The first line.\n"quoted" \\ $(x)' }

  it('creates the version once, with its date and its description', async () => {
    const site = siteWith()

    const run = await jira(site, CREATE)

    expect(run).toMatchObject({ code: 0, stdout: '✓ Milestone "v1.8.0" created\n', stderr: '', requests: [PROJECT, VERSIONS, CREATE_VERSION] })
    expect(bodyOf(run)).toEqual({ projectId: 10100, ...sameAs })
    expect(named(site, 'v1.8.0')).toEqual([{ id: '201', archived: false, ...sameAs }])
  })

  it('sends the name alone, with a scoped token, in a project that has none', async () => {
    const site = { ...siteWith(), versions: [], issues: {} }

    const run = await jira(site, ['create', 'v0.1'], SCOPED)

    expect([run.code, bodyOf(run)]).toEqual([0, { projectId: 10100, name: 'v0.1' }])
  })

  it('--version links the page, once the milestone is there', async () => {
    const site = siteWith()

    const run = await jira(site, ['create', 'v1.8.0', '--version', 'https://example.com/page?a=1&b=2'])

    expect(run).toMatchObject({ code: 0, stdout: '✓ Milestone "v1.8.0" created\n', stderr: '' })
    expect(writesOf(run)).toEqual([CREATE_VERSION, `PUT ${RECORD('201')}`])
    expect(site.projectProperties).toEqual({ 'sf.milestone.201': { pages: ['https://example.com/page?a=1&b=2'], framed: null, acknowledged: [] } })
  })

  it.each<[string, SiteAnswer | 'lost', string]>([
    ['refused', 403, 'the milestone exists, and its page was not linked.'],
    ['not confirmed', 'lost', 'the milestone exists, and its page was not linked for sure.']
  ])('a page whose link is %s: the milestone is said to exist, and the command that ends it is given', async (_name, gives, said) => {
    const run = await jira(on(siteWith(), `PUT ${RECORD('201')}`, { gives }), ['create', 'v1.8.0', '--version', 'page-1'])

    expect([run.code, run.stdout]).toEqual([1, '✓ Milestone "v1.8.0" created\n'])
    expect(run.stderr).toContain(`Error: ${said}`)
    expect(run.stderr).toContain(`Then run: ${WORKFLOW} milestone associate <name> <page>\n`)
  })

  it.each(['v1.6.0', 'V1.6.0', 'v1.4.0', 'v1.5.0'])('%s is taken, by a version open, released or archived, whatever its capitals: exit 2 and no write', async (name) => {
    const run = await jira(siteWith(), ['create', name])

    expect(run).toMatchObject({ code: 2, stdout: '', requests: [PROJECT, VERSIONS] })
    expect(run.stderr).toContain(`a milestone named "${name}" already exists`)
    expect(run.stderr).toContain('Nothing was created.')
  })

  it.each<[string, string[], string]>([
    ['an empty look', ['create', '\u200d\u00ad'], 'the name shows nothing'],
    ['two lines', ['create', 'v1\nv2'], 'the name is not one line'],
    ['a character nobody sees', ['create', 'v1.8.0\u200b'], 'holds a character nobody sees'],
    ['a space after it', ['create', 'v1.8.0 '], 'a space at one of its ends'],
    ['256 characters', ['create', 'x'.repeat(256)], 'the name is too long'],
    ['128 emoji, which count for two', ['create', '😀'.repeat(128)], 'the name is too long: 256'],
    ['a book', ['create', 'x'.repeat(100_000)], 'the name is too long'],
    ['a day no calendar has', ['create', 'v2', '--due', '2026-02-29'], '--due must be a calendar date'],
    ['a century that is no leap year', ['create', 'v2', '--due', '2100-02-29'], '--due must be a calendar date'],
    ['a month no calendar has', ['create', 'v2', '--due', '2026-13-01'], '--due must be a calendar date'],
    ['a day 0', ['create', 'v2', '--due', '2026-12-00'], '--due must be a calendar date'],
    ['a date in words', ['create', 'v2', '--due', 'tomorrow'], '--due must be a calendar date'],
    ['a date and its line', ['create', 'v2', '--due', '2026-12-31\n'], '--due must be a calendar date'],
    ['a description of 16,385 bytes', ['create', 'v2', '--description', 'é'.repeat(8192) + 'x'], 'longer than the 16384 bytes'],
    ['a page of two lines', ['create', 'v2', '--version', 'a\nb'], 'the page is not one line']
  ])('refuses %s with exit 2, before any call', async (_name, args, said) => {
    const run = await jira(siteWith(), args)

    expect(run).toMatchObject({ code: 2, stdout: '', requests: [] })
    expect(run.stderr).toContain(said)
    expect(run.stderr).toContain('Nothing was created.')
  })

  it('takes a description of 16,384 bytes', async () => {
    expect((await jira(siteWith(), ['create', 'v2', '--description', 'é'.repeat(8192)])).code).toBe(0)
  })

  it.each([[['create']], [['create', '--due']], [['create', 'v2', '--due']], [['create', 'v2', '--due', '--version']], [['create', 'v2', 'v3']], [['create', 'v2', '--state', 'open']]])(
    'a wrong usage: %j',
    async (args) => {
      expect(await jira(siteWith(), args)).toMatchObject({ code: 1, stdout: '', requests: [], stderr: expect.stringContaining('usage: ') })
    }
  )

  it('a name somebody took meanwhile is exit 2, told by the name of the field and not by the message', async () => {
    const site = siteWith()
    site.before = (_call, { versions }, request) => void (request === CREATE_VERSION && versions.push({ id: '150', archived: false, name: 'V1.8.0' }))

    const run = await jira(site, CREATE)

    expect([run.code, run.stdout, count(run, CREATE_VERSION)]).toEqual([2, '', 1])
    expect(run.stderr).toContain('Error: the milestone was not created.')
    expect(named(site, 'v1.8.0')).toEqual([])
  })

  it.each([401, 403, 404])('%i: not created, and the permission is named', async (gives) => {
    const run = await jira(on(siteWith(), CREATE_VERSION, { gives }), CREATE)

    expect([run.code, run.stdout, count(run, CREATE_VERSION)]).toEqual([1, '', 1])
    expect(run.stderr).toContain('Error: the milestone was not created.')
    expect(run.stderr).toContain(NEEDS)
  })

  it('429 says that nothing was done: it is sent again 3 times, then given up as not created', async () => {
    const busy = { gives: { status: 429, body: {}, headers: { 'retry-after': '1' } } }
    const run = await jira(on(siteWith(), CREATE_VERSION, busy), CREATE)
    expect([run.code, run.stdout, count(run, CREATE_VERSION)]).toEqual([1, '', 4])
    expect(run.stderr).toContain('Error: the milestone was not created.')

    const site = on(siteWith(), CREATE_VERSION, busy, 1)
    expect((await jira(site, CREATE)).code).toBe(0)
    expect(named(site, 'v1.8.0')).toHaveLength(1)
  })

  describe.each(LOST)('an answer that is lost: %s', (_name, gives) => {
    it('the version is there as it was sent: created, and sent once', async () => {
      const site = on(siteWith(), CREATE_VERSION, { applied: true, gives })

      const run = await jira(site, CREATE)

      expect(run).toMatchObject({ code: 0, stdout: '✓ Milestone "v1.8.0" created\n', stderr: expect.stringContaining('Notice: Jira did not confirm the creation') })
      expect([count(run, CREATE_VERSION), named(site, 'v1.8.0').length]).toEqual([1, 1])
    })

    it('it is not there: that is said, with the command that looks for it', async () => {
      const run = await jira(on(siteWith(), CREATE_VERSION, { gives }), CREATE)

      expect([run.code, run.stdout, count(run, CREATE_VERSION)]).toEqual([1, '', 1])
      expect(run.stderr).toContain('Error: it is not known whether the milestone was created.')
      expect(run.stderr).toContain(`Then run: ${WORKFLOW} milestone list --state all\n`)
    })

    it('another one took the name: it is not said to be this one', async () => {
      const site = siteWith()
      site.before = (_call, { versions }, request) => {
        if (request !== CREATE_VERSION) return undefined
        versions.push({ id: '150', archived: false, name: 'v1.8.0', releaseDate: '2027-01-01' })
        return { gives }
      }

      const run = await jira(site, CREATE)

      expect([run.code, run.stdout]).toEqual([1, ''])
      expect(run.stderr).toContain('Error: "v1.8.0" exists, and it may not be the milestone this command sent.')
    })
  })

  it.each([[VERSIONS], ['GET /rest/api/3/version/201']])('a lost answer, then %s that fails: not known', async (read) => {
    const site = siteWith()
    let sent = false
    site.before = (_call, _site, request) => {
      if (request === CREATE_VERSION) return (sent = true) && { applied: true, gives: 'lost' }
      return sent && request === read ? { gives: 500 } : undefined
    }

    const run = await jira(site, CREATE)

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('Error: it is not known whether the milestone was created.')
  })

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('%s while it waits: not known, and the script says so', async (signal) => {
    const run = await jira(on(siteWith(), CREATE_VERSION, { applied: true, gives: signal }), CREATE)

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('Error: it is not known whether the milestone was created.\nCause: interrupted\n')
  })

  it.each([
    [PROJECT, 404],
    [PROJECT, 500],
    [VERSIONS, 401],
    [VERSIONS, 503]
  ])('%s that gets %i: exit 1, and nothing is sent', async (read, status) => {
    const site = siteWith()
    site.answers = { [read]: status }

    const run = await jira(site, CREATE)

    expect([run.code, run.stdout, writesOf(run)]).toEqual([1, '', []])
  })
})

describe('milestone assign', () => {
  const assign = (site: Site, name = 'v1.6.0', env?: Record<string, string>): Promise<Run> => jira(site, ['assign', 'PROJ-12', name], env)
  const holding = (...fixVersions: string[]): Site => siteWith({ 'PROJ-12': issue(fixVersions) })
  const held = (site: Site): string[] | undefined => site.issues['PROJ-12'].fixVersions
  const SAID = '✓ PROJ-12 → milestone "v1.6.0"\n'

  it.each<[string, string[]]>([
    ['none', []],
    ['another one, which it leaves', [NEXT]]
  ])('from %s: sets the whole field by the id, reads it back, and notes the ticket for open-tickets', async (_name, before) => {
    const site = holding(...before)

    const run = await assign(site)

    expect(run).toMatchObject({ code: 0, stdout: SAID, stderr: '', requests: [VERSIONS, PLACE, PUT_PLACE, PLACE] })
    expect(bodyOf(run)).toEqual({ fields: { fixVersions: [{ id: OPEN }] } })
    expect(held(site)).toEqual([OPEN])
    expect(readFileSync(NOTES('jira-created'), 'utf8')).toMatch(/^20012 PROJ-12 \d+\n$/)

    // The index does not know it yet, and it is listed all the same
    site.indexed = { 'PROJ-12': { fixVersions: before } }
    expect((await jira(site, ['open-tickets', 'v1.6.0'])).stdout).toBe('PROJ-9\tThe ninth\nPROJ-12\tSample ticket\n')
  })

  it('in it already: the same words, and no write', async () => {
    expect(await assign(holding(OPEN), 'v1.6.0', SCOPED)).toMatchObject({ code: 0, stdout: SAID, stderr: '', requests: [VERSIONS, PLACE] })
  })

  it('a released one is taken, with a notice', async () => {
    const site = holding()

    expect(await assign(site, 'v1.5.0')).toMatchObject({ code: 0, stdout: '✓ PROJ-12 → milestone "v1.5.0"\n', stderr: 'Notice: "v1.5.0" is released already.\n' })
    expect(held(site)).toEqual([RELEASED])
  })

  it.each([[[OLD]], [[OLD, NEXT]], [[OLD, OPEN]]])('an archived one that Jira keeps does not count beside the new one: %j', async (before) => {
    const site = holding(...before)

    const run = await assign(site)

    expect(run).toMatchObject({ code: 0, stdout: SAID, stderr: 'Notice: Jira keeps the archived "v1.4.0" on PROJ-12. It does not count beside another milestone.\n' })
    expect(held(site)).toEqual([OLD, OPEN])
    expect((await jira(site, ['of', 'PROJ-12'])).stdout).toBe('v1.6.0\n')
  })

  it.each<[string, string[]]>([
    ['two', [OPEN, NEXT]],
    ['an open one and a released one', [RELEASED, OPEN]],
    ['several archived ones', [OLD, OLDER]]
  ])('a ticket that has %s is refused with exit 2, and nothing is written', async (_name, before) => {
    const site = holding(...before)

    const run = await assign(site)

    expect([run.code, run.stdout, writesOf(run), held(site)]).toEqual([2, '', [], before])
    expect(run.stderr).toContain('PROJ-12 has several Fix versions')
  })

  it.each([[[]], [[OLD]]])('an archived version is refused with exit 2, whatever the ticket holds: %j', async (before) => {
    const run = await assign(holding(...before), 'v1.4.0')

    expect(run).toMatchObject({ code: 2, stdout: '', requests: [VERSIONS] })
    expect(run.stderr).toContain('the milestone "v1.4.0" is archived')
  })

  it('a name that is not there is exit 1, and two that read as it exit 2', async () => {
    expect(await assign(holding(), 'v9')).toMatchObject({ code: 1, stdout: '', requests: [VERSIONS] })
    const site = holding()
    site.versions.push({ id: '110', archived: false, name: 'v1.6.0\u200b' })
    expect(await assign(site)).toMatchObject({ code: 2, stdout: '', requests: [VERSIONS] })
  })

  // Jira keeps an archived version and answers 200 all the same: only the ticket says what became of it
  it.each<[string, (ticket: SiteIssue) => void]>([
    ['nothing', (ticket) => (ticket.fixVersions = [NEXT])],
    ['an empty field', (ticket) => (ticket.fixVersions = [])],
    ['one more', (ticket) => (ticket.fixVersions = [OPEN, NEXT])],
    ['an archived one alone', (ticket) => (ticket.fixVersions = [OLD])]
  ])('a good answer that changed %s is a failure', async (_name, change) => {
    const site = holding(NEXT)
    site.writes[PUT_PLACE] = (_body, { issues }) => (change(issues['PROJ-12']), 204)

    const run = await assign(site)

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('Error: it is not known whether PROJ-12 was put in the milestone.')
    expect(run.stderr).toContain('Running the command again is safe.')
  })

  it.each(LOST.slice(0, 5))('a lost answer (%s): what is read back decides, and the write is sent once', async (_name, gives) => {
    const made = await assign(on(holding(), PUT_PLACE, { applied: true, gives }))
    expect([made.code, made.stdout, count(made, PUT_PLACE)]).toEqual([0, SAID, 1])

    const lost = await assign(on(holding(), PUT_PLACE, { gives }))
    expect([lost.code, lost.stdout, count(lost, PUT_PLACE)]).toEqual([1, '', 1])
  })

  it.each([400, 401, 403, 404])('%i: not in the milestone, and that is said', async (gives) => {
    const run = await assign(on(holding(), PUT_PLACE, { gives }))

    expect([run.code, run.stdout, count(run, PUT_PLACE)]).toEqual([1, '', 1])
    expect(run.stderr).toContain('Error: PROJ-12 was not put in the milestone.')
  })

  it('a clone whose list cannot be written still assigns, with a notice', async () => {
    mkdirSync(NOTES('jira-created'), { recursive: true })
    const site = holding()

    expect(await assign(site)).toMatchObject({ code: 0, stdout: SAID, stderr: expect.stringContaining('PROJ-12 could not be noted in the Git folder of this clone') })
  })

  it.each([[['assign']], [['assign', 'PROJ-12']], [['assign', 'PROJ-12', '']], [['assign', '12', 'v1.6.0']], [['assign', 'OTHER-1', 'v1.6.0']], [['assign', 'PROJ-12', 'v1.6.0', 'x']]])(
    'refuses %j before any call',
    async (args) => {
      expect(await jira(siteWith(), args)).toMatchObject({ code: 1, stdout: '', requests: [] })
    }
  )
})

describe('milestone associate', () => {
  const associate = (site: Site, page = 'srs/v1.6.0.md'): Promise<Run> => jira(site, ['associate', 'v1.6.0', page])
  const PUT = `PUT ${RECORD()}`

  it('links a page, then a second one, and keeps what the record holds beside', async () => {
    const site = siteWith()
    site.projectProperties = { [`sf.milestone.${OPEN}`]: { framed: 4, later: { x: 1 }, acknowledged: [{ at: 'x', open: 1, reason: 'y' }] } }

    expect(await associate(site)).toMatchObject({ code: 0, stdout: '✓ "v1.6.0" now carries srs/v1.6.0.md\n', stderr: '', requests: [VERSIONS, `GET ${RECORD()}`, PUT, `GET ${RECORD()}`] })
    expect((await associate(site, 'https://example.com/$(x)')).code).toBe(0)

    expect(site.projectProperties[`sf.milestone.${OPEN}`]).toEqual({
      framed: 4,
      later: { x: 1 },
      acknowledged: [{ at: 'x', open: 1, reason: 'y' }],
      pages: ['srs/v1.6.0.md', 'https://example.com/$(x)']
    })
    expect((await jira(site, ['show', 'v1.6.0'])).stdout).toContain('SRS pages: srs/v1.6.0.md, https://example.com/$(x)\n')
  })

  it('a page that is there already is written by nobody', async () => {
    const site = siteWith()
    site.projectProperties = { [`sf.milestone.${OPEN}`]: { pages: ['srs/v1.6.0.md'] } }

    const run = await associate(site)

    expect(run).toMatchObject({ code: 0, stdout: '"v1.6.0" is already associated with srs/v1.6.0.md\n', stderr: '' })
    expect(writesOf(run)).toEqual([])
  })

  it('without the permission: exit 1, and the permission is named', async () => {
    const site = siteWith()
    site.permissions.ADMINISTER_PROJECTS = false

    const run = await associate(site)

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('Error: the page was not linked to the milestone.')
    expect(run.stderr).toContain(NEEDS)
  })

  it('another run that wrote at the same time is found when the record is read back', async () => {
    const site = siteWith()
    site.writes[PUT] = (_body, current) => ((current.projectProperties = { [`sf.milestone.${OPEN}`]: { pages: ['another'] } }), 200)

    const run = await associate(site)

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('another run may have written at the same time')
  })

  it('a record that is full is refused, and stays', async () => {
    const site = siteWith()
    const full = { pages: Array.from({ length: 40 }, (_, index) => `${index}${'x'.repeat(815)}`), framed: null, acknowledged: [] }
    site.projectProperties = { [`sf.milestone.${OPEN}`]: full }

    const run = await associate(site)

    expect([run.code, run.stdout, writesOf(run)]).toEqual([1, '', []])
    expect(run.stderr).toContain('would be longer than the 32768 characters Jira takes')
  })

  it.each([401, 403, 500])('a record that cannot be read (%i) is written over by nobody', async (status) => {
    const site = siteWith()
    site.answers = { [`GET ${RECORD()}`]: status }

    const run = await associate(site)

    expect([run.code, run.stdout, writesOf(run)]).toEqual([1, '', []])
  })
})

describe('milestone readiness', () => {
  const finished = (): Site => siteWith({ 'PROJ-9': issue([OPEN], DONE) })
  const recorded = (site: Site): Record<string, unknown> | undefined => site.projectProperties?.[`sf.milestone.${OPEN}`] as Record<string, unknown> | undefined
  const framed = (size: number, site = siteWith()): Site => ({ ...site, projectProperties: { [`sf.milestone.${OPEN}`]: { framed: size } } })
  const WHY = 'Moved: "see" $(x)'

  it('an open ticket: exit 2, and the size is saved the first time', async () => {
    const site = siteWith()

    const run = await jira(site, ['readiness', 'v1.6.0'])

    expect([run.code, run.stdout]).toEqual([
      2,
      '\nRelease readiness — v1.6.0\n\n  1/2 closed (50%)\n  framed at 2 tickets — drift will be reported from here on\n\n  Still open:\n    PROJ-9  The ninth\n\n'
    ])
    expect(run.stderr).toContain('1 ticket(s) still open in "v1.6.0".')
    expect(run.stderr).toContain(`${WORKFLOW} milestone readiness <name> --acknowledge "<reason>"`)
    expect(recorded(site)).toEqual({ pages: [], framed: 2, acknowledged: [] })
  })

  it('all closed: exit 0', async () => {
    const run = await jira(framed(2, finished()), ['readiness', 'v1.6.0'])

    expect(run).toMatchObject({
      code: 0,
      stderr: '',
      stdout: '\nRelease readiness — v1.6.0\n\n  2/2 closed (100%)\n  scope unchanged since it was framed (2)\n\n✓ Everything in "v1.6.0" is closed.\n\n'
    })
    expect(writesOf(run)).toEqual([])
  })

  it.each([
    [1, 'scope grew: framed at 1, now 2 (+1)'],
    [5, 'scope shrank: framed at 5, now 2 (-3)']
  ])('framed at %i: the drift is told, and the size stays', async (size, said) => {
    const site = framed(size)

    expect((await jira(site, ['readiness', 'v1.6.0'])).stdout).toContain(said)
    expect(recorded(site)).toEqual({ framed: size })
  })

  it('no ticket: exit 2, never "all is closed"', async () => {
    const run = await jira(siteWith(), ['readiness', 'v1.7.0'])

    expect([run.code, writesOf(run)]).toEqual([2, []])
    expect(run.stdout).toContain('This milestone holds nothing yet.')
  })

  it('the size that cannot be saved is a notice, and the answer stays', async () => {
    for (const [site, code] of [
      [finished(), 0],
      [siteWith(), 2]
    ] as const) {
      site.permissions.ADMINISTER_PROJECTS = false
      const run = await jira(site, ['readiness', 'v1.6.0'])
      expect(run.code).toBe(code)
      expect(run.stdout).not.toContain('framed')
      expect(run.stderr).toContain('Notice: the number of tickets was not saved')
      expect(run.stderr).toContain(NEEDS)
    }
  })

  it('--acknowledge records when, how many and why, then exits 0', async () => {
    const site = siteWith()

    const run = await jira(site, ['readiness', 'v1.6.0', '--acknowledge', WHY])

    expect(run).toMatchObject({ code: 0, stderr: '' })
    expect(run.stdout).toContain(`✓ Acknowledged: 1 ticket(s) left open — ${WHY}\n`)
    expect(recorded(site)).toEqual({ pages: [], framed: 2, acknowledged: [{ at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/), open: 1, reason: WHY }] })
    // It is no pass for the next one
    expect((await jira(site, ['readiness', 'v1.6.0'])).code).toBe(2)
  })

  it('with nothing left open, there is nothing to acknowledge', async () => {
    const site = framed(2, finished())

    expect((await jira(site, ['readiness', 'v1.6.0', '--acknowledge', WHY])).stdout).not.toContain('Acknowledged')
    expect(recorded(site)).toEqual({ framed: 2 })
  })

  it.each<[string, SiteEvent]>([
    ['refused', { gives: 403 }],
    ['refused as if the project was not there', { gives: 404 }],
    ['lost', { gives: 'lost' }],
    ['answered 500', { gives: 500 }],
    ['answered 503', { gives: { status: 503, body: {}, headers: { 'retry-after': '1' } } }]
  ])('a reason whose write is %s is not recorded: exit 1, and no acknowledgement', async (_name, event) => {
    const site = on(siteWith(), `PUT ${RECORD()}`, event)

    const run = await jira(site, ['readiness', 'v1.6.0', '--acknowledge', WHY])

    expect([run.code, run.stdout, count(run, `PUT ${RECORD()}`)]).toEqual([1, '', 1])
    expect(run.stderr).toContain('so the release is not acknowledged.')
    expect(recorded(site)).toBeUndefined()
  })

  it('a good answer to a reason Jira does not hold is exit 1 too', async () => {
    const site = siteWith()
    site.writes[`PUT ${RECORD()}`] = () => 200

    const run = await jira(site, ['readiness', 'v1.6.0', '--acknowledge', WHY])

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('so the release is not acknowledged.')
  })

  it.each([401, 404, 500, 503])('tickets that cannot be read (%i) are exit 1, with nothing on stdout and nothing written', async (status) => {
    for (const args of [[], ['--acknowledge', WHY]]) {
      const site = finished()
      site.answers = { 'POST /rest/api/3/search/jql': status }
      const run = await jira(site, ['readiness', 'v1.6.0', ...args])
      expect([run.code, run.stdout, writesOf(run)]).toEqual([1, '', []])
    }
  })

  it.each<[string[], number]>([
    [['readiness'], 1],
    [['readiness', 'v1.6.0', '--acknowledge'], 1],
    [['readiness', 'v1.6.0', '--acknowledge', ''], 1],
    [['readiness', 'v1.6.0', '--force'], 1],
    [['readiness', 'v1.6.0', '--acknowledge', ' \t'], 2],
    [['readiness', 'v1.6.0', '--acknowledge', 'x'.repeat(1001)], 2]
  ])('refuses %j before any call', async (args, code) => {
    expect(await jira(siteWith(), args)).toMatchObject({ code, stdout: '', requests: [] })
  })
})

// A ticket is born in its version: until it is known what became of a creation, the release may hold a ticket nobody sees
describe('a creation of this clone that got no answer', () => {
  const NUMBER = 'ab'.repeat(16)
  const waiting = (age = 5): void => {
    mkdirSync(NOTES('jira-sent'), { recursive: true })
    writeFileSync(NOTES(`jira-sent/${NUMBER}`), `${Math.floor(Date.now() / 1000) - age}\n`)
  }
  const complete = (): Site => siteWith({ 'PROJ-9': issue([OPEN], DONE) })

  it.each([[['open-tickets', 'v1.6.0', '--json']], [['scope', 'v1.6.0']], [['readiness', 'v1.6.0']], [['readiness', 'v1.6.0', '--acknowledge', 'why']]])(
    '%j waits: exit 1, nothing on stdout',
    async (args) => {
      waiting()

      const run = await jira(complete(), args)

      expect([run.code, run.stdout, writesOf(run)]).toEqual([1, '', []])
      expect(run.stderr).toContain('Jira did not say whether it created a ticket this clone just sent')
      expect(run.stderr).toContain('This is a failure, not an empty list.')
    }
  )

  it('found under its number, its ticket is listed', async () => {
    waiting()
    const site = complete()
    const born = new Date().toISOString().replace('Z', '+0000')
    site.issues['PROJ-13'] = issue([OPEN], BACKLOG, { summary: 'The lost one', created: born, properties: { sf: { type: 'sf-story', create: NUMBER } } })

    expect(await jira(site, ['open-tickets', 'v1.6.0'])).toMatchObject({ code: 0, stdout: 'PROJ-13\tThe lost one\n' })
  })

  it('believed not to exist after 15 minutes', async () => {
    waiting(3600)

    expect(await jira(complete(), ['open-tickets', 'v1.6.0'])).toMatchObject({ code: 0, stdout: '' })
  })

  it('progress does not say that the release is complete, for that, nor for a ticket only Jira counts', async () => {
    waiting()
    expect(await jira(complete(), ['progress', 'PROJ-9'])).toMatchObject({ code: 0, stdout: '', stderr: '' })
    rmSync(NOTES('jira-sent'), { recursive: true })
    expect(await jira({ ...complete(), counted: { [OPEN]: 3 } }, ['progress', 'PROJ-9'])).toMatchObject({ code: 0, stdout: '', stderr: '' })
    expect((await jira(complete(), ['progress', 'PROJ-9'])).stdout).toContain('is complete')
  })
})

describe('a ticket created in a milestone', () => {
  /** PROJ-12 is the parent, and the next key is PROJ-13. */
  const siteFor = (options?: Parameters<typeof allowCreations>[1]): Site => allowReleases(allowCreations(siteWith(), options), ['PROJ-13'])
  const create = (site: Site, args: string[], env: Record<string, string> = {}): Promise<Run> => runOnSite(sandbox, site, manifestOf('solo'), args, { ...CLASSIC, SF_WORKFLOW_ROUTED: args[0], ...env })
  const TASK = ['create-ticket', 'task', 'Sample']
  const CHILD = ['create-subtask', 'PROJ-12', 'Sample']
  const INHERITED = (name = 'v1.6.0'): Record<string, string> => ({ SF_TICKET_MILESTONE: name })
  const born = (site: Site): string[] | undefined => site.issues['PROJ-13']?.fixVersions
  const PLACED = '✓ PROJ-13 → milestone "v1.6.0"'

  it.each<[string, string[], string]>([
    ['a ticket', [...TASK, '--milestone', 'v1.6.0'], '✓ Ticket PROJ-13 created\n'],
    ['a child', [...CHILD, '--milestone=v1.6.0'], '✓ Subtask PROJ-13 linked to parent PROJ-12\n']
  ])('%s: the version goes with the creation, and is read back', async (_name, args, said) => {
    const site = siteFor()

    const run = await create(site, args)

    expect(run).toMatchObject({ code: 0, stdout: `${said}${PLACED}\n`, stderr: '' })
    expect((bodyOf(run) as CreationBody).fields.fixVersions).toEqual([{ id: OPEN }])
    expect(run.requests.slice(-2)).toEqual([CREATE_TICKET, expect.stringContaining('PROJ-13?fields=issuetype,parent,status,labels,fixVersions')])
    expect(born(site)).toEqual([OPEN])
    // The index does not know the ticket, and the release does not look finished
    expect((await jira(site, ['open-tickets', 'v1.6.0'])).stdout).toContain('PROJ-13\t')
  })

  it('a child takes the one of its parent, and its own when one is named', async () => {
    const taken = siteFor()
    expect(await create(taken, CHILD, INHERITED())).toMatchObject({ code: 0, stdout: `✓ Subtask PROJ-13 linked to parent PROJ-12\n${PLACED} (inherited from PROJ-12)\n`, stderr: '' })
    expect(born(taken)).toEqual([OPEN])

    const own = siteFor()
    expect((await create(own, [...CHILD, '--milestone', 'v1.7.0'], INHERITED())).code).toBe(0)
    expect(born(own)).toEqual([NEXT])
  })

  it('--json gives the ticket alone, and a ticket that is no child inherits nothing', async () => {
    expect(await create(siteFor(), [...CHILD, '--json'], INHERITED())).toMatchObject({ code: 0, stdout: '{"ticket":"PROJ-13","url":null}\n' })
    const site = siteFor()
    expect((await create(site, TASK, INHERITED())).stdout).toBe('✓ Ticket PROJ-13 created\n')
    expect(born(site)).toBeUndefined()
  })

  it('a released one is taken, with a notice', async () => {
    expect(await create(siteFor(), [...TASK, '--milestone', 'v1.5.0'])).toMatchObject({ code: 0, stderr: 'Notice: "v1.5.0" is released already.\n' })
  })

  it.each<[string, string, string]>([
    ['is not there', 'v9', 'no milestone named "v9"'],
    ['is archived', 'v1.4.0', 'the milestone "v1.4.0" is archived'],
    ['has other capitals', 'V1.6.0', 'write it that way']
  ])('one that %s: named, exit 2 and nothing created; inherited, created without it and said', async (_name, name, said) => {
    const site = siteFor()
    const named = await create(site, [...TASK, '--milestone', name])
    expect([named.code, named.stdout, writesOf(named)]).toEqual([2, '', []])
    expect(named.stderr).toContain('Error: Nothing was created.')
    expect(named.stderr).toContain(said)

    const inherited = await create(site, CHILD, INHERITED(name))
    expect([inherited.code, inherited.stdout, born(site)]).toEqual([0, '✓ Subtask PROJ-13 linked to parent PROJ-12\n', undefined])
    expect(inherited.stderr).toContain('Notice: the new ticket takes no milestone from its parent PROJ-12')
    expect(inherited.stderr).toContain(said)
    expect(inherited.stderr).toContain(`${WORKFLOW} milestone assign <ticket> <name>`)
  })

  it('versions that cannot be read: named, exit 1 and nothing created; inherited, created without it and said', async () => {
    const site = siteFor()
    site.answers = { [VERSIONS]: 500 }

    const named = await create(site, [...TASK, '--milestone', 'v1.6.0'])
    expect([named.code, named.stdout, writesOf(named)]).toEqual([1, '', []])
    expect(named.stderr).toContain('Error: Nothing was created.')
    expect(await create(site, CHILD, INHERITED())).toMatchObject({ code: 0, stderr: expect.stringContaining('takes no milestone from its parent') })
  })

  it('Jira made the ticket without it: exit 1, and the command that ends it', async () => {
    for (const [args, env] of [
      [[...TASK, '--milestone', 'v1.6.0'], {}],
      [CHILD, INHERITED()]
    ] as [string[], Record<string, string>][]) {
      const run = await create(siteFor({ change: (ticket) => delete ticket.fixVersions }), args, env)
      expect([run.code, run.stdout.includes('milestone')]).toEqual([1, false])
      expect(run.stderr).toContain('it is not in the milestone "v1.6.0"')
      expect(run.stderr).toContain(`Run: ${WORKFLOW} milestone assign PROJ-13 <name>`)
      expect(run.stderr).toContain('Do not create it again.')
    }
  })

  describe('a create screen without the Fix versions', () => {
    it('named: exit 1, nothing created, and the way round it', async () => {
      const site = siteFor({ offScreen: true })

      const run = await create(site, [...TASK, '--milestone', 'v1.6.0'])

      expect([run.code, run.stdout, count(run, CREATE_TICKET), Object.keys(site.issues)]).toEqual([1, '', 1, ['PROJ-9', 'PROJ-10', 'PROJ-12']])
      expect(run.stderr).toContain('Create the ticket without --milestone')
      expect(run.stderr).not.toContain('Then run the command again')
    })

    it('inherited: created once without it, then put in it', async () => {
      const site = siteFor({ offScreen: true })

      const run = await create(site, CHILD, INHERITED())

      expect(run).toMatchObject({ code: 0, stdout: expect.stringContaining(`${PLACED} (inherited from PROJ-12)`), stderr: '' })
      expect([born(site), Object.keys(site.issues)]).toEqual([[OPEN], ['PROJ-9', 'PROJ-10', 'PROJ-12', 'PROJ-13']])
    })

    it('inherited, and refused afterwards too: the ticket is there, and that is said', async () => {
      const site = on(siteFor({ offScreen: true }), 'PUT /rest/api/3/issue/PROJ-13', { gives: 403 })

      const run = await create(site, CHILD, INHERITED())

      expect([run.code, run.stdout]).toEqual([0, '✓ Subtask PROJ-13 linked to parent PROJ-12\n'])
      expect(run.stderr).toContain('did not confirm it afterwards')
    })
  })

  it('a creation whose answer is lost holds the release until its ticket is found', async () => {
    const site = on(siteFor(), CREATE_TICKET, { gives: 'lost' })
    site.issues['PROJ-9'].status = DONE

    expect((await create(site, [...TASK, '--milestone', 'v1.6.0'])).code).toBe(1)
    site.before = undefined
    expect(await jira(site, ['open-tickets', 'v1.6.0', '--json'])).toMatchObject({ code: 1, stdout: '' })
  })
})

describe('what holds for every write', () => {
  const HOSTILE = '"; $(touch hacked) `x` \\ v1.6.0 %s'
  const WRITES: [string, number, string[]][] = [
    ['create', 20, ['create', 'v1.8.0', '--due', '2026-12-31', '--description', 'Text', '--version', 'page-1']],
    ['assign', 11, ['assign', 'PROJ-12', 'v1.6.0']],
    ['associate', 12, ['associate', 'v1.6.0', 'page-1']],
    ['readiness', 28, ['readiness', 'v1.6.0', '--acknowledge', 'why']]
  ]

  describe.each(WRITES)('%s: a call of jq that breaks never says that it is done when it is not', (_name, calls, args) => {
    const state = ({ versions, issues, projectProperties }: Site): string => JSON.stringify([versions, issues, projectProperties]).replace(/\d\d:\d\d:\d\dZ/g, '')
    const whole = once(async () => {
      const site = siteWith()
      const { jqCalls, stdout } = await jira(site, args)
      return { jqCalls, stdout, state: state(site) }
    })
    describe.each(['0', '5'])('with exit %s', (code) => {
      eachJqCall({
        calls,
        count: async () => (await whole()).jqCalls,
        check: async (call) => {
          const { stdout, state: wanted } = await whole()
          rmSync(NOTES(), { recursive: true, force: true })
          const current = siteWith()
          const run = await jira(current, args, { BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: code })
          if (run.code === 0) expect([run.stdout, state(current)]).toEqual([stdout, wanted])
          else expect(run.stderr).not.toBe('')
        }
      })
    })
  })

  it('a name, a page and a reason that a shell or jq would read are kept as they are, in no argument and in no suggested command', async () => {
    const site = siteWith()
    for (const args of [
      ['create', HOSTILE, '--version', HOSTILE, '--description', HOSTILE],
      ['assign', 'PROJ-12', HOSTILE],
      ['associate', HOSTILE, `${HOSTILE}2`],
      ['readiness', HOSTILE, '--acknowledge', HOSTILE]
    ]) {
      const run = await jira(site, args)
      expect([args[0], run.code, run.stderr]).toEqual([args[0], 0, ''])
      expect(readFileSync(path.join(sandbox.log, 'argv'), 'utf8')).not.toContain('hacked')
    }
    expect(named(site, HOSTILE)).toHaveLength(1)
    expect(site.projectProperties?.['sf.milestone.201']).toMatchObject({ pages: [HOSTILE, `${HOSTILE}2`], acknowledged: [{ open: 1, reason: HOSTILE }] })
  })
})
