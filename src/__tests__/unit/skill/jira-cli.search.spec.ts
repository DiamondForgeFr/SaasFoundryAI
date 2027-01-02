import {
  buildSandbox,
  CLASSIC,
  type Kind,
  issueId,
  manifestOf,
  removeSandbox,
  runOnSite,
  type Sandbox,
  SCOPED,
  type SearchBody,
  type Site,
  type SiteAnswer,
  type SiteIssue,
  siteOf
} from '../../helpers/jira-site-stub'
import { eachJqCall, once } from '../../helpers/jira-jq-sweep'

jest.setTimeout(300_000)

// FR-BRD-004 (#1578) — `jira-cli.sh list-incomplete-children` and `list`. The first one decides whether a parent may be closed: `[]` with exit 0 closes it, so
// most tests hold children that are all finished, where a page lost in silence would read as `[]`. `runOnSite` checks each run as in jira-cli.issue.spec.ts.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
})
afterAll(() => removeSandbox(sandbox))

const [BACKLOG, PROGRESS, REVIEW, DONE, UNMAPPED] = ['10001', '10003', '10006', '10007', '10042']
const [EPIC, STORY, SUBTASK] = ['10010', '10011', '10014']
const child = (status: string, change: Partial<SiteIssue> = {}): SiteIssue => ({ summary: 'Sample child', status, type: STORY, labels: [], parent: 'PROJ-4', properties: {}, ...change })
const family = (children: Record<string, SiteIssue>, kind: Kind = 'team-managed'): Site => ({
  ...siteOf(kind, 'solo'),
  issues: { 'PROJ-4': child(PROGRESS, { summary: 'Sample parent', type: EPIC, parent: undefined }), ...children }
})
const many = (count: number, status: string): Record<string, SiteIssue> => Object.fromEntries(Array.from({ length: count }, (_, n) => [`PROJ-${n + 11}`, child(status)]))

const run = (site: Site, args: string[], manifest: unknown = manifestOf('solo'), env: Record<string, string> = CLASSIC) => runOnSite(sandbox, site, manifest, args, env)
const open = async (site: Site, env?: Record<string, string>) => {
  const result = await run(site, ['list-incomplete-children', 'PROJ-4'], undefined, env)
  return { ...result, children: result.code === 0 ? (JSON.parse(result.stdout) as { number: string; title: string; status: string | null }[]) : null }
}
const numbers = async (site: Site): Promise<string[] | undefined> => (await open(site)).children?.map(({ number }) => number)
/** Calls `change` with the number of the page, from 1. */
const onPage = (site: Site, change: (page: number, answer: () => SiteAnswer, asked: SearchBody) => SiteAnswer): Site => {
  let page = 0
  site.onSearch = ({ asked, answer }) => change((page += 1), answer, asked as SearchBody)
  return site
}

const PARENT = 'GET /rest/api/3/issue/PROJ-4?fields=subtasks,project&failFast=true'
const SEARCH = 'POST /rest/api/3/search/jql'
const PROJECT = 'GET /rest/api/3/project/PROJ'
const NOTHING = { code: 1, stdout: '' }

