import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { eachJqCall } from '../../helpers/jira-jq-sweep'
import {
  allowCreations,
  allowLinks,
  buildSandbox,
  CLASSIC,
  issueId,
  type Kind,
  manifestOf,
  removeSandbox,
  runOnSite,
  type Run,
  type Sandbox,
  type SearchBody,
  type Site,
  type SiteAnswer,
  type SiteEvent,
  type SiteIssue,
  siteOf
} from '../../helpers/jira-site-stub'

jest.setTimeout(300_000)

// FR-BRD-005 (#1579), slice 4: what `sf srs spawn` reads on a Jira board, and the parent of a ticket. The search of the site answers with what its index
// holds (`indexed`), which is late, and every write but the ones a spec allows fails the run.
let sandbox: Sandbox
const NOTES = (): string => path.join(sandbox.project, '.git/saasfoundry')
const SENT = (): string => path.join(NOTES(), 'jira-sent')
beforeAll(async () => {
  sandbox = await buildSandbox()
  execFileSync('git', ['init', '--quiet', sandbox.project])
})
beforeEach(() => rmSync(NOTES(), { recursive: true, force: true }))
afterAll(() => removeSandbox(sandbox))

const CREATE = 'POST /rest/api/3/issue'
const SEARCH = 'POST /rest/api/3/search/jql'
const EPIC = '10010'
const STORY = '10011'
const TASK = '10012'
const SUBTASK = '10014'
const OTHER = '10042'
const DONE = '10007'
const PAGE = 'https://www.notion.so/FR-BRD-005-Tickets-0123456789abcdef0123456789abcdef'

/** A description with a paragraph for each text; one that starts with http is a link. */
const doc = (...texts: string[]): unknown => ({
  version: 1,
  type: 'doc',
  content: texts.map((text) => ({
    type: 'paragraph',
    content: [text.startsWith('http') ? { type: 'text', text: 'the page', marks: [{ type: 'link', attrs: { href: text } }] } : { type: 'text', text }]
  }))
})
const issue = (type: string, change: Partial<SiteIssue> = {}): SiteIssue => ({ summary: 'Earlier ticket', status: '10001', type, labels: [], properties: {}, ...change })
/** PROJ-4 is an Epic with a child that names no FR (PROJ-5), whose sub-task is PROJ-6. PROJ-12 is a ticket on its own. The next key is PROJ-13. */
const siteWith = (issues: Record<string, SiteIssue> = {}, kind: Kind = 'team-managed'): Site => {
  const site = siteOf(kind, 'solo')
  site.issues = {
    'PROJ-4': issue(EPIC, { summary: 'The version' }),
    'PROJ-5': issue(STORY, { parent: 'PROJ-4' }),
    'PROJ-6': issue(SUBTASK, { parent: 'PROJ-5' }),
    'PROJ-12': issue(TASK),
    ...issues
  }
  return site
}
const FR = ['--fr', `FR-BRD-005=${PAGE}`]
const jira = (site: Site, args: string[], env: Record<string, string> = {}): Promise<Run> => runOnSite(sandbox, site, manifestOf('solo'), args, { ...CLASSIC, ...env })
const inspect = (site: Site, parent = 'PROJ-4', ...more: string[]): Promise<Run> => jira(site, ['inspect-srs-tickets', parent, ...FR, ...more])
const create = (site: Site, args: string[]): Promise<Run> => jira(allowCreations(site), args, { SF_WORKFLOW_ROUTED: args[0] })
const listed = (run: Run): Record<string, unknown>[] => JSON.parse(run.stdout) as Record<string, unknown>[]
const numbers = (run: Run): unknown[] => listed(run).map(({ number }) => number)
const searches = (run: Run): SearchBody[] => run.bodies.map((body) => JSON.parse(JSON.parse(body) as string) as SearchBody).filter(({ jql }) => jql !== undefined)
const FAILED = 'This is a failure, not an empty list: create no ticket for them.'
const holding = (change: Partial<SiteIssue> = {}): SiteIssue => issue(STORY, { summary: 'FR-BRD-005: Tickets', description: doc('Deliver it.', PAGE), ...change })

