import { chmodSync, cpSync, renameSync, writeFileSync } from 'fs'
import path from 'path'

import { declaredContract, stubDeclares } from '../../helpers/board-contract'
import {
  allowMoves,
  buildSandbox,
  CLASSIC,
  type Manifest,
  manifestOf,
  removeSandbox,
  type Run,
  runOnSite,
  type Sandbox,
  type Site,
  type SiteEvent,
  type SiteIssue,
  siteOf
} from '../../helpers/jira-site-stub'

jest.setTimeout(300_000)

// FR-BRD-004 (#1578): the real workflow-cli.sh on the real jira-cli.sh, on the site double. workflow-cli.drift.spec.ts gives the script the answers of an
// adapter; here the two scripts must agree on them: the record of a move, the keys of `status --json`, the marker of a sync and the exit codes.
let sandbox: Sandbox
beforeAll(async () => {
  sandbox = await buildSandbox()
  // The adapter does not answer `capabilities` yet, so workflow-cli.sh refuses it: this one line in front of it does
  const real = path.join(path.dirname(sandbox.cli), 'jira-real.sh')
  renameSync(sandbox.cli, real)
  writeFileSync(sandbox.cli, `#!/bin/bash\n${stubDeclares({ ...declaredContract(), optional: { ticket: ['get-ticket', 'comment'] } })}exec bash "${real}" "$@"\n`)
  chmodSync(sandbox.cli, 0o755)
  const skill = path.join(sandbox.project, '.claude/skills/sf-workflow')
  cpSync(path.resolve(__dirname, '../../../../scaffolds/skills-templates/workflow'), skill, { recursive: true })
  // runOnSite traces what it starts (`bash -x`), and only the adapter turns that off by itself
  sandbox.cli = path.join(sandbox.dir, 'workflow.sh')
  writeFileSync(sandbox.cli, `{ set +x; } 2>/dev/null\nexec bash "${skill}/workflow-cli.sh" "$@"\n`)
})
afterAll(() => removeSandbox(sandbox))

const SOLO = manifestOf('solo')
const IDS = Object.fromEntries(Object.entries(SOLO.workflow.jira?.statuses ?? {}).map(([name, { id }]) => [name, id]))
const NOT_MAPPED = '10099'

/** PROJ-12 at the status `held` (a name, or an id), its last guarded move to `guarded`, or none on record. */
const siteWith = (held: string, guarded?: string, before?: Site['before']): Site => {
  const ticket: SiteIssue = {
    summary: 'Sample ticket',
    status: IDS[held] ?? held,
    type: '10011',
    labels: ['complexity:low'],
    properties: guarded ? { 'sf.workflow': { status: guarded, at: '2026-12-26T10:00:00Z', by: 'workflow-cli' } } : {}
  }
  const site = allowMoves({ ...siteOf('team-managed', 'solo'), issues: { 'PROJ-12': ticket } })
  site.statuses.push({ ...site.statuses[0], id: NOT_MAPPED })
  site.before = before
  return site
}
/** What Jira holds: the id of the status, and the status on record. */
const heldBy = ({ issues }: Site): unknown[] => [issues['PROJ-12'].status, (issues['PROJ-12'].properties['sf.workflow'] as { status?: string } | undefined)?.status]
const failing =
  (call: RegExp, gives: SiteEvent['gives']): Site['before'] =>
  (_n, _site, request) =>
    call.test(request as string) ? { applied: false, gives } : undefined

const run = (site: Site, args: string[], env: Record<string, string> = {}, manifest: Manifest = SOLO): Promise<Run> =>
  runOnSite(sandbox, site, manifest, args, { ...CLASSIC, SF_CACHE_DIR: path.join(sandbox.dir, 'cache'), ...env })
