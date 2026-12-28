import { NEW_ID, type NewProject, newSite, type NewSite, type World, writesOf } from '../../helpers/jira-new-project'
import { at, buildProvisionSandbox, type Moment, NAME, type Provisioned, provisionOn, refuseConnection, resetProvision, setClock } from '../../helpers/jira-provision-run'
import { addAccount, KEY_HELD, removeSandbox, type Sandbox, SETUP_CLASSIC, SETUP_SCOPED, type SiteAnswer, type SiteEvent } from '../../helpers/jira-site-stub'

jest.setTimeout(120_000)

// FR-BRD-007 (#1581), slice 2: the creation of a Jira project, sent once, and its removal, which six facts allow. Every run also checks, in `provisionOn`, that
// no status of the site was touched, that at most one removal was sent, and that nothing was signed with the daily account; `runOnSite` checks the leaks.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildProvisionSandbox()
})
afterAll(() => removeSandbox(sandbox))
beforeEach(() => resetProvision(sandbox))

const CREATE = 'POST /rest/api/3/project'
const READ = `GET /rest/api/3/project/${NEW_ID}`
const BY_KEY = 'GET /rest/api/3/project/PROJ'
const REMOVE = `DELETE /rest/api/3/project/${NEW_ID}`
const SEARCH = 'POST /rest/api/3/search/jql'
const TRASH = 'DELETE project/*?enableUndo=true'
/** A run whose workflow cannot be built, from the first read of it: what comes next is the removal. */
const failing = (change?: (world: World) => void): NewSite => at(newSite(change), 'POST /rest/api/3/workflows/preview', () => ({ gives: 500 }))
/** The same, with something that happens between the creation and the removal: when the run asks whether the project holds a ticket. */
const meanwhile = (then: Moment): NewSite => at(failing(), SEARCH, then)
const mine = (site: NewSite): NewProject => site.world.projects.find(({ id }) => id === NEW_ID) as NewProject
const somebodys = (more: Partial<NewProject> = {}): NewProject => ({ id: '10999', key: 'PROJ', name: 'Voisin factice', description: 'Projet factice', style: 'next-gen', trashed: false, ...more })
const run = (site: NewSite, env: Record<string, string> = {}): Promise<Provisioned> => provisionOn(sandbox, site, 'solo', env)

describe('the creation of the project', () => {
  it('is one POST by the setup account, whose description marks the project with a number of this run', async () => {
    const [first, second] = [failing(), failing()]
    const result = await run(first)
    await run(second)

    expect(result.signed.filter((request) => request.includes(CREATE))).toEqual([`setup ${CREATE}`])
    const [sent, other] = [first, second].map(({ world }) => world.writes[0].body as Record<string, string>)
    expect(sent).toMatchObject({ key: 'PROJ', name: NAME, projectTypeKey: 'software', leadAccountId: 'dummy-setup-id' })
    expect(sent.description).toMatch(/^SaaSFoundry is setting up this project\. Please do not use it yet\. Run [0-9a-f]{32}$/)
    expect(other.description).not.toBe(sent.description)
  })

  it.each([
    ['a key taken since the check', { status: 400, body: { errors: { projectKey: KEY_HELD } } }, 'Jira refused the request (HTTP 400), fields: projectKey'],
    ['a token without the right', 401, 'HTTP 401'],
    ['an account without the right', 403, 'permission denied (HTTP 403)'],
    ['a busy Jira, which did nothing', { status: 429, body: {}, headers: { 'retry-after': '1' } }, 'HTTP 429']
  ] as [string, SiteAnswer, string][])('refused: %s. Nothing was created, nothing is looked for or removed', async (_case, gives, says) => {
    const site = at(newSite(), CREATE, () => ({ gives }))
    const result = await run(site)
    expect(result).toMatchObject({ code: 1, report: { outcome: 'nothing', project: null, left: null, removed: null } })
    expect(result.after).toEqual([CREATE])
    expect(result.stderr).toContain(says)
    expect(result.stderr).toContain('Nothing was created.')
  })

  it.each([5, 6, 7])('never left the computer (curl exit %i): nothing was created', async (exit) => {
    refuseConnection(sandbox, exit)
    const result = await run(newSite())
    expect(result).toMatchObject({ code: 1, report: { outcome: 'nothing' } })
    expect(result.after).toEqual([])
    expect(result.stderr).toContain('Nothing was created.')
  })

  it('says which scopes a scoped token needs', async () => {
    await addAccount(sandbox, 'admin', SETUP_SCOPED)
    try {
      expect((await run(at(newSite(), CREATE, () => ({ gives: 403 })))).stderr).toContain('A scoped token needs manage:jira-project and manage:jira-configuration')
    } finally {
      await addAccount(sandbox, 'admin', SETUP_CLASSIC)
    }
  })
})