describe('inspect-srs-tickets: what already holds an FR', () => {
  it('gives the children of the parent and every ticket that names the FR, as the GitHub adapter does', async () => {
    const site = siteWith({
      'PROJ-7': holding({ parent: 'PROJ-4', properties: { sf: { type: 'sf-story' } } }),
      'PROJ-8': issue(TASK, { summary: 'By its page', description: doc(`See ${PAGE}.`, 'and fr-brd-005 here'), status: DONE }),
      'PROJ-9': issue(EPIC, { summary: 'Another version', description: doc('FR-BRD-005', 'FR-BRD-0051 too'), status: '10099' })
    })

    const run = await inspect(site)

    expect([run.code, run.stderr]).toEqual([0, ''])
    const same = { authorAssociation: 'MEMBER', url: null, amends: null, complexity: null }
    expect(listed(run)).toEqual([
      { ...same, number: 'PROJ-5', title: 'Earlier ticket', state: 'OPEN', stateReason: null, boardStatus: 'Backlog', parentNumber: 'PROJ-4', issueType: 'sf-story', srsLinks: [], frIds: [] },
      {
        ...same,
        number: 'PROJ-7',
        title: 'FR-BRD-005: Tickets',
        state: 'OPEN',
        stateReason: null,
        boardStatus: 'Backlog',
        parentNumber: 'PROJ-4',
        issueType: 'sf-story',
        srsLinks: [PAGE],
        frIds: ['FR-BRD-005']
      },
      {
        ...same,
        number: 'PROJ-8',
        title: 'By its page',
        state: 'CLOSED',
        stateReason: 'completed',
        boardStatus: 'Done',
        parentNumber: null,
        issueType: 'sf-task',
        srsLinks: [PAGE],
        frIds: ['FR-BRD-005']
      },
      {
        ...same,
        number: 'PROJ-9',
        title: 'Another version',
        state: 'OPEN',
        stateReason: null,
        boardStatus: 'not mapped: 10099',
        parentNumber: null,
        issueType: 'sf-epic',
        srsLinks: [],
        frIds: ['FR-BRD-005', 'FR-BRD-0051']
      }
    ])
    expect(searches(run)[1]).toEqual({ jql: 'project = "PROJ" AND (text ~ "\\"FR-BRD-005\\"") ORDER BY key', fields: ['id'], maxResults: 100 })
  })

  it('leaves out what names no FR, what drafts the SRS, and what only a comment names', async () => {
    const site = siteWith({
      'PROJ-7': holding({ labels: ['srs:drafting'] }),
      'PROJ-8': holding({ labels: ['SRS:Update'], parent: 'PROJ-4' }),
      'PROJ-9': issue(TASK, { comments: [{ id: '1', body: doc('FR-BRD-005') }] })
    })

    // A child of the parent is given whatever it is labelled
    expect(numbers(await inspect(site))).toEqual(['PROJ-5', 'PROJ-8'])
    expect(await inspect(site, '--no-parent')).toMatchObject({ code: 0, stdout: '[]\n', stderr: '', requests: [SEARCH, SEARCH, SEARCH] })
  })

  it('gives the parent last with --with-parent, and never without', async () => {
    const site = siteWith()
    site.issues['PROJ-4'].description = doc('FR-BRD-005')

    expect(numbers(await inspect(site))).toEqual(['PROJ-5'])
    const run = await inspect(site, 'PROJ-4', '--with-parent')
    expect(numbers(run)).toEqual(['PROJ-5', 'PROJ-4'])
    expect(listed(run)[1]).toMatchObject({ isParent: true, issueType: 'sf-epic', state: 'OPEN' })
  })

  it.each([
    ['PROJ-12', 'PROJ-12'],
    ['#12', '12']
  ])('reads the amendment a Story was made for, on the first line only: %s', async (written, amends) => {
    const marker = `<!-- sf-srs-amendment: ${written} -->`
    const site = siteWith({ 'PROJ-7': holding({ description: doc(marker, 'FR-BRD-005') }), 'PROJ-8': holding({ description: doc('FR-BRD-005', marker) }) })

    expect(listed(await inspect(site, '--no-parent')).map(({ number, amends: held }) => [number, held])).toEqual([
      ['PROJ-7', amends],
      ['PROJ-8', null]
    ])
  })

  // The FR had another id when the Story was created, so no search of its new id finds it: its Epic links the page
  it.each([
    [
      'a page of another host is known by its address, without what follows it',
      'https://your-domain.atlassian.net/wiki/spaces/SRS/pages/42/FR/',
      'https://your-domain.atlassian.net/wiki/spaces/SRS/pages/42/FR?focus=1'
    ],
    ['a Notion page is known by its id, whatever its title became', PAGE, `https://www.notion.so/Another-title-${PAGE.slice(-32)}`]
  ])('%s', async (_name, page, linked) => {
    const site = siteWith({
      'PROJ-7': issue(STORY, { summary: 'FR-BRD-0059: Tickets', description: doc(linked), parent: 'PROJ-9' }),
      'PROJ-8': issue(STORY, { summary: 'FR-BRD-0060: Others', parent: 'PROJ-9' }),
      'PROJ-9': issue(EPIC, { description: doc(linked) })
    })

    for (const under of ['--no-parent', 'PROJ-9', 'PROJ-12']) {
      const run = await jira(site, ['inspect-srs-tickets', under, '--fr', `FR-X-1=${page}`])

      expect([under, run.stderr, numbers(run)]).toEqual([under, '', { '--no-parent': ['PROJ-7', 'PROJ-9'], 'PROJ-9': ['PROJ-7', 'PROJ-8'], 'PROJ-12': ['PROJ-7', 'PROJ-9'] }[under]])
    }
  })

  it.each([
    ['Epics', 'project = "PROJ" AND issuetype'],
    ['Stories of the Epics', 'parent in ("PROJ-9")']
  ])('the search of the %s fails: exit 1, and nothing on stdout', async (_name, start) => {
    const site = siteWith({ 'PROJ-9': issue(EPIC, { description: doc(PAGE) }) })
    site.onSearch = ({ asked, answer }) => (asked?.jql.startsWith(start) ? 500 : answer())

    const run = await inspect(site)

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain(FAILED)
  })

  it('the children of many Epics are asked in few searches, every page of each one, or the command fails', async () => {
    const many = Array.from({ length: 400 }, (_, index) => 100 + index)
    const site = siteWith({
      ...Object.fromEntries(many.map((number) => [`PROJ-${number}`, issue(EPIC, { description: doc(PAGE) })])),
      // They are on the second page of the first and of the last search
      ...Object.fromEntries(Array.from({ length: 110 }, (_, index) => [`PROJ-${600 + index}`, issue(STORY, { parent: 'PROJ-100' })])),
      'PROJ-900': issue(STORY, { parent: 'PROJ-100', description: doc(PAGE) }),
      'PROJ-901': issue(STORY, { parent: 'PROJ-499', description: doc(PAGE) })
    })

    const run = await inspect(site, '--no-parent')

    expect([run.code, run.stderr]).toEqual([0, ''])
    expect(numbers(run)).toEqual([...many.map((number) => `PROJ-${number}`), 'PROJ-900', 'PROJ-901'])
    const parents = searches(run).filter(({ jql }) => jql.startsWith('parent in'))
    expect(parents.map(({ jql }) => jql.split(',').length)).toEqual([50, 50, 50, 50, 50, 50, 50, 50, 50])
    // 1 for the text, 5 pages of Epics and 17 reads, 9 pages of children and 5 reads. One search for each Epic made it more than 400
    expect(run.requests).toHaveLength(37)

    site.onSearch = ({ asked, answer }) => (asked?.jql.startsWith('parent in') && asked.nextPageToken ? 500 : answer())
    const cut = await inspect(site, '--no-parent')
    expect([cut.code, cut.stdout]).toEqual([1, ''])
    expect(cut.stderr).toContain(FAILED)
  })

  it('says the level of the complexity label, whatever its case', async () => {
    const site = siteWith({ 'PROJ-7': holding({ labels: ['other', 'Complexity:Medium'] }), 'PROJ-8': holding({ labels: ['complexity:none'] }) })

    expect(listed(await inspect(site, '--no-parent')).map(({ complexity }) => complexity)).toEqual(['medium', null])
  })

  it('many FRs are asked in few searches, and more tickets than one call holds are all read', async () => {
    const many = Array.from({ length: 45 }, (_, index) => `FR-BRD-1${String(index).padStart(2, '0')}`)
    const site = siteWith(Object.fromEntries(many.map((id, index) => [`PROJ-${20 + index}`, issue(STORY, { summary: id })])))

    const run = await jira(site, ['inspect-srs-tickets', '--no-parent', ...many.flatMap((id) => ['--fr', `${id}=${PAGE}`])])

    expect(listed(run).flatMap(({ frIds }) => frIds)).toEqual(many)
    expect(searches(run).map(({ jql }) => [jql.split('text ~').length - 1, jql.startsWith('id in') ? jql.split(',').length : 0])).toEqual([
      [20, 0],
      [20, 0],
      [5, 0],
      [0, 0],
      [0, 25],
      [0, 21]
    ])
  })
})

