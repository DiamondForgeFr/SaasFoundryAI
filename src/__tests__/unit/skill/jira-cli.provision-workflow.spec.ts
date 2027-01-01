import { readFileSync } from 'fs'
import path from 'path'

import { endLeftRun, whileTested } from '../../helpers/jira-left-run'
import { NEW_ID, type NewProject, newSite, type NewSite, SITE_STATUSES, siteStatuses, type World, writesOf } from '../../helpers/jira-new-project'
import { at, buildProvisionSandbox, manifest, NAME, type Provisioned, provisionOn, type Report, resetProvision, setClock } from '../../helpers/jira-provision-run'
import { expectNoPrivate, type Preset, removeSandbox, runOnSite, type Sandbox, type SiteEvent } from '../../helpers/jira-site-stub'

// A run takes one to three seconds on a quiet machine, and is ended after 60 s (runOnSite). A test makes a few of them, never one for each call of a tool:
// what has to hold whatever call fails is one test for each call (#1645)
jest.setTimeout(120_000)

// FR-BRD-007 (#1581), slice 3: the statuses and the workflow of the new project, then Releases, the description and the board. The site answers as a real one
// did (helpers/jira-new-project.ts), in French. Every run checks that no status of the whole site was created, renamed or deleted, nor written another way.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildProvisionSandbox()
})
afterAll(() => removeSandbox(sandbox))
beforeEach(() => resetProvision(sandbox))
// A test that timed out is still waiting for its run: that run is ended, and what it used is not given to the next test
afterEach(async () => {
  if (!(await endLeftRun(sandbox))) return
  await removeSandbox(sandbox)
  sandbox = await buildProvisionSandbox()
})

const STATUSES: Record<Preset, [string, string][]> = {
  solo: [
    ['Backlog', 'TODO'],
    ['In Progress', 'IN_PROGRESS'],
    ['AI Testing', 'IN_PROGRESS'],
    ['In Review', 'IN_PROGRESS'],
    ['Done', 'DONE']
  ],
  team: [
    ['Backlog', 'TODO'],
    ['Ready', 'TODO'],
    ['In Progress', 'IN_PROGRESS'],
    ['AI Testing', 'IN_PROGRESS'],
    ['Human Testing', 'IN_PROGRESS'],
    ['In Review', 'IN_PROGRESS'],
    ['Done', 'DONE']
  ]
}
const PREVIEW = 'POST /rest/api/3/workflows/preview'
const SHARED = 'GET /rest/api/3/statuses?'
const RENAME = 'PUT /rest/api/3/statuses'
const CREATE = 'POST /rest/api/3/statuses'
const UPDATE = 'POST /rest/api/3/workflows/update'
const TASK = 'GET /rest/api/3/task/'
const DELETE = 'DELETE /rest/api/3/statuses'
const FEATURES = `GET /rest/api/3/project/${NEW_ID}/features`
const RELEASES = `PUT /rest/api/3/project/${NEW_ID}/features/`
const DESCRIPTION = `PUT /rest/api/3/project/${NEW_ID}`
const BOARD = 'GET /rest/agile/1.0/board?'
const TRASH = 'DELETE project/*?enableUndo=true'
const TEMPLATE = ['10201', '10202']

const mine = (site: NewSite): NewProject => site.world.projects.find(({ id }) => id === NEW_ID) as NewProject
const sentTo = (site: NewSite, request: string): unknown[] => site.world.writes.filter((write) => write.request === request).map(({ body }) => body)
const run = (site: NewSite, preset: Preset = 'solo', env: Record<string, string> = {}, args?: string[]): Promise<Provisioned> => whileTested(sandbox, provisionOn(sandbox, site, preset, env, args))
/** A run whose nth call of jq gives nothing. */
const withoutJqCall = (site: NewSite, call: number): Promise<Provisioned> => run(site, 'solo', { BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: call % 2 ? '0' : '5' })
/** A run that ends well: the same statuses on the site, and nothing removed. */
const whole = async (site: NewSite, preset: Preset = 'solo'): Promise<Provisioned> => {
  const result = await run(site, preset)
  expect(result.stderr).not.toContain('Error:')
  expect(result).toMatchObject({ code: 0, report: { outcome: 'created', project: { id: NEW_ID, key: 'PROJ' }, removed: null, left: null } })
  expect(siteStatuses(site)).toEqual(SITE_STATUSES)
  expect(mine(site).trashed).toBe(false)
  return result
}
/** A run that could not build the workflow: the project is in the trash, and the statuses of the site are what they were. */
const undone = async (site: NewSite): Promise<Provisioned> => {
  const result = await run(site)
  expect(result).toMatchObject({ code: 1, report: { outcome: 'removed', removed: 'PROJ' } })
  expect(writesOf(site).at(-1)).toBe(TRASH)
  expect(mine(site).trashed).toBe(true)
  expect(siteStatuses(site).map(({ id }) => id)).toEqual(SITE_STATUSES.map(({ id }) => id))
  return result
}
const names = ({ warnings }: Report): string[] => warnings.map(({ name }) => name)

