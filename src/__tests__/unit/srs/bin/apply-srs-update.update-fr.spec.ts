import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FrItem } from '../../../../builders/srs/types'
import { registerSrsBackend, unregisterSrsBackend } from '../../../../srs'
import { ApplyIO, runApplyUpdate } from '../../../../srs/bin/apply-srs-update'
import { ExistingSrsTicket } from '../../../../srs/spawn/reconciliation'
import { NotionSrsAdapter } from '../../../../tools/notion/srs.adapter'
import { FakeNotion } from '../../../helpers/fake-notion'

const BACKEND = 'update-fr-backend'
const VERSION_TITLE = 'v1 — Routing'
const FEATURE_TITLE = 'Agent execution'
const FR_TABLE = 'Functional Requirements (FR)'
const FR_14_HEADING = 'FR-AEX-014 — Routing adjustment'

const FR_13: FrItem = { id: 'FR-AEX-013', title: 'Delegation ledger', description: 'Records every delegation.', priority: 'P1', complexity: 'medium', urRefs: ['UR-AEX-1'] }
const FR_14: FrItem = {
  id: 'FR-AEX-014',
  title: 'Routing adjustment',
  description: 'Routes by cost per call.',
  priority: 'P1',
  complexity: 'complex',
  acceptanceCriteria: ['Adjusts one step at a time', 'Compares the expected cost of a tier'],
  validationRules: ['A tier above the ceiling is not chosen'],
  urRefs: ['UR-AEX-2'],
  dsRefs: ['DS-AEX-1']
}

interface Srs {
  fake: FakeNotion
  adapter: NotionSrsAdapter
  root: string
  feature: string
  version: string
  fr13: string
  fr14: string
}

/** root → feature → version → two FR pages, written by the adapter the way `sf srs write` writes them. */
async function seed(): Promise<Srs> {
  const fake = new FakeNotion()
  const adapter = new NotionSrsAdapter({ apiToken: 'secret', client: fake.client })
  const root = fake.addPage('SaaSFoundryAI-srs')
  const frs = [FR_13, FR_14]
  const feature = await adapter.createEpicPage({
    title: FEATURE_TITLE,
    parentPageId: root,
    urs: [],
    frs: [],
    versions: [VERSION_TITLE],
    versionFrs: frs.map((fr) => ({ ...fr, version: VERSION_TITLE })),
    // The feature page is the register of the requirements its versions bring (#900): UR, DS and TC tables with a Version column, the URs grouped
    versionItems: {
      urs: [
        { id: 'UR-AEX-1', narrative: 'See what was delegated', version: VERSION_TITLE, group: 'Ledger' },
        { id: 'UR-AEX-2', narrative: 'Route by cost', version: VERSION_TITLE, group: 'Routing' },
        { id: 'UR-AEX-3', narrative: 'Cap the cost per step', version: VERSION_TITLE, group: 'Routing' }
      ],
      dsItems: [
        { id: 'DS-AEX-1', title: 'Cost table', version: VERSION_TITLE },
        { id: 'DS-AEX-2', title: 'Tier ceiling', version: VERSION_TITLE }
      ],
      // TC-AEX-1 lists FR-AEX-014 on its own side, though the FR lists no test case
      tcItems: [
        { id: 'TC-AEX-1', title: 'Routes by cost', version: VERSION_TITLE, frRefs: ['FR-AEX-014'] },
        { id: 'TC-AEX-2', title: 'Stops at the ceiling', version: VERSION_TITLE }
      ],
      nfrItems: []
    }
  })
  const version = await adapter.createEpicPage({ title: VERSION_TITLE, parentPageId: feature.id, parentId: 'AEX', urs: [], frs, version: { changes: ['Routing by cost'] } })
  const fr13 = await adapter.createFrPage({ parentEpicPageId: version.id, fr: FR_13 })
  const fr14 = await adapter.createFrPage({ parentEpicPageId: version.id, fr: FR_14 })
  fake.resetCalls()
  return { fake, adapter, root, feature: feature.id, version: version.id, fr13: fr13.id, fr14: fr14.id }
}

const notionUrl = (pageId: string): string => `https://www.notion.so/${pageId.replace(/-/g, '')}`

function ticketFor(pageId: string, overrides: Partial<ExistingSrsTicket> = {}): ExistingSrsTicket {
  return {
    number: '1017',
    title: 'Story',
    state: 'OPEN',
    boardStatus: 'In progress',
    parentNumber: '900',
    issueType: 'sf-story',
    url: 'https://github.test/1017',
    srsLinks: [notionUrl(pageId)],
    frIds: ['FR-AEX-014'],
    ...overrides
  }
}

