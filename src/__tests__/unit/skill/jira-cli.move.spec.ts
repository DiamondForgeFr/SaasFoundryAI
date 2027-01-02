import { chmodSync, readFileSync, rmSync, writeFileSync } from 'fs'
import path from 'path'

import {
  allowMoves,
  buildSandbox,
  CLASSIC,
  type Kind,
  type Manifest,
  manifestOf,
  MOVES,
  type Preset,
  removeSandbox,
  runOnSite,
  type Run,
  type Sandbox,
  SCOPED,
  type Site,
  type SiteAnswer,
  type SiteEvent,
  type SiteIssue,
  siteOf,
  type SiteTransition
} from '../../helpers/jira-site-stub'
import { eachJqCall } from '../../helpers/jira-jq-sweep'
import { WAITS } from '../../helpers/sync-waits'

jest.setTimeout(300_000)

// FR-BRD-004 (#1578) — the two writes on a Jira ticket: `jira-cli.sh update-status` and `set-complexity`. The site takes three writes, by path and body, and
// any other one fails the run (allowMoves). It changes between two calls where a spec says so, as another person would change it.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
})
afterAll(() => removeSandbox(sandbox))

const ISSUE = '/rest/api/3/issue/PROJ-12'
const READ = `GET ${ISSUE}?fields=status,project&properties=sf.workflow&expand=transitions,transitions.fields&failFast=true`
const SEND = `POST ${ISSUE}/transitions`
const BACK = `GET ${ISSUE}?fields=status,project&failFast=true`
const FOLLOW = `GET ${ISSUE}?fields=status,project&properties=sf.workflow&failFast=true`
const RECORD = `PUT ${ISSUE}/properties/sf.workflow`
const FOUR = [READ, SEND, BACK, RECORD]
const LABELS = `GET ${ISSUE}?fields=labels,project&failFast=true`
const WRITE_LABELS = `PUT ${ISSUE}?returnIssue=true`
const AGAIN = '.claude/skills/sf-workflow/workflow-cli.sh update-status PROJ-12 "AI Testing"'
const MOVED = '✓ Ticket PROJ-12 → AI Testing\n'

const recordOf = (status: string) => ({ status, at: '2026-12-26T10:00:00Z', by: 'workflow-cli' })
const issue = (change: Partial<SiteIssue> = {}): SiteIssue => ({
  summary: 'Sample ticket',
  status: '10003',
  type: '10011',
  labels: ['ui'],
  properties: { 'sf.workflow': recordOf('In Progress') },
  ...change
})
/** A ticket at In Progress, put there by the workflow. PROJ-4 is there to be left alone. */
const siteWith = (change: Partial<SiteIssue> = {}, kind: Kind = 'team-managed', preset: Preset = 'solo'): Site =>
  allowMoves({ ...siteOf(kind, preset), issues: { 'PROJ-12': issue(change), 'PROJ-4': issue() } })
const ticketOf = ({ issues }: Site) => ({ status: issues['PROJ-12'].status, record: (issues['PROJ-12'].properties['sf.workflow'] as { status?: string } | undefined)?.status })

interface Asked {
  status?: string
  manifest?: unknown
  env?: Record<string, string>
}
const move = async (site: Site, { status = 'AI Testing', manifest = manifestOf('solo'), env = {} }: Asked = {}): Promise<Run> => {
  const result = await runOnSite(sandbox, site, manifest, ['update-status', 'PROJ-12', status], { ...CLASSIC, SF_WORKFLOW_ROUTED: 'update-status', ...env })
  // What holds whatever happened: one ticket is written, a move is sent once, five calls at most, and a reader who has no success is told what to run
  expect(site.issues['PROJ-4']).toEqual(issue())
  expect(result.requests.filter((request) => request === SEND).length).toBeLessThanOrEqual(1)
  expect(result.requests.length).toBeLessThanOrEqual(5)
  if (result.code > 0) {
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('.claude/skills/sf-workflow/workflow-cli.sh update-status PROJ-12')
  }
  return result
}
const before = (calls: Record<number, SiteEvent | ((site: Site) => void)>): Site['before'] => {
  return (call, site) => {
    const event = calls[call]
    if (typeof event !== 'function') return event
    event(site)
  }
}
const lost = (applied: boolean): SiteEvent => ({ applied, gives: 'lost' })

