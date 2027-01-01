import { buildSandbox, CLASSIC, type Kind, manifestOf, removeSandbox, runOnSite, type Sandbox, SCOPED, type Site, siteOf } from '../../helpers/jira-site-stub'

jest.setTimeout(120_000)

// FR-BRD-003 (#1577) — `jira-cli.sh describe`: what the setup needs to propose a mapping, by id. `runOnSite` checks in every run that nothing was written,
// and that no private value and no French name came out.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
})
afterAll(() => removeSandbox(sandbox))

/** The manifest before any mapping: the key alone. */
const KEY_ONLY = { workflow: { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } } }
const describeProject = (site: Site, env: Record<string, string> = CLASSIC, manifest: unknown = KEY_ONLY) => runOnSite(sandbox, site, manifest, ['describe', '--json'], env)

describe('jira-cli.sh describe', () => {
  it.each(['team-managed', 'company-managed'] as Kind[])('gives the types and the workflows of a %s project, with no mapping needed', async (kind) => {
    const site = siteOf(kind, 'solo')
    site.types[0].workflow = 'epics'
    site.workflows.epics = { statuses: ['10001', '10007'], transitions: [{ type: 'INITIAL', to: '10007' }] }

    const run = await describeProject(site)

    expect(run.code).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual({
      describeVersion: 1,
      project: 'PROJ',
      kind,
      archived: false,
      types: [
        { id: '10010', level: 1, translatedName: 'Type français 10010' },
        { id: '10011', level: 0, translatedName: 'Type français 10011' },
        { id: '10012', level: 0, translatedName: 'Type français 10012' },
        { id: '10013', level: 0, translatedName: 'Type français 10013' },
        { id: '10014', level: -1, translatedName: 'Type français 10014' }
      ],
      workflows: [
        {
          typeIds: ['10011', '10012', '10013', '10014'],
          initialStatusId: '10001',
          statuses: [
            { id: '10001', name: 'Wishes', category: 'TODO' },
            { id: '10003', name: 'Doing', category: 'IN_PROGRESS' },
            { id: '10004', name: 'Checking', category: 'IN_PROGRESS' },
            { id: '10006', name: 'Reading', category: 'IN_PROGRESS' },
            { id: '10007', name: 'Closed', category: 'DONE' }
          ]
        },
        {
          typeIds: ['10010'],
          initialStatusId: '10007',
          statuses: [
            { id: '10001', name: 'Wishes', category: 'TODO' },
            { id: '10007', name: 'Closed', category: 'DONE' }
          ]
        }
      ]
    })
    expect(run.requests).toEqual(['GET /rest/api/3/myself', 'GET /rest/api/3/project/PROJ', 'POST /rest/api/3/workflows/preview'])
  })

  it('asks for 25 types at most in a call', async () => {
    const site = siteOf('company-managed', 'solo')
    while (site.types.length < 60) site.types.push({ id: String(20000 + site.types.length), level: 0, workflow: 'main', fields: [] })
    const run = await describeProject(site)
    expect(run.code).toBe(0)
    const asked = run.bodies.map((body) => (JSON.parse(JSON.parse(body) as string) as { issueTypeIds: string[] }).issueTypeIds)
    expect(asked.map(({ length }) => length)).toEqual([25, 25, 10])
    expect(asked.flat()).toEqual(site.types.map(({ id }) => id))
  })

  it('keeps the statuses of every call, and lists a workflow once when its types come in two', async () => {
    const site = siteOf('company-managed', 'solo')
    while (site.types.length < 30) site.types.push({ id: String(20000 + site.types.length), level: 0, workflow: 'main', fields: [] })
    site.types[29].workflow = 'late'
    site.types[0].workflow = 'early'
    site.statuses.push({ id: '10020', name: 'Tôt', rawName: 'Early', category: 'TODO' })
    site.workflows.early = { statuses: ['10020'], transitions: [{ type: 'INITIAL', to: '10020' }] }
    site.workflows.late = { statuses: ['10001'], transitions: [{ type: 'INITIAL', to: '10001' }] }
    const ids = site.types.map(({ id }) => id)
    site.previewCalls = [ids.slice(0, 25), ids.slice(25)]

    const run = await describeProject(site)

    expect(run.code).toBe(0)
    const { workflows } = JSON.parse(run.stdout) as { workflows: { typeIds: string[]; statuses: { name: string }[] }[] }
    expect(workflows).toHaveLength(3)
    expect(workflows.find(({ typeIds }) => typeIds.includes(ids[0]))?.statuses).toEqual([{ id: '10020', name: 'Early', category: 'TODO' }])
    expect(workflows.find(({ typeIds }) => typeIds.includes(ids[1]))?.typeIds).toEqual(ids.slice(1, 29))
  })

  it('leaves out a name that looks like a site, an email or a token', async () => {
    const site = siteOf('team-managed', 'solo')
    site.types[1].name = 'canary.example.com'
    site.types[2].name = 'canary@example.org'
    site.types[3].name = 'ATATT3xFf-canary'
    site.statuses[1].rawName = 'canary-0123456789-0123456789-0123456789'
    const run = await describeProject(site)
    expect(run.code).toBe(0)
    expect(run.stdout).not.toContain('canary')
    expect((JSON.parse(run.stdout) as { types: { translatedName: string | null }[] }).types.map(({ translatedName }) => translatedName)).toEqual([
      'Type français 10010',
      null,
      null,
      null,
      'Type français 10014'
    ])
  })

  it('says that the project is archived', async () => {
    const run = await describeProject({ ...siteOf('company-managed', 'solo'), archived: true })
    expect(run.code).toBe(0)
    expect(JSON.parse(run.stdout)).toMatchObject({ archived: true })
    expect(run.stderr).toContain('project PROJ is archived')
  })

  it('exits 2 when Jira gives two workflows for one type', async () => {
    const site = siteOf('team-managed', 'solo')
    site.workflows.again = { statuses: ['10001'], transitions: [], types: ['10011'] }
    const run = await describeProject(site)
    expect(run).toMatchObject({ code: 2, stdout: '' })
    expect(run.stderr).toContain('more than one workflow')
  })

  it.each([
    ['no project key', { workflow: { tool: 'jira' } }, {}, CLASSIC, 'holds no Jira project key.\n  Run `sf workflow set-ticket-key <KEY>`.'],
    ['a project it cannot see', KEY_ONLY, { 'GET /rest/api/3/project/PROJ': 404 }, CLASSIC, 'Project PROJ does not exist, is archived, or this account cannot see it'],
    ['workflows it cannot read', KEY_ONLY, { 'POST /rest/api/3/workflows/preview': 403 }, SCOPED, 'create one that also has `read:workflow:jira`']
  ])('exits 2 with %s, and says what to do', async (_name, manifest, answers, env, says) => {
    const run = await describeProject({ ...siteOf('team-managed', 'solo'), answers: answers as Site['answers'] }, env, manifest)
    expect(run).toMatchObject({ code: 2, stdout: '' })
    expect(run.stderr).toContain(says)
  })

  it('exits 2 when Jira gives no workflow for a type', async () => {
    const site = siteOf('team-managed', 'solo')
    site.types[2].workflow = 'nowhere'
    const run = await describeProject(site)
    expect(run).toMatchObject({ code: 2, stdout: '' })
    expect(run.stderr).toContain('Jira gave no workflow for some issue types')
  })

  it('exits 1 when it cannot sign in, and takes no other argument', async () => {
    expect(await describeProject({ ...siteOf('team-managed', 'solo'), answers: { 'GET /rest/api/3/myself': 401 } })).toMatchObject({ code: 1, stdout: '' })
    expect(await runOnSite(sandbox, siteOf('team-managed', 'solo'), manifestOf('solo'), ['describe', 'PROJ'])).toMatchObject({ code: 1, requests: [] })
  })
})