describe('sf srs apply-update — update-fr', () => {
  let dir: string
  let manifestPath: string
  let srs: Srs

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sf-update-fr-'))
    manifestPath = join(dir, 'manifest.json')
    srs = await seed()
    writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND, rootPage: { id: srs.root } } } }))
    registerSrsBackend(BACKEND, () => srs.adapter)
  })
  afterEach(() => {
    unregisterSrsBackend(BACKEND)
    rmSync(dir, { recursive: true, force: true })
  })

  const run = async (patch: unknown, options: { dryRun?: boolean; inspectTickets?: ApplyIO['inspectTickets'] } = {}) => {
    const out: string[] = []
    const err: string[] = []
    const io: ApplyIO = { stdout: (chunk) => out.push(chunk), stderr: (chunk) => err.push(chunk), readStdin: () => JSON.stringify(patch), inspectTickets: options.inspectTickets }
    const code = await runApplyUpdate({ patchPath: '', manifestPath, dryRun: options.dryRun }, io)
    const stdout = out.join('')
    return { code, stdout, stderr: err.join(''), json: stdout ? JSON.parse(stdout) : undefined }
  }
  const patch = (changes: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ kind: 'update-fr', frId: 'FR-AEX-014', changes, ...extra })
  const detailCell = (label: string, pageId = srs.fr14, heading = FR_14_HEADING) => srs.fake.tableUnder(pageId, heading).find((row) => row[0] === label)?.[1]
  const rowOf = (pageId: string, heading: string, id = 'FR-AEX-014') => srs.fake.tableUnder(pageId, heading).find((row) => row[0] === id)
  const wheres = (json: { changes: Array<{ where: string }> }) => json.changes.map((change) => change.where)

  // #1575 — a project whose tickets are keys: the line is found again by the key, and a Story is named by it
  it('records a key once, and names the Story of the FR by its key', async () => {
    const workflow = { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } }
    writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND, rootPage: { id: srs.root } } }, workflow }))
    const keyed = patch({ priority: 'P2' }, { ticket: 'PROJ-12', change: 'Amends FR-AEX-014 — priority' })
    const inspectTickets = () => [ticketFor(srs.fr14, { number: 'PROJ-7' })]

    const first = await run(keyed, { inspectTickets })
    expect(first.code).toBe(0)
    expect(`${first.stdout}${first.stderr}`).toContain('Story PROJ-7 (open) was spawned from FR-AEX-014')
    expect((await run(keyed, { inspectTickets })).json.frChangeLine).toMatchObject({ status: 'present' })
    // a later patch of the same ticket completes the line it finds
    expect((await run({ ...keyed, changes: { acceptanceCriteria: { add: ['Keeps the ceiling'] } } })).code).toBe(0)

    const recorded = srs.fake.linesOf(srs.fr14).filter((line) => line.startsWith('Changed for '))
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toBe('Changed for PROJ-12 — Amends FR-AEX-014 — priority [acceptance criteria: AC-3 added]')
  })

  // An invalid field is never read as number style, whatever the patch, one that names no ticket included
  it.each([
    ['an update-fr patch that names a number', { kind: 'update-fr', frId: 'FR-AEX-014', changes: { priority: 'P2' }, ticket: '12' }],
    ['an update-fr patch that names no ticket', { kind: 'update-fr', frId: 'FR-AEX-014', changes: { priority: 'P2' } }],
    ['a patch that adds a requirement', { kind: 'add-ur', pageId: 'epic', item: { id: 'UR-AEX-4', narrative: 'More' } }]
  ])('refuses %s when the ticket key of the manifest does not hold', async (_what, refused) => {
    writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND, rootPage: { id: srs.root } } }, workflow: { tool: 'jira', ticketKey: { style: 'key', projectKey: 'proj' } } }))

    const { code, stdout, stderr } = await run(refused)

    expect({ code, stdout }).toEqual({ code: 2, stdout: '' })
    expect(stderr).toContain('✗ apply-srs-update: workflow.ticketKey.projectKey is not a project key')
    expect(srs.fake.mutations).toEqual([])
  })

  // FR-AEX-014 is the first FR this is meant for: its criteria gain one, its description is reworded
  it('changes the description and gains a criterion in the detail table only, and records one line', async () => {
    const { code, json } = await run(
      patch(
        { description: 'Routes by the cost of delivering a ticket, duration included.', acceptanceCriteria: { add: ['Durations break ties between tiers'] } },
        { change: 'Amends FR-AEX-014 — cost per delivered ticket' }
      )
    )

    expect(code).toBe(0)
    expect(wheres(json)).toEqual(['FR page › Description', 'FR page › Acceptance Criteria'])
    expect(detailCell('Description')).toBe('Routes by the cost of delivering a ticket, duration included.')
    expect(detailCell('Acceptance Criteria')).toBe('• Adjusts one step at a time\n• Compares the expected cost of a tier\n• Durations break ties between tiers')
    expect(rowOf(srs.fr14, 'Summary')).toEqual(['FR-AEX-014', 'Routing adjustment', 'P1', 'UR-AEX-2', 'DS-AEX-1', '—'])
    expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — cost per delivered ticket')
    expect(json.changeLine).toMatchObject({ status: 'added', text: 'Amends FR-AEX-014 — cost per delivered ticket', versionTitle: VERSION_TITLE })
    // nothing is appended as a separate item: the only appended block is the change line
    expect(srs.fake.calls.filter((call) => call.method === 'blocks.children.append')).toHaveLength(1)
    expect(srs.fake.mutations.filter((method) => method !== 'blocks.update' && method !== 'blocks.children.append')).toEqual([])
    // the version and the feature tables do not show a description: they are left alone
    expect(rowOf(srs.version, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing adjustment', 'P1'])
  })

  it('changes the title and the priority everywhere the FR is listed, the page title and heading included', async () => {
    const { code, json } = await run(patch({ title: 'Routing by delivery cost', priority: 'P2' }))

    expect(code).toBe(0)
    expect(rowOf(srs.fr14, 'Summary')).toEqual(['FR-AEX-014', 'Routing by delivery cost', 'P2', 'UR-AEX-2', 'DS-AEX-1', '—'])
    const heading = 'FR-AEX-014 — Routing by delivery cost'
    expect(detailCell('Title', srs.fr14, heading)).toBe('Routing by delivery cost')
    expect(detailCell('Priority', srs.fr14, heading)).toBe('P2')
    expect(srs.fake.titleOf(srs.fr14)).toBe(heading)
    expect(srs.fake.linesOf(srs.fr14)).toContain(heading)
    expect(rowOf(srs.version, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing by delivery cost', 'P2'])
    expect(rowOf(srs.feature, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing by delivery cost', VERSION_TITLE, 'P2', 'UR-AEX-2', 'DS-AEX-1'])
    expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — Routing by delivery cost (title, priority)')
    // the other FR is where it was, and nothing was created, moved or deleted
    expect(rowOf(srs.version, FR_TABLE, 'FR-AEX-013')).toEqual(['FR-AEX-013', 'Delegation ledger', 'P1'])
    expect(new Set(srs.fake.mutations)).toEqual(new Set(['blocks.update', 'pages.update', 'blocks.children.append']))
    expect(json.before).toEqual({ title: 'Routing adjustment', priority: 'P1' })
  })

  it('keeps the cells of a row it was not asked to change, even edited by hand', async () => {
    const featureRow = srs.fake.rowIdOf(srs.feature, FR_TABLE, 'FR-AEX-014')
    const edited = srs.fake.tableUnder(srs.feature, FR_TABLE).find((row) => row[0] === 'FR-AEX-014')!
    edited[4] = 'UR-AEX-2, UR-AEX-9'
    await srs.fake.client.blocks.update({ block_id: featureRow, table_row: { cells: edited.map((content) => [{ type: 'text', text: { content } }]) } })
    srs.fake.resetCalls()

    await run(patch({ title: 'Routing by delivery cost' }))

    expect(rowOf(srs.feature, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing by delivery cost', VERSION_TITLE, 'P1', 'UR-AEX-2, UR-AEX-9', 'DS-AEX-1'])
  })

  it('makes no mutating call when the same patch is applied a second time', async () => {
    const first = patch({ title: 'Routing by delivery cost', description: 'New text.', acceptanceCriteria: { add: ['One more'] } })
    expect((await run(first)).code).toBe(0)
    const afterFirst = JSON.stringify([srs.fake.linesOf(srs.fr14), srs.fake.tableUnder(srs.fr14, 'Summary'), srs.fake.linesOf(srs.version)])
    srs.fake.resetCalls()

    const { code, json } = await run(first)

    expect(code).toBe(0)
    expect(srs.fake.mutations).toEqual([])
    expect(json.changes).toEqual([])
    expect(json.changeLine.status).toBe('present')
    expect(json.followUps).toBeUndefined()
    expect(JSON.stringify([srs.fake.linesOf(srs.fr14), srs.fake.tableUnder(srs.fr14, 'Summary'), srs.fake.linesOf(srs.version)])).toBe(afterFirst)
  })

  describe('--dry-run', () => {
    it('prints the old to new plan and makes no mutating call', async () => {
      const { code, json } = await run(patch({ priority: 'P3', acceptanceCriteria: { remove: ['Adjusts one step at a time'] } }), { dryRun: true })

      expect(code).toBe(0)
      expect(json.dryRun).toBe(true)
      expect(srs.fake.mutations).toEqual([])
      expect(json.changes).toEqual([
        expect.objectContaining({ page: 'fr', where: 'FR page › summary › Priority', before: 'P1', after: 'P3' }),
        expect.objectContaining({ page: 'fr', where: 'FR page › Priority', before: 'P1', after: 'P3' }),
        expect.objectContaining({
          page: 'fr',
          where: 'FR page › Acceptance Criteria',
          before: '• Adjusts one step at a time\n• Compares the expected cost of a tier',
          after: '• Compares the expected cost of a tier'
        }),
        expect.objectContaining({ page: 'version', where: `version "${VERSION_TITLE}" › FR table › Priority`, before: 'P1', after: 'P3' }),
        expect.objectContaining({ page: 'feature', where: `feature "${FEATURE_TITLE}" › FR table › Priority`, before: 'P1', after: 'P3' })
      ])
      expect(json.changeLine).toMatchObject({ status: 'would-add', text: 'Amends FR-AEX-014 — Routing adjustment (priority, acceptance criteria)' })
      expect(detailCell('Priority')).toBe('P1')
    })

    it('then says the line is present once the patch has been applied, and plans nothing', async () => {
      const p = patch({ priority: 'P3' })
      await run(p)
      srs.fake.resetCalls()

      const { json } = await run(p, { dryRun: true })

      expect(json.changes).toEqual([])
      expect(json.changeLine.status).toBe('present')
      expect(srs.fake.mutations).toEqual([])
    })

    it('is refused for a patch that adds, which would write at once', async () => {
      const { code, stderr } = await run({ kind: 'add-ur', pageId: srs.version, item: { id: 'UR-AEX-9', narrative: 'A need' } }, { dryRun: true })

      expect(code).toBe(2)
      expect(stderr).toContain('--dry-run applies to an update-fr or update-epic patch only')
      expect(srs.fake.calls).toEqual([])
    })
  })

  describe('acceptance criteria and validation rules', () => {
    it('replaces the whole list, in the order given, when given an array', async () => {
      await run(patch({ acceptanceCriteria: ['Compares the expected cost of a tier', 'Adjusts one step at a time', 'Logs the figure'] }))

      expect(detailCell('Acceptance Criteria')).toBe('• Compares the expected cost of a tier\n• Adjusts one step at a time\n• Logs the figure')
    })

    it('removes an entry by its exact text and adds the new ones after the others', async () => {
      await run(patch({ acceptanceCriteria: { remove: ['Adjusts one step at a time'], add: ['Logs the figure'] }, validationRules: { add: ['Durations are in ms'] } }))

      expect(detailCell('Acceptance Criteria')).toBe('• Compares the expected cost of a tier\n• Logs the figure')
      expect(detailCell('Validation Rules')).toBe('• A tier above the ceiling is not chosen\n• Durations are in ms')
    })

    it('does nothing for an entry already listed, and warns about one it cannot remove', async () => {
      const { code, json, stderr } = await run(patch({ acceptanceCriteria: { add: ['Adjusts one step at a time'], remove: ['Never listed'] } }))

      expect(code).toBe(0)
      expect(json.changes).toEqual([])
      expect(json.warnings).toEqual(['acceptance criteria: "Never listed" is not in the list, so nothing was removed'])
      expect(stderr).toContain('warning — acceptance criteria: "Never listed"')
    })

    it('writes the placeholder for a list emptied by an empty array', async () => {
      await run(patch({ validationRules: [] }))

      expect(detailCell('Validation Rules')).toBe('—')
    })
  })

  describe('what it refuses before any write', () => {
    it('an unknown FR', async () => {
      const { code, stderr } = await run(patch({ priority: 'P2' }, { frId: 'FR-AEX-099' }))

      expect(code).toBe(2)
      expect(stderr).toContain('FR-AEX-099 is not an FR of this SRS')
      expect(srs.fake.mutations).toEqual([])
    })

    it('a page that is the page of another FR, or of no FR', async () => {
      const other = await run(patch({ priority: 'P2' }, { pageId: srs.fr13 }))
      const none = await run(patch({ priority: 'P2' }, { pageId: srs.version }))

      expect([other.code, none.code]).toEqual([2, 2])
      expect(other.stderr).toContain('is the page of FR-AEX-013, not of FR-AEX-014')
      expect(none.stderr).toContain('is not an FR page of this SRS')
      expect(srs.fake.mutations).toEqual([])
    })

    it('an id carried by two FR pages, unless the patch names the page', async () => {
      await srs.adapter.createFrPage({ parentEpicPageId: srs.version, fr: { ...FR_14, title: 'Routing copy' } })
      srs.fake.resetCalls()

      const ambiguous = await run(patch({ priority: 'P2' }))
      expect(ambiguous.code).toBe(2)
      expect(ambiguous.stderr).toContain('is the id of 2 FR pages')
      expect(srs.fake.mutations).toEqual([])

      const named = await run(patch({ priority: 'P2' }, { pageId: srs.fr14 }))
      expect(named.code).toBe(0)
      expect(rowOf(srs.fr14, 'Summary')?.[2]).toBe('P2')
    })

    it.each([
      ['a reference of another category than its field', { urRefs: ['DS-AEX-1'] }, /DS-AEX-1 is not a user requirement id/],
      ['a reference that is not an id', { dsRefs: { add: ['the cost table'] } }, /"the cost table" is not a requirement id/],
      ['its id', { id: 'FR-AEX-099' }, /cannot change the `id`/],
      ['its group', { group: 'FR-AEX' }, /cannot change the `group`/],
      ['a field it does not know', { colour: 'blue' }, /cannot change "colour"/],
      ['no field at all', {}, /empty `changes`/],
      ['a priority that is not P1, P2 or P3', { priority: 'urgent' }, /must be P1, P2 or P3/],
      ['a complexity the workflow does not know', { complexity: 'huge' }, /must be one of bug, low, medium, complex/],
      ['an empty description', { description: '  ' }, /`changes.description` must be a non-empty string/],
      ['a list entry spanning lines', { acceptanceCriteria: ['one\ntwo'] }, /must be a single line/],
      ['an add and remove that are both empty', { acceptanceCriteria: { add: [] } }, /changes nothing/],
      ['a list given as a string', { validationRules: 'a rule' }, /must be an array/]
    ])('%s', async (_name, changes, message) => {
      const { code, stderr } = await run(patch(changes))

      expect(code).toBe(2)
      expect(stderr).toMatch(message)
      expect(srs.fake.calls).toEqual([])
    })

    it('a field of the patch the command does not know, and a missing changes object', async () => {
      const item = await run({ kind: 'update-fr', frId: 'FR-AEX-014', item: { priority: 'P2' } })
      const bare = await run({ kind: 'update-fr', frId: 'FR-AEX-014' })
      const badId = await run({ kind: 'update-fr', frId: 'ROUTING', changes: { priority: 'P2' } })

      expect([item.code, bare.code, badId.code]).toEqual([2, 2, 2])
      expect(item.stderr).toContain('unknown field "item"')
      expect(bare.stderr).toContain('needs `changes`')
      expect(badId.stderr).toContain('is not an FR id')
    })

    it('a manifest without the root page, which the FR is found under', async () => {
      writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND } } }))

      const { code, stderr } = await run(patch({ priority: 'P2' }))

      expect(code).toBe(2)
      expect(stderr).toContain('tools.srs.rootPage.id')
    })

    it('an FR page that lacks a row the patch changes (a page written before Complexity existed)', async () => {
      await srs.fake.client.blocks.delete({ block_id: srs.fake.rowIdOf(srs.fr14, FR_14_HEADING, 'Complexity') })
      srs.fake.resetCalls()

      const refused = await run(patch({ complexity: 'low', priority: 'P2' }))

      expect(refused.code).toBe(2)
      expect(refused.stderr).toContain('FR page › Complexity: no "Complexity" row')
      expect(srs.fake.mutations).toEqual([])
      expect(rowOf(srs.fr14, 'Summary')?.[2]).toBe('P1')

      expect((await run(patch({ priority: 'P2' }))).code).toBe(0)
    })

    it('a version that is not one of the feature of the FR, or not a version at all', async () => {
      const other = await srs.adapter.createEpicPage({ title: 'Other feature', parentPageId: srs.root, urs: [], frs: [], versions: ['v1 — Other'] })
      const otherVersion = await srs.adapter.createEpicPage({ title: 'v1 — Other', parentPageId: other.id, parentId: 'OTH', urs: [], frs: [] })
      srs.fake.resetCalls()

      const foreign = await run(patch({ priority: 'P2' }, { versionPageId: otherVersion.id }))
      const notAVersion = await run(patch({ priority: 'P2' }, { versionPageId: srs.fr13 }))

      expect([foreign.code, notAVersion.code]).toEqual([2, 2])
      expect(foreign.stderr).toContain(`is not a version of "${FEATURE_TITLE}"`)
      expect(srs.fake.mutations).toEqual([])
    })
  })

  describe('a backend that cannot amend a page', () => {
    it('exits 5 with a clear error and writes nothing', async () => {
      const readOnly = Object.assign(Object.create(srs.adapter), { updateSections: undefined })
      unregisterSrsBackend(BACKEND)
      registerSrsBackend(BACKEND, () => readOnly)

      const { code, stderr } = await run(patch({ priority: 'P2' }))

      expect(code).toBe(5)
      expect(stderr).toContain('the "update-fr-backend" SRS backend cannot change a page that already exists')
      expect(stderr).toContain('Nothing was written')
      expect(srs.fake.mutations).toEqual([])
    })
  })

  describe('a write that stops midway', () => {
    it('exits 6 with what is applied, what is pending and the FR as it was; applying the patch again finishes it', async () => {
      const featureRow = srs.fake.rowIdOf(srs.feature, FR_TABLE, 'FR-AEX-014')
      srs.fake.failWhen = (_method, args) => (args.block_id === featureRow ? new Error('Notion is down') : undefined)
      const input = patch({ title: 'Routing by delivery cost', priority: 'P2' })

      const stopped = await run(input)

      expect(stopped.code).toBe(6)
      expect(stopped.stderr).toContain('stopped at feature "Agent execution" › FR table › Requirement, feature "Agent execution" › FR table › Priority: Notion is down')
      expect(stopped.json.applied).toEqual(
        expect.arrayContaining(['FR page › heading', 'FR page › page title', `version "${VERSION_TITLE}" › FR table › Requirement, version "${VERSION_TITLE}" › FR table › Priority`])
      )
      expect(stopped.json.pending).toEqual([`feature "${FEATURE_TITLE}" › FR table › Requirement, feature "${FEATURE_TITLE}" › FR table › Priority`, 'version change line'])
      expect(stopped.json.before).toEqual({ title: 'Routing adjustment', priority: 'P1' })
      // the history does not claim a change the feature table lacks
      expect(srs.fake.linesOf(srs.version).some((line) => line.startsWith('Amends'))).toBe(false)
      expect(rowOf(srs.feature, FR_TABLE)?.[3]).toBe('P1')

      srs.fake.failWhen = undefined
      srs.fake.resetCalls()
      const finished = await run(input)

      expect(finished.code).toBe(0)
      expect(wheres(finished.json)).toEqual([`feature "${FEATURE_TITLE}" › FR table › Requirement`, `feature "${FEATURE_TITLE}" › FR table › Priority`])
      expect(rowOf(srs.feature, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing by delivery cost', VERSION_TITLE, 'P2', 'UR-AEX-2', 'DS-AEX-1'])
      expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — Routing by delivery cost (title, priority)')

      // the "before" of the stopped write is a patch that goes back
      const reverted = await run({ kind: 'update-fr', frId: 'FR-AEX-014', changes: stopped.json.before })
      expect(reverted.code).toBe(0)
      expect(rowOf(srs.fr14, 'Summary')?.slice(1, 3)).toEqual(['Routing adjustment', 'P1'])
      expect(srs.fake.titleOf(srs.fr14)).toBe(FR_14_HEADING)
      expect(rowOf(srs.feature, FR_TABLE)?.slice(1, 4)).toEqual(['Routing adjustment', VERSION_TITLE, 'P1'])
    })

    it('finishes a write that stopped inside the FR page, heading, page title and the other tables included', async () => {
      const priorityRow = srs.fake.rowIdOf(srs.fr14, FR_14_HEADING, 'Priority')
      srs.fake.failWhen = (_method, args) => (args.block_id === priorityRow ? new Error('Notion is down') : undefined)
      const input = patch({ title: 'Routing by delivery cost', priority: 'P2' })

      const stopped = await run(input)

      expect(stopped.code).toBe(6)
      expect(stopped.json.applied).toEqual(['FR page › summary › Requirement, FR page › summary › Priority', 'FR page › Title'])
      expect(stopped.json.pending).toEqual([
        'FR page › Priority',
        'FR page › heading',
        'FR page › page title',
        expect.stringContaining('version'),
        expect.stringContaining('feature'),
        'version change line'
      ])
      // the Title row already reads the new title, so a diff against the page would call the heading done
      expect(detailCell('Title')).toBe('Routing by delivery cost')
      expect(srs.fake.titleOf(srs.fr14)).toBe(FR_14_HEADING)

      srs.fake.failWhen = undefined
      const finished = await run(input)

      expect(finished.code).toBe(0)
      expect(srs.fake.titleOf(srs.fr14)).toBe('FR-AEX-014 — Routing by delivery cost')
      expect(rowOf(srs.version, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing by delivery cost', 'P2'])
      expect(rowOf(srs.feature, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing by delivery cost', VERSION_TITLE, 'P2', 'UR-AEX-2', 'DS-AEX-1'])
      expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — Routing by delivery cost (title, priority)')
      srs.fake.resetCalls()
      expect((await run(input)).code).toBe(0)
      expect(srs.fake.mutations).toEqual([])
    })

    it('exits 6 when only the change line cannot be written, with the tables already amended', async () => {
      srs.fake.failWhen = (method) => (method === 'blocks.children.append' ? new Error('append refused') : undefined)

      const { code, json } = await run(patch({ priority: 'P2' }))

      expect(code).toBe(6)
      expect(json.pending).toEqual(['version change line'])
      expect(json.applied.length).toBeGreaterThan(0)
      expect(rowOf(srs.feature, FR_TABLE)?.[3]).toBe('P2')
    })
  })

  describe('where the change is recorded', () => {
    it('is the version holding the FR, unless versionPageId names another for later work on an older FR', async () => {
      const v2 = await srs.adapter.createEpicPage({ title: 'v2 — Ledger', parentPageId: srs.feature, parentId: 'AEX', urs: [], frs: [] })
      srs.fake.resetCalls()

      const { code, json } = await run(patch({ priority: 'P3' }, { change: 'Reprioritised for the ledger work', versionPageId: v2.id }))

      expect(code).toBe(0)
      expect(json.changeLine).toMatchObject({ pageId: v2.id, versionTitle: 'v2 — Ledger', status: 'added' })
      expect(srs.fake.linesOf(v2.id)).toContain('Reprioritised for the ledger work')
      expect(srs.fake.linesOf(v2.id)).not.toContain('No changes listed yet.')
      // the FR keeps its row in the version it belongs to
      expect(srs.fake.linesOf(srs.version)).not.toContain('Reprioritised for the ledger work')
      expect(rowOf(srs.version, FR_TABLE)?.[2]).toBe('P3')
    })

    it('reports an FR no version lists, and still amends its page', async () => {
      await srs.adapter.createFrPage({ parentEpicPageId: srs.feature, fr: { id: 'FR-AEX-020', title: 'Flat', priority: 'P3' } })
      srs.fake.resetCalls()

      const { code, json, stderr } = await run(patch({ priority: 'P1' }, { frId: 'FR-AEX-020' }))

      expect(code).toBe(0)
      expect(json.changeLine).toBeUndefined()
      expect(json.notPlaced).toEqual(
        expect.arrayContaining([expect.stringContaining('FR-AEX-020 on feature "Agent execution"'), 'FR-AEX-020: no version page lists it, so no change line was recorded.'])
      )
      expect(stderr).toContain('no version page lists it')
      expect(json.changes[0].where).toBe('FR page › summary › Priority')
    })
  })

  describe('the Story spawned from the FR', () => {
    it('is named in a followUps line, since its text is not rewritten', async () => {
      const inspect = jest.fn(() => [ticketFor(srs.fr14), ticketFor(srs.fr14, { number: '1020', state: 'CLOSED', url: 'https://github.test/1020' })])

      const { json } = await run(patch({ priority: 'P2' }), { inspectTickets: inspect })

      expect(inspect).toHaveBeenCalledTimes(1)
      expect(json.followUps).toEqual([
        expect.stringMatching(/^Story #1017 \(open\) was spawned from FR-AEX-014 and keeps the old text: run `sf srs resync-story --fr FR-AEX-014 --dry-run` to see what it would change/),
        expect.stringMatching(/^Story #1020 \(closed\) was spawned from FR-AEX-014 and keeps the old text: a closed Story is not re-synced\.$/)
      ])
    })

    it('ignores a ticket that does not carry the FR page, and says none was found', async () => {
      const { json } = await run(patch({ priority: 'P2' }), { inspectTickets: () => [ticketFor(srs.fr13)] })

      expect(json.followUps).toEqual([expect.stringContaining('No Story spawned from FR-AEX-014 was found on the board')])
    })

    it('says so when the board cannot be read, or when there is no board to read', async () => {
      const failing = await run(patch({ priority: 'P2' }), {
        inspectTickets: () => {
          throw new Error('gh: not logged in')
        }
      })
      expect(failing.code).toBe(0)
      expect(failing.json.followUps).toEqual([expect.stringContaining('The board could not be read for the Story spawned from FR-AEX-014 (gh: not logged in)')])

      const none = await run(patch({ priority: 'P3' }))
      expect(none.json.followUps).toEqual([expect.stringContaining('If a Story was spawned from FR-AEX-014, it keeps the old text')])
    })

    it('is left out when nothing changes', async () => {
      const inspect = jest.fn(() => [ticketFor(srs.fr14)])
      const { json } = await run(patch({ priority: 'P1' }), { inspectTickets: inspect })

      expect(json.followUps).toBeUndefined()
      expect(inspect).not.toHaveBeenCalled()
    })
  })

  // #1445 — an amendment made for a ticket leaves its trace on the FR page and on the version, and replaces a criterion in place
  describe('an amendment made for a ticket', () => {
    const FR_LABELLED: FrItem = {
      id: 'FR-AEX-020',
      title: 'Lease renewal',
      description: 'Renews a lease before it lapses.',
      priority: 'P1',
      acceptanceCriteria: ['AC1: Renews at half the lease', 'AC3: Drops the lease on a refusal', 'AC4: Retries once', 'AC2: Logs the renewal']
    }
    const CHANGE = 'Amends FR-AEX-014 — cost per delivered ticket'
    const ticketPatch = (changes: Record<string, unknown>, extra: Record<string, unknown> = {}) => patch(changes, { ticket: '2964', change: CHANGE, ...extra })
    const changesOf = (pageId: string) => {
      const lines = srs.fake.linesOf(pageId)
      const start = lines.indexOf('Changes')
      return start === -1 ? undefined : lines.slice(start + 1)
    }

    it('writes the Changes section at the end of the FR page and ends the version line with (#N)', async () => {
      const { code, json } = await run(ticketPatch({ description: 'Routes by the cost of delivering a ticket.' }))

      expect(code).toBe(0)
      expect(changesOf(srs.fr14)).toEqual([`Changed for #2964 — ${CHANGE}`])
      // the section is the last thing on the page, after the table it amends
      expect(srs.fake.linesOf(srs.fr14).at(-2)).toBe('Changes')
      expect(srs.fake.linesOf(srs.version)).toContain(`${CHANGE} (#2964)`)
      expect(json.ticket).toBe('2964')
      expect(json.frChangeLine).toMatchObject({ pageId: srs.fr14, text: `Changed for #2964 — ${CHANGE}`, status: 'added' })
      expect(json.changeLine).toMatchObject({ text: `${CHANGE} (#2964)`, status: 'added' })
      expect(detailCell('Description')).toBe('Routes by the cost of delivering a ticket.')
    })

    it('adds one line per ticket to a Changes section the page already has, never a second section', async () => {
      await run(ticketPatch({ priority: 'P2' }))
      await run(ticketPatch({ priority: 'P3' }, { ticket: '3001', change: 'Amends FR-AEX-014 — priority' }))

      expect(changesOf(srs.fr14)).toEqual([`Changed for #2964 — ${CHANGE}`, 'Changed for #3001 — Amends FR-AEX-014 — priority'])
      expect(srs.fake.linesOf(srs.fr14).filter((line) => line === 'Changes')).toHaveLength(1)
    })

    it('makes no mutating call when the same patch is applied a second time', async () => {
      const first = ticketPatch({ description: 'New text.', acceptanceCriteria: { add: ['One more'] } })
      expect((await run(first)).code).toBe(0)
      const afterFirst = JSON.stringify([srs.fake.linesOf(srs.fr14), srs.fake.linesOf(srs.version)])
      srs.fake.resetCalls()

      const { code, json } = await run(first)

      expect(code).toBe(0)
      expect(srs.fake.mutations).toEqual([])
      expect(json.frChangeLine.status).toBe('present')
      expect(json.changeLine.status).toBe('present')
      expect(JSON.stringify([srs.fake.linesOf(srs.fr14), srs.fake.linesOf(srs.version)])).toBe(afterFirst)
    })

    it('words the line from the fields the patch names when it gives none', async () => {
      const { json } = await run(patch({ priority: 'P2' }, { ticket: '#2964' }))

      expect(json.frChangeLine.text).toBe('Changed for #2964 — Amends FR-AEX-014 — Routing adjustment (priority)')
      expect(json.changeLine.text).toBe('Amends FR-AEX-014 — Routing adjustment (priority) (#2964)')
    })

    it('records an amendment already applied with an empty `changes`, completing the version line in place', async () => {
      // the amendment was applied before: the version holds its line without the ticket
      await run(patch({ priority: 'P2' }, { change: CHANGE }))
      expect(srs.fake.linesOf(srs.version)).toContain(CHANGE)
      srs.fake.resetCalls()

      const { code, json } = await run(patch({}, { ticket: '2964', change: CHANGE }))

      expect(code).toBe(0)
      expect(json.changes).toEqual([])
      expect(json.frChangeLine.status).toBe('added')
      expect(json.changeLine.status).toBe('updated')
      expect(changesOf(srs.fr14)).toEqual([`Changed for #2964 — ${CHANGE}`])
      // the line was completed, not repeated
      expect(srs.fake.linesOf(srs.version).filter((line) => line.startsWith('Amends FR-AEX-014'))).toEqual([`${CHANGE} (#2964)`])
      expect(srs.fake.mutations.filter((method) => method === 'blocks.children.append')).toHaveLength(1)

      srs.fake.resetCalls()
      const again = await run(patch({}, { ticket: '2964', change: CHANGE }))
      expect(again.code).toBe(0)
      expect(srs.fake.mutations).toEqual([])
    })

    it('adds the version line when it holds nothing like it, for a record-only patch', async () => {
      const { json } = await run(patch({}, { ticket: '2964', change: 'Amends FR-AEX-014 — worded elsewhere' }))

      expect(json.changeLine.status).toBe('added')
      expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — worded elsewhere (#2964)')
    })

    it('plans every line in a dry run, and writes none', async () => {
      const planned = await run(ticketPatch({ priority: 'P2' }), { dryRun: true })

      expect(planned.json.frChangeLine.status).toBe('would-add')
      expect(planned.json.changeLine.status).toBe('would-add')
      expect(srs.fake.mutations).toEqual([])

      await run(ticketPatch({ priority: 'P2' }))
      srs.fake.resetCalls()
      const done = await run(ticketPatch({ priority: 'P2' }), { dryRun: true })

      expect([done.json.frChangeLine.status, done.json.changeLine.status]).toEqual(['present', 'present'])
      expect(srs.fake.mutations).toEqual([])
    })

    it('plans the completion of a version line a record-only patch finds without its ticket', async () => {
      await run(patch({ priority: 'P2' }, { change: CHANGE }))
      srs.fake.resetCalls()

      const { json } = await run(patch({}, { ticket: '2964', change: CHANGE }), { dryRun: true })

      expect(json.changeLine.status).toBe('would-update')
      expect(srs.fake.mutations).toEqual([])
    })

    it('says what is left to do by hand when the backend cannot add to a page', async () => {
      const noExtend = Object.assign(Object.create(srs.adapter), { extendSections: undefined })
      unregisterSrsBackend(BACKEND)
      registerSrsBackend(BACKEND, () => noExtend)

      const { code, json, stderr } = await run(ticketPatch({ priority: 'P2' }))

      expect(code).toBe(0)
      expect(json.frChangeLine.status).toBe('not-placed')
      expect(json.changeLine.status).toBe('not-placed')
      expect(stderr).toContain('add this line to a "Changes" section of its page by hand — Changed for #2964')
      expect(changesOf(srs.fr14)).toBeUndefined()
    })

    it('exits 6 when the Changes line cannot be written, with the tables amended and the version line pending; applying it again finishes it', async () => {
      srs.fake.failWhen = (method, args) => (method === 'blocks.children.append' && args.block_id === srs.fr14 ? new Error('append refused') : undefined)
      const input = ticketPatch({ priority: 'P2' })

      const stopped = await run(input)

      expect(stopped.code).toBe(6)
      expect(stopped.stderr).toContain('stopped at FR Changes line: append refused')
      expect(stopped.json.pending).toEqual(['FR Changes line', 'version change line'])
      expect(rowOf(srs.feature, FR_TABLE)?.[3]).toBe('P2')
      expect(srs.fake.linesOf(srs.version)).not.toContain(`${CHANGE} (#2964)`)

      srs.fake.failWhen = undefined
      const finished = await run(input)

      expect(finished.code).toBe(0)
      expect(changesOf(srs.fr14)).toEqual([`Changed for #2964 — ${CHANGE}`])
      expect(srs.fake.linesOf(srs.version)).toContain(`${CHANGE} (#2964)`)
    })

    describe('replacing a criterion by its id', () => {
      let fr20: string
      const ac20 = () => detailCell('Acceptance Criteria', fr20, 'FR-AEX-020 — Lease renewal')

      beforeEach(async () => {
        fr20 = (await srs.adapter.createFrPage({ parentEpicPageId: srs.version, fr: FR_LABELLED })).id
        srs.fake.resetCalls()
      })
      const patch20 = (acceptanceCriteria: unknown, extra: Record<string, unknown> = {}) =>
        ticketPatch({ acceptanceCriteria }, { frId: 'FR-AEX-020', change: 'Amends FR-AEX-020 — lease renewal', ...extra })

      it('keeps the criterion where it was, whatever the order of the list, and lists it in the Changes line', async () => {
        const { code, json } = await run(patch20({ replace: [{ id: 'AC-2', text: 'Logs the renewal and its duration' }], add: ['AC5: Alerts after three refusals'] }))

        expect(code).toBe(0)
        expect(ac20()).toBe('• AC1: Renews at half the lease\n• AC3: Drops the lease on a refusal\n• AC4: Retries once\n• AC2: Logs the renewal and its duration\n• AC5: Alerts after three refusals')
        expect(changesOf(fr20)).toEqual(['Changed for #2964 — Amends FR-AEX-020 — lease renewal [acceptance criteria: AC-2 replaced, AC-5 added]'])
        expect(json.frChangeLine.text).toContain('[acceptance criteria: AC-2 replaced, AC-5 added]')
      })

      it('quotes a removed criterion in the Changes line, since no page holds it any more', async () => {
        await run(patch20({ remove: [{ id: 'AC-4' }] }))

        expect(ac20()).toBe('• AC1: Renews at half the lease\n• AC3: Drops the lease on a refusal\n• AC2: Logs the renewal')
        expect(changesOf(fr20)).toEqual(['Changed for #2964 — Amends FR-AEX-020 — lease renewal [acceptance criteria: AC-4 removed (was: "Retries once")]'])
      })

      it('makes no mutating call the second time, though the removed criterion is gone and the line named it', async () => {
        const input = patch20({ replace: [{ id: 'AC-2', text: 'Logs the renewal and its duration' }], remove: [{ id: 'AC-4' }] })
        expect((await run(input)).code).toBe(0)
        srs.fake.resetCalls()

        const again = await run(input)

        expect(again.code).toBe(0)
        expect(srs.fake.mutations).toEqual([])
        expect(again.json.frChangeLine.status).toBe('present')
        expect(again.json.warnings).toEqual(['acceptance criteria: AC-4 is not in the list, so nothing was removed'])
      })

      it('refuses an id the list does not hold, an entry edited twice, and writes nothing', async () => {
        const unknown = await run(patch20({ replace: [{ id: 'AC-9', text: 'x' }] }))
        const twice = await run(
          patch20({
            replace: [
              { id: 'AC-1', text: 'x' },
              { index: 1, text: 'y' }
            ]
          })
        )

        expect([unknown.code, twice.code]).toEqual([2, 2])
        expect(unknown.stderr).toContain('FR-AEX-020: acceptance criteria: AC-9 is not in the list (it holds AC-1, AC-3, AC-4, AC-2)')
        expect(twice.stderr).toContain('entry 1 is edited twice')
        expect(srs.fake.calls).toEqual([])
      })

      it('replaces an unlabelled criterion by its position, in place', async () => {
        await run(ticketPatch({ acceptanceCriteria: { replace: [{ id: 'AC-1', text: 'Adjusts by one step' }] } }))

        expect(detailCell('Acceptance Criteria')).toBe('• Adjusts by one step\n• Compares the expected cost of a tier')
        expect(changesOf(srs.fr14)?.[0]).toContain('[acceptance criteria: AC-1 replaced]')
      })

      // #1445 — a second patch of the same ticket on the same FR, worded the same, completes the line instead of losing its criteria
      it('completes the one line of the ticket when a second patch changes other criteria, instead of dropping them', async () => {
        const first = await run(patch20({ replace: [{ id: 'AC-2', text: 'Logs the renewal and its duration' }] }))
        const second = await run(patch20({ add: ['AC5: Alerts after three refusals'], remove: [{ id: 'AC-4' }] }))

        expect([first.code, second.code]).toEqual([0, 0])
        expect(second.json.frChangeLine.status).toBe('updated')
        expect(changesOf(fr20)).toEqual(['Changed for #2964 — Amends FR-AEX-020 — lease renewal [acceptance criteria: AC-2 replaced, AC-4 removed (was: "Retries once"), AC-5 added]'])
        expect(ac20()).toContain('AC5: Alerts after three refusals')
        expect(ac20()).not.toContain('Retries once')
      })

      it('plans the completion of the line in a dry run, and writes nothing', async () => {
        await run(patch20({ replace: [{ id: 'AC-2', text: 'Logs the renewal and its duration' }] }))
        srs.fake.resetCalls()

        const planned = await run(patch20({ add: ['AC5: Alerts after three refusals'] }), { dryRun: true })

        expect(planned.json.frChangeLine.status).toBe('would-update')
        expect(srs.fake.mutations).toEqual([])
      })

      it('makes no mutating call when the same patch is applied again, though the second run adds nothing to the list', async () => {
        const input = patch20({ replace: [{ id: 'AC-2', text: 'Logs the renewal and its duration' }], add: ['AC5: Alerts after three refusals'] })
        expect((await run(input)).code).toBe(0)
        srs.fake.resetCalls()

        const again = await run(input)

        expect(again.code).toBe(0)
        expect(srs.fake.mutations).toEqual([])
        expect(again.json.frChangeLine.status).toBe('present')
        expect(changesOf(fr20)).toEqual(['Changed for #2964 — Amends FR-AEX-020 — lease renewal [acceptance criteria: AC-2 replaced, AC-5 added]'])
      })

      it('makes no mutating call the second time for a replacement by text, which the first run already made', async () => {
        const input = patch20({ replace: [{ match: 'AC3: Drops the lease on a refusal', text: 'Drops the lease after two refusals' }] })
        expect((await run(input)).code).toBe(0)
        const once = ac20()
        srs.fake.resetCalls()

        const again = await run(input)

        expect(again.code).toBe(0)
        expect(ac20()).toBe(once)
        expect(srs.fake.mutations).toEqual([])
        expect(again.json.warnings).toEqual(['acceptance criteria: "AC3: Drops the lease on a refusal" is already replaced by "Drops the lease after two refusals", so it is left as it is'])
      })

      it('refuses (2) a replacement by position next to the removal of an entry before it, and writes nothing', async () => {
        const { code, stderr } = await run(ticketPatch({ acceptanceCriteria: { replace: [{ id: 'AC-2', text: 'Compares the cost of a delivered ticket' }], remove: ['Adjusts one step at a time'] } }))

        expect(code).toBe(2)
        expect(stderr).toContain('entry 2 is replaced by its position while an entry before it is removed')
        expect(srs.fake.calls).toEqual([])
      })
    })
  })

  // #1056 — an FR lists its references on its page and in its feature's FR table; the row of each requirement it points to lists the FR back
  describe('references', () => {
    const UR_TABLE = 'User Requirements (UR)'
    const DS_TABLE = 'Design Specifications (DS)'
    const TC_TABLE = 'Test Cases (TC)'
    const FEATURE = `feature "${FEATURE_TITLE}"`
    const URS_AT_SEED = { 'UR-AEX-1': 'FR-AEX-013', 'UR-AEX-2': 'FR-AEX-014', 'UR-AEX-3': '—' }
    const DSS_AT_SEED = { 'DS-AEX-1': 'FR-AEX-014', 'DS-AEX-2': '—' }
    const TCS_AT_SEED = { 'TC-AEX-1': 'FR-AEX-014', 'TC-AEX-2': '—' }

    /** The Related FR cell of every requirement of a feature table, the header and the group header rows left out. */
    const related = (heading: string): Record<string, string> =>
      Object.fromEntries(
        srs.fake
          .tableUnder(srs.feature, heading)
          .slice(1)
          .filter((row) => row.slice(1).some((cell) => cell !== ''))
          .map((row) => [row[0], row.at(-1)!])
      )
    /** What a person editing the page by hand does: another text in one cell of a row. */
    const editCell = async (pageId: string, heading: string, key: string, column: number, text: string) => {
      const row = srs.fake.tableUnder(pageId, heading).find((candidate) => candidate[0] === key)!
      row[column] = text
      await srs.fake.client.blocks.update({ block_id: srs.fake.rowIdOf(pageId, heading, key), table_row: { cells: row.map((content) => [{ type: 'text', text: { content } }]) } as never })
      srs.fake.resetCalls()
    }
    const failOn = (blockId: string) => {
      srs.fake.failWhen = (_method, args) => (args.block_id === blockId ? new Error('Notion is down') : undefined)
    }

    it('starts from a feature page that lists the FRs in its UR, DS and TC tables', () => {
      expect(related(UR_TABLE)).toEqual(URS_AT_SEED)
      expect(related(DS_TABLE)).toEqual(DSS_AT_SEED)
      expect(related(TC_TABLE)).toEqual(TCS_AT_SEED)
    })

    it('adds a user requirement: its row lists the FR, the FR page and the feature FR row list it, and nothing else changes', async () => {
      const { code, json } = await run(patch({ urRefs: { add: ['UR-AEX-3'] } }))

      expect(code).toBe(0)
      expect(wheres(json)).toEqual(['FR page › summary › Related UR', 'FR page › Related UR', `${FEATURE} › FR table › Related UR`, `${FEATURE} › UR table › UR-AEX-3 › Related FR`])
      expect(rowOf(srs.fr14, 'Summary')).toEqual(['FR-AEX-014', 'Routing adjustment', 'P1', 'UR-AEX-2, UR-AEX-3', 'DS-AEX-1', '—'])
      expect(detailCell('Related UR')).toBe('UR-AEX-2, UR-AEX-3')
      expect(rowOf(srs.feature, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing adjustment', VERSION_TITLE, 'P1', 'UR-AEX-2, UR-AEX-3', 'DS-AEX-1'])
      expect(related(UR_TABLE)).toEqual({ ...URS_AT_SEED, 'UR-AEX-3': 'FR-AEX-014' })
      expect(related(DS_TABLE)).toEqual(DSS_AT_SEED)
      expect(related(TC_TABLE)).toEqual(TCS_AT_SEED)
      expect(rowOf(srs.version, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing adjustment', 'P1'])
      expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — Routing adjustment (UR references)')
      expect(json.before).toEqual({ urRefs: ['UR-AEX-2'] })
      // the only block appended is the change line: no row, no heading, no section
      expect(srs.fake.calls.filter((call) => call.method === 'blocks.children.append')).toHaveLength(1)
      expect(srs.fake.mutations.filter((method) => method !== 'blocks.update' && method !== 'blocks.children.append')).toEqual([])
      expect(json.followUps).toEqual([expect.stringContaining('If a Story was spawned from FR-AEX-014, it keeps the old text')])
    })

    it('removes a design specification: its row no longer lists the FR, and the placeholder takes the place of the last id', async () => {
      const { code, json } = await run(patch({ dsRefs: { remove: ['DS-AEX-1'] } }))

      expect(code).toBe(0)
      expect(wheres(json)).toEqual(['FR page › summary › Related DS', 'FR page › Related DS', `${FEATURE} › FR table › Related DS`, `${FEATURE} › DS table › DS-AEX-1 › Related FR`])
      expect(rowOf(srs.fr14, 'Summary')).toEqual(['FR-AEX-014', 'Routing adjustment', 'P1', 'UR-AEX-2', '—', '—'])
      expect(detailCell('Related DS')).toBe('—')
      expect(rowOf(srs.feature, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing adjustment', VERSION_TITLE, 'P1', 'UR-AEX-2', '—'])
      expect(related(DS_TABLE)).toEqual({ 'DS-AEX-1': '—', 'DS-AEX-2': '—' })
      expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — Routing adjustment (DS references)')
    })

    it('sets the test cases with a whole list: the rows it names list the FR, the others do not, and the Story is not named for it', async () => {
      const inspect = jest.fn(() => [ticketFor(srs.fr14)])

      const { code, json } = await run(patch({ tcRefs: ['TC-AEX-2'] }), { inspectTickets: inspect })

      expect(code).toBe(0)
      // the feature's FR table has no Related TC column, so it is left alone, and TC-AEX-1 lost the FR it listed on its own
      expect(wheres(json)).toEqual(['FR page › summary › Related TC', 'FR page › Related TC', `${FEATURE} › TC table › TC-AEX-1 › Related FR`, `${FEATURE} › TC table › TC-AEX-2 › Related FR`])
      expect(related(TC_TABLE)).toEqual({ 'TC-AEX-1': '—', 'TC-AEX-2': 'FR-AEX-014' })
      expect(rowOf(srs.fr14, 'Summary')).toEqual(['FR-AEX-014', 'Routing adjustment', 'P1', 'UR-AEX-2', 'DS-AEX-1', 'TC-AEX-2'])
      expect(rowOf(srs.feature, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing adjustment', VERSION_TITLE, 'P1', 'UR-AEX-2', 'DS-AEX-1'])
      expect(json.before).toEqual({ tcRefs: [] })
      // the Story body shows no test case: nothing to re-read, so nothing is asked of the board
      expect(json.followUps).toBeUndefined()
      expect(inspect).not.toHaveBeenCalled()
    })

    it('empties a list with an empty array, on both sides', async () => {
      const { code } = await run(patch({ urRefs: [], dsRefs: [] }))

      expect(code).toBe(0)
      expect(rowOf(srs.fr14, 'Summary')).toEqual(['FR-AEX-014', 'Routing adjustment', 'P1', '—', '—', '—'])
      expect(rowOf(srs.feature, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing adjustment', VERSION_TITLE, 'P1', '—', '—'])
      expect(related(UR_TABLE)).toEqual({ ...URS_AT_SEED, 'UR-AEX-2': '—' })
      expect(related(DS_TABLE)).toEqual({ 'DS-AEX-1': '—', 'DS-AEX-2': '—' })
    })

    it('amends the references with the title in one patch: every cell of both changes, in order', async () => {
      const { code, json } = await run(patch({ title: 'Routing by delivery cost', urRefs: { add: ['UR-AEX-3'], remove: ['UR-AEX-2'] } }))

      expect(code).toBe(0)
      expect(wheres(json)).toEqual([
        'FR page › summary › Requirement',
        'FR page › summary › Related UR',
        'FR page › Title',
        'FR page › Related UR',
        'FR page › heading',
        'FR page › page title',
        `version "${VERSION_TITLE}" › FR table › Requirement`,
        `${FEATURE} › FR table › Requirement`,
        `${FEATURE} › FR table › Related UR`,
        `${FEATURE} › UR table › UR-AEX-2 › Related FR`,
        `${FEATURE} › UR table › UR-AEX-3 › Related FR`
      ])
      expect(rowOf(srs.fr14, 'Summary')).toEqual(['FR-AEX-014', 'Routing by delivery cost', 'P1', 'UR-AEX-3', 'DS-AEX-1', '—'])
      expect(rowOf(srs.feature, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing by delivery cost', VERSION_TITLE, 'P1', 'UR-AEX-3', 'DS-AEX-1'])
      expect(related(UR_TABLE)).toEqual({ 'UR-AEX-1': 'FR-AEX-013', 'UR-AEX-2': '—', 'UR-AEX-3': 'FR-AEX-014' })
      expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — Routing by delivery cost (title, UR references)')
    })

    describe('what it refuses before any write', () => {
      it.each([
        [
          'an id no row of the UR table lists',
          { urRefs: { add: ['UR-AEX-99'] } },
          /UR-AEX-99 is not a row of the "User Requirements \(UR\)" table of feature "Agent execution", so FR-AEX-014 cannot reference it/
        ],
        ['a whole list with an id that is no row', { dsRefs: ['DS-AEX-1', 'DS-AEX-98'] }, /DS-AEX-98 is not a row of the "Design Specifications \(DS\)" table/],
        ['an id of a test case no row lists, among those that are rows', { tcRefs: { add: ['TC-AEX-2', 'TC-AEX-77'] } }, /TC-AEX-77 is not a row of the "Test Cases \(TC\)" table/]
      ])('%s', async (_name, changes, message) => {
        const { code, stderr } = await run(patch({ title: 'Routing by delivery cost', ...changes }))

        expect(code).toBe(2)
        expect(stderr).toMatch(message)
        expect(stderr).toContain('Nothing was written')
        expect(srs.fake.mutations).toEqual([])
        expect(rowOf(srs.fr14, 'Summary')?.[1]).toBe('Routing adjustment')
      })

      it('a requirement of another feature, which only its own feature page lists', async () => {
        await srs.adapter.createEpicPage({ title: 'Other feature', parentPageId: srs.root, urs: [{ id: 'UR-OTH-1', narrative: 'Elsewhere' }], frs: [] })
        srs.fake.resetCalls()

        const { code, stderr } = await run(patch({ urRefs: { add: ['UR-OTH-1'] } }))

        expect(code).toBe(2)
        expect(stderr).toContain('UR-OTH-1 is not a row of the "User Requirements (UR)" table of feature "Agent execution"')
        expect(srs.fake.mutations).toEqual([])
      })

      it('an id of another category, before the SRS is read', async () => {
        const { code, stderr } = await run(patch({ urRefs: ['DS-AEX-1'] }))

        expect(code).toBe(2)
        expect(stderr).toContain('DS-AEX-1 is not a user requirement id')
        expect(srs.fake.calls).toEqual([])
      })

      it('lets a reference the feature does not list be taken out', async () => {
        await editCell(srs.fr14, 'Summary', 'FR-AEX-014', 3, 'UR-AEX-2, UR-STALE-9')
        await editCell(srs.fr14, FR_14_HEADING, 'Related UR', 1, 'UR-AEX-2, UR-STALE-9')

        const { code, json } = await run(patch({ urRefs: { remove: ['UR-STALE-9'] } }))

        expect(code).toBe(0)
        expect(detailCell('Related UR')).toBe('UR-AEX-2')
        expect(json.notPlaced).toBeUndefined()
        expect(related(UR_TABLE)).toEqual(URS_AT_SEED)
      })
    })

    it('keeps a reference the FR carries that no row lists, and reports it', async () => {
      await editCell(srs.fr14, 'Summary', 'FR-AEX-014', 3, 'UR-AEX-2, UR-ELSE-1')
      await editCell(srs.fr14, FR_14_HEADING, 'Related UR', 1, 'UR-AEX-2, UR-ELSE-1')

      const { code, json, stderr } = await run(patch({ urRefs: { add: ['UR-AEX-3', 'UR-ELSE-1'] } }))

      expect(code).toBe(0)
      expect(detailCell('Related UR')).toBe('UR-AEX-2, UR-ELSE-1, UR-AEX-3')
      expect(related(UR_TABLE)).toEqual({ ...URS_AT_SEED, 'UR-AEX-3': 'FR-AEX-014' })
      expect(json.notPlaced).toEqual(['UR-ELSE-1 is not a row of the UR table of feature "Agent execution": its Related FR cell is not updated.'])
      expect(stderr).toContain('UR-ELSE-1 is not a row of the UR table')
    })

    it('makes no mutating call when the same patch is applied a second time, whatever the shape of its references', async () => {
      const input = patch({ urRefs: { add: ['UR-AEX-3'] }, dsRefs: ['DS-AEX-2'], tcRefs: { remove: ['TC-AEX-1'] } })
      const first = await run(input)
      expect(first.code).toBe(0)
      expect(related(DS_TABLE)).toEqual({ 'DS-AEX-1': '—', 'DS-AEX-2': 'FR-AEX-014' })
      expect(related(TC_TABLE)).toEqual({ 'TC-AEX-1': '—', 'TC-AEX-2': '—' })
      expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — Routing adjustment (UR references, DS references, TC references)')
      const afterFirst = JSON.stringify([
        srs.fake.linesOf(srs.fr14),
        srs.fake.tableUnder(srs.feature, UR_TABLE),
        srs.fake.tableUnder(srs.feature, DS_TABLE),
        srs.fake.tableUnder(srs.feature, TC_TABLE)
      ])
      srs.fake.resetCalls()

      const { code, json } = await run(input)

      expect(code).toBe(0)
      expect(srs.fake.mutations).toEqual([])
      expect(json.changes).toEqual([])
      expect(json.changeLine.status).toBe('present')
      expect(json.followUps).toBeUndefined()
      expect(JSON.stringify([srs.fake.linesOf(srs.fr14), srs.fake.tableUnder(srs.feature, UR_TABLE), srs.fake.tableUnder(srs.feature, DS_TABLE), srs.fake.tableUnder(srs.feature, TC_TABLE)])).toBe(
        afterFirst
      )
    })

    describe('--dry-run', () => {
      it('lists the cells of the rows it would change with their old and new text, and writes nothing', async () => {
        const { code, json } = await run(patch({ urRefs: { add: ['UR-AEX-3'], remove: ['UR-AEX-2'] } }), { dryRun: true })

        expect(code).toBe(0)
        expect(srs.fake.mutations).toEqual([])
        expect(json.changes.slice(-2)).toEqual([
          expect.objectContaining({ page: 'feature', where: `${FEATURE} › UR table › UR-AEX-2 › Related FR`, before: 'FR-AEX-014', after: '—' }),
          expect.objectContaining({ page: 'feature', where: `${FEATURE} › UR table › UR-AEX-3 › Related FR`, before: '—', after: 'FR-AEX-014' })
        ])
        expect(related(UR_TABLE)).toEqual(URS_AT_SEED)
        expect(json.changeLine.status).toBe('would-add')
      })

      it('refuses an id no row lists, like the write does, and plans nothing once the patch has been applied', async () => {
        const refused = await run(patch({ urRefs: ['UR-AEX-99'] }), { dryRun: true })
        expect(refused.code).toBe(2)

        await run(patch({ urRefs: { add: ['UR-AEX-3'] } }))
        srs.fake.resetCalls()
        const { json } = await run(patch({ urRefs: { add: ['UR-AEX-3'] } }), { dryRun: true })

        expect(json.changes).toEqual([])
        expect(json.changeLine.status).toBe('present')
        expect(srs.fake.mutations).toEqual([])
      })
    })

    describe('a write that stops midway', () => {
      it('finishes an edit when the patch is applied again: the FR page already holds the list, and the row still lacks the FR', async () => {
        failOn(srs.fake.rowIdOf(srs.feature, UR_TABLE, 'UR-AEX-3'))
        const input = patch({ urRefs: { add: ['UR-AEX-3'] } })

        const stopped = await run(input)

        expect(stopped.code).toBe(6)
        expect(stopped.stderr).toContain(`stopped at ${FEATURE} › UR table › UR-AEX-3 › Related FR: Notion is down`)
        expect(stopped.json.applied).toEqual(['FR page › summary › Related UR', 'FR page › Related UR', `${FEATURE} › FR table › Related UR`])
        expect(stopped.json.pending).toEqual([`${FEATURE} › UR table › UR-AEX-3 › Related FR`, 'version change line'])
        expect(stopped.json.before).toEqual({ urRefs: ['UR-AEX-2'] })
        expect(detailCell('Related UR')).toBe('UR-AEX-2, UR-AEX-3')
        expect(related(UR_TABLE)['UR-AEX-3']).toBe('—')
        // the history does not claim a change a table lacks
        expect(srs.fake.linesOf(srs.version).some((line) => line.startsWith('Amends'))).toBe(false)

        srs.fake.failWhen = undefined
        srs.fake.resetCalls()
        const finished = await run(input)

        expect(finished.code).toBe(0)
        expect(wheres(finished.json)).toEqual([`${FEATURE} › UR table › UR-AEX-3 › Related FR`])
        expect(related(UR_TABLE)).toEqual({ ...URS_AT_SEED, 'UR-AEX-3': 'FR-AEX-014' })
        expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — Routing adjustment (UR references)')
        srs.fake.resetCalls()
        expect((await run(input)).code).toBe(0)
        expect(srs.fake.mutations).toEqual([])
      })

      it('finishes a whole list the same way: the row the FR left still lists it, which a diff against the FR page would not see', async () => {
        failOn(srs.fake.rowIdOf(srs.feature, UR_TABLE, 'UR-AEX-2'))
        const input = patch({ urRefs: ['UR-AEX-3'] })

        const stopped = await run(input)

        expect(stopped.code).toBe(6)
        expect(stopped.json.pending).toEqual([`${FEATURE} › UR table › UR-AEX-2 › Related FR`, `${FEATURE} › UR table › UR-AEX-3 › Related FR`, 'version change line'])
        expect(detailCell('Related UR')).toBe('UR-AEX-3')
        expect(related(UR_TABLE)).toEqual(URS_AT_SEED)

        srs.fake.failWhen = undefined
        const finished = await run(input)

        expect(finished.code).toBe(0)
        expect(wheres(finished.json)).toEqual([`${FEATURE} › UR table › UR-AEX-2 › Related FR`, `${FEATURE} › UR table › UR-AEX-3 › Related FR`])
        expect(related(UR_TABLE)).toEqual({ 'UR-AEX-1': 'FR-AEX-013', 'UR-AEX-2': '—', 'UR-AEX-3': 'FR-AEX-014' })
      })

      it('goes back with the "before" of the stopped write, in both directions', async () => {
        failOn(srs.fake.rowIdOf(srs.feature, UR_TABLE, 'UR-AEX-3'))
        const stopped = await run(patch({ urRefs: ['UR-AEX-3'] }))
        expect(stopped.code).toBe(6)
        // UR-AEX-2 was already taken out of its row, the FR page already names UR-AEX-3
        expect(related(UR_TABLE)).toEqual({ ...URS_AT_SEED, 'UR-AEX-2': '—' })
        expect(stopped.json.before).toEqual({ urRefs: ['UR-AEX-2'] })

        srs.fake.failWhen = undefined
        const reverted = await run({ kind: 'update-fr', frId: 'FR-AEX-014', changes: stopped.json.before })

        expect(reverted.code).toBe(0)
        expect(rowOf(srs.fr14, 'Summary')?.slice(3)).toEqual(['UR-AEX-2', 'DS-AEX-1', '—'])
        expect(rowOf(srs.feature, FR_TABLE)?.slice(4)).toEqual(['UR-AEX-2', 'DS-AEX-1'])
        expect(related(UR_TABLE)).toEqual(URS_AT_SEED)
      })
    })

    describe('a page written or edited by hand', () => {
      const renameHeader = async (pageId: string, heading: string, from: string, to: string) => {
        const header = srs.fake.tableUnder(pageId, heading)[0].map((cell) => (cell === from ? to : cell))
        await srs.fake.client.blocks.update({ block_id: srs.fake.rowIdOf(pageId, heading, 'ID'), table_row: { cells: header.map((content) => [{ type: 'text', text: { content } }]) } as never })
        srs.fake.resetCalls()
      }

      it('loses only the reference cells of a feature FR table that has no Related UR column, which are reported', async () => {
        await renameHeader(srs.feature, FR_TABLE, 'Related UR', 'Upstream')

        const { code, json } = await run(patch({ title: 'Routing by delivery cost', urRefs: { add: ['UR-AEX-3'] } }))

        expect(code).toBe(0)
        expect(rowOf(srs.feature, FR_TABLE)).toEqual(['FR-AEX-014', 'Routing by delivery cost', VERSION_TITLE, 'P1', 'UR-AEX-2', 'DS-AEX-1'])
        expect(json.notPlaced).toEqual([
          `FR-AEX-014 on ${FEATURE}: the table under "${FR_TABLE}" has no "Related UR" column (it has: ID, Requirement, Version, Priority, Upstream, Related DS) — change it by hand there.`
        ])
        // the other tables follow all the same
        expect(rowOf(srs.fr14, 'Summary')?.[3]).toBe('UR-AEX-2, UR-AEX-3')
        expect(related(UR_TABLE)['UR-AEX-3']).toBe('FR-AEX-014')
      })

      it('refuses a test cases patch when the FR page has no Related TC column in its Summary, and applies one that does not name it', async () => {
        await renameHeader(srs.fr14, 'Summary', 'Related TC', 'Tests')

        const refused = await run(patch({ tcRefs: ['TC-AEX-2'] }))

        expect(refused.code).toBe(2)
        expect(refused.stderr).toContain('FR page › summary › Related TC: the table under "Summary" has no "Related TC" column')
        expect(srs.fake.mutations).toEqual([])
        expect(related(TC_TABLE)).toEqual(TCS_AT_SEED)

        expect((await run(patch({ urRefs: { add: ['UR-AEX-3'] } }))).code).toBe(0)
        expect(rowOf(srs.fr14, 'Summary')?.[3]).toBe('UR-AEX-2, UR-AEX-3')
      })

      it('reports the rows of a table that has no Related FR column, once, and writes the rest', async () => {
        await renameHeader(srs.feature, UR_TABLE, 'Related FR', 'Used by')

        const { code, json } = await run(patch({ urRefs: { add: ['UR-AEX-1', 'UR-AEX-3'] } }))

        expect(code).toBe(0)
        expect(json.notPlaced).toEqual([`FR-AEX-014 on ${FEATURE}: the UR table has no "Related FR" column, so UR-AEX-1, UR-AEX-3 are not updated — change it by hand there.`])
        expect(detailCell('Related UR')).toBe('UR-AEX-2, UR-AEX-1, UR-AEX-3')
        expect(wheres(json).some((where) => where.includes('UR table'))).toBe(false)
      })

      it('reports a row the table lists twice, which the backend cannot choose between', async () => {
        await editCell(srs.feature, UR_TABLE, 'UR-AEX-1', 0, 'UR-AEX-3')

        const { code, json } = await run(patch({ urRefs: { add: ['UR-AEX-3'] } }))

        expect(code).toBe(0)
        expect(json.notPlaced).toEqual([expect.stringContaining('2 rows start with "UR-AEX-3" in the table under "User Requirements (UR)"')])
        expect(rowOf(srs.fr14, 'Summary')?.[3]).toBe('UR-AEX-2, UR-AEX-3')
      })
    })

    it('names the references in the Changes line and the version line of a ticket', async () => {
      const { code, json } = await run(patch({ urRefs: { add: ['UR-AEX-3'] } }, { ticket: '2964' }))

      expect(code).toBe(0)
      expect(json.frChangeLine.text).toBe('Changed for #2964 — Amends FR-AEX-014 — Routing adjustment (UR references)')
      expect(srs.fake.linesOf(srs.fr14).at(-1)).toBe('Changed for #2964 — Amends FR-AEX-014 — Routing adjustment (UR references)')
      expect(srs.fake.linesOf(srs.version)).toContain('Amends FR-AEX-014 — Routing adjustment (UR references) (#2964)')
    })
  })

  it('echoes the note and writes it nowhere', async () => {
    const { json } = await run(patch({ priority: 'P2' }, { note: 'Agreed on the call' }))

    expect(json.note).toBe('Agreed on the call')
    expect(JSON.stringify(srs.fake.calls)).not.toContain('Agreed on the call')
  })
})