describe('the answer to the creation is lost', () => {
  const LOST: [string, SiteEvent['gives']][] = [
    ['the connection is cut', 'lost'],
    ['a 500', 500],
    ['a 503 that says when to try again', { status: 503, body: {}, headers: { 'retry-after': '1' } }],
    ['a 408', 408],
    ['a 409', 409],
    ['an empty 201', { raw: '' }],
    ['a 201 with no id', { status: 201, body: { key: 'PROJ' } }],
    ['a 201 for another key', { status: 201, body: { id: 10999, key: 'OTHER' } }]
  ]
  it.each(LOST)('%s: the project is found by its key and its mark, and the creation is not sent again', async (_case, gives) => {
    const site = at(failing(), CREATE, () => ({ applied: true, gives }))
    const result = await run(site)
    expect(result.after.slice(0, 2)).toEqual([CREATE, BY_KEY])
    expect(result.report).toMatchObject({ outcome: 'removed', project: { id: NEW_ID, key: 'PROJ' } })
    expect(mine(site).trashed).toBe(true)
  })

  it.each(LOST)('%s, and no project after a minute: one may exist, and nothing says that none was created', async (_case, gives) => {
    const site = at(newSite(), CREATE, () => ({ gives }))
    const result = await run(site)
    expect(result).toMatchObject({ code: 1, report: { outcome: 'unknown', project: null, left: 'PROJ', removed: null } })
    expect(result.after).toEqual([CREATE, ...Array<string>(21).fill(BY_KEY)])
    expect(result.stderr).toContain('A project PROJ may exist')
    expect(result.stderr).not.toContain('Nothing was created')
  })

  it('finds a project that Jira shows late', async () => {
    const site = at(failing(), CREATE, () => ({ applied: true, gives: 'lost' }))
    for (const nth of [1, 2, 3]) at(site, BY_KEY, () => ({ gives: 404 }), nth)
    const result = await run(site)
    expect(result.after.filter((request) => request === BY_KEY)).toHaveLength(4)
    expect(result.report.outcome).toBe('removed')
  })

  it.each([
    ['holds another text', (): Partial<World> => ({ projects: [somebodys()] })],
    ['holds the mark of another run', (): Partial<World> => ({ projects: [somebodys({ description: `SaaSFoundry is setting up this project. Please do not use it yet. Run ${'0'.repeat(32)}` })] })],
    ['had the key before it was renamed', (): Partial<World> => ({ projects: [somebodys({ key: 'NEWKEY' })], formerKeys: { PROJ: '10999' } })]
  ])('leaves alone a project that %s', async (_case, held) => {
    const site = at(
      newSite((world) => Object.assign(world, held())),
      CREATE,
      () => ({ gives: 'lost' })
    )
    const result = await run(site)
    expect(result).toMatchObject({ code: 1, report: { outcome: 'unknown', project: null } })
    expect(result.after).toEqual([CREATE, BY_KEY])
    expect(result.stderr).toContain('does not hold the mark of this run')
    expect(result.stderr).toContain('It was not touched.')
    expect(result.stderr).not.toContain('NEWKEY')
    expect(site.world.projects[0].trashed).toBe(false)
  })

  it('leaves alone a former key even when its project holds the mark', async () => {
    const site = at(newSite(), CREATE, () => ({ applied: true, gives: 'lost' }))
    at(site, BY_KEY, (_request, { world }) => {
      mine(site).key = 'NEWKEY'
      world.formerKeys.PROJ = NEW_ID
    })
    const result = await run(site)
    expect(result.after).toEqual([CREATE, BY_KEY])
    expect(result.report.outcome).toBe('unknown')
  })
})