/** What can be wrong with one page. Each gets the good page. */
interface Page {
  issues: Record<string, unknown>[]
  isLast?: unknown
  nextPageToken?: unknown
  warnings?: unknown
}
const FAULTS: [string, (page: Page) => SiteAnswer][] = [
  ['refused', () => 400],
  ['refused for the token', () => 401],
  ['rate limited', () => 429],
  ['down', () => 500],
  ['unavailable', () => 503],
  ['empty', () => ({ raw: '' })],
  ['cut', (page) => ({ raw: JSON.stringify(page).slice(0, -3) })],
  ['given twice', (page) => ({ raw: `${JSON.stringify(page)}\n${JSON.stringify(page)}` })],
  ['a login page', () => ({ raw: '<!DOCTYPE html><title>Log in</title>' })],
  ['a list', ({ issues }) => ({ body: issues })],
  ['null', () => ({ raw: 'null' })],
  ['without isLast', (page) => ({ body: { ...page, isLast: undefined } })],
  ['with an isLast that is a text', (page) => ({ body: { ...page, isLast: String(page.isLast) } })],
  ['not the last, and without a token', ({ issues }) => ({ body: { issues, isLast: false } })],
  ['the last, and with a token', (page) => ({ body: { ...page, isLast: true, nextPageToken: 'dummy' } })],
  ['with an empty token', (page) => ({ body: { ...page, isLast: false, nextPageToken: '' } })],
  ['with a token that is a number', (page) => ({ body: { ...page, isLast: false, nextPageToken: 7 } })],
  ['without issues', (page) => ({ body: { ...page, issues: undefined } })],
  ['with issues that are null', (page) => ({ body: { ...page, issues: null } })],
  ['with an issue that is null', (page) => ({ body: { ...page, issues: [null] } })],
  ['with an issue without an id', (page) => ({ body: { ...page, issues: [{ key: 'PROJ-11' }] } })],
  ['with an id that is a text', (page) => ({ body: { ...page, issues: [{ id: '1) OR (id > 0' }] } })],
  ['with a warning', (page) => ({ body: { ...page, warnings: ['cut'] } })],
  ['with a warning of another shape', (page) => ({ body: { ...page, warnings: 'cut' } })]
]