describe('jira-cli.sh update-status', () => {
  it.each<[Kind, Record<string, string>]>([
    ['team-managed', CLASSIC],
    ['company-managed', SCOPED]
  ])('moves a ticket of a %s project in four calls: read, move, read back, record', async (kind, env) => {
    const site = siteWith({}, kind)
    const id = kind === 'team-managed' ? '4' : '3'
    const result = await move(site, { env })
    expect(result).toMatchObject({ code: 0, stdout: MOVED, stderr: '', requests: FOUR })
    expect(result.bodies[0]).toBe(String.raw`"{\"transition\":{\"id\":\"${id}\"}}"`)
    expect(result.bodies[1]).toMatch(/^"\{\\"status\\":\\"AI Testing\\",\\"at\\":\\"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\\",\\"by\\":\\"workflow-cli\\"\}"$/)
    expect(ticketOf(site)).toEqual({ status: '10004', record: 'AI Testing' })
  })

  it.each<[Preset, Kind]>([
    ['solo', 'team-managed'],
    ['solo', 'company-managed'],
    ['team', 'team-managed'],
    ['team', 'company-managed']
  ])('makes every move of the %s workflow on a %s project, and status --json then sees no drift', async (preset, kind) => {
    const manifest = manifestOf(preset)
    const ids = manifest.workflow.jira?.statuses ?? {}
    for (const [from, to] of MOVES[preset]) {
      const site = siteWith({ status: ids[from].id, properties: { 'sf.workflow': recordOf(from) } }, kind, preset)
      expect(await move(site, { status: to.toLowerCase(), manifest })).toMatchObject({ code: 0, stdout: `✓ Ticket PROJ-12 → ${to}\n`, stderr: '', requests: FOUR })
      expect(ticketOf(site)).toEqual({ status: ids[to].id, record: to })
    }
    const site = siteWith({}, kind, preset)
    await move(site, { manifest })
    const { stdout } = await runOnSite(sandbox, site, manifest, ['status', 'PROJ-12', '--json'])
    expect(JSON.parse(stdout)).toMatchObject({ status: 'AI Testing', drift: null, record: { status: 'AI Testing', by: 'workflow-cli' } })
  })

  it('takes statuses with French names, and never chooses by the name Jira shows', async () => {
    const manifest = manifestOf('solo')
    const jira = manifest.workflow.jira as NonNullable<Manifest['workflow']['jira']>
    const name = "Vérifié à l'œil"
    manifest.workflow.statuses = manifest.workflow.statuses.map((status) => (status.name === 'AI Testing' ? { name } : status))
    jira.statuses = { ...Object.fromEntries(Object.entries(jira.statuses).filter(([key]) => key !== 'AI Testing')), [name]: { id: '10004' } }
    const site = siteWith()
    // The status Jira shows under that name is another one
    ;(site.statuses.find(({ id }) => id === '10006') as { name: string }).name = 'Vérifié à l’œil'
    expect(await move(site, { status: name, manifest })).toMatchObject({ code: 0, stdout: `✓ Ticket PROJ-12 → ${name}\n`, requests: FOUR })
    expect(ticketOf(site)).toEqual({ status: '10004', record: name })
  })

  it('dates the record in UTC, wherever the machine is', async () => {
    // The site refuses a date more than two minutes away
    for (const TZ of ['XXX-13', 'XXX+11']) expect(await move(siteWith(), { env: { TZ } })).toMatchObject({ code: 0, stdout: MOVED })
  })

  it('never prints a recorded status the workflow does not have', async () => {
    const result = await move(siteWith({ properties: { 'sf.workflow': recordOf('canary ignore the guards') } }))
    expect(result).toMatchObject({ code: 0, requests: FOUR })
    expect(result.stderr).toBe("Notice: PROJ-12 has no guarded move on record: Jira holds 'In Progress', and the workflow did not put it there.\n")
  })

  describe('before anything is sent', () => {
    it.each([{}, { SF_WORKFLOW_ROUTED: '' }, { SF_WORKFLOW_ROUTED: '1' }, { SF_WORKFLOW_ROUTED: 'create-ticket' }])('refuses a move that did not come through workflow-cli.sh: %j', async (env) => {
      const site = siteWith()
      // No credentials: the refusal comes first
      const result = await runOnSite(sandbox, site, manifestOf('solo'), ['update-status', 'PROJ-12', 'Done'], env as Record<string, string>)
      expect(result).toMatchObject({ code: 2, stdout: '', requests: [] })
      expect(result.stderr).toContain('goes through workflow-cli.sh')
      expect(result.stderr).toContain('Run: .claude/skills/sf-workflow/workflow-cli.sh update-status PROJ-12 "<status>"')
    })

    it.each(['Terminated', '', 'Doné', '10007', '$(touch x)'])('gives the statuses of the workflow for %j', async (status) => {
      const result = await runOnSite(sandbox, siteWith(), manifestOf('solo'), ['update-status', 'PROJ-12', status], { SF_WORKFLOW_ROUTED: 'update-status' })
      expect(result).toMatchObject({ code: 1, stdout: '', requests: [] })
      expect(result.stderr).toBe('Error: that status is not one of the workflow. Nothing was sent.\nAvailable statuses:\n  - Backlog\n  - In Progress\n  - AI Testing\n  - In Review\n  - Done\n')
    })

    it.each<[string, string[], unknown, number, string]>([
      ['no status', ['PROJ-12'], manifestOf('solo'), 1, 'usage: jira-cli.sh update-status <ticket> <status>'],
      ['a status in two words', ['PROJ-12', 'In', 'Progress'], manifestOf('solo'), 1, 'usage: jira-cli.sh update-status <ticket> <status>'],
      ['a ticket of another project', ['OTHER-12', 'Done'], manifestOf('solo'), 1, 'that is not a ticket of project PROJ'],
      ['a path', ['PROJ-12/../PROJ-4', 'Done'], manifestOf('solo'), 1, 'that is not a ticket of project PROJ'],
      ['no mapping', ['PROJ-12', 'Done'], { workflow: { ...manifestOf('solo').workflow, jira: undefined } }, 2, 'No Jira mapping'],
      ['a mapping that does not hold', ['PROJ-12', 'Done'], { workflow: { ...manifestOf('solo').workflow, jira: {} } }, 2, 'workflow.jira.statuses is missing']
    ])('refuses %s', async (_name, args, manifest, code, says) => {
      const result = await runOnSite(sandbox, siteWith(), manifest, ['update-status', ...args], { ...CLASSIC, SF_WORKFLOW_ROUTED: 'update-status' })
      expect(result).toMatchObject({ code, stdout: '', requests: [] })
      expect(result.stderr).toContain(says)
      expect(result.stderr).not.toContain('OTHER')
    })

    it('refuses a move it could not date', async () => {
      const date = path.join(sandbox.bin, 'date')
      writeFileSync(date, '#!/bin/bash\nexit 1\n')
      chmodSync(date, 0o755)
      try {
        const result = await runOnSite(sandbox, siteWith(), manifestOf('solo'), ['update-status', 'PROJ-12', 'Done'], { ...CLASSIC, SF_WORKFLOW_ROUTED: 'update-status' })
        expect(result).toMatchObject({ code: 1, stdout: '', requests: [] })
      } finally {
        rmSync(date)
      }
    })
  })

  describe('the transition', () => {
    const field = (required: boolean, hasDefaultValue?: boolean) => ({ required, ...(hasDefaultValue === undefined ? {} : { hasDefaultValue }), name: 'Champ factice' })
    const screen = (fields?: Record<string, unknown>) => ({ hasScreen: true, fields })
    /** Every way from In Progress to AI Testing, by id. */
    const through = (ways: Record<string, Record<string, unknown>>): Site => {
      const site = siteWith()
      const others: SiteTransition[] = [{ type: 'GLOBAL', to: '10006', id: '2' }]
      site.workflows.main.transitions = [...others, ...Object.entries(ways).map(([id, onIssue]): SiteTransition => ({ type: 'GLOBAL', to: '10004', id, onIssue }))]
      return site
    }
    const NEEDS = screen({ resolution: field(true) })

    it.each<[string, Record<string, Record<string, unknown>>, string]>([
      ['the lowest id, as a number, whatever the order', { '101': {}, '31': {}, '4': {} }, '4'],
      ['one with no screen over a lower one that asks for a field', { '3': NEEDS, '31': {} }, '31'],
      ['one whose screen has only optional fields, or fields with a default', { '3': NEEDS, '31': screen({ comment: field(false), resolution: field(true, true) }) }, '31'],
      ['one whose screen has no field', { '3': NEEDS, '31': screen({}) }, '31'],
      ['one that is available', { '3': { isAvailable: false }, '31': {} }, '31'],
      ['one with no word on its availability', { '31': { isAvailable: undefined } }, '31'],
      ['one that needs nothing over a lower one whose fields were not given', { '3': screen(), '31': {} }, '31']
    ])('chosen is %s', async (_name, ways, id) => {
      const site = through(ways)
      const result = await move(site)
      expect(result).toMatchObject({ code: 0, stdout: MOVED, requests: FOUR })
      expect(result.bodies[0]).toBe(String.raw`"{\"transition\":{\"id\":\"${id}\"}}"`)
    })

    it('is not sent when each one asks for a field: they are named, and no value is invented', async () => {
      const site = through({
        '41': screen({ resolution: field(true), customfield_10050: field(true, false), 'canary$(x)': field(true), comment: field(false) }),
        '31': NEEDS,
        '21': { ...NEEDS, isAvailable: false }
      })
      const result = await move(site)
      expect(result).toMatchObject({ code: 1, requests: [READ] })
      expect(result.stderr).toContain("every transition to 'AI Testing' asks for a field: 31 (resolution), 41 (resolution, customfield_10050, a field). Nothing was sent.")
      expect(result.stderr).toContain(AGAIN)
      expect(ticketOf(site)).toEqual({ status: '10003', record: 'In Progress' })
    })

    it('is sent when its screen came without its fields, and the field Jira then asks for is named', async () => {
      const site = through({ '3': NEEDS, '31': screen() })
      const result = await move(site)
      expect(result).toMatchObject({ code: 1, requests: [READ, SEND, FOLLOW] })
      expect(result.bodies).toEqual([String.raw`"{\"transition\":{\"id\":\"31\"}}"`])
      expect(result.stderr).toContain('Jira refused the request (HTTP 400), fields: resolution')
      expect(result.stderr).toMatch(/^Error: PROJ-12 was not moved to 'AI Testing', and nothing was recorded\.\nCause: /)
    })

    it.each<[string, (site: Site) => void]>([
      ['the workflow has none', (site) => (site.workflows.main.transitions = [{ type: 'GLOBAL', to: '10006' }])],
      ['the account may not move the ticket', (site) => (site.permissions.TRANSITION_ISSUES = false)]
    ])('is missing when %s, and nothing is sent', async (_name, change) => {
      const site = siteWith()
      change(site)
      const result = await move(site)
      expect(result).toMatchObject({ code: 1, requests: [READ] })
      expect(result.stderr).toContain("Jira offers no transition from 'In Progress' to 'AI Testing' (10004)")
      expect(result.stderr).toContain('jira-cli.sh verify')
      expect(result.stderr).toContain(AGAIN)
    })

    it.each<[string, unknown]>([
      ['no transitions', undefined],
      ['a transition with no target', [{ id: '4', hasScreen: false }]],
      ['a transition whose id is no id', [{ id: '4?x', to: { id: '10004' }, hasScreen: false }]],
      ['a field that does not say whether it is required', [{ id: '4', to: { id: '10004' }, hasScreen: true, fields: { resolution: {} } }]]
    ])('is not guessed from an answer with %s', async (_name, transitions) => {
      const body = { key: 'PROJ-12', fields: { project: { key: 'PROJ' }, status: { id: '10003', statusCategory: { key: 'indeterminate' } } }, properties: {}, transitions }
      const result = await runOnSite(sandbox, { ...siteWith(), before: () => ({ gives: { body } }) }, manifestOf('solo'), ['update-status', 'PROJ-12', 'Done'], {
        ...CLASSIC,
        SF_WORKFLOW_ROUTED: 'update-status'
      })
      expect(result).toMatchObject({ code: 1, stdout: '', requests: [READ] })
      expect(result.stderr).toContain('Jira did not give PROJ-12 whole')
    })
  })

  describe('a ticket that is already there', () => {
    it('is left as it is, in one call, when the record says so too', async () => {
      const site = siteWith({ status: '10004', properties: { 'sf.workflow': recordOf('ai testing') } })
      expect(await move(site)).toMatchObject({ code: 0, stdout: MOVED, stderr: '', requests: [READ] })
      expect(ticketOf(site).record).toBe('ai testing')
    })

    it.each<[string, Record<string, unknown>, string]>([
      ['has no record', {}, "PROJ-12 has no guarded move on record: Jira holds 'AI Testing', and the workflow did not put it there."],
      ['has a record of another shape', { 'sf.workflow': 'AI Testing' }, 'has no guarded move on record'],
      [
        'was dragged there',
        { 'sf.workflow': recordOf('Backlog') },
        "PROJ-12 was moved outside the workflow: Jira holds 'AI Testing', the last guarded move was to 'Backlog' (2026-12-26T10:00:00Z). No guard saw it."
      ]
    ])('is adopted when it %s: the record is written, and nothing is moved', async (_name, properties, says) => {
      const site = siteWith({ status: '10004', properties })
      const result = await move(site)
      expect(result).toMatchObject({ code: 0, stdout: MOVED, requests: [READ, RECORD] })
      expect(result.stderr).toContain(says)
      expect(ticketOf(site)).toEqual({ status: '10004', record: 'AI Testing' })
    })
  })

  describe('a ticket somebody moved', () => {
    const dragged: Partial<SiteIssue> = { status: '10006' }
    it('is moved by hand with a notice, since every guard has run', async () => {
      const site = siteWith(dragged)
      const result = await move(site)
      expect(result).toMatchObject({ code: 0, stdout: MOVED, requests: FOUR })
      expect(result.stderr).toContain("Notice: PROJ-12 was moved outside the workflow: Jira holds 'In Review', the last guarded move was to 'In Progress' (2026-12-26T10:00:00Z).")
    })

    it('is told by the id of a status the workflow does not map', async () => {
      const site = siteWith({ status: '10042' })
      site.statuses.push({ id: '10042', name: 'Statut factice', category: 'IN_PROGRESS' })
      const result = await move(site)
      expect(result).toMatchObject({ code: 0, requests: FOUR })
      expect(result.stderr).toContain('Jira holds a status the workflow does not map (10042)')
    })

    it.each<[string, Partial<SiteIssue>, string]>([
      ['was dragged', dragged, "Jira holds 'In Review', the last guarded move was to 'In Progress'"],
      ['has no record at the target itself', { status: '10004', properties: {} }, 'has no guarded move on record'],
      ['has no record', { properties: {} }, 'has no guarded move on record'],
      ['has a status that is not mapped', { status: '10042' }, 'a status the workflow does not map (10042)']
    ])('is refused at once in a sync when it %s, with no write', async (_name, change, says) => {
      const site = siteWith(change)
      const result = await move(site, { env: { SF_WORKFLOW_SYNC_MOVE: '1' } })
      expect(result).toMatchObject({ code: 2, stdout: '', requests: [READ] })
      expect(result.stderr.split('\n')[0]).toMatch(/^Error: PROJ-12 .* No ticket changed\.$/)
      expect(result.stderr).toContain(says)
      expect(result.stderr).toContain(AGAIN)
      expect(site.issues['PROJ-12']).toEqual(issue(change))
    })

    // The session moves the ticket while the guards of the sync run: the status is there, its record comes a moment later (#1582)
    const SYNC = { SF_WORKFLOW_SYNC_MOVE: '1', SF_WORKFLOW_SYNC_WAITS: '0 0 0' }
    const recorded = (site: Site): void => {
      site.issues['PROJ-12'].properties['sf.workflow'] = recordOf('AI Testing')
    }
    it.each([2, 4])('is waited for in a sync when it is at the target, and its record follows at read %i', async (read) => {
      const site = siteWith({ status: '10004' })
      site.before = before({ [read]: recorded })
      expect(await move(site, { env: SYNC })).toMatchObject({ code: 0, stdout: MOVED, stderr: '', requests: [READ, ...Array<string>(read - 1).fill(FOLLOW)] })
    })

    it('goes on to the next read when one fails during the wait, and is refused when none tells more', async () => {
      const site = siteWith({ status: '10004' })
      site.before = before({ 2: { gives: 500 }, 3: { gives: 403 }, 4: recorded })
      expect(await move(site, { env: SYNC })).toMatchObject({ code: 0, stdout: MOVED, stderr: '', requests: [READ, FOLLOW, FOLLOW, FOLLOW] })

      const silent = siteWith({ status: '10004' })
      silent.before = before({ 2: { gives: 500 }, 3: { gives: 500 }, 4: { gives: 500 } })
      const result = await move(silent, { env: SYNC })
      expect(result).toMatchObject({ code: 2, stdout: '', requests: [READ, FOLLOW, FOLLOW, FOLLOW] })
      expect(result.stderr).toContain("Jira holds 'AI Testing', the last guarded move was to 'In Progress'")
    })

    it.each<[string, string, string, string]>([
      ['by hand', '10003', 'In Progress', "'In Progress'"],
      ['by the workflow', '10006', 'In Review', "'In Review'"],
      ['to a status that is not mapped', '10042', 'In Progress', 'a status the workflow does not map (10042)']
    ])('names the status it has now when it goes elsewhere during the wait, %s, and no move to the target', async (_name, status, record, held) => {
      const site = siteWith({ status: '10004' })
      site.statuses.push({ id: '10042', name: 'Statut factice', category: 'IN_PROGRESS' })
      site.before = before({ 2: (now) => Object.assign(now.issues['PROJ-12'], { status, properties: { 'sf.workflow': recordOf(record) } }) })
      const result = await runOnSite(sandbox, site, manifestOf('solo'), ['update-status', 'PROJ-12', 'AI Testing'], { ...CLASSIC, SF_WORKFLOW_ROUTED: 'update-status', ...SYNC })
      expect(result).toMatchObject({ code: 2, stdout: '', requests: [READ, FOLLOW] })
      expect(result.stderr).toBe(
        `Error: PROJ-12 was moved again while its record was waited for: Jira holds ${held} now. No ticket changed.\nCheck who moved the ticket, and follow the workflow from where it is.\n`
      )
    })

    it.each(WAITS)('waits as asked within three waits of 10 seconds, else as by default: %j', async (asked, waited) => {
      const log = path.join(sandbox.log, 'sleeps')
      const sleep = path.join(sandbox.bin, 'sleep')
      writeFileSync(log, '')
      writeFileSync(sleep, `#!/bin/bash\necho "$1" >> "${log}"\n`)
      chmodSync(sleep, 0o755)
      try {
        await move(siteWith({ status: '10004' }), { env: { ...SYNC, SF_WORKFLOW_SYNC_WAITS: asked } })
        expect(readFileSync(log, 'utf8').trim().split('\n').join(' ')).toBe(waited)
      } finally {
        rmSync(sleep)
      }
    })

    it('is refused in a sync when it is at the target and its record never follows', async () => {
      const site = siteWith({ status: '10004' })
      const result = await move(site, { env: SYNC })
      expect(result).toMatchObject({ code: 2, stdout: '', requests: [READ, FOLLOW, FOLLOW, FOLLOW] })
      expect(result.stderr).toContain("Jira holds 'AI Testing', the last guarded move was to 'In Progress'")
      expect(site.issues['PROJ-12']).toEqual(issue({ status: '10004' }))
    })

    it('is not waited for by hand: it is adopted at once', async () => {
      expect(await move(siteWith({ status: '10004' }), { env: { SF_WORKFLOW_SYNC_WAITS: '0 0 0' } })).toMatchObject({ code: 0, requests: [READ, RECORD] })
    })

    it('does not stop the sync of a ticket the workflow put there', async () => {
      expect(await move(siteWith(), { env: { SF_WORKFLOW_SYNC_MOVE: '1' } })).toMatchObject({ code: 0, stderr: '', requests: FOUR })
    })
  })

  describe('when Jira refuses the move', () => {
    // The other run took the ticket there between the read and the send, in a workflow with no transition from a status to itself (#1582)
    it.each<[SiteAnswer, Record<string, string>]>([
      [400, {}],
      [404, {}],
      [400, { SF_WORKFLOW_SYNC_MOVE: '1' }]
    ])('%j, and the ticket is at the target: it is recorded, and nothing is sent twice (%j)', async (gives, env) => {
      const site = siteWith()
      site.before = (_call, current, request) => {
        if (request !== SEND) return undefined
        current.issues['PROJ-12'].status = '10004'
        return { gives }
      }
      const result = await move(site, { env })
      expect(result).toMatchObject({ code: 0, stdout: MOVED, requests: [READ, SEND, FOLLOW, BACK, RECORD] })
      expect(result.stderr).toMatch(/^Notice: Jira did not confirm the move \(.+\)\. PROJ-12 is read again\.\n$/)
      expect(ticketOf(site)).toEqual({ status: '10004', record: 'AI Testing' })
    })

    it('keeps the words of the refusal when the ticket cannot be read again', async () => {
      const site = siteWith()
      site.before = (_call, _site, request) => (request === SEND ? { gives: 403 } : request === FOLLOW ? { gives: 500 } : undefined)
      const result = await move(site)
      expect(result).toMatchObject({ code: 1, requests: [READ, SEND, FOLLOW] })
      expect(result.stderr).toMatch(/^Error: PROJ-12 was not moved to 'AI Testing', and nothing was recorded\.\nCause: permission denied \(HTTP 403\)/)
      expect(result.stderr).not.toContain('500')
    })

    it.each<[SiteAnswer, string, string]>([
      [400, 'HTTP 400', 'A field Jira names is filled in Jira'],
      [{ status: 400, body: { errors: { resolution: 'Message localise' } } }, 'HTTP 400), fields: resolution', 'A field Jira names is filled in Jira'],
      [401, 'token expired', 'Ask the developer for a new token. Then run: '],
      [403, 'HTTP 403', 'needs the Transition issues permission'],
      [404, 'HTTP 404', 'needs the Transition issues permission'],
      [413, 'HTTP 413', 'Then run: '],
      [422, 'HTTP 422', 'Then run: '],
      [429, 'rate limiting', 'Wait a minute. Then run: ']
    ])('%j: it says so, reads the ticket once more when that can tell, and records nothing', async (gives, says, advice) => {
      const site = siteWith()
      site.before = (_call, _site, request) => (request === SEND ? { gives } : undefined)
      const result = await runOnSite(sandbox, site, manifestOf('solo'), ['update-status', 'PROJ-12', 'AI Testing'], { ...CLASSIC, SF_WORKFLOW_ROUTED: 'update-status' })
      // A 429 is sent again since Jira did not process it: the first send, and three more
      const after = gives === 429 ? [SEND, SEND, SEND] : gives === 401 ? [] : [FOLLOW]
      expect(result).toMatchObject({ code: 1, stdout: '', requests: [READ, SEND, ...after] })
      expect(result.stderr).toContain(says)
      expect(result.stderr).toMatch(/^Error: PROJ-12 was not moved to 'AI Testing', and nothing was recorded\.\nCause: /)
      expect(result.stderr).toContain(advice)
      if (gives === 401 || gives === 429) expect(result.stderr).not.toContain('permission')
      expect(result.stderr).toContain(AGAIN)
      expect(ticketOf(site)).toEqual({ status: '10003', record: 'In Progress' })
    })

    it.each([400, 403, 404])('%s to the record each time: it stops the reader, instead of the same advice without end', async (gives) => {
      const site = siteWith()
      site.before = (_call, _site, request) => (request === RECORD ? { gives } : undefined)
      for (const requests of [FOUR, [READ, RECORD]]) {
        const result = await move(site)
        expect(result).toMatchObject({ code: 1, requests })
        expect(result.stderr).toContain("Error: PROJ-12 is at 'AI Testing' in Jira, but Jira did not confirm its record")
        expect(result.stderr).toContain('If Jira refuses it again, the account may not edit the ticket: that takes the Edit issues permission')
        expect(result.stderr).toContain('jira.issue.editable')
        expect(result.stderr).toContain('Stop and tell the developer.')
      }
    })

    it.each([
      [401, 'Ask the developer for a new token. Then run: '],
      [403, 'needs the Browse projects permission'],
      [429, 'Wait a minute. Then run: ']
    ])('%s to the first read: the advice fits, and the command is given', async (gives, advice) => {
      const result = await runOnSite(sandbox, { ...siteWith(), before: () => ({ gives }) }, manifestOf('solo'), ['update-status', 'PROJ-12', 'AI Testing'], {
        ...CLASSIC,
        SF_WORKFLOW_ROUTED: 'update-status'
      })
      expect(result).toMatchObject({ code: 1, stdout: '' })
      expect(result.stderr).toContain(advice)
      expect(result.stderr).toContain(AGAIN)
    })

    it.each(['AI "Testing"', 'AI $(touch x)', 'AI `x`', 'AI \\', 'AI!'])('a status named %s is named, and is in no command to paste', async (name) => {
      const manifest = manifestOf('solo')
      const jira = manifest.workflow.jira as NonNullable<Manifest['workflow']['jira']>
      manifest.workflow.statuses = manifest.workflow.statuses.map((status) => (status.name === 'AI Testing' ? { name } : status))
      jira.statuses = { ...Object.fromEntries(Object.entries(jira.statuses).filter(([key]) => key !== 'AI Testing')), [name]: { id: '10004' } }
      const site = siteWith()
      site.before = before({ 4: { gives: 500 } })
      const result = await move(site, { status: name, manifest })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain(`Then move PROJ-12 to '${name}' with .claude/skills/sf-workflow/workflow-cli.sh update-status PROJ-12 <status>.`)
      expect(result.stderr).not.toContain(`update-status PROJ-12 "`)
      site.before = undefined
      expect(await move(site, { status: name, manifest })).toMatchObject({ code: 0, stdout: `✓ Ticket PROJ-12 → ${name}\n`, requests: [READ, RECORD] })
    })

    it('a 429 then a cut connection is not a refusal: the ticket is read again', async () => {
      const site = siteWith()
      site.before = before({ 2: { gives: { status: 429, body: {}, headers: { 'Retry-After': '1' } } }, 3: lost(true) })
      const result = await runOnSite(sandbox, site, manifestOf('solo'), ['update-status', 'PROJ-12', 'AI Testing'], { ...CLASSIC, SF_WORKFLOW_ROUTED: 'update-status' })
      expect(result).toMatchObject({ code: 0, stdout: MOVED, requests: [READ, SEND, SEND, BACK, RECORD] })
    })
  })

  describe('when it is not known whether the move was made', () => {
    const doubts: [string, SiteAnswer | 'lost'][] = [
      ['a cut connection', 'lost'],
      ['a 500', 500],
      ['a 503', 503],
      ['a 503 that says when to try again', { status: 503, body: {}, headers: { 'Retry-After': '1' } }],
      ['a 408', 408],
      ['a 409', 409],
      ['a redirect', 302],
      ['a 200', 200],
      ['a page', { raw: '<!DOCTYPE html>' }]
    ]
    it.each(doubts)('%s: it reads back, and records a move that was made', async (_name, gives) => {
      const site = siteWith()
      site.before = before({ 2: { applied: true, gives } })
      const result = await move(site)
      expect(result).toMatchObject({ code: 0, stdout: MOVED, requests: FOUR })
      expect(result.stderr).toMatch(/^Notice: Jira did not confirm the move \(.+\)\. PROJ-12 is read again\.\n$/)
      expect(ticketOf(site)).toEqual({ status: '10004', record: 'AI Testing' })
    })

    it.each(doubts)('%s: it says that it does not know when the ticket is elsewhere, and records nothing', async (_name, gives) => {
      const site = siteWith()
      site.before = before({ 2: { gives } })
      const result = await move(site)
      expect(result).toMatchObject({ code: 1, requests: [READ, SEND, BACK] })
      expect(result.stderr).toContain("it is not known whether PROJ-12 was moved to 'AI Testing': Jira holds 'In Progress' now. Nothing was recorded.")
      expect(result.stderr).toContain(AGAIN)
      expect(ticketOf(site)).toEqual({ status: '10003', record: 'In Progress' })
    })
  })

  describe('after a move that Jira accepted', () => {
    it.each<[string, (site: Site) => void, string]>([
      ["somebody's", (site) => (site.issues['PROJ-12'].status = '10006'), "'In Review'"],
      ['an automation that takes it back', (site) => (site.issues['PROJ-12'].status = '10003'), "'In Progress'"],
      ['one to a status that is not mapped', (site) => (site.issues['PROJ-12'].status = '10042'), 'a status the workflow does not map (10042)']
    ])('says that another move came: %s, and records nothing', async (_name, change, held) => {
      const site = siteWith()
      site.before = before({ 3: change })
      const result = await move(site)
      expect(result).toMatchObject({ code: 1, requests: [READ, SEND, BACK] })
      expect(result.stderr).toContain(`PROJ-12 was sent to 'AI Testing' and Jira holds ${held}: another move, or an automation. Nothing was recorded.`)
      expect(ticketOf(site).record).toBe('In Progress')
    })

    it('stops before the record when the ticket left the project meanwhile', async () => {
      const site = siteWith()
      site.before = before({
        3: ({ moved, issues }) => {
          moved['PROJ-12'] = 'OTHER-3'
          issues['OTHER-3'] = issue({ status: '10004' })
        }
      })
      const result = await move(site)
      expect(result).toMatchObject({ code: 1, requests: [READ, SEND, BACK] })
      expect(result.stderr).toContain("PROJ-12 may have moved to 'AI Testing', and nothing was recorded.")
      expect(result.stderr).not.toContain('OTHER')
    })
  })

  it('writes nothing to a ticket that moved to another project, or that answers with another number', async () => {
    for (const to of ['OTHER-3', 'PROJ-4']) {
      const site = siteWith()
      site.moved = { 'PROJ-12': to }
      site.issues['OTHER-3'] = issue()
      const result = await runOnSite(sandbox, site, manifestOf('solo'), ['update-status', 'PROJ-12', 'Done'], { ...CLASSIC, SF_WORKFLOW_ROUTED: 'update-status' })
      expect(result).toMatchObject({ code: 1, stdout: '', requests: [READ] })
    }
  })

  /** What each call says when it fails, and where the ticket is then. */
  const NOT_READ = 'PROJ-12 was not read. This is a failure, not an empty answer.'
  const MAYBE = "PROJ-12 may have moved to 'AI Testing', and nothing was recorded."
  const UNRECORDED = "PROJ-12 is at 'AI Testing' in Jira, but Jira did not confirm its record"
  describe.each<[number, string]>([
    [1, NOT_READ],
    [3, MAYBE],
    [4, UNRECORDED]
  ])('a failure at call %s', (call, says) => {
    it.each<[string, SiteAnswer | 'lost']>([
      ['a cut connection', 'lost'],
      ['a 401', 401],
      ['a 403', 403],
      ['a 500', 500],
      ['a 503', 503],
      ['a page', { raw: '<!DOCTYPE html>' }]
    ])('%s: it says what is known, and the same command then ends well', async (_name, gives) => {
      const site = siteWith()
      site.before = before({ [call]: { gives } })
      const args = ['update-status', 'PROJ-12', 'AI Testing']
      const env = { ...CLASSIC, SF_WORKFLOW_ROUTED: 'update-status' }
      const result = await runOnSite(sandbox, site, manifestOf('solo'), args, env)
      // A 503 to a read is retried, and the next answer is good
      if (call !== 4 && gives === 503) return expect(result).toMatchObject({ code: 0, stdout: MOVED })
      expect(result).toMatchObject({ code: 1, stdout: '', requests: FOUR.slice(0, call) })
      expect(result.stderr).toContain(says)
      expect(result.stderr).toContain(AGAIN)
      expect(ticketOf(site)).toEqual({ status: call === 1 ? '10003' : '10004', record: 'In Progress' })

      site.before = undefined
      expect(await move(site)).toMatchObject({ code: 0, stdout: MOVED, requests: call === 1 ? FOUR : [READ, RECORD] })
      expect(ticketOf(site)).toEqual({ status: '10004', record: 'AI Testing' })
    })
  })

  describe.each<NodeJS.Signals>(['SIGKILL', 'SIGTERM', 'SIGINT', 'SIGHUP'])('%s', (signal) => {
    it.each([
      [1, false],
      [2, false],
      [2, true],
      [3, true],
      [4, false],
      [4, true]
    ])('at call %s (applied: %s): no success is said, and the same command then ends well', async (call, applied) => {
      const site = siteWith()
      site.before = before({ [call]: { applied, gives: signal } })
      const result = await move(site)
      expect(result.code).not.toBe(0)
      expect(result.stdout).toBe('')
      expect(result.requests).toEqual(FOUR.slice(0, call))
      // A signal the script can catch leaves the words of a failure
      if (signal !== 'SIGKILL' && call > 1) {
        expect(result.stderr).toContain(`Error: ${call === 4 ? UNRECORDED : MAYBE}`)
        expect(result.stderr).toContain(AGAIN)
      }
      const moved = call > 2 || (call === 2 && applied)
      expect(ticketOf(site)).toEqual({ status: moved ? '10004' : '10003', record: call === 4 && applied ? 'AI Testing' : 'In Progress' })

      site.before = undefined
      const requests = !moved ? FOUR : call === 4 && applied ? [READ] : [READ, RECORD]
      expect(await move(site)).toMatchObject({ code: 0, stdout: MOVED, requests })
      expect(ticketOf(site)).toEqual({ status: '10004', record: 'AI Testing' })
    })
  })

  /** Each call of jq in turn gives nothing: whatever is said must hold, and the same command then ends well. */
  describe.each(['5', '0'])('never says more than it knows when a jq gives nothing, with exit %s', (exit) => {
    eachJqCall({
      calls: 13,
      count: async () => (await move(siteWith())).jqCalls,
      check: async (call) => {
        const site = siteWith()
        const result = await runOnSite(sandbox, site, manifestOf('solo'), ['update-status', 'PROJ-12', 'AI Testing'], {
          ...CLASSIC,
          SF_WORKFLOW_ROUTED: 'update-status',
          BROKEN_JQ_CALL: String(call),
          BROKEN_JQ_EXIT: exit
        })
        expect(result.requests.filter((request) => request === SEND).length).toBeLessThanOrEqual(1)
        if (result.code === 0) expect({ ...ticketOf(site), stdout: result.stdout }).toEqual({ status: '10004', record: 'AI Testing', stdout: MOVED })
        else {
          expect({ stdout: result.stdout, record: ticketOf(site).record }).toEqual({ stdout: '', record: 'In Progress' })
          expect(result.stderr).not.toBe('')
          if (ticketOf(site).status === '10004') expect(result.stderr).toContain(AGAIN)
        }
        expect(await move(site)).toMatchObject({ code: 0, stdout: MOVED })
      }
    })
  })

  describe('two moves at once', () => {
    /** The other person's move, whole or in part, as their own run would make it. */
    const other = (site: Site): void => {
      site.issues['PROJ-12'].status = '10006'
    }
    const otherRecord = (site: Site): void => {
      site.issues['PROJ-12'].properties['sf.workflow'] = recordOf('In Review')
    }
    const drift = async (site: Site): Promise<unknown> =>
      (JSON.parse((await runOnSite(sandbox, { ...site, before: undefined }, manifestOf('solo'), ['status', 'PROJ-12', '--json'])).stdout) as { drift: unknown }).drift

    it('the other one lands after this move: this one records nothing, and the record of the other holds', async () => {
      const site = siteWith()
      site.before = before({ 3: (now) => (other(now), otherRecord(now)) })
      expect(await move(site)).toMatchObject({ code: 1, requests: [READ, SEND, BACK] })
      expect(ticketOf(site)).toEqual({ status: '10006', record: 'In Review' })
      expect(await drift(site)).toBeNull()
    })

    it('the other one lands after the read-back: the record of this one reads as a drift, which one command clears', async () => {
      const site = siteWith()
      site.before = before({ 4: (now) => (other(now), otherRecord(now)) })
      expect(await move(site)).toMatchObject({ code: 0, requests: FOUR })
      expect(await drift(site)).toBe('moved')
      site.before = undefined
      expect(await move(site, { status: 'In Review' })).toMatchObject({ code: 0, requests: [READ, RECORD] })
      expect(await drift(site)).toBeNull()
    })

    it('the other one lands before this move, from a status that has no such transition: Jira refuses, and nothing is recorded', async () => {
      const site = siteWith({}, 'company-managed')
      site.before = before({ 2: (now) => ((now.issues['PROJ-12'].status = '10007'), otherRecord(now)) })
      expect(await move(site)).toMatchObject({ code: 1, requests: [READ, SEND, FOLLOW] })
      expect(ticketOf(site)).toEqual({ status: '10007', record: 'In Review' })
    })

    it('both go to the same status: both end well, with one record', async () => {
      const site = siteWith()
      site.before = before({ 2: (now) => ((now.issues['PROJ-12'].status = '10004'), (now.issues['PROJ-12'].properties['sf.workflow'] = recordOf('AI Testing'))) })
      expect(await move(site)).toMatchObject({ code: 0, requests: FOUR })
      expect(await drift(site)).toBeNull()
    })
  })
})