describe('the removal of a project whose workflow cannot be built (AC-4)', () => {
  it('goes to the trash, by its id, once, right after the project was read again', async () => {
    const site = failing()
    const result = await run(site)
    expect(result.code).toBe(1)
    // Then once more, to see that it left
    expect(result.after.slice(-4)).toEqual([SEARCH, READ, `${REMOVE}?enableUndo=true`, READ])
    expect(writesOf(site)).toEqual(['POST project', TRASH])
    expect(mine(site).trashed).toBe(true)
    expect(result.report).toMatchObject({ outcome: 'removed', project: { id: NEW_ID, key: 'PROJ' }, removed: 'PROJ', left: null })
    expect(result.stderr).toContain('Project PROJ was moved to the trash of Jira')
    expect(result.stderr).toContain('for 60 days')
    expect(result.stderr).toContain('Its key stays taken')
  })

  it('says the same without --json, on stderr, with nothing on stdout', async () => {
    const result = await provisionOn(sandbox, failing(), 'solo', {}, ['provision', '--name', NAME, '--account', 'admin'])
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.stderr).toContain('Project PROJ was moved to the trash of Jira')
  })

  it('is not stopped by a new name alone', async () => {
    const site = meanwhile(() => void (mine(site).name = 'Autre factice'))
    expect((await run(site)).report.outcome).toBe('removed')
  })

  // The six facts, one at a time: with one of them broken, no DELETE is sent
  it.each([
    ['a ticket', (site) => void (site.world.tickets = 1), 'it holds a ticket'],
    ['tickets on more than one page', (site) => void (site.world.tickets = 2), 'Jira did not say whether it holds a ticket'],
    ['a search that fails', () => ({ gives: 500 }), 'Jira did not say whether it holds a ticket'],
    ['a search that is refused', () => ({ gives: 400 }), 'Jira did not say whether it holds a ticket'],
    ['an empty search answer', () => ({ gives: { raw: '' } }), 'Jira did not say whether it holds a ticket'],
    ['a search cut with a warning', () => ({ gives: { body: { issues: [], isLast: true, warnings: ['Message localise'] } } }), 'Jira did not say whether it holds a ticket'],
    ['a search that is not finished', () => ({ gives: { body: { issues: [], isLast: false, nextPageToken: 'x' } } }), 'Jira did not say whether it holds a ticket'],
    ['another key', (site) => void (mine(site).key = 'NEWKEY'), 'its key was changed'],
    ['another description', (site) => void (mine(site).description = 'Texte factice'), 'its description is not the one this run wrote'],
    ['a text after the mark', (site) => void (mine(site).description += ' Texte factice'), 'its description is not the one this run wrote'],
    ['the mark of another run', (site) => void (mine(site).description = mine(site).description.replace(/.$/, 'g')), 'its description is not the one this run wrote'],
    ['a project of another kind', (site) => void (mine(site).style = 'classic'), 'it is not the project this run created'],
    ['an archived project', (site) => void (mine(site).archived = true), 'it is not the project this run created'],
    ['ten minutes', () => setClock(sandbox, 600), 'it was created more than 10 minutes ago'],
    ['a night of sleep', () => setClock(sandbox, 30_000), 'it was created more than 10 minutes ago'],
    ['a clock that went back', () => setClock(sandbox, -60), 'the clock of this computer changed'],
    ['a signal', () => void sandbox.running.end?.('SIGTERM'), 'the command was interrupted'],
    ['a closed terminal', () => void sandbox.running.end?.('SIGHUP'), 'the command was interrupted'],
    ['Ctrl-C, which cuts the answer too', () => ({ gives: 'SIGINT' as const }), 'the command was interrupted']
  ] as [string, (site: NewSite) => SiteEvent | void, string][])('is not made after %s', async (_case, then, says) => {
    const site = meanwhile((_request, current) => then(current))
    const result = await run(site)
    expect(result.requests.filter((request) => request.startsWith('DELETE'))).toEqual([])
    expect(mine(site).trashed).toBe(false)
    expect(result).toMatchObject({ code: 1, report: { outcome: 'left', project: { id: NEW_ID, key: 'PROJ' }, left: 'PROJ', removed: null } })
    expect(result.stderr).toContain('Project PROJ is still there, and it is not finished')
    expect(result.stderr).toContain(says)
    expect(result.stderr).toContain('Nothing was removed.')
    expect(result.stderr).toContain('delete it in Jira')
  })

  it.each([
    ['cannot be read', { gives: 500 }, 'it could not be read again'],
    ['is not found', { gives: 404 }, 'it could not be read again'],
    ['has another id', { gives: { body: { id: '10999', key: 'PROJ', style: 'next-gen' } } }, 'it is not the project this run created'],
    ['is a text', { gives: { raw: 'x' } }, 'it could not be read again']
  ] as [string, SiteEvent, string][])('is not made when the project read right before %s', async (_case, event, says) => {
    const site = at(failing(), READ, () => event, 2)
    const result = await run(site)
    expect(result.requests.filter((request) => request.startsWith('DELETE'))).toEqual([])
    expect(result.report.outcome).toBe('left')
    expect(result.stderr).toContain(says)
  })

  it.each([
    ['slept', () => setClock(sandbox, 7200), 'it was created more than 10 minutes ago'],
    ['was stopped', () => void sandbox.running.end?.('SIGTERM'), 'the command was interrupted']
  ])('is not made when the computer %s during that last read', async (_case, then, says) => {
    const result = await run(at(failing(), READ, then, 2))
    expect(result.requests.filter((request) => request.startsWith('DELETE'))).toEqual([])
    expect(result.stderr).toContain(says)
  })

  it.each([
    ['the connection is cut', 'lost'],
    ['a 500', 500],
    ['a 503 that says when to try again', { status: 503, body: {}, headers: { 'retry-after': '1' } }]
  ] as [string, SiteEvent['gives']][])('is sent once when its answer is lost (%s), and the project tells what became of it', async (_case, gives) => {
    const gone = await run(at(failing(), REMOVE, () => ({ applied: true, gives })))
    expect(gone.after.slice(-2)).toEqual([`${REMOVE}?enableUndo=true`, READ])
    expect(gone.report).toMatchObject({ outcome: 'removed', removed: 'PROJ' })

    const there = await run(at(failing(), REMOVE, () => ({ gives })))
    expect(there.after.slice(-2)).toEqual([`${REMOVE}?enableUndo=true`, READ])
    expect(there.report).toMatchObject({ outcome: 'unknown', removed: null, left: 'PROJ' })
    expect(there.stderr).toContain('Project PROJ may still be there')
  })

  it.each([
    [403, 'permission denied (HTTP 403)'],
    [409, 'HTTP 409'],
    [{ status: 429, body: {}, headers: { 'retry-after': '1' } }, 'HTTP 429']
  ] as [SiteAnswer, string][])('is not sent again when Jira refuses it (%j)', async (gives, says) => {
    const site = at(failing(), REMOVE, () => ({ gives }))
    const result = await run(site)
    expect(result.report.outcome).toBe('left')
    expect(result.stderr).toContain(says)
    expect(mine(site).trashed).toBe(false)
  })

  // Seen on a real site: a write answered 204 and nothing changed
  it('is not said when Jira accepts it and the project stays, read four times', async () => {
    const result = await run(at(failing(), REMOVE, () => ({ gives: 204 })))
    expect(result.after.slice(-5)).toEqual([`${REMOVE}?enableUndo=true`, READ, READ, READ, READ])
    expect(result.report).toMatchObject({ outcome: 'unknown', removed: null, left: 'PROJ' })
    expect(result.stderr).toContain('Jira accepted the removal, and it was not seen')
  })

  it('is said when the project leaves a moment after Jira accepted it', async () => {
    const site = at(failing(), REMOVE, () => ({ gives: 204 }))
    at(site, READ, () => void (mine(site).trashed = true), 4)
    expect((await run(site)).report.outcome).toBe('removed')
  })

  it.each([401, 403, 409])('is not said when Jira refuses it (%i) and then hides the project', async (gives) => {
    const site = at(failing(), REMOVE, () => ({ gives }))
    at(site, READ, () => ({ gives: 404 }), 3)
    const result = await run(site)
    expect(result.report).toMatchObject({ outcome: 'unknown', removed: null, left: 'PROJ' })
    expect(result.stderr).not.toContain('was moved to the trash')
  })

  it('is taken as made when somebody else made it a moment before', async () => {
    const site = at(failing(), REMOVE, () => void (mine(site).trashed = true))
    expect((await run(site)).report.outcome).toBe('removed')
  })

  it('is not confirmed when the project cannot be read after a lost answer', async () => {
    const site = at(
      at(failing(), REMOVE, () => ({ applied: true, gives: 'lost' })),
      READ,
      () => ({ gives: 500 }),
      3
    )
    expect((await run(site)).report.outcome).toBe('unknown')
  })
})