describe('jira-cli.sh list-incomplete-children', () => {
  it.each([
    [0, 2],
    [1, 3],
    [50, 3],
    [51, 4],
    [120, 6]
  ])('reads %i children in %i calls, open or finished, on both kinds of project', async (count, calls) => {
    const started = await open(family(many(count, PROGRESS)))
    expect(started).toMatchObject({ code: 0, stderr: '' })
    expect(started.children).toEqual(Object.keys(many(count, PROGRESS)).map((number) => ({ number, title: 'Sample child', status: 'In Progress' })))
    expect(started.requests).toEqual([PARENT, ...Array<string>(calls - 1).fill(SEARCH)])
    expect(await open(family(many(count, DONE), 'company-managed'), SCOPED)).toMatchObject({ code: 0, stdout: '[]\n', stderr: '', requests: started.requests })
  })

  it('sends checked keys and digits in the JQL, no filter on the status, and asks Jira to read each child again', async () => {
    const asked: SearchBody[] = []
    const site = onPage(family({ 'PROJ-11': child(DONE), 'PROJ-12': child(PROGRESS, { type: SUBTASK }) }), (_page, answer, body) => (asked.push(body), answer()))
    expect(await numbers(site)).toEqual(['PROJ-12'])
    const ids = ['PROJ-11', 'PROJ-12'].map(issueId)
    expect(asked).toEqual([
      { jql: 'parent = "PROJ-4" ORDER BY key', fields: ['id'], maxResults: 100 },
      { jql: `id in (${ids.join()})`, fields: ['summary', 'status', 'parent'], maxResults: 100, reconcileIssues: ids.map(Number) }
    ])
  })

  it('reads every page, the last one being empty', async () => {
    const site = family({ ...many(4, DONE), 'PROJ-14': child(PROGRESS) })
    site.searchPageSize = 1
    const result = await open(site)
    expect(result.children).toMatchObject([{ number: 'PROJ-14' }])
    expect(result.requests).toHaveLength(1 + 5 + 5)
  })

  it('gives the children in the order of their numbers, sub-tasks included', async () => {
    const site = family({ 'PROJ-100': child(BACKLOG), 'PROJ-9': child(REVIEW, { type: SUBTASK }), 'PROJ-20': child(PROGRESS) })
    expect((await open(site)).children).toEqual([
      { number: 'PROJ-9', title: 'Sample child', status: 'In Review' },
      { number: 'PROJ-20', title: 'Sample child', status: 'In Progress' },
      { number: 'PROJ-100', title: 'Sample child', status: 'Backlog' }
    ])
  })

  // Three finished children at two a page: pages 1 and 2 list them, pages 3 and 4 read them again
  const finished = (): Site => ({ ...family(many(3, DONE)), searchPageSize: 2 })
  it('takes the pages the next tests break', async () => {
    expect(await open(finished())).toMatchObject({ code: 0, stdout: '[]\n', requests: [PARENT, SEARCH, SEARCH, SEARCH, SEARCH] })
  })
  describe.each([1, 2, 3, 4])('when page %i', (broken) => {
    it.each(FAULTS)('is %s, gives nothing', async (_name, fault) => {
      // `>=`: a rate limit is sent again, and stays
      const site = onPage(finished(), (page, answer) => (page >= broken ? fault((answer() as { body: Page }).body) : answer()))
      const result = await open(site)
      expect(result).toMatchObject(NOTHING)
      expect(result.stderr).toContain('The children of PROJ-4 were not all read. This is a failure, not an empty list.')
    })
  })

  it.each([429, 503])('sends a page answered %i once again, and goes on from there', async (status) => {
    const site = onPage({ ...finished(), issues: { ...finished().issues, 'PROJ-13': child(PROGRESS) } }, (page, answer) => (page === 2 || page === 5 ? status : answer()))
    const result = await open(site)
    expect(result.children).toMatchObject([{ number: 'PROJ-13' }])
    expect(result.requests).toHaveLength(1 + 4 + 2)
  })

  it.each([null, []])('takes warnings that are %j for none', async (warnings) => {
    const site = onPage(finished(), (_page, answer) => ({ body: { ...(answer() as { body: Page }).body, warnings } }))
    expect(await open(site)).toMatchObject({ code: 0, stdout: '[]\n' })
  })

  it.each<[string, number[]]>([
    ['at once', [1, 1]],
    ['after another one', [1, 2, 1]]
  ])('stops on a token that comes back %s', async (_name, tokens) => {
    const site = onPage(finished(), (page) => ({ body: { issues: [], isLast: false, nextPageToken: `dummy-${tokens[page - 1]}` } }))
    const result = await open(site)
    expect(result).toMatchObject(NOTHING)
    expect(result.stderr).toContain('the same page of the search twice')
    expect(result.requests).toHaveLength(1 + tokens.length)
  })

  it('stops after 50 pages', async () => {
    const site = onPage(finished(), (page) => ({ body: { issues: [], isLast: false, nextPageToken: `dummy-${page}` } }))
    const result = await open(site)
    expect(result).toMatchObject(NOTHING)
    expect(result.stderr).toContain('more than 50 pages')
    expect(result.requests).toHaveLength(51)
  })

  describe('with an index that is late', () => {
    it('lists a child just reopened, and leaves out one just finished', async () => {
      const site = family({ 'PROJ-11': child(PROGRESS), 'PROJ-12': child(DONE) })
      site.indexed = { 'PROJ-11': { status: DONE }, 'PROJ-12': { status: PROGRESS } }
      expect((await open(site)).children).toEqual([{ number: 'PROJ-11', title: 'Sample child', status: 'In Progress' }])
    })

    it.each<[string, number, number, string]>([
      ['on page 2 of the second read', 3, 1, 'PROJ-12'],
      ['in the second batch of 50', 51, 100, 'PROJ-61']
    ])('lists a child just reopened %s', async (_name, count, searchPageSize, reopened) => {
      const site = { ...family({ ...many(count, DONE), [reopened]: child(PROGRESS) }), searchPageSize, indexed: { [reopened]: { status: DONE } } }
      expect(await numbers(site)).toEqual([reopened])
    })

    it('still knows the children of a parent that changes project between the two reads', async () => {
      const site = onPage(family({ 'PROJ-11': child(PROGRESS) }), (page, answer) => {
        if (page === 2) {
          site.issues['OTHER-9'] = { ...site.issues['PROJ-4'], id: issueId('PROJ-4') }
          site.issues['PROJ-11'].parent = 'OTHER-9'
          delete site.issues['PROJ-4']
        }
        return answer()
      })
      expect(await numbers(site)).toEqual(['PROJ-11'])
    })

    it('lists a sub-task it does not know yet', async () => {
      const site = family({ 'PROJ-11': child(PROGRESS, { type: SUBTASK }) })
      site.indexed = { 'PROJ-11': null }
      expect(await numbers(site)).toEqual(['PROJ-11'])
    })

    // The one gap that stays (plan, section 7): nothing names such a child but the index
    it('does not see a story of an Epic it does not know yet', async () => {
      const site = family({ 'PROJ-11': child(PROGRESS) })
      site.indexed = { 'PROJ-11': null }
      expect(await numbers(site)).toEqual([])
    })

    it('leaves out a child that is now under another parent, and keeps one that gives no parent', async () => {
      const site = family({ 'PROJ-5': child(DONE, { parent: undefined }), 'PROJ-11': child(PROGRESS, { parent: 'PROJ-5' }), 'PROJ-12': child(PROGRESS, { parent: undefined }) })
      site.indexed = { 'PROJ-11': { parent: 'PROJ-4' }, 'PROJ-12': { parent: 'PROJ-4' } }
      expect(await numbers(site)).toEqual(['PROJ-12'])
    })
  })

  it.each([
    ['open', PROGRESS, ['PROJ-11']],
    ['finished', DONE, []]
  ])('reads a sub-task the search never gives from its parent: %s', async (_name, status, expected) => {
    const site = onPage(family({ 'PROJ-11': child(status, { type: SUBTASK }) }), () => ({ body: { issues: [], isLast: true } }))
    expect(await numbers(site)).toEqual(expected)
  })

  it('keeps a sub-task of the parent whatever parent the search gives it', async () => {
    const site = onPage(family({ 'PROJ-11': child(PROGRESS, { type: SUBTASK }), 'PROJ-5': child(DONE, { parent: undefined }) }), (page, answer) => {
      if (page === 2) site.issues['PROJ-11'].parent = 'PROJ-5'
      return answer()
    })
    expect(await numbers(site)).toEqual(['PROJ-11'])
  })

  it.each([
    ['reopened', DONE, PROGRESS, ['PROJ-11']],
    ['finished', PROGRESS, DONE, []]
  ])('gives the last state of a child %s between two calls', async (_name, before, after, expected) => {
    for (const type of [STORY, SUBTASK]) {
      const site = onPage(family({ 'PROJ-11': child(before, { type }) }), (page, answer) => {
        if (page === 2) site.issues['PROJ-11'].status = after
        return answer()
      })
      expect(await numbers(site)).toEqual(expected)
    }
  })

  it.each<[string, (page: Page) => Page]>([
    ['misses a child it listed', ({ issues, ...page }) => ({ ...page, issues: issues.slice(1) })],
    ['gives an issue that was not asked for', ({ issues, ...page }) => ({ ...page, issues: [...issues, { ...issues[0], id: '9' }] })],
    ['gives a child without a title', ({ issues, ...page }) => ({ ...page, issues: issues.map(({ fields, ...issue }) => ({ ...issue, fields: { ...(fields as object), summary: undefined } })) })],
    ['gives a child without a status', ({ issues, ...page }) => ({ ...page, issues: issues.map(({ fields, ...issue }) => ({ ...issue, fields: { ...(fields as object), status: undefined } })) })],
    ['gives a child with no key', ({ issues, ...page }) => ({ ...page, issues: issues.map(({ id, fields }) => ({ id, fields })) })],
    // What Jira does when no field asked for has a value
    ['gives a child with no fields at all', ({ issues, ...page }) => ({ ...page, issues: issues.map(({ id, key }) => ({ id, key })) })],
    ['gives a parent with no id', ({ issues, ...page }) => ({ ...page, issues: issues.map(({ fields, ...issue }) => ({ ...issue, fields: { ...(fields as object), parent: {} } })) })]
  ])('gives nothing when the second read %s', async (_name, change) => {
    const site = onPage(family(many(3, DONE)), (page, answer) => (page === 2 ? { body: change((answer() as { body: Page }).body) } : answer()))
    expect(await open(site)).toMatchObject(NOTHING)
  })

  it('takes a child given twice for open when one of the two is', async () => {
    const site = onPage(family(many(1, DONE)), (page, answer) => {
      const { body } = answer() as { body: Page }
      if (page === 1) return { body }
      site.issues['PROJ-11'].status = PROGRESS
      return { body: { ...body, issues: [...body.issues, ...(answer() as { body: Page }).body.issues] } }
    })
    expect(await numbers(site)).toEqual(['PROJ-11'])
  })

  it('lists an open child of another project by its own key, and not a finished one', async () => {
    const site = family({ 'OTHER-3': child(PROGRESS), 'OTHER-5': child(DONE) })
    expect((await open(site)).children).toEqual([{ number: 'OTHER-3', title: 'Sample child', status: 'In Progress' }])
  })

  it('gives null for a status the workflow does not map, and tells an open child by the category alone', async () => {
    const site = family({ 'PROJ-11': child(UNMAPPED), 'PROJ-12': child('10043'), 'PROJ-13': child('10044'), 'PROJ-14': child(REVIEW) })
    site.statuses.push({ id: '10043', name: 'Abandon', category: 'DONE' }, { id: '10044', name: 'Perdu', category: 'UNDEFINED' })
    Object.assign(site.statuses.find(({ id }) => id === REVIEW) ?? {}, { category: 'DONE' })
    expect((await open(site)).children).toEqual([
      { number: 'PROJ-11', title: 'Sample child', status: null },
      { number: 'PROJ-13', title: 'Sample child', status: null }
    ])
  })

  it.each([undefined, null, 'done', {}, { key: null }, { key: 'DONE' }])('takes a child whose category is %j for open', async (statusCategory) => {
    const site = onPage(family(many(1, DONE)), (page, answer) => {
      const { body } = answer() as { body: Page }
      if (page === 2) (body.issues[0].fields as { status: Record<string, unknown> }).status.statusCategory = statusCategory
      return { body }
    })
    expect(await numbers(site)).toEqual(['PROJ-11'])
  })

  it('keeps a title as data, on its line', async () => {
    const summary = 'a "quoted" \\ $(touch x) `y` %s é\u001b[31m\nPROJ-1'
    for (const type of [STORY, SUBTASK]) {
      expect((await open(family({ 'PROJ-11': child(PROGRESS, { summary, type }) }))).children).toMatchObject([{ title: 'a "quoted" \\ $(touch x) `y` %s é[31mPROJ-1' }])
    }
  })

  it.each<[string, unknown]>([
    ['no list', undefined],
    ['null', null],
    ['an object', {}],
    ['a sub-task with no fields', [{ id: '1', key: 'PROJ-11' }]],
    ['a sub-task with no status', [{ id: '1', key: 'PROJ-11', fields: { summary: 'x' } }]],
    ['a sub-task with no id', [{ key: 'PROJ-11', fields: { summary: 'x', status: { id: DONE } } }]]
  ])('gives nothing when the parent has %s for its sub-tasks', async (_name, subtasks) => {
    const site = { ...family({}), answers: { 'GET /rest/api/3/issue/PROJ-4': { body: { id: '1', key: 'PROJ-4', fields: { project: { key: 'PROJ' }, subtasks } } } } }
    const result = await open(site)
    expect(result).toMatchObject({ ...NOTHING, requests: [PARENT] })
    expect(result.stderr).toContain('Jira did not give PROJ-4 whole')
  })

  it.each<[string, (site: Site) => void]>([
    ['not there', (site) => delete site.issues['PROJ-4']],
    ['refused', (site) => (site.answers = { 'GET /rest/api/3/issue/PROJ-4': 403 })],
    ['in another project now', (site) => Object.assign(site, { moved: { 'PROJ-4': 'OTHER-3' }, issues: { 'OTHER-3': child(DONE) } })]
  ])('gives nothing, and searches nothing, for a parent that is %s', async (_name, change) => {
    const site = family({})
    change(site)
    const result = await open(site)
    expect(result).toMatchObject(NOTHING)
    expect(result.requests).not.toContain(SEARCH)
  })

  it('refuses anything but one ticket of the project before it looks for credentials, and exits 2 without a mapping', async () => {
    for (const args of [[], ['PROJ-4', 'PROJ-5'], ['4'], ['PROJ-4" OR key > "PROJ-1'], ['OTHER-4'], ['--json']]) {
      expect(await run(family({}), ['list-incomplete-children', ...args], undefined, {})).toMatchObject({ ...NOTHING, requests: [] })
    }
    const unmapped = { workflow: { ...manifestOf('solo').workflow, jira: undefined } }
    expect(await run(family({}), ['list-incomplete-children', 'PROJ-4'], unmapped)).toMatchObject({ code: 2, stdout: '', requests: [] })
  })
})