describe('a project with the workflow of the preset (AC-1)', () => {
  it.each(['solo', 'team'] as const)('%s: the writes of the plan, in its order, then a green verify with the daily account', async (preset) => {
    const site = newSite()
    const result = await whole(site, preset)
    const expected = STATUSES[preset]

    expect(writesOf(site)).toEqual([
      'POST project',
      'PUT statuses',
      ...expected.map(() => 'POST statuses'),
      'POST workflows/update',
      'DELETE statuses?id=*',
      'DELETE statuses?id=*',
      'PUT project/*/features/jsw.agility.releases',
      'PUT project/*'
    ])
    expect(result.report.statuses.map(({ logical, category }) => [logical, category])).toEqual(expected)
    // The board is read last
    expect(result.after.slice(-2)).toEqual([`${BOARD}projectKeyOrId=${NEW_ID}`, 'GET /rest/agile/1.0/board/7/configuration'])

    const ids = result.report.statuses.map(({ id }) => id)
    const { flow, statuses } = site.world
    expect(flow.statuses).toEqual(ids)
    expect(flow.transitions.map(({ type, to, links }) => [type, to, links])).toEqual([['INITIAL', ids[0], []], ...ids.map((id) => ['GLOBAL', id, []])])
    expect(statuses.filter(({ project }) => project === NEW_ID).map(({ id, name, category, description }) => [id, name, category, description])).toEqual(
      expected.map(([name, category], index) => [ids[index], name, category, `What "${name}" is for`])
    )
    expect(mine(site).description).toBe('Created with SaaSFoundry.')

    const mapped = {
      ...(manifest(preset) as { workflow: object }),
      workflow: {
        ...(manifest(preset) as { workflow: object }).workflow,
        jira: {
          statuses: Object.fromEntries(result.report.statuses.map(({ logical, id }) => [logical, { id }])),
          types: { 'sf-epic': { id: '10110' }, 'sf-story': { id: '10113' }, 'sf-task': { id: '10112' }, 'sf-issue': { id: '10115' } },
          subtaskType: { id: '10111' }
        }
      }
    }
    const verified = await whileTested(sandbox, runOnSite(sandbox, site, mapped, ['verify', '--json'], {}))
    const report = JSON.parse(verified.stdout) as { ok: boolean; checks: { name: string; status: string }[] }
    expect([verified.code, report.ok]).toEqual([0, true])
    // The columns are set by hand
    expect(report.checks.filter(({ status }) => status !== 'pass').map(({ name, status }) => [name, status])).toEqual([['board-columns', 'warn']])
    expect(verified.signed.every((request) => request.startsWith('daily '))).toBe(true)
  })

  it('says how to set the columns by hand, in the order of the preset, last (AC-1)', async () => {
    const result = await whole(newSite(), 'team')
    expect(names(result.report)).toEqual(['board-columns'])
    expect(result.report.warnings[0].detail).toBe('The board does not show the workflow yet')
    expect(result.stderr.trimEnd().split('\n').at(-1)).toContain(
      'Make these columns, in this order, each with the status of the same name, then save: 1. Backlog, 2. Ready, 3. In Progress, 4. AI Testing, 5. Human Testing, 6. In Review, 7. Done.'
    )
  })

  it('says for a person, without --json, what is there and what comes next', async () => {
    const result = await run(newSite(), 'solo', {}, ['provision', '--name', NAME, '--account', 'admin'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`✓ Project PROJ, "${NAME}", was created, with its 5 statuses and its workflow.\n`)
    expect(result.stdout).toContain('open to everybody on the site')
    expect(result.stdout).toContain('sf workflow use <template> --project-key PROJ')
    expect(result.stderr).toContain('1. Backlog')
  })

  it('gives no command it starts the credentials, the number of the run or the account of the lead', async () => {
    const result = await run(newSite(), 'solo', { LOG_ENVIRONMENT: '1', _lead: 'canary', _mark: 'canary', _id: 'canary', _made: 'canary', _updated: 'canary' })
    expect(result.code).toBe(0)
    const environment = readFileSync(path.join(sandbox.log, 'environment'), 'utf8')
    expect(environment).toContain('PATH=')
    expect(environment).not.toContain('canary')
    expectNoPrivate(environment)
  })
})

describe('the statuses of the whole site (AC-3)', () => {
  it('are named in the update by the untranslated name, the description and the category of the preview, and renamed or deleted nowhere', async () => {
    const site = newSite()
    await whole(site)
    const [update] = sentTo(site, 'POST workflows/update') as { statuses: Record<string, string>[] }[]
    const shared = update.statuses.filter(({ id }) => ['3', '10002'].includes(id))
    expect(shared.map(({ id, name, description, statusCategory }) => ({ id, name, description, statusCategory }))).toEqual([
      { id: '3', name: 'In Progress', description: 'Texte factice du site', statusCategory: 'IN_PROGRESS' },
      { id: '10002', name: 'Done', description: '', statusCategory: 'DONE' }
    ])
    const [renamed] = sentTo(site, 'PUT statuses') as { statuses: Record<string, string>[] }[]
    expect(renamed.statuses.map(({ id, name }) => [id, name])).toEqual([
      ['10201', 'Template 1'],
      ['10202', 'Template 2']
    ])
    expect(site.world.writes.filter(({ request }) => request.startsWith('DELETE')).map(({ request }) => request)).toEqual(TEMPLATE.map((id) => `DELETE statuses?id=${id}`))
  })

  const scoped = (scope: unknown): NewSite => newSite((world) => (world.scopes = { '10202': scope }))
  it.each([
    ['none', undefined],
    ['null', null],
    ['no project', { type: 'PROJECT' }],
    ['another project', { type: 'PROJECT', project: { id: '10999' } }],
    ['a kind nobody knows', { type: 'TEAM', project: { id: NEW_ID } }],
    ['a text', 'PROJECT']
  ])('are also those whose scope is not known: %s', async (_case, scope) => {
    const site = scoped(scope)
    // Its name is then in the way of ours, so the project cannot be made: it is not renamed for that
    await undone(site)
    const [renamed] = sentTo(site, 'PUT statuses') as { statuses: { id: string }[] }[]
    expect(renamed.statuses.map(({ id }) => id)).toEqual(['10201'])
    expect(writesOf(site).filter((request) => request.startsWith('DELETE statuses'))).toEqual([])
  })

  it('that changed during the run are the first line, by id, and the project is not kept', async () => {
    const site = at(newSite(), TASK, (_request, { world }) => void ((world.statuses.find(({ id }) => id === '3') as { description: string }).description = 'Autre texte factice'))
    const result = await undone(site)
    const first = result.stderr.split('\n').find((line) => !line.startsWith('- ')) as string
    expect(first).toMatch(/^Error: A status of the whole site changed during this run \(ids 3\)\./)
  })

  it('are compared when the update itself fails, since it may have been applied', async () => {
    const site = at(newSite(), UPDATE, (_request, { world }) => {
      ;(world.statuses.find(({ id }) => id === '10002') as { name: string }).name = 'Autre factice'
      return { gives: 'lost' }
    })
    expect((await undone(site)).stderr).toContain('A status of the whole site changed during this run (ids 10002)')
  })

  it.each([
    ['cannot be read', { gives: 500 }],
    ['are not all there', { gives: { body: [{ id: '3', name: 'x', statusCategory: 'TODO' }] } }]
  ] as [string, SiteEvent][])('that %s after the update are named, and the project is not kept', async (_case, event) => {
    // Read twice before the update; then once to judge the project, once for the message
    const site = at(newSite(), SHARED, () => event, 3)
    at(site, SHARED, () => event, 4)
    expect((await undone(site)).stderr).toContain('(ids 10002, 3) could not be read again: check them in Jira')
  })

  // The refusal says that somebody else is changing statuses: the body of the first try would write their former name back
  it.each([
    ['409, seen by the preview', 409, { rawName: 'Doing', name: 'Doing' }],
    ['429, seen by the preview', { status: 429, body: {}, headers: { 'retry-after': '30' } }, { rawName: 'Doing', name: 'Doing' }],
    ['409, seen in the statuses only', 409, { name: 'Autre factice' }]
  ] as const)('that an administrator changes while the update waits stay so, and it is not sent again: %s', async (_case, gives, change) => {
    const site = at(newSite(), UPDATE, (_request, { world }) => {
      Object.assign(world.statuses.find(({ id }) => id === '3') as object, change)
      return { gives: gives as SiteEvent['gives'] }
    })
    const result = await undone(site)
    expect(result.requests.filter((request) => request === UPDATE)).toHaveLength(1)
    expect(siteStatuses(site).find(({ id }) => id === '3')).toMatchObject(change)
    expect(result.stderr).toContain('A status of the whole site changed during this run (ids 3)')
    expect(result.stderr).toContain('somebody changed a status of the site')
  })

  it('that nobody compared after the update are named by a run that was stopped', async () => {
    const site = at(newSite(), TASK, () => void sandbox.running.end?.('SIGTERM'))
    const result = await run(site)
    expect(result.report.outcome).toBe('left')
    expect(result.stderr).toContain('(ids 10002, 3) were not compared after the change of the workflow: check them in Jira.')
  })

  describe('that changed are said whatever call of jq fails afterwards', () => {
    const changed = (): NewSite => at(newSite(), TASK, (_request, { world }) => void ((world.statuses.find(({ id }) => id === '3') as { description: string }).description = 'Autre texte factice'))
    /** How many calls of jq such a run makes: counted once, by the first test that needs it. */
    let jqCalls: number | undefined
    it.each(Array.from({ length: 26 }, (_, index) => 25 - index))('%i before the last one', async (before) => {
      jqCalls ??= (await undone(changed())).jqCalls
      const call = jqCalls - before
      const site = changed()
      const { stderr } = await withoutJqCall(site, call)
      const applied = siteStatuses(site).some(({ description }) => description === 'Autre texte factice')
      expect([call, applied && !/of the whole site/.test(stderr)]).toEqual([call, false])
    })
  })

  it('that somebody changes before the update stop the run, and no update is sent', async () => {
    const site = at(newSite(), PREVIEW, (_request, { world }) => void ((world.statuses.find(({ id }) => id === '3') as { rawName: string }).rawName = 'Doing'), 2)
    expect((await undone(site)).stderr).toContain('somebody changed a status of the site')
    expect(writesOf(site)).not.toContain('POST workflows/update')
  })
})

describe('a template that holds something else', () => {
  /** What the template would be, set when the project is first read. */
  const template = (change: (world: World) => void): NewSite => at(newSite(), `GET /rest/api/3/project/${NEW_ID}`, (_request, { world }) => change(world))

  it('statuses of the site only: none is renamed and none is deleted', async () => {
    const site = template((world) => {
      world.statuses = world.statuses.filter(({ project }) => project !== NEW_ID)
      world.flow.statuses = ['3', '10002']
      world.flow.transitions = [{ type: 'INITIAL', to: '3', links: [], validators: [] }]
    })
    await whole(site)
    expect(writesOf(site).filter((request) => /^(PUT|DELETE) statuses/.test(request))).toEqual([])
  })

  it('statuses of the project only, one with a name of the preset in capitals', async () => {
    const site = template((world) => {
      world.flow.statuses = TEMPLATE
      world.flow.transitions = [{ type: 'INITIAL', to: '10201', links: [], validators: [] }]
      const [first] = world.statuses.filter(({ project }) => project === NEW_ID)
      first.rawName = 'BACKLOG'
    })
    const result = await whole(site)
    expect(result.after.filter((request) => request.startsWith(SHARED))).toEqual([])
  })

  it.each([
    ['two workflows', (body: { workflows: unknown[] }) => body.workflows.push(body.workflows[0])],
    ['a workflow of the site', (body: { workflows: { scope: unknown }[] }) => (body.workflows[0].scope = { type: 'GLOBAL' })],
    ['a workflow some types do not use', (body: { workflows: { queryContext: { issueTypes: string[] }[] }[] }) => body.workflows[0].queryContext[0].issueTypes.pop()],
    ['no version', (body: { workflows: { version?: unknown }[] }) => delete body.workflows[0].version],
    ['a status with no untranslated name', (body: { statuses: { rawName?: string }[] }) => delete body.statuses[1].rawName]
  ])('%s: nothing is changed, and the project is removed', async (_case, change) => {
    const site = newSite()
    const { live } = site
    site.live = (request) => {
      const answer = live?.(request) as { body: never }
      if (request.url.pathname.endsWith('/workflows/preview')) change(answer.body)
      return answer
    }
    await undone(site)
    expect(writesOf(site)).toEqual(['POST project', TRASH])
  })
})

describe('a step that fails before the workflow is in place undoes the project (AC-4)', () => {
  it.each([
    ['the first read of the workflow', PREVIEW, 1],
    ['the read of the statuses of the site', SHARED, 1],
    ['the rename', RENAME, 1],
    ['the third status', CREATE, 3],
    ['the second read of the workflow', PREVIEW, 2],
    ['the update', UPDATE, 1],
    ['the last read of the workflow', PREVIEW, 3]
  ])('%s, refused or without an answer', async (_case, request, nth) => {
    for (const event of [{ gives: 400 }, { gives: 'lost' }, { applied: true, gives: 'lost' }, { applied: true, gives: { raw: '' } }] as SiteEvent[]) {
      // An answer to the rename has no body, so an empty one is good
      if (request === RENAME && event.applied && event.gives !== 'lost') continue
      const site = at(newSite(), request, () => event, nth)
      await undone(site)
      expect(site.world.writes.filter((write) => write.request === request.replace('/rest/api/3/', '')).length).toBeLessThanOrEqual(nth)
    }
  })

  it.each([RENAME, CREATE, UPDATE])('%s is sent again after a 409, for a minute at most', async (request) => {
    await whole(at(newSite(), request, () => ({ gives: 409 })))
    const site = newSite()
    site.before = (_call, _site, sent) => (sent === request ? { gives: 409 } : undefined)
    const result = await undone(site)
    expect(result.requests.filter((sent) => sent === request)).toHaveLength(21)
    expect(result.stderr).toContain('Jira was busy with another change of statuses or workflows (HTTP 409)')
  })

  it.each([RENAME, CREATE, UPDATE])('%s is not sent again after a 409 when the run was stopped meanwhile', async (request) => {
    const site = at(newSite(), request, () => {
      sandbox.running.end?.('SIGTERM')
      return { gives: 409 }
    })
    const result = await run(site)
    expect(result.requests.filter((sent) => sent === request)).toHaveLength(1)
    expect(result).toMatchObject({ code: 1, report: { outcome: 'left' } })
  })

  it.each([RENAME, CREATE, UPDATE])('%s is not sent again when the computer slept while it waited', async (request) => {
    for (const gives of [409, { status: 429, body: {}, headers: { 'retry-after': '3' } }] as SiteEvent['gives'][]) {
      resetProvision(sandbox)
      const site = at(newSite(), request, () => {
        setClock(sandbox, 30_000)
        return { gives }
      })
      const result = await run(site)
      expect(result.requests.filter((sent) => sent === request)).toHaveLength(1)
      expect(result.report.outcome).toBe('left')
      expect(result.stderr).toContain('more than 10 minutes ago')
    }
  })

  it.each([RENAME, CREATE, UPDATE])('%s is sent again after a 429, three times at most', async (request) => {
    const busy: SiteEvent = { gives: { status: 429, body: {}, headers: { 'retry-after': '2' } } }
    await whole(at(newSite(), request, () => busy))
    const site = newSite()
    site.before = (_call, _site, sent) => (sent === request ? busy : undefined)
    const result = await undone(site)
    expect(result.requests.filter((sent) => sent === request)).toHaveLength(4)
    expect(result.stderr).toContain('Jira is rate limiting (HTTP 429)')
  })

  it('an update that Jira accepts and does not make', async () => {
    expect((await undone(at(newSite(), UPDATE, () => ({ gives: { body: { statuses: [], workflows: [], taskId: null } } })))).stderr).toContain('a status is missing')
  })

  it.each([CREATE, UPDATE])('%s is not sent again after a 503, which may have been applied', async (request) => {
    const site = at(newSite(), request, () => ({ applied: true, gives: { status: 503, body: {}, headers: { 'retry-after': '1' } } }))
    expect((await undone(site)).requests.filter((sent) => sent === request)).toHaveLength(1)
  })

  it.each([
    ['no id', { gives: { body: [{ name: 'Backlog' }] } }],
    ['the id of a status of the template', { gives: { body: [{ id: '10201' }] } }],
    ['the id of a status of the site', { gives: { body: [{ id: '3', scope: { type: 'PROJECT', project: { id: NEW_ID } } }] } }],
    ['a status of the site', { gives: { body: [{ id: '10333', scope: { type: 'GLOBAL' } }] } }],
    ['two statuses', { gives: { body: [{ id: '10333' }, { id: '10334' }] } }]
  ] as [string, SiteEvent][])('a status whose creation gives %s', async (_case, event) => {
    expect((await undone(at(newSite(), CREATE, () => event))).stderr).toContain('Jira did not give the id of a new status of this project')
  })

  it.each(['FAILED', 'CANCELLED', 'DEAD'])('a change of the workflow that ends as %s', async (status) => {
    expect((await undone(at(newSite(), TASK, () => ({ gives: { body: { status } } })))).stderr).toContain('Jira started the change and did not finish it')
  })

  it('a change of the workflow that does not end in two minutes', async () => {
    const result = await undone(newSite((world) => (world.taskReads = 1000)))
    expect(result.requests.filter((request) => request.startsWith(TASK))).toHaveLength(41)
    expect(result.stderr).toContain('Jira did not finish the change in 120 seconds')
  })

  it('but not a read of that change that fails once', async () => {
    await whole(at(newSite(), TASK, () => ({ gives: 500 })))
  })

  it.each([
    ['a status is missing', (world) => world.flow.statuses.splice(2, 1)],
    ['it holds a status that is not of this project', (world) => world.flow.statuses.push('10050')],
    ['it does not start at the first status', (world) => (world.flow.transitions[0].to = world.flow.statuses[1])],
    ['a status cannot be reached from any other', (world) => world.flow.transitions.pop()],
    ['a status cannot be reached from any other', (world) => world.flow.transitions[3].validators.push({})],
    ['a status cannot be reached from any other', (world) => world.flow.transitions[3].links.push({ fromStatusReference: 'x' })],
    ['a status is in another category', (world) => (world.statuses.filter(({ project }) => project === NEW_ID)[1].category = 'DONE')]
  ] as [string, (world: World) => unknown][])('a workflow that is not the one that was sent: %s', async (says, change) => {
    expect((await undone(at(newSite(), PREVIEW, (_request, { world }) => void change(world), 3))).stderr).toContain(says)
  })

  it('but not when it holds a ticket (AC-4)', async () => {
    const site = at(newSite(), UPDATE, (_request, { world }) => {
      world.tickets = 1
      return { gives: 400 }
    })
    const result = await run(site)
    expect(result.report).toMatchObject({ outcome: 'left', left: 'PROJ', removed: null })
    expect(result.report.statuses).toHaveLength(5)
    expect(mine(site).trashed).toBe(false)
  })

  // A colleague may be in the project by then: a run that wakes up writes nothing more, and removes nothing
  it.each([RENAME, CREATE, UPDATE, TASK])('nor after a signal or a night of sleep at %s', async (request) => {
    const stopped = at(newSite(), request, () => void sandbox.running.end?.('SIGTERM'))
    const result = await run(stopped)
    expect(result).toMatchObject({ code: 1, report: { outcome: 'left' } })
    expect(result.stderr).toContain('Cause: interrupted')
    expect(writesOf(stopped)).not.toContain(TRASH)
    expect(writesOf(stopped).filter((write) => write.startsWith('PUT project'))).toEqual([])

    if (request === TASK || request === UPDATE) return
    const slept = at(newSite(), request, () => setClock(sandbox, 30_000))
    expect((await run(slept)).report.outcome).toBe('left')
    // The write that was on its way is the last one
    expect(writesOf(slept).at(-1)).toBe(request.replace('/rest/api/3/', ''))
  })
})

describe('once the workflow is in place nothing is removed, and the run succeeds (AC-2)', () => {
  it('a status of the template that cannot be deleted stays, and is named', async () => {
    const site = at(newSite(), DELETE, () => ({ gives: 400 }))
    const result = await whole(site)
    expect(names(result.report)).toEqual(['template-statuses', 'board-columns'])
    expect(site.world.flow.statuses).toContain('10201')
    expect(site.world.flow.statuses).not.toContain('10202')
  })

  // Seen on a real site: a write answered 204 and nothing changed
  it.each([
    [DELETE, 'template-statuses'],
    [RELEASES, 'releases'],
    [DESCRIPTION, 'description']
  ])('a write that Jira accepts and does not make is said: %s', async (request, warning) => {
    const site = newSite()
    site.before = (_call, _site, sent) => (sent.startsWith(request) && !(request === DESCRIPTION && sent !== DESCRIPTION) ? { gives: 204 } : undefined)
    const { report } = await whole(site)
    expect(names(report)).toEqual([warning, 'board-columns'])
    expect(report.warnings[0].detail).toMatch(/Jira (accepted|still says)/)
  })

  it('a description that a person wrote is left as it is, and said', async () => {
    const written = (site: NewSite): void => void (mine(site).description = 'Texte factice d une personne')
    const before = newSite()
    at(before, FEATURES, () => written(before))
    // Or while the write waits
    const meanwhile = newSite()
    let refused = false
    meanwhile.before = (_call, site, request) => {
      if (request !== DESCRIPTION || refused) return undefined
      refused = true
      written(site as NewSite)
      return { gives: { status: 429, body: {}, headers: { 'retry-after': '1' } } }
    }
    for (const site of [before, meanwhile]) {
      const { report } = await whole(site)
      expect(names(report)).toEqual(['description', 'board-columns'])
      expect(report.warnings[0].detail).toContain('somebody changed it, and it was left as it is')
      expect(mine(site).description).toBe('Texte factice d une personne')
    }
  })

  it('an interruption keeps the warnings that were there', async () => {
    const site = at(newSite(), DELETE, () => ({ gives: 400 }))
    at(site, FEATURES, () => void sandbox.running.end?.('SIGTERM'))
    const result = await run(site)
    expect(result).toMatchObject({ code: 1, report: { outcome: 'left' } })
    expect(names(result.report)[0]).toBe('template-statuses')
    expect(result.stderr).toContain('! Statuses of the template are still in the workflow')
  })

  it('a leftover that somebody else deleted first is not talked about', async () => {
    expect(names((await whole(at(newSite(), DELETE, () => ({ applied: true, gives: 404 })))).report)).toEqual(['board-columns'])
  })

  it.each([
    ['is not there', FEATURES, { gives: { body: { features: [] } } }, 'Jira does not list this feature'],
    ['cannot be read', FEATURES, { gives: 403 }, 'permission denied (HTTP 403)'],
    ['is refused', RELEASES, { gives: 403 }, 'permission denied (HTTP 403)'],
    ['stays off', RELEASES, { gives: 200 }, 'Jira still says that it is off'],
    ['gives no answer', RELEASES, { gives: 'lost' }, 'could not reach Jira']
  ] as [string, string, SiteEvent, string][])('Releases %s', async (_case, request, event, says) => {
    const result = await whole(at(newSite(), request, () => event))
    expect(names(result.report)).toEqual(['releases', 'board-columns'])
    expect(result.report.warnings[0].detail).toContain(says)
    expect(result.stderr).toContain('turn on Releases')
  })

  it('writes nothing when Releases is on already', async () => {
    const site = newSite((world) => (world.releases = 'ENABLED'))
    expect(names((await whole(site)).report)).toEqual(['board-columns'])
    expect(writesOf(site).filter((request) => request.includes('features'))).toEqual([])
  })

  it('the description that cannot be changed', async () => {
    const site = newSite()
    site.before = (_call, _site, request) => (request === DESCRIPTION ? { gives: 500 } : undefined)
    expect(names((await whole(site)).report)).toEqual(['description', 'board-columns'])
  })

  it.each([
    ['cannot be read', BOARD, { gives: 401 }, 'The board could not be read'],
    ['is not there', BOARD, { gives: { body: { values: [] } } }, 'Jira gave no board for the project'],
    ['has columns that cannot be read', 'GET /rest/agile/1.0/board/7', { gives: 'lost' }, 'The board could not be read']
  ] as [string, string, SiteEvent, string][])('a board that %s: every column is listed', async (_case, request, event, says) => {
    const { report } = await whole(at(newSite(), request, () => event))
    expect(names(report)).toEqual(['board-columns'])
    expect(report.warnings[0].detail).toContain(says)
    expect(report.warnings[0].remediation).toContain('1. Backlog, 2. In Progress, 3. AI Testing, 4. In Review, 5. Done')
  })

  it('a board that shows the workflow in order is not talked about, and one in another order is', async () => {
    const shown = at(newSite(), BOARD, (_request, { world }) => void (world.columns = world.flow.statuses.map((id) => [id])))
    expect((await whole(shown)).report.warnings).toEqual([])
    const turned = at(newSite(), BOARD, (_request, { world }) => void (world.columns = [...world.flow.statuses].reverse().map((id) => [id])))
    expect(names((await whole(turned)).report)).toEqual(['board-columns'])
  })

  it.each([
    [FEATURES, 'SIGTERM'],
    [RELEASES, 'SIGHUP'],
    [BOARD, 'SIGINT']
  ] as [string, NodeJS.Signals][])('a signal at %s (%s) ends the run, and the project is named and kept', async (request, signal) => {
    const site = at(newSite(), request, () => void sandbox.running.end?.(signal))
    const result = await run(site)
    expect(result).toMatchObject({ code: 1, report: { outcome: 'left', left: 'PROJ', removed: null } })
    expect(result.stderr).toContain('Project PROJ is there with its statuses and its workflow. Nothing was removed.')
    // It does not go through the steps that are left
    if (request !== BOARD) expect(result.requests.filter((sent) => sent.startsWith(BOARD))).toEqual([])
    expect(writesOf(site)).not.toContain(TRASH)
  })

  it('a computer that sleeps then does not stop it', async () => {
    // Releases and the description are written all the same
    expect(names((await whole(at(newSite(), FEATURES, () => setClock(sandbox, 30_000)))).report)).toEqual(['board-columns'])
  })
})

describe('a tool that gives nothing', () => {
  // Whatever call of jq fails: the project is whole, in the trash, or there and named. Never a success with something missing that is not said
  describe('leaves no project that is not named, whatever call of jq fails', () => {
    /** The calls of a good run, without the ones of its first checks. Jest names its tests before it runs one, so the last call is written here. */
    const [FIRST, LAST] = [17, 65]
    const CALLS = Array.from({ length: LAST - FIRST + 1 }, (_, index) => FIRST + index)
    const outcomes = new Map<number, string>()
    const breaking = async (call: number): Promise<void> => {
      const site = newSite()
      const { code, report, stderr } = await withoutJqCall(site, call)
      const there = site.world.projects.some(({ trashed }) => !trashed)
      const { outcome } = report
      outcomes.set(call, outcome)
      expect(outcome === 'nothing' ? site.world.projects.length : there).toBe(outcome === 'nothing' ? 0 : outcome !== 'removed')
      expect(code).toBe(outcome === 'created' ? 0 : 1)
      if (outcome === 'created') expect(site.world.flow.statuses.length).toBeGreaterThanOrEqual(5)
      else expect(stderr.includes('PROJ') || outcome === 'nothing').toBe(true)
      // No update leaves without every status of the preset
      const updates = sentTo(site, 'POST workflows/update') as { workflows: { statuses: unknown[] }[] }[]
      expect(updates.filter(({ workflows }) => workflows[0].statuses.length !== STATUSES.solo.length)).toEqual([])
      // A project that is there comes with the ids of every status made for it
      if (there && outcome !== 'unknown') {
        const made = site.world.statuses.filter(({ id, project }) => project === NEW_ID && !TEMPLATE.includes(id)).map(({ id }) => id)
        expect(report.statuses.map(({ id }) => id)).toEqual(made)
      }
      expect(siteStatuses(site)).toEqual(SITE_STATUSES)
    }

    it('and these are all the calls of a good run: set LAST to their number when it changes', async () => {
      expect((await whole(newSite())).jqCalls).toBe(LAST)
    })

    it.each(CALLS)('call %i', breaking)

    it('and more than ten of them undo the project', async () => {
      const removed = (): number => [...outcomes.values()].filter((outcome) => outcome === 'removed').length
      // Every call was made above, unless this test runs alone
      for (const call of CALLS) if (removed() <= 10 && !outcomes.has(call)) await breaking(call)
      expect(removed()).toBeGreaterThan(10)
    })
  })
})