describe('what is asked is checked before any call', () => {
  it.each(['FR-1" OR project = "X', 'FR-A-1\\', 'FR-A-1)', 'BRD-005', 'FR-BRD-', 'FR-A-1\nx', 'FR-É-1', '--no-parent'])('an FR id that could leave its quotes: %j', async (id) => {
    const run = await jira(siteWith(), ['inspect-srs-tickets', '--no-parent', ...FR, '--fr', `${id}=${PAGE}`])

    expect([run.code, run.stdout, run.requests]).toEqual([2, '', []])
    expect(run.stderr).toContain('that is not the id of an FR')
    expect(run.stderr).not.toContain('project = ')
  })

  it.each<[string, string[], number]>([
    ['no FR', ['PROJ-4', '--with-parent', '--with-parent'], 1],
    ['an FR with no page', ['PROJ-4', '--fr', 'FR-BRD-005='], 1],
    ['another option', ['PROJ-4', ...FR, '--all'], 1],
    ['another project', ['OTHER-4', ...FR], 2],
    ['a number', ['4', ...FR], 2],
    ['a page on two lines', ['PROJ-4', '--fr', 'FR-BRD-005=https://a\nhttps://b'], 2]
  ])('%s', async (_name, args, code) => {
    const run = await jira(siteWith(), ['inspect-srs-tickets', ...args])

    expect([run.code, run.stdout, run.requests]).toEqual([code, '', []])
  })
})