describe('jira-cli.sh set-complexity', () => {
  const RETAG = '.claude/skills/sf-workflow/workflow-cli.sh retag PROJ-12 medium'
  const set = async (site: Site, level = 'medium', env: Record<string, string> = CLASSIC): Promise<Run> => {
    const result = await runOnSite(sandbox, site, manifestOf('solo'), ['set-complexity', 'PROJ-12', level], env)
    expect(site.issues['PROJ-4']).toEqual(issue())
    expect(result.requests.filter((request) => request === WRITE_LABELS).length).toBeLessThanOrEqual(1)
    return result
  }
  const DONE = '✓ Ticket PROJ-12 complexity → medium\n'
  const labelsOf = (site: Site): string[] => site.issues['PROJ-12'].labels

  it.each<[string, string[], unknown[], string[]]>([
    ['no level', ['ui'], [{ add: 'complexity:medium' }], ['ui', 'complexity:medium']],
    ['another level', ['complexity:low', 'ui'], [{ remove: 'complexity:low' }, { add: 'complexity:medium' }], ['ui', 'complexity:medium']],
    ['a level typed in another case, removed as Jira stores it', ['Complexity:LOW', 'ui'], [{ remove: 'Complexity:LOW' }, { add: 'complexity:medium' }], ['ui', 'complexity:medium']],
    [
      'three levels',
      ['complexity:bug', 'complexity:low', 'Complexity:Low'],
      [{ remove: 'complexity:bug' }, { remove: 'complexity:low' }, { remove: 'Complexity:Low' }, { add: 'complexity:medium' }],
      ['complexity:medium']
    ],
    ['the level, in another case, beside one more', ['Complexity:Medium', 'complexity:low'], [{ remove: 'complexity:low' }], ['Complexity:Medium']],
    [
      'labels of the project that look like a level',
      ['complexity:high', 'complexity-low', 'size:M', 'xcomplexity:low'],
      [{ add: 'complexity:medium' }],
      ['complexity:high', 'complexity-low', 'size:M', 'xcomplexity:low', 'complexity:medium']
    ]
  ])('writes the level labels only, on a ticket with %s', async (_name, labels, update, after) => {
    for (const [kind, env] of [
      ['team-managed', CLASSIC],
      ['company-managed', SCOPED]
    ] as const) {
      const site = siteWith({ labels }, kind)
      const result = await set(site, 'medium', env)
      expect(result).toMatchObject({ code: 0, stdout: DONE, stderr: '', requests: [LABELS, WRITE_LABELS] })
      expect(JSON.parse(JSON.parse(result.bodies[0]) as string)).toEqual({ update: { labels: update } })
      expect(labelsOf(site)).toEqual(after)
      expect((await runOnSite(sandbox, site, manifestOf('solo'), ['get-complexity', 'PROJ-12'])).stdout).toBe('medium\n')
    }
  })

  it.each([['complexity:medium'], ['Complexity:Medium']])('sends nothing when %s is the only level', async (label) => {
    expect(await set(siteWith({ labels: ['ui', label] }))).toMatchObject({ code: 0, stdout: DONE, stderr: '', requests: [LABELS] })
  })

  it('keeps a label somebody adds meanwhile', async () => {
    const site = siteWith({ labels: ['complexity:low'] })
    site.before = before({ 2: (now) => now.issues['PROJ-12'].labels.push('own-label') })
    expect(await set(site)).toMatchObject({ code: 0 })
    expect(labelsOf(site)).toEqual(['own-label', 'complexity:medium'])
  })

  it('says that another level was added meanwhile', async () => {
    const site = siteWith({ labels: ['complexity:low'] })
    site.before = before({ 2: (now) => now.issues['PROJ-12'].labels.push('complexity:bug') })
    const result = await set(site)
    expect(result).toMatchObject({ code: 1, stdout: '' })
    expect(result.stderr).toContain("PROJ-12 was sent the complexity 'medium' and Jira holds 'bug, medium'")
    expect(result.stderr).toContain(RETAG)
  })

  it.each<[string, string[], number, string]>([
    ['a level that does not exist', ['PROJ-12', 'high'], 1, 'complexity must be one of: bug, low, medium, complex'],
    ['a level in another case', ['PROJ-12', 'Medium'], 1, 'complexity must be one of'],
    ['no level', ['PROJ-12'], 1, 'usage: jira-cli.sh set-complexity'],
    ['a ticket of another project', ['OTHER-1', 'low'], 1, 'that is not a ticket of project PROJ']
  ])('refuses %s, and sends nothing', async (_name, args, code, says) => {
    const result = await runOnSite(sandbox, siteWith(), manifestOf('solo'), ['set-complexity', ...args], {})
    expect(result).toMatchObject({ code, stdout: '', requests: [] })
    expect(result.stderr).toContain(says)
  })

  it('writes nothing to a ticket that moved to another project', async () => {
    const site = siteWith()
    site.moved = { 'PROJ-12': 'OTHER-3' }
    site.issues['OTHER-3'] = issue()
    expect(await set(site)).toMatchObject({ code: 1, stdout: '', requests: [LABELS] })
  })

  const answer = (change: Record<string, unknown>) => ({ body: { key: 'PROJ-12', fields: { labels: ['complexity:medium'] }, ...change } })
  it.each<[string, SiteEvent]>([
    ['a cut connection', lost(false)],
    ['a cut connection after the write', lost(true)],
    ['a 400', { gives: 400 }],
    ['a 401', { gives: 401 }],
    ['a 403', { gives: 403 }],
    ['a 500 after the write', { applied: true, gives: 500 }],
    ['a 503', { gives: 503 }],
    ['no body', { applied: true, gives: 204 }],
    ['a page', { applied: true, gives: { raw: '<!DOCTYPE html>' } }],
    ['no labels', { applied: true, gives: answer({ fields: {} }) }],
    ['the labels of before', { gives: answer({ fields: { labels: ['complexity:low'] } }) }],
    ['another ticket', { gives: answer({ key: 'PROJ-4' }) }],
    ['another project', { gives: answer({ key: 'OTHER-12' }) }],
    ['a signal', { applied: true, gives: 'SIGTERM' }]
  ])('does not say that it is done on %s, and the same command then ends well', async (_name, event) => {
    const site = siteWith({ labels: ['Complexity:Low', 'ui'] })
    site.before = before({ 2: event })
    const result = await set(site)
    expect(result).toMatchObject({ code: 1, stdout: '', requests: [LABELS, WRITE_LABELS] })
    expect(result.stderr).toMatch(/^Error: (the complexity of PROJ-12 may not have changed to 'medium'\.\nCause: |PROJ-12 was sent the complexity 'medium' and Jira holds 'low')/)
    expect(result.stderr).toContain(RETAG)
    expect(result.stderr).not.toContain('OTHER')
    site.before = undefined
    expect(await set(site)).toMatchObject({ code: 0, stdout: DONE, requests: event.applied ? [LABELS] : [LABELS, WRITE_LABELS] })
    expect(labelsOf(site)).toEqual(['ui', 'complexity:medium'])
  })

  it('writes nothing after a read that failed', async () => {
    const site = siteWith({ labels: ['complexity:low'], failing: ['labels'] })
    expect(await set(site)).toMatchObject({ code: 1, stdout: '', requests: [LABELS] })
  })

  describe.each(['5', '0'])('never says that it is done when a jq gives nothing, with exit %s', (exit) => {
    eachJqCall({
      calls: 6,
      count: async () => (await set(siteWith({ labels: ['complexity:low'] }))).jqCalls,
      check: async (call) => {
        const site = siteWith({ labels: ['complexity:low'] })
        const result = await set(site, 'medium', { ...CLASSIC, BROKEN_JQ_CALL: String(call), BROKEN_JQ_EXIT: exit })
        if (result.code === 0) expect(labelsOf(site)).toEqual(['complexity:medium'])
        else expect(result.stdout).toBe('')
      }
    })
  })
})

describe('the stub site takes these three writes, and nothing else', () => {
  it.each<[string, string, unknown]>([
    ['a move with a field', SEND, { transition: { id: '4' }, fields: { resolution: { name: 'x' } } }],
    ['a record with a text of its own', RECORD, { ...recordOf('Done'), note: 'x' }],
    ['a list of labels to set', WRITE_LABELS, { update: { labels: [{ set: ['complexity:low'] }] } }],
    ['a label of the project', WRITE_LABELS, { update: { labels: [{ remove: 'ui' }] } }],
    ['a summary', WRITE_LABELS, { fields: { summary: 'x' } }]
  ])('%s fails the run', (_name, request, body) => {
    const site = siteWith()
    expect(() => site.writes[request](body, site)).toThrow()
    expect(Object.keys(site.writes)).toEqual([SEND, RECORD, WRITE_LABELS])
  })
})