describe('what stops the run earlier', () => {
  it('leaves a project that did not keep the text it was created with', async () => {
    const site = at(newSite(), READ, () => void (mine(site).description = ''))
    const result = await run(site)
    expect(writesOf(site)).toEqual(['POST project'])
    expect(result.report.outcome).toBe('left')
    expect(result.stderr).toContain('The new project is not as it was sent')
  })

  it('a signal while the creation is answered: the id is taken, and the project is named and left', async () => {
    const site = at(newSite(), CREATE, () => void sandbox.running.end?.('SIGTERM'))
    const result = await run(site)
    expect(result.after).toEqual([CREATE])
    expect(result).toMatchObject({ code: 1, report: { outcome: 'left', project: { id: NEW_ID, key: 'PROJ' } } })
    expect(result.stderr).toContain('the command was interrupted')
  })

  it('Ctrl-C, which cuts that answer: a project may exist, and it is not looked for', async () => {
    const result = await run(at(newSite(), CREATE, () => ({ applied: true, gives: 'SIGINT' })))
    expect(result.after).toEqual([CREATE])
    expect(result).toMatchObject({ code: 1, report: { outcome: 'unknown', left: 'PROJ' } })
    expect(result.stderr).toContain('A project PROJ may exist')
  })

  it('a computer that slept during the creation: the project is left, and nothing more is written', async () => {
    const site = at(newSite(), CREATE, () => setClock(sandbox, 20_000))
    const result = await run(site)
    expect(writesOf(site)).toEqual(['POST project'])
    expect(result.report.outcome).toBe('left')
    expect(result.stderr).toContain('more than 10 minutes ago')
  })
})