describe('jira-cli.sh list', () => {
  const board = (): Site => family({ 'PROJ-100': child(BACKLOG, { summary: 'Later' }), 'PROJ-12': child(UNMAPPED, { summary: 'a \\ "b" %s\nc' }), 'PROJ-13': child(DONE), 'OTHER-1': child(PROGRESS) })

  it('gives the tickets of the project in one call, in the order of their numbers', async () => {
    expect(await run(board(), ['list'])).toMatchObject({
      code: 0,
      stdout: 'PROJ-4 [In Progress] Sample parent\nPROJ-12 [not mapped: 10042] a \\ "b" %sc\nPROJ-13 [Done] Sample child\nPROJ-100 [Backlog] Later\n',
      stderr: '',
      requests: [SEARCH]
    })
  })

  it('asks for one status by its id, whatever case it is written in', async () => {
    const asked: SearchBody[] = []
    const site = onPage(board(), (_page, answer, body) => (asked.push(body), answer()))
    expect(await run(site, ['list', 'in progress'])).toMatchObject({ code: 0, stdout: 'PROJ-4 [In Progress] Sample parent\n' })
    expect(asked).toEqual([{ jql: 'project = "PROJ" AND status = 10003 ORDER BY key', fields: ['summary', 'status'], maxResults: 100 }])
  })

  it('refuses a status the workflow does not have, and a second argument, before any call', async () => {
    for (const args of [['Parked'], [''], ['Done" OR project = "OTHER'], ['Done', 'Backlog']]) expect(await run(board(), ['list', ...args])).toMatchObject({ ...NOTHING, requests: [] })
    const unmapped = { workflow: { ...manifestOf('solo').workflow, jira: undefined } }
    expect(await run(board(), ['list'], unmapped)).toMatchObject({ code: 2, stdout: '', requests: [] })
  })

  it('reads 250 tickets page after page', async () => {
    const result = await run(family(many(250, PROGRESS)), ['list'])
    expect(result.stdout.trim().split('\n')).toHaveLength(251)
    expect(result.requests).toHaveLength(3)
  })

  it('prints nothing for no ticket, once the project is known to be readable', async () => {
    expect(await run({ ...board(), issues: {} }, ['list'])).toMatchObject({ code: 0, stdout: '', stderr: '', requests: [SEARCH, PROJECT] })
    const hidden = await run({ ...board(), issues: {}, answers: { [PROJECT]: 404 } }, ['list'])
    expect(hidden).toMatchObject(NOTHING)
    expect(hidden.stderr).toContain('This is a failure, not an empty list.')
  })

  describe.each([1, 2])('when page %i', (broken) => {
    it.each(FAULTS)('is %s, gives nothing', async (_name, fault) => {
      const site = onPage({ ...board(), searchPageSize: 3 }, (page, answer) => (page >= broken ? fault((answer() as { body: Page }).body) : answer()))
      expect(await run(site, ['list'])).toMatchObject(NOTHING)
    })
  })

  it('leaves out a ticket that is now in another project, and says so without its key', async () => {
    const site = onPage(board(), (_page, answer) => ({ raw: JSON.stringify((answer() as { body: Page }).body).replace('PROJ-13', 'OTHER-13') }))
    expect(await run(site, ['list'])).toMatchObject({
      code: 0,
      stdout: 'PROJ-4 [In Progress] Sample parent\nPROJ-12 [not mapped: 10042] a \\ "b" %sc\nPROJ-100 [Backlog] Later\n',
      stderr: 'Notice: 1 left out of the list: Jira gives them under another project key than PROJ.\n'
    })
  })

  it('gives a ticket that Jira gives twice once', async () => {
    const site = onPage(family({ 'PROJ-11': child(DONE) }), (_page, answer) => {
      const { body } = answer() as { body: Page }
      return { body: { ...body, issues: [...body.issues, ...body.issues] } }
    })
    expect((await run(site, ['list'])).stdout).toBe('PROJ-4 [In Progress] Sample parent\nPROJ-11 [Done] Sample child\n')
  })
})