describe('a ticket is never missed, or the command fails (AC-3)', () => {
  it('the index knows neither of the tickets this clone just created', async () => {
    const site = siteWith()
    await create(site, ['create-subtask', 'PROJ-4', 'FR-BRD-005: Tickets'])
    await create(site, ['create-ticket', 'story', 'FR-BRD-005: Tickets'])

    const run = await inspect(site)

    expect(numbers(run)).toEqual(['PROJ-5', 'PROJ-13', 'PROJ-14'])
    expect(numbers(await inspect(site, '--no-parent'))).toEqual(['PROJ-13', 'PROJ-14'])
  })

  it('the index holds an older text, parent and label: the ticket is given as Jira holds it now', async () => {
    const site = siteWith({ 'PROJ-7': holding(), 'PROJ-8': holding(), 'PROJ-9': issue(TASK) })
    site.indexed = { 'PROJ-7': { parent: 'PROJ-4' }, 'PROJ-9': { summary: 'FR-BRD-005' } }

    const run = await inspect(site)

    // PROJ-9 does not name the FR any more
    expect(listed(run).map(({ number, parentNumber }) => [number, parentNumber])).toEqual([
      ['PROJ-5', 'PROJ-4'],
      ['PROJ-7', null],
      ['PROJ-8', null]
    ])
  })

  const pages = (jql: string): boolean => jql.startsWith('project')
  it.each<[string, (site: Site) => void]>([
    ['a page of the search fails', (site) => (site.onSearch = ({ asked, answer }) => (pages(asked?.jql ?? '') && asked?.nextPageToken ? 500 : answer()))],
    ['the search is refused', (site) => (site.onSearch = ({ asked, answer }) => (pages(asked?.jql ?? '') ? 400 : answer()))],
    [
      'Jira warns that it cut the result',
      (site) => (site.onSearch = ({ asked, answer }) => (pages(asked?.jql ?? '') ? { body: { ...(answer() as { body: object }).body, warnings: ['Message localise'] } } : answer()))
    ],
    ['the children of the parent fail', (site) => (site.onSearch = ({ asked, answer }) => (asked?.jql.startsWith('parent') ? 500 : answer()))],
    ['the parent is not there', (site) => delete site.issues['PROJ-4']],
    ['a ticket does not give its description', (site) => (site.issues['PROJ-7'].failing = ['description'])],
    // A field Jira does not send is not one that is empty: the FR may be in it
    ...['labels', 'description'].map((field): [string, (site: Site) => void] => [
      `a ticket comes back without its ${field}`,
      (site) => {
        site.searchPageSize = 100
        site.onSearch = ({ asked, answer }) => {
          const given = answer() as { body: { issues: { fields: Record<string, unknown> }[] } }
          if (asked?.jql.startsWith('id in')) for (const each of given.body.issues) delete each.fields[field]
          return given
        }
      }
    ])
  ])('%s: exit 1, and nothing on stdout', async (_name, broken) => {
    const site = siteWith({ 'PROJ-7': holding(), 'PROJ-8': holding() })
    site.searchPageSize = 1
    if (_name.includes('description')) site.onSearch = ({ asked, answer }) => (asked?.jql.startsWith('id in') ? 400 : answer())
    broken(site)

    const run = await inspect(site)

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain(FAILED)
  })

  it('a search that does not give a ticket back is not believed: the ticket is read by itself', async () => {
    const site = siteWith({ 'PROJ-7': holding(), 'PROJ-8': holding() })
    site.onSearch = ({ asked, answer }) => {
      const given = answer() as { body: { issues: { id: string }[] } }
      if (asked?.jql.startsWith('id in')) given.body.issues = given.body.issues.filter(({ id }) => id !== issueId('PROJ-8'))
      return given
    }

    const run = await inspect(site, '--no-parent')

    expect([numbers(run), run.stderr]).toEqual([['PROJ-7', 'PROJ-8'], ''])
    expect(run.requests.at(-1)).toBe('GET /rest/api/3/issue/20008?fields=summary,description,status,labels,parent,issuetype,project,creator&properties=sf,sf.workflow&failFast=true')
  })

  it('one that is gone is said, and the others are given', async () => {
    const site = siteWith({ 'PROJ-7': holding() })
    site.onSearch = ({ asked, answer }) =>
      asked?.jql.startsWith('id in') ? 400 : pages(asked?.jql ?? '') ? { body: { issues: [{ id: issueId('PROJ-7') }, { id: '29999' }], isLast: true } } : answer()

    const run = await inspect(site, '--no-parent')

    expect([run.code, numbers(run)]).toEqual([0, ['PROJ-7']])
    expect(run.stderr).toBe('Notice: the ticket with the id 29999, which the search of Jira still lists, is not found: it was deleted, or your account cannot see it. It is not counted.\n')
  })

  it('a ticket that holds the FR and left the project is named, never dropped', async () => {
    const site = siteWith({ 'PROJ-7': holding() })
    site.before = () => {
      if (!site.issues['PROJ-7']) return
      site.issues['OTHER-7'] = { ...site.issues['PROJ-7'], id: issueId('PROJ-7') }
      delete site.issues['PROJ-7']
    }
    site.onSearch = ({ asked, answer }) => (pages(asked?.jql ?? '') ? { body: { issues: [{ id: issueId('PROJ-7') }], isLast: true } } : answer())

    const run = await inspect(site, '--no-parent')

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('OTHER-7 holds one of these FRs in another project than PROJ')
  })

  describe.each([
    ['nothing', '0'],
    ['a failure', '5']
  ])('jq gives %s at any of its calls: the ticket is given, or the command fails', (_name, code) => {
    let site: Site
    beforeEach(() => {
      site = siteWith({ 'PROJ-7': holding({ parent: 'PROJ-4' }) })
      site.indexed['PROJ-7'] = null
      mkdirSync(NOTES(), { recursive: true })
      writeFileSync(path.join(NOTES(), 'jira-created'), `${issueId('PROJ-7')} PROJ-7 ${Math.floor(Date.now() / 1000)}\n`)
    })
    eachJqCall({
      calls: 29,
      count: async () => (await inspect(site)).jqCalls,
      check: async (call) => {
        const run = await jira(site, ['inspect-srs-tickets', 'PROJ-4', ...FR], { BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: code })

        expect(run.code === 0 ? numbers(run) : run.stdout).toEqual(run.code === 0 ? ['PROJ-5', 'PROJ-7'] : '')
      }
    })
  })
})

