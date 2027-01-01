import {
  allowMoves,
  buildSandbox,
  CLASSIC,
  type Kind,
  manifestOf,
  type Preset,
  removeSandbox,
  runOnSite,
  type Run,
  type Sandbox,
  type Site,
  type SiteIssue,
  siteOf
} from '../../helpers/jira-site-stub'

jest.setTimeout(300_000)

// FR-BRD-006 (#1579), slice 6: `jira-cli.sh close-ticket`, the move to Done with its reason, and the moves that go status by status. The site refuses a
// transition its workflow does not have: a company-managed one has none from Backlog to Done, nor from Done to In progress.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
})
afterAll(() => removeSandbox(sandbox))

const IDS = Object.fromEntries(Object.entries(manifestOf('team').workflow.jira?.statuses ?? {}).map(([name, { id }]) => [name, id]))
const recordOf = (status: string, reason?: string) => ({ status, at: '2026-12-26T10:00:00Z', by: 'workflow-cli', ...(reason ? { reason } : {}) })
const siteAt = (held: string, record: unknown, kind: Kind = 'team-managed', preset: Preset = 'solo'): Site => {
  const issue: SiteIssue = { summary: 'Sample spike', status: IDS[held], type: '10012', labels: [], properties: record ? { 'sf.workflow': record } : {} }
  return allowMoves({ ...siteOf(kind, preset), issues: { 'PROJ-12': issue } })
}
const run = (site: Site, args: string[], env: Record<string, string> = {}, preset: Preset = 'solo'): Promise<Run> =>
  runOnSite(sandbox, site, manifestOf(preset), args, { ...CLASSIC, SF_WORKFLOW_ROUTED: args[0], ...env })