const status = (site: Site): Promise<Run> => run(site, ['status', 'PROJ-12'])
const move = (site: Site, to: string, env?: Record<string, string>): Promise<Run> => run(site, ['update-status', 'PROJ-12', to], env)
const writes = ({ requests }: Run): string[] => requests.filter((request) => !request.startsWith('GET ')).map((request) => request.replace(/^(\w+) .*\//, '$1 '))

describe('workflow-cli.sh on the Jira adapter', () => {
  it('records a guarded move, and tells no drift after it', async () => {
    const site = siteWith('Backlog', 'Backlog')
    const moved = await move(site, 'In progress')
    expect([moved.code, moved.stderr, writes(moved)]).toEqual([0, '', ['POST transitions', 'PUT sf.workflow']])
    expect(heldBy(site)).toEqual([IDS['In Progress'], 'In Progress'])
    const told = await status(site)
    expect([told.code, told.stderr]).toEqual([0, ''])
  })

  it('tells a drag with both statuses and the date, refuses it to a sync with no write, and keeps it by hand', async () => {
    const site = siteWith('Backlog', 'In Progress')
    const told = await status(site)
    expect([told.code, told.stderr]).toEqual([0, expect.stringContaining("Jira holds 'Backlog', the last guarded move was to 'In Progress' (2026-12-26T10:00:00Z)")])
    const sync = await move(site, 'Backlog', { SF_WORKFLOW_SYNC_MOVE: '1' })
    expect([sync.code, writes(sync)]).toEqual([2, []])
    const kept = await move(site, 'Backlog')
    expect([kept.code, writes(kept), heldBy(site)]).toEqual([0, ['PUT sf.workflow'], [IDS.Backlog, 'Backlog']])
  })

  it.each([
    ['with no record', 'In Progress', undefined, 'has no guarded move on record'],
    ['at a status that is not mapped', NOT_MAPPED, 'In Progress', `holds a status the workflow does not map (${NOT_MAPPED})`],
    ['at a status that is not mapped, with no record', NOT_MAPPED, undefined, `holds a status the workflow does not map (${NOT_MAPPED})`]
  ])('tells a ticket %s', async (_name, held, guarded, message) => {
    const told = await status(siteWith(held, guarded))
    expect([told.code, told.stderr]).toEqual([0, expect.stringContaining(message)])
  })

  it.each<[string, SiteEvent['gives']]>([
    ['refused', 403],
    ['lost', 'lost']
  ])('tells a move whose record was %s as a drift, and the same command then writes the record alone', async (_name, gives) => {
    const site = siteWith('Backlog', 'Backlog', failing(/properties\/sf\.workflow$/, gives))
    const cut = await move(site, 'In progress')
    expect([cut.code, cut.stderr, heldBy(site)]).toEqual([1, expect.stringContaining('did not confirm its record'), [IDS['In Progress'], 'Backlog']])
    site.before = undefined
    expect((await status(site)).stderr).toContain('was moved outside the workflow')
    const again = await move(site, 'In progress')
    expect([again.code, writes(again), heldBy(site)]).toEqual([0, ['PUT sf.workflow'], [IDS['In Progress'], 'In Progress']])
  })

  it('records nothing for a move Jira refused', async () => {
    const site = siteWith('Backlog', 'Backlog', failing(/\/transitions$/, 403))
    const cut = await move(site, 'In progress')
    expect([cut.code, writes(cut), heldBy(site)]).toEqual([1, ['POST transitions'], [IDS.Backlog, 'Backlog']])
  })

  it('ends with 1 on a status that could not be read, and with 2 before any call when the project has no mapping', async () => {
    const cut = await status(siteWith('Backlog', 'Backlog', failing(/fields=summary/, 403)))
    expect([cut.code, cut.stderr]).toEqual([1, expect.stringContaining('could not be read from Jira')])
    const manifest = manifestOf('solo')
    delete manifest.workflow.jira
    const refused = await run(siteWith('Backlog', 'Backlog'), ['status', 'PROJ-12'], {}, manifest)
    expect([refused.code, refused.stderr, refused.requests]).toEqual([2, expect.stringContaining('The adapter refuses to answer until that is fixed'), []])
  })
})