describe('a creation nobody got the answer of (AC-3)', () => {
  const TICKET = ['create-subtask', 'PROJ-4', 'FR-BRD-005: Tickets']
  const kept = (): string[] => (existsSync(SENT()) ? readdirSync(SENT()) : [])
  /** Another call is `ends`; the creation itself is the second one, after its parent is read. */
  const losing = (site: Site, applied: boolean, gives: SiteEvent['gives'] = 'lost'): Site => {
    site.before = (call, _site, request) => (call === 2 && request === CREATE ? { applied, gives } : undefined)
    return site
  }

  it('a creation that is answered leaves nothing, nor does one Jira refuses', async () => {
    await create(siteWith(), TICKET)
    expect(kept()).toEqual([])

    const refused = siteWith()
    refused.answers = { [CREATE]: 400 }
    expect((await create(refused, TICKET)).code).toBe(1)
    expect(kept()).toEqual([])
  })

  it('is told until the search knows the ticket, which is then given and never forgotten', async () => {
    const site = losing(siteWith(), true)
    expect((await create(site, TICKET)).stdout).toBe('')
    expect(kept()).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/)])
    const file = path.join(SENT(), kept()[0])
    expect([statSync(file).mode & 0o777, readFileSync(file, 'utf8')]).toEqual([0o600, expect.stringMatching(/^\d{10}\n$/)])
    site.before = undefined

    const early = await inspect(site)
    expect([early.code, early.stdout]).toEqual([1, ''])
    expect(early.stderr).toContain('Jira did not say whether it created a ticket this clone just sent')
    expect(early.stderr).toContain(`remove ${path.join('.git/saasfoundry/jira-sent', kept()[0])}`)
    expect(early.stderr).toContain(FAILED)

    // The index knows the number of the ticket, and not yet its text
    site.indexed['PROJ-13'] = { summary: '', description: null }
    expect(numbers(await inspect(site, '--no-parent'))).toEqual(['PROJ-13'])
    expect(kept()).toEqual([])
    site.indexed['PROJ-13'] = null
    expect(numbers(await inspect(site))).toEqual(['PROJ-5', 'PROJ-13'])
  })

  it('a script that is killed while Jira answers leaves its note', async () => {
    const site = losing(siteWith(), true, 'SIGKILL')
    await create(site, TICKET)
    expect(kept()).toHaveLength(1)
    site.before = undefined

    expect((await inspect(site)).code).toBe(1)
    site.indexed = {}
    expect(numbers(await inspect(site))).toEqual(['PROJ-5', 'PROJ-13'])
  })

  it('one that is found is given, also when the list of new tickets takes no more line', async () => {
    const site = losing(siteWith(), true)
    await create(site, TICKET)
    site.before = undefined
    site.indexed['PROJ-13'] = { summary: '', description: null, parent: undefined }
    writeFileSync(path.join(NOTES(), 'jira-created'), '', { mode: 0o400 })

    for (const time of [1, 2]) expect([time, numbers(await inspect(site))]).toEqual([time, ['PROJ-5', 'PROJ-13']])
  })

  it('a list of new tickets that cannot be used is a failure', async () => {
    mkdirSync(NOTES(), { recursive: true })
    writeFileSync(path.join(NOTES(), 'jira-created'), '20013 PROJ-13 17000\n')

    const run = await inspect(siteWith())

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('is not "<id> <key> <time>"')
    expect(run.stderr).toContain(FAILED)
  })

  it('one that could not be noted is said, since spawn would not know of it', async () => {
    const without = await create(losing(siteWith(), true), TICKET)
    expect(without.stderr).not.toContain('could not be noted')
    rmSync(NOTES(), { recursive: true, force: true })
    writeFileSync(NOTES(), '')

    const run = await create(losing(siteWith(), true), TICKET)

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('It could not be noted in the Git folder of this clone, so sf srs spawn would not know of it either.')
  })

  it('after a quarter of an hour, the search is believed', async () => {
    const site = losing(siteWith(), false)
    await create(site, TICKET)
    site.before = undefined
    const file = path.join(SENT(), kept()[0])
    writeFileSync(file, `${Math.floor(Date.now() / 1000) - 780}\n`)
    expect((await inspect(site)).code).toBe(1)

    writeFileSync(file, `${Math.floor(Date.now() / 1000) - 900}\n`)
    const run = await inspect(site)

    expect([run.code, numbers(run), kept()]).toEqual([0, ['PROJ-5'], []])
  })

  it.each([
    ['nothing', ''],
    ['a time to come', '9999999999\n']
  ])('a note that holds %s gives its ticket as soon as Jira shows it, and is not waited for longer than another', async (_name, text) => {
    const site = losing(siteWith(), true)
    await create(site, TICKET)
    site.before = undefined
    const file = path.join(SENT(), kept()[0])
    writeFileSync(file, text)

    const early = await inspect(site)
    expect([early.code, early.stdout]).toEqual([1, ''])
    expect(early.stderr).toContain('once a search in Jira shows the ticket, or if you looked and it is not there')

    site.indexed = {}
    expect([numbers(await inspect(site)), kept()]).toEqual([['PROJ-5', 'PROJ-13'], []])

    mkdirSync(SENT(), { recursive: true })
    writeFileSync(file, text)
    delete site.issues['PROJ-13']
    writeFileSync(path.join(NOTES(), 'jira-created'), '')
    expect((await inspect(site)).code).toBe(1)
    const old = Date.now() / 1000 - 1000
    utimesSync(file, old, old)
    expect([numbers(await inspect(site)), kept()]).toEqual([['PROJ-5'], []])
  })

  it('a ticket Jira shows is taken from its note, however old the note is', async () => {
    const site = losing(siteWith(), true)
    await create(site, TICKET)
    site.before = undefined
    writeFileSync(path.join(SENT(), kept()[0]), `${Math.floor(Date.now() / 1000) - 880}\n`)
    site.indexed['PROJ-13'] = { summary: '', description: null, parent: undefined }

    expect(numbers(await inspect(site))).toEqual(['PROJ-5', 'PROJ-13'])
  })

  it.each<[string, () => void]>([
    ['a file with another name', () => writeFileSync(path.join(SENT(), 'x" OR 1'), `${Math.floor(Date.now() / 1000)}\n`)],
    ['no folder', () => (rmSync(SENT(), { recursive: true }), writeFileSync(SENT(), ''))]
  ])('a note that cannot be used is a failure that names it: %s', async (_name, broken) => {
    mkdirSync(SENT(), { recursive: true })
    broken()

    const run = await inspect(siteWith())
    rmSync(NOTES(), { recursive: true, force: true })

    expect([run.code, run.stdout, run.requests]).toEqual([1, '', []])
    expect(run.stderr).toContain('jira-sent')
  })
})