const close = (site: Site, reason = 'completed', env: Record<string, string> = {}, preset: Preset = 'solo'): Promise<Run> => run(site, ['close-ticket', 'PROJ-12', '--reason', reason], env, preset)
const held = ({ issues }: Site): unknown[] => {
  const { status, reason } = (issues['PROJ-12'].properties['sf.workflow'] ?? {}) as { status?: string; reason?: string }
  return [Object.keys(IDS).find((name) => IDS[name] === issues['PROJ-12'].status), status, reason]
}
const writes = ({ requests }: Run): string[] => requests.filter((request) => /^(POST|PUT)/.test(request)).map((request) => request.replace(/^.*\/PROJ-12\//, ''))

describe('jira-cli.sh close-ticket', () => {
  it.each([
    ['completed', 'completed', 'completed'],
    ['not-planned', 'not_planned', 'not planned']
  ])('moves the ticket to Done as %s, and get-ticket gives the reason', async (reason, recorded, said) => {
    const site = siteAt('In Progress', recordOf('In Progress'))
    expect(await close(site, reason)).toMatchObject({ code: 0, stdout: `✓ PROJ-12 closed as ${said}\n`, stderr: '' })
    expect(held(site)).toEqual(['Done', 'Done', recorded])
    expect(JSON.parse((await run(site, ['get-ticket', 'PROJ-12', '--json'])).stdout)).toMatchObject({ state: 'CLOSED', stateReason: recorded, boardStatus: 'Done' })
  })

  it.each<[Kind, Preset]>([
    ['team-managed', 'solo'],
    ['team-managed', 'team'],
    ['company-managed', 'solo'],
    ['company-managed', 'team']
  ])('closes from every status of a %s project (%s)', async (kind, preset) => {
    for (const { name } of manifestOf(preset).workflow.statuses) {
      if (name === 'Done') continue
      const site = siteAt(name, recordOf(name), kind, preset)
      const closed = await close(site, 'not-planned', {}, preset)
      expect([name, closed.code, held(site)]).toEqual([name, 0, ['Done', 'Done', 'not_planned']])
    }
  })

  it('records each status it goes by, and says so', async () => {
    const site = siteAt('Backlog', recordOf('Backlog'), 'company-managed')
    const closed = await close(site)
    expect(closed.stderr).toBe("Notice: Jira offers no transition from 'Backlog' to 'Done': PROJ-12 goes by 'In Progress'.\n")
    expect(writes(closed)).toEqual(['transitions', 'properties/sf.workflow', 'transitions', 'properties/sf.workflow'])
    expect(closed.bodies.filter((body) => body.includes('reason'))).toHaveLength(1)
  })

  it('is taken up where it stopped, when it was cut half-way', async () => {
    const site = siteAt('Backlog', recordOf('Backlog'), 'company-managed')
    let moves = 0
    site.before = (_call, _site, request) => (request.endsWith('/transitions') && ++moves === 2 ? { applied: false, gives: 'lost' } : undefined)
    const cut = await close(site)
    expect([cut.code, cut.stdout, held(site)]).toEqual([1, '', ['In Progress', 'In Progress', undefined]])
    expect(cut.stderr).toContain('run the same command of workflow-cli.sh again')

    site.before = undefined
    expect((await close(site)).code).toBe(0)
    expect(held(site)).toEqual(['Done', 'Done', 'completed'])
  })

  it('writes nothing on a ticket closed for that reason, and refuses another one', async () => {
    const site = siteAt('Done', recordOf('Done', 'not_planned'))
    const same = await close(site, 'not-planned')
    expect([same.code, same.stdout, writes(same)]).toEqual([0, '✓ PROJ-12 is already closed as not planned\n', []])

    const other = await close(site)
    expect([other.code, other.stdout, writes(other), held(site)[2]]).toEqual([1, '', [], 'not_planned'])
    expect(other.stderr).toContain('already closed, and not as completed')
  })

  it.each([
    ['with no record', undefined],
    ['with the record of another status', recordOf('In Progress')]
  ])('gives its reason to a ticket somebody dragged to Done, %s', async (_name, record) => {
    const site = siteAt('Done', record)
    const closed = await close(site, 'not-planned')
    expect([closed.code, writes(closed), held(site)]).toEqual([0, ['properties/sf.workflow'], ['Done', 'Done', 'not_planned']])
  })

  it('does not say it is closed when Jira answered and changed nothing', async () => {
    const site = siteAt('In Progress', recordOf('In Progress'))
    site.writes['PUT /rest/api/3/issue/PROJ-12/properties/sf.workflow'] = () => 200
    const closed = await close(site)
    expect([closed.code, closed.stdout]).toEqual([1, ''])
    expect(closed.stderr).toContain('is not read back as closed as completed')
  })

  it('does not say it is closed when Done is no longer in the Done category', async () => {
    const site = siteAt('In Progress', recordOf('In Progress'))
    site.statuses = site.statuses.map((status) => (status.id === IDS.Done ? { ...status, category: 'IN_PROGRESS' } : status))
    const closed = await close(site)
    expect([closed.code, closed.stdout]).toEqual([1, ''])
    expect(closed.stderr).toContain('Jira still counts it as open')
  })

  it('stops, and names what stands in the way, when no status leads to Done', async () => {
    const site = siteAt('Backlog', recordOf('Backlog'), 'company-managed')
    site.workflows.main.transitions = site.workflows.main.transitions.filter(({ to }) => to !== IDS.Done)
    const closed = await close(site)
    expect([closed.code, closed.stdout, held(site)[0]]).toEqual([1, '', 'In Progress'])
    expect(closed.stderr).toContain("Jira offers no transition from 'In Progress' to 'Done'")
  })

  it.each([
    ['without the marker of workflow-cli.sh', ['PROJ-12', '--reason', 'completed'], { SF_WORKFLOW_ROUTED: '' }, 2],
    ['with the marker of another command', ['PROJ-12', '--reason', 'completed'], { SF_WORKFLOW_ROUTED: 'update-status' }, 2],
    ['for a reason it does not know', ['PROJ-12', '--reason', 'duplicate'], {}, 1],
    ['without a reason', ['PROJ-12'], {}, 1]
  ])('is refused %s, and sends nothing', async (_name, args, env, code) => {
    const refused = await run(siteAt('In Progress', recordOf('In Progress')), ['close-ticket', ...args], env)
    expect([refused.code, refused.stdout, refused.requests]).toEqual([code, '', []])
  })
})

it('does not give the reason of an earlier closing to a ticket somebody closed in Jira since', async () => {
  const reasonOf = async (record: unknown): Promise<unknown> => (JSON.parse((await run(siteAt('Done', record), ['get-ticket', 'PROJ-12', '--json'])).stdout) as { stateReason: unknown }).stateReason
  expect(await reasonOf(recordOf('Done', 'not_planned'))).toBe('not_planned')
  expect(await reasonOf(recordOf('In Review', 'not_planned'))).toBe('completed')
})

describe('jira-cli.sh update-status, status by status', () => {
  const STEPS = { SF_WORKFLOW_MOVE_BY_STEPS: 'yes' }

  it('puts a closed ticket back In progress on a project that has no such transition, and its reason goes', async () => {
    const site = siteAt('Done', recordOf('Done', 'not_planned'), 'company-managed')
    const moved = await run(site, ['update-status', 'PROJ-12', 'In progress'], STEPS)
    expect([moved.code, moved.stdout, held(site)]).toEqual([0, '✓ Ticket PROJ-12 → In Progress\n', ['In Progress', 'In Progress', undefined]])
    expect(moved.stderr).toContain("goes by 'Backlog'")
  })

  it('goes by no other status when it was not asked to: an ordinary move keeps its refusal', async () => {
    const site = siteAt('Backlog', recordOf('Backlog'), 'company-managed')
    const refused = await run(site, ['update-status', 'PROJ-12', 'Done'])
    expect([refused.code, writes(refused), held(site)[0]]).toEqual([1, [], 'Backlog'])
    expect(refused.stderr).toContain('Jira offers no transition')
  })

  it('keeps the reason of a closing when the ticket is already at Done', async () => {
    const site = siteAt('Done', recordOf('Done', 'not_planned'))
    expect((await run(site, ['update-status', 'PROJ-12', 'Done'], STEPS)).code).toBe(0)
    expect(held(site)).toEqual(['Done', 'Done', 'not_planned'])
  })

  it.each([
    ['asks for a field', { hasScreen: true, fields: { resolution: { required: true, hasDefaultValue: false } } }],
    ['is not available', { isAvailable: false }]
  ])('takes no step whose transition %s', async (_name, onIssue) => {
    const site = siteAt('Backlog', recordOf('Backlog'), 'company-managed')
    for (const transition of site.workflows.main.transitions) if (transition.to === IDS['In Progress']) transition.onIssue = onIssue
    const refused = await run(site, ['close-ticket', 'PROJ-12', '--reason', 'completed'])
    expect([refused.code, writes(refused)]).toEqual([1, []])
  })
})

// The second reads of #1582, made for the sync of a pull request, in the moves of a spike: another run takes the ticket somewhere while Jira refuses a move
describe('a move of a spike that Jira refuses', () => {
  const STEPS = { SF_WORKFLOW_MOVE_BY_STEPS: 'yes' }
  const REVIVE = ['update-status', 'PROJ-12', 'In progress']
  /** Refuses the nth move, while another run puts the ticket at `to`, with that record. */
  const refuse = (site: Site, nth: number, to?: string, record?: unknown): Site => {
    let moves = 0
    site.before = (_call, current, request) => {
      if (!request.endsWith('/transitions') || ++moves !== nth) return undefined
      if (to) current.issues['PROJ-12'].status = IDS[to]
      if (record) current.issues['PROJ-12'].properties['sf.workflow'] = record
      return { gives: 400 }
    }
    return site
  }
  const byStep = (): Site => siteAt('Backlog', recordOf('Backlog'), 'company-managed')
  const closedOne = (): Site => siteAt('Done', recordOf('Done', 'not_planned'), 'company-managed')
  const MOVE = 'transitions'
  const NOTE = 'properties/sf.workflow'

  it('takes a refused step whose status the ticket has for that step only: the last move is still made', async () => {
    const site = refuse(byStep(), 1, 'In Progress')
    const closed = await close(site)
    expect([closed.code, writes(closed), held(site)]).toEqual([0, [MOVE, NOTE, MOVE, NOTE], ['Done', 'Done', 'completed']])

    const revived = refuse(closedOne(), 1, 'Backlog')
    const moved = await run(revived, REVIVE, STEPS)
    expect([moved.code, writes(moved), held(revived)]).toEqual([0, [MOVE, NOTE, MOVE, NOTE], ['In Progress', 'In Progress', undefined]])
  })

  it.each([
    ['where it was', undefined],
    ['elsewhere', 'In Review'],
    ['at the end of the way already', 'Done']
  ])('stops at a refused step when the ticket is %s: nothing is recorded, and nothing more is sent', async (_name, to) => {
    const site = refuse(byStep(), 1, to)
    const refused = await close(site)
    expect([refused.code, refused.stdout, writes(refused), held(site)]).toEqual([1, '', [MOVE], [to ?? 'Backlog', 'Backlog', undefined]])
    expect(refused.stderr).toContain("Error: PROJ-12 was not moved to 'In Progress', and nothing was recorded.")
  })

  it('stops at a refused last move, once the step is recorded', async () => {
    const site = refuse(byStep(), 2)
    const refused = await close(site)
    expect([refused.code, refused.stdout, writes(refused), held(site)]).toEqual([1, '', [MOVE, NOTE, MOVE], ['In Progress', 'In Progress', undefined]])
    expect(refused.stderr).toContain("Error: PROJ-12 was not moved to 'Done': it is at 'In Progress' now, and this last move was not recorded.")

    const back = refuse(closedOne(), 2)
    const stopped = await run(back, REVIVE, STEPS)
    expect([stopped.code, stopped.stdout, writes(stopped), held(back)]).toEqual([1, '', [MOVE, NOTE, MOVE], ['Backlog', 'Backlog', undefined]])
  })

  it('records the refused last move of a revival when the ticket is there', async () => {
    const site = refuse(closedOne(), 2, 'In Progress')
    const moved = await run(site, REVIVE, STEPS)
    expect([moved.code, writes(moved), held(site)]).toEqual([0, [MOVE, NOTE, MOVE, NOTE], ['In Progress', 'In Progress', undefined]])
  })

  it.each([
    ['with another reason', recordOf('Done', 'not_planned'), 'not_planned', 1],
    ['with that reason', recordOf('Done', 'completed'), 'completed', 0],
    ['with no reason on record', undefined, 'completed', 0]
  ])('gives no reason to a ticket another run took to Done meanwhile, %s: the same command, run again, tells', async (_name, record, reason, code) => {
    const site = refuse(siteAt('In Progress', recordOf('In Progress')), 1, 'Done', record)
    const refused = await close(site)
    expect([refused.code, refused.stdout, writes(refused)]).toEqual([1, '', [MOVE]])
    expect(refused.stderr).toContain('run the same command of workflow-cli.sh again')
    expect([(await close(site)).code, held(site)]).toEqual([code, ['Done', 'Done', reason]])
  })

  it('keeps the reason of a closing made while Jira refuses a plain move to Done', async () => {
    const site = refuse(siteAt('In Progress', recordOf('In Progress')), 1, 'Done', recordOf('Done', 'not_planned'))
    const refused = await run(site, ['update-status', 'PROJ-12', 'Done'])
    expect([refused.code, writes(refused), held(site)]).toEqual([1, [MOVE], ['Done', 'Done', 'not_planned']])
  })

  it.each<[string, string[], Record<string, string>]>([
    ['the end of a spike', ['close-ticket', 'PROJ-12', '--reason', 'completed'], {}],
    ['a move by steps', ['update-status', 'PROJ-12', 'Done'], STEPS]
  ])('does not wait for a late record in %s, even with the marker of a sync', async (_name, args, env) => {
    const site = siteAt('Done', recordOf('In Review'))
    const refused = await run(site, args, { ...env, SF_WORKFLOW_SYNC_MOVE: '1', SF_WORKFLOW_SYNC_WAITS: '0 0 0' })
    expect([refused.code, refused.stdout, refused.requests.length, writes(refused)]).toEqual([2, '', 1, []])
  })
})