const MIXED = (): Site => ({ ...family({ 'PROJ-11': child(PROGRESS), 'PROJ-12': child(PROGRESS, { type: SUBTASK }), 'PROJ-13': child(DONE) }), searchPageSize: 2 })
/** Only the second read can tell that this sub-task is open: its parent said that it was finished, and the index does not know it. */
const REOPENED = (): Site => {
  const site = family({ 'PROJ-11': child(DONE, { type: SUBTASK }) })
  site.indexed = { 'PROJ-11': null }
  // A jq that gives nothing can also lose the whole body
  return onPage(site, (page, answer, asked: SearchBody | undefined) => {
    sent.push(asked?.jql ?? '')
    if (page === 2) site.issues['PROJ-11'].status = PROGRESS
    return answer()
  })
}
const sent: string[] = []

/** Each call of jq in turn fails, or gives nothing with exit 0: what is printed must never pass for a shorter list. */
describe.each(
  [
    ['list-incomplete-children PROJ-4', 'mixed children', MIXED, 22] as const,
    ['list-incomplete-children PROJ-4', 'a sub-task just reopened', REOPENED, 16] as const,
    ['list', 'mixed tickets', MIXED, 15] as const
  ].flatMap(([command, name, site, calls]) => ['5', '0'].map((code) => [command, name, code, site, calls] as const))
)('%s, on %s, gives no answer when a jq gives nothing, with exit %s', (command, _name, code, site, calls) => {
  const broken = (call: string) => run(site(), command.split(' '), undefined, { ...CLASSIC, BROKEN_JQ_CALL: call, BROKEN_JQ_EXIT: code })
  const whole = once(() => broken(''))
  eachJqCall({
    calls,
    count: async () => {
      expect(await whole()).toMatchObject({ code: 0, stderr: '', stdout: expect.stringContaining('PROJ-11') })
      return (await whole()).jqCalls
    },
    check: async (call) => {
      const result = await broken(String(call))
      // The first call only checks that the manifest is JSON, by its exit code
      if (code === '0' && call === 1) expect(result.stdout).toBe((await whole()).stdout)
      else expect({ failed: result.code !== 0, stdout: result.stdout }).toEqual({ failed: true, stdout: '' })
      // Ids that were lost are noticed here, and not left for Jira to refuse
      expect(sent).not.toContain('id in ()')
    }
  })
})