describe('list-children: every child, finished or not', () => {
  it('gives the number of each', async () => {
    const site = siteWith({ 'PROJ-7': issue(STORY, { parent: 'PROJ-4', status: DONE }) })

    expect((await jira(site, ['list-children', 'PROJ-4'])).stdout).toBe('[{"number":"PROJ-5"},{"number":"PROJ-7"}]\n')
    expect((await jira(site, ['list-children', 'PROJ-5'])).stdout).toBe('[{"number":"PROJ-6"}]\n')
    expect((await jira(site, ['list-children', 'PROJ-12'])).stdout).toBe('[]\n')
    expect((await jira(site, ['list-incomplete-children', 'PROJ-4'])).stdout).toBe('[{"number":"PROJ-5","title":"Earlier ticket","status":"Backlog"}]\n')
  })

  it('fails when the search does', async () => {
    const site = siteWith()
    site.onSearch = () => 500

    const run = await jira(site, ['list-children', 'PROJ-4'])

    expect([run.code, run.stdout]).toEqual([1, ''])
  })
})

describe('the parent of a ticket (AC-5)', () => {
  const PUT = 'PUT /rest/api/3/issue/PROJ-12'
  const READ = (key: string): string => `GET /rest/api/3/issue/${key}?fields=issuetype,parent,project&failFast=true`
  const WORKFLOW = '.claude/skills/sf-workflow/workflow-cli.sh'
  const link = (site: Site, parent: string, child: string): Promise<Run> => jira(site, ['link-subtask', parent, child])
  const unlink = (site: Site, parent: string, child: string): Promise<Run> => jira(site, ['unlink-subtask', parent, child])

  it.each<Kind>(['team-managed', 'company-managed'])('links, says it is linked, unlinks, says it is not: %s', async (kind) => {
    const site = allowLinks(siteWith({}, kind), 'PROJ-12')

    expect(await link(site, 'PROJ-4', 'PROJ-12')).toMatchObject({
      code: 0,
      stdout: '✓ Subtask PROJ-12 linked to parent PROJ-4\n',
      stderr: '',
      requests: [READ('PROJ-12'), READ('PROJ-4'), PUT, READ('PROJ-12')]
    })
    expect(site.issues['PROJ-12'].parent).toBe('PROJ-4')
    expect(await link(site, 'PROJ-4', 'PROJ-12')).toMatchObject({ code: 0, stdout: '✓ Subtask PROJ-12 is already linked to parent PROJ-4\n', requests: [READ('PROJ-12')] })
    expect(await unlink(site, 'PROJ-4', 'PROJ-12')).toMatchObject({ code: 0, stdout: '✓ Subtask PROJ-12 unlinked from parent PROJ-4\n', requests: [READ('PROJ-12'), PUT, READ('PROJ-12')] })
    expect(site.issues['PROJ-12'].parent).toBeUndefined()
    expect(await unlink(site, 'PROJ-4', 'PROJ-12')).toMatchObject({ code: 0, stdout: '✓ Subtask PROJ-12 is not linked to parent PROJ-4\n', requests: [READ('PROJ-12')] })
  })

  // No write is allowed on the site: one that was sent would fail the run
  it.each<[string, 'link' | 'unlink', string, string, string[]]>([
    [
      'a ticket under another Epic is not moved',
      'link',
      'PROJ-9',
      'PROJ-5',
      ['PROJ-5 already belongs to parent PROJ-4, and it is not moved to another one', `run: ${WORKFLOW} unlink-subtask PROJ-4 PROJ-5`, `run: ${WORKFLOW} link-subtask PROJ-9 PROJ-5`]
    ],
    ['a move to a Story is not told as one that works', 'link', 'PROJ-12', 'PROJ-5', ['PROJ-5 already belongs to parent PROJ-4, and PROJ-12 is not an Epic']],
    ['nor to itself', 'link', 'PROJ-5', 'PROJ-5', ['PROJ-5 already belongs to parent PROJ-4, and PROJ-5 is not an Epic']],
    ['nor to a type nobody mapped', 'link', 'PROJ-11', 'PROJ-5', ['PROJ-5 already belongs to parent PROJ-4, and PROJ-11 is not an Epic']],
    ['an Epic that has a parent', 'link', 'PROJ-9', 'PROJ-8', ['PROJ-8 already belongs to parent PROJ-4', 'move it in Jira']],
    ['nor is a sub-task', 'link', 'PROJ-4', 'PROJ-6', ['PROJ-6 already belongs to parent PROJ-5', 'move it in Jira']],
    ['a sub-task with no parent', 'link', 'PROJ-4', 'PROJ-10', ['PROJ-10 is a sub-task']],
    ['an Epic has no parent', 'link', 'PROJ-4', 'PROJ-9', ['PROJ-9 is an Epic']],
    ['a type nobody mapped', 'link', 'PROJ-4', 'PROJ-11', ['workflow.jira does not map (10042)']],
    ['a parent that is no Epic', 'link', 'PROJ-5', 'PROJ-12', ['PROJ-5 is not an Epic', `${WORKFLOW} create-subtask PROJ-5`]],
    ['a ticket under another Epic is not unlinked', 'unlink', 'PROJ-9', 'PROJ-5', ['PROJ-5 belongs to parent PROJ-4, not PROJ-9']],
    ['a sub-task keeps its parent', 'unlink', 'PROJ-5', 'PROJ-6', ['PROJ-6 is a sub-task, and Jira keeps none without a parent']]
  ])('%s: exit 2, and nothing is written', async (_name, what, parent, child, said) => {
    const site = siteWith({ 'PROJ-8': issue(EPIC, { parent: 'PROJ-4' }), 'PROJ-9': issue(EPIC), 'PROJ-10': issue(SUBTASK), 'PROJ-11': issue(OTHER) })

    const run = await (what === 'link' ? link : unlink)(site, parent, child)

    expect([run.code, run.stdout]).toEqual([2, ''])
    for (const text of [...said, 'Nothing was changed.']) expect(run.stderr).toContain(text)
    // Taking the ticket out is told only when the new parent can take it
    expect(run.stderr.includes('unlink-subtask')).toBe(said.some((text) => text.includes('unlink-subtask')))
  })

  it('a move to a parent that is not there tells no command either', async () => {
    const run = await link(siteWith(), 'PROJ-99', 'PROJ-5')

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('PROJ-5 belongs to parent PROJ-4. Nothing was changed.')
    expect(run.stderr).not.toContain('unlink-subtask')
  })

  it.each([
    ['PROJ-4', 'OTHER-1'],
    ['4', 'PROJ-12'],
    ['PROJ-4', 'PROJ-1 OR 1=1']
  ])('a key of another project or shape is refused before any call: %s %s', async (parent, child) => {
    for (const command of ['link-subtask', 'unlink-subtask']) {
      const run = await jira(siteWith(), [command, parent, child])
      expect([run.code, run.stdout, run.requests]).toEqual([2, '', []])
    }
  })

  it.each<[SiteAnswer, string]>([
    [400, 'Jira refused the request (HTTP 400)'],
    [403, 'permission denied (HTTP 403)'],
    [404, 'not found (HTTP 404)'],
    [429, 'HTTP 429']
  ])('a refusal of Jira (%s) names the ticket and the command that finishes', async (answer, cause) => {
    const site = allowLinks(siteWith(), 'PROJ-12')
    site.answers = { [PUT]: answer }

    const run = await link(site, 'PROJ-4', 'PROJ-12')

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('Error: PROJ-12 was not linked to PROJ-4.\n')
    expect(run.stderr).toContain(cause)
    expect(run.stderr).toContain(`run: ${WORKFLOW} link-subtask PROJ-4 PROJ-12`)
  })

  it.each<[SiteEvent['gives']]>([['lost'], [500], [409], [{ status: 503, body: {} }]])('an answer that is lost (%j): the ticket is read again, which decides', async (gives) => {
    for (const applied of [true, false]) {
      const site = allowLinks(siteWith(), 'PROJ-12')
      site.before = (_call, _site, request) => (request === PUT ? { applied, gives } : undefined)

      const run = await link(site, 'PROJ-4', 'PROJ-12')

      expect([run.code, run.stdout]).toEqual(applied ? [0, '✓ Subtask PROJ-12 linked to parent PROJ-4\n'] : [1, ''])
      expect(run.stderr).toContain('Notice: Jira did not confirm it')
      if (!applied) expect(run.stderr).toContain('Error: PROJ-12 was not linked to PROJ-4.\n')
    }
  })

  it('a 204 that changed nothing is not believed', async () => {
    const site = allowLinks(siteWith({ 'PROJ-12': issue(TASK, { parent: 'PROJ-4' }) }), 'PROJ-12')
    site.answers = { [PUT]: 204 }

    const run = await unlink(site, 'PROJ-4', 'PROJ-12')

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('PROJ-12 was not unlinked from PROJ-4')
    expect(run.stderr).toContain('PROJ-12 is under PROJ-4')
  })

  /** The router up to its commands, followed by these lines. */
  const probe = (site: Site, ...lines: string[]): Promise<Run> => {
    const cli = path.join(path.dirname(sandbox.cli), 'probe.sh')
    writeFileSync(cli, [readFileSync(sandbox.cli, 'utf8').split('\nCOMMAND=')[0], ...lines, ''].join('\n'))
    return runOnSite({ ...sandbox, cli }, site, manifestOf('solo'), [], CLASSIC)
  }

  // A real site answers 204 to each of these and keeps the parent (live check L5): the read back is what tells
  it.each(['{"set":{"none":true}}', '{"set":null}', '{"remove":{"key":"PROJ-4"}}'])('the form of a body that changes nothing is caught: %s', async (change) => {
    for (const kind of ['team-managed', 'company-managed'] as const) {
      const site = allowLinks(siteWith({ 'PROJ-12': issue(TASK, { parent: 'PROJ-4' }) }, kind), 'PROJ-12')

      const run = await probe(site, `jira_parent_body() { printf '%s' '{"update":{"parent":[${change}]}}'; }`, 'COMMAND=unlink-subtask', 'jira_link_command PROJ-4 PROJ-12')

      expect([run.code, run.stdout, run.requests]).toEqual([1, '', [READ('PROJ-12'), PUT, READ('PROJ-12')]])
      expect(run.stderr).toContain('PROJ-12 was not unlinked from PROJ-4')
      expect(site.issues['PROJ-12'].parent).toBe('PROJ-4')
    }
  })

  it('a ticket with no parent is read with its project: asked for the parent alone, Jira gives no `fields` at all', async () => {
    const alone = await probe(siteWith(), 'jira_resolve_credentials', `jira_fact '{given: has("fields")}' GET '/rest/api/3/issue/PROJ-12?fields=parent'`, `printf '%s' "$JIRA_FACT" | jq -c .data`)
    expect([alone.code, alone.stdout]).toEqual([0, '{"given":false}\n'])

    const read = await jira(siteWith(), ['get-parent', 'PROJ-12'])
    expect(read).toMatchObject({ code: 1, stdout: '', stderr: 'PROJ-12 has no parent.\n', requests: ['GET /rest/api/3/issue/PROJ-12?fields=parent,project&failFast=true'] })
  })

  it.each<Kind>(['team-managed', 'company-managed'])('a sub-task is not put under an Epic, which a company-managed project would do: %s', async (kind) => {
    for (const [child, parent] of [
      ['PROJ-6', 'PROJ-5'],
      ['PROJ-10', undefined]
    ] as const) {
      const site = allowLinks(siteWith({ 'PROJ-10': issue(SUBTASK) }, kind), child)

      const run = await link(site, 'PROJ-4', child)

      expect([run.code, run.stdout, run.requests]).toEqual([2, '', [READ(child)]])
      expect(run.stderr).toContain('Nothing was changed.')
      expect(site.issues[child].parent).toBe(parent)
    }
  })

  it('a ticket that left the project meanwhile is exit 1: exit 2 would say that nothing was sent', async () => {
    const site = allowLinks(siteWith(), 'PROJ-12')
    site.before = (call) => {
      if (call !== 4) return
      site.issues['OTHER-12'] = { ...site.issues['PROJ-12'], id: issueId('PROJ-12') }
      delete site.issues['PROJ-12']
      site.moved = { 'PROJ-12': 'OTHER-12' }
    }

    const run = await link(site, 'PROJ-4', 'PROJ-12')

    expect([run.code, run.stdout]).toEqual([1, ''])
    expect(run.stderr).toContain('it is not known whether PROJ-12 was linked to PROJ-4.')
  })

  it('nobody can tell: the read back fails, or the script is stopped', async () => {
    for (const event of [500, 'SIGTERM'] as const) {
      const site = allowLinks(siteWith(), 'PROJ-12')
      site.before = (call) => (call === 4 ? { gives: event } : undefined)

      const run = await link(site, 'PROJ-4', 'PROJ-12')

      expect([run.code, run.stdout]).toEqual([1, ''])
      expect(run.stderr).toContain('it is not known whether PROJ-12 was linked to PROJ-4.')
      expect(run.stderr).toContain(`run: ${WORKFLOW} link-subtask PROJ-4 PROJ-12`)
    }
  })
})
