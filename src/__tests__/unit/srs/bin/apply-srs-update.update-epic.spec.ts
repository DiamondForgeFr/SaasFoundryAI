import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FrItem } from '../../../../builders/srs/types'
import { registerSrsBackend, unregisterSrsBackend } from '../../../../srs'
import { ApplyIO, runApplyUpdate } from '../../../../srs/bin/apply-srs-update'
import { NotionSrsAdapter } from '../../../../tools/notion/srs.adapter'
import { FakeNotion } from '../../../helpers/fake-notion'

/**
 * #1445 — an amendment may reword the text of an Epic: the Scope and the Business Value of a
 * feature or a version, rewritten where they are, with one line that records the change. Everything
 * runs on the in-memory Notion fake; nothing reaches a real SRS.
 */

const BACKEND = 'update-epic-backend'
const VERSION_TITLE = 'v1 — Routing'
const FEATURE_TITLE = 'Agent execution'
const FR_14: FrItem = { id: 'FR-AEX-014', title: 'Routing adjustment', description: 'Routes by cost per call.', priority: 'P1', complexity: 'complex' }

interface Srs {
  fake: FakeNotion
  adapter: NotionSrsAdapter
  root: string
  feature: string
  version: string
  fr14: string
  /** A version written without a Scope: its page has no such section. */
  bare: string
}

/** root → feature → versions → an FR page, written by the adapter the way `sf srs write` writes them. */
async function seed(): Promise<Srs> {
  const fake = new FakeNotion()
  const adapter = new NotionSrsAdapter({ apiToken: 'secret', client: fake.client })
  const root = fake.addPage('SaaSFoundryAI-srs')
  const feature = await adapter.createEpicPage({
    title: FEATURE_TITLE,
    parentPageId: root,
    urs: [],
    frs: [],
    versions: [VERSION_TITLE, 'v2 — Bare'],
    versionFrs: [{ ...FR_14, version: VERSION_TITLE }],
    businessValue: 'Agents run where they are cheapest.',
    scope: 'Routing of agent runs.'
  })
  const version = await adapter.createEpicPage({
    title: VERSION_TITLE,
    parentPageId: feature.id,
    parentId: 'AEX',
    urs: [],
    frs: [FR_14],
    version: { changes: ['Routing by cost'] },
    businessValue: 'Cost per call drops.',
    scope: 'Routing by the cost of a call.'
  })
  const bare = await adapter.createEpicPage({ title: 'v2 — Bare', parentPageId: feature.id, parentId: 'AEX', urs: [], frs: [], version: { changes: ['Nothing yet'] } })
  const fr14 = await adapter.createFrPage({ parentEpicPageId: version.id, fr: FR_14 })
  fake.resetCalls()
  return { fake, adapter, root, feature: feature.id, version: version.id, fr14: fr14.id, bare: bare.id }
}

describe('sf srs apply-update — update-epic', () => {
  let dir: string
  let manifestPath: string
  let srs: Srs

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sf-update-epic-'))
    manifestPath = join(dir, 'manifest.json')
    srs = await seed()
    writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND, rootPage: { id: srs.root } } } }))
    registerSrsBackend(BACKEND, () => srs.adapter)
  })
  afterEach(() => {
    unregisterSrsBackend(BACKEND)
    rmSync(dir, { recursive: true, force: true })
  })

  const run = async (patch: unknown, options: { dryRun?: boolean } = {}) => {
    const out: string[] = []
    const err: string[] = []
    const io: ApplyIO = { stdout: (chunk) => out.push(chunk), stderr: (chunk) => err.push(chunk), readStdin: () => JSON.stringify(patch) }
    const code = await runApplyUpdate({ patchPath: '', manifestPath, dryRun: options.dryRun }, io)
    const stdout = out.join('')
    return { code, stdout, stderr: err.join(''), json: stdout ? JSON.parse(stdout) : undefined }
  }
  const patch = (pageId: string, changes: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    kind: 'update-epic',
    pageId,
    changes,
    change: 'Rescopes routing to delivered tickets',
    ...extra
  })
  const mutating = (): string[] => srs.fake.mutations

  // #1575 — a project whose tickets are keys
  describe('in key style', () => {
    const keyed = (ticketKey: unknown): void => writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND, rootPage: { id: srs.root } } }, workflow: { tool: 'jira', ticketKey } }))

    it('records the key on a version and on a feature', async () => {
      keyed({ style: 'key', projectKey: 'PROJ' })
      expect((await run(patch(srs.version, { scope: 'New scope.' }, { ticket: 'PROJ-12' }))).code).toBe(0)
      expect((await run(patch(srs.feature, { scope: 'New scope.' }, { ticket: 'PROJ-12' }))).code).toBe(0)

      expect(srs.fake.linesOf(srs.version)).toContain('Rescopes routing to delivered tickets (PROJ-12)')
      expect(srs.fake.linesOf(srs.feature)).toContain('Changed for PROJ-12 — Rescopes routing to delivered tickets')
    })

    it.each([
      ['a number', { style: 'key', projectKey: 'PROJ' }, '12', '`ticket` must be a ticket key such as PROJ-12 (got "12")'],
      ['a field that does not hold', { style: 'key', projectKey: 'proj' }, 'PROJ-12', 'workflow.ticketKey.projectKey is not a project key']
    ])('refuses %s, and writes nothing', async (_what, ticketKey, ticket, message) => {
      keyed(ticketKey)
      const { code, stderr } = await run(patch(srs.version, { scope: 'New scope.' }, { ticket }))
      expect(code).toBe(2)
      expect(stderr).toContain(message)
      expect(mutating()).toEqual([])
    })
  })

  describe('a version', () => {
    it('rewords its Scope in place and ends the change line with the ticket', async () => {
      const { code, json } = await run(patch(srs.version, { scope: 'Routing by the cost of delivering a ticket.' }, { ticket: '2964' }))

      expect(code).toBe(0)
      const lines = srs.fake.linesOf(srs.version)
      expect(lines).toContain('Routing by the cost of delivering a ticket.')
      expect(lines).not.toContain('Routing by the cost of a call.')
      // the Business Value is not part of the patch: it stays as it was
      expect(lines).toContain('Cost per call drops.')
      expect(lines).toContain('Rescopes routing to delivered tickets (#2964)')
      expect(json).toMatchObject({
        kind: 'update-epic',
        level: 'version',
        ticket: '2964',
        dryRun: false,
        changes: [{ field: 'scope', where: `version "${VERSION_TITLE}" › Scope`, before: 'Routing by the cost of a call.', after: 'Routing by the cost of delivering a ticket.' }],
        before: { scope: 'Routing by the cost of a call.' },
        changeLine: { status: 'added', section: 'What changed in this version', text: 'Rescopes routing to delivered tickets (#2964)' }
      })
      // one paragraph rewritten, one bullet appended: no block was removed or recreated
      expect(mutating()).toEqual(['blocks.update', 'blocks.children.append'])
    })

    it('rewords both sections in the order of the page, and words the line without a ticket', async () => {
      const { code, json } = await run(patch(srs.version, { scope: 'New scope.', businessValue: 'New value.' }))

      expect(code).toBe(0)
      expect(json.changes.map((change: { field: string }) => change.field)).toEqual(['businessValue', 'scope'])
      expect(srs.fake.linesOf(srs.version)).toEqual(expect.arrayContaining(['New value.', 'New scope.', 'Rescopes routing to delivered tickets']))
      expect(json.ticket).toBeUndefined()
    })

    it('completes a change line written without its ticket, in place', async () => {
      await run(patch(srs.version, { scope: 'Scope A.' }))

      const { json } = await run(patch(srs.version, { scope: 'Scope A.' }, { ticket: '2964' }))

      expect(json.changes).toEqual([])
      expect(json.changeLine.status).toBe('updated')
      const lines = srs.fake.linesOf(srs.version)
      expect(lines).toContain('Rescopes routing to delivered tickets (#2964)')
      expect(lines).not.toContain('Rescopes routing to delivered tickets')
    })

    it('makes no mutating call when the same patch is applied a second time', async () => {
      const input = patch(srs.version, { scope: 'Routing by the cost of delivering a ticket.', businessValue: 'Cost per ticket drops.' }, { ticket: '2964' })
      await run(input)
      srs.fake.resetCalls()

      const { code, json } = await run(input)

      expect(code).toBe(0)
      expect(json.changes).toEqual([])
      expect(json.changeLine.status).toBe('present')
      expect(mutating()).toEqual([])
    })
  })

  describe('a feature', () => {
    it('rewords its Scope and records the change in a Changes section created at the end of the page', async () => {
      const { code, json } = await run(patch(srs.feature, { scope: 'Routing of agent runs and of their retries.' }, { ticket: '2964' }))

      expect(code).toBe(0)
      const lines = srs.fake.linesOf(srs.feature)
      expect(lines).toContain('Routing of agent runs and of their retries.')
      expect(lines).not.toContain('Routing of agent runs.')
      expect(lines.slice(-2)).toEqual(['Changes', 'Changed for #2964 — Rescopes routing to delivered tickets'])
      expect(json).toMatchObject({ level: 'feature', changeLine: { section: 'Changes', status: 'added', text: 'Changed for #2964 — Rescopes routing to delivered tickets' } })
      // the feature's version list and its tables are untouched
      expect(lines).toContain('Business Value')
    })

    it('adds one line per ticket to a Changes section the page already has, never a second section', async () => {
      await run(patch(srs.feature, { scope: 'Scope two.' }, { ticket: '2964', change: 'First rescope' }))

      await run(patch(srs.feature, { scope: 'Scope three.' }, { ticket: '2970', change: 'Second rescope' }))

      const lines = srs.fake.linesOf(srs.feature)
      expect(lines.filter((line) => line === 'Changes')).toHaveLength(1)
      expect(lines.slice(-3)).toEqual(['Changes', 'Changed for #2964 — First rescope', 'Changed for #2970 — Second rescope'])
    })

    it('words the line as given when the amendment is made for no ticket', async () => {
      await run(patch(srs.feature, { businessValue: 'Agents run where it is cheapest and fastest.' }))

      expect(srs.fake.linesOf(srs.feature).slice(-2)).toEqual(['Changes', 'Rescopes routing to delivered tickets'])
    })

    it('makes no mutating call when the same patch is applied a second time', async () => {
      const input = patch(srs.feature, { scope: 'Scope two.' }, { ticket: '2964' })
      await run(input)
      srs.fake.resetCalls()

      const { code, json } = await run(input)

      expect(code).toBe(0)
      expect(json.changeLine.status).toBe('present')
      expect(mutating()).toEqual([])
    })
  })

  describe('a paragraph count that changes', () => {
    it('appends the paragraphs a longer text adds, after the last one', async () => {
      const { code } = await run(patch(srs.version, { scope: 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.' }))

      expect(code).toBe(0)
      const lines = srs.fake.linesOf(srs.version)
      const at = lines.indexOf('First paragraph.')
      expect(lines.slice(at, at + 3)).toEqual(['First paragraph.', 'Second paragraph.', 'Third paragraph.'])
      // the heading that follows the Scope still follows it
      expect(lines[at + 3]).toBe('What changed in this version')
    })

    it('removes the paragraphs a shorter text no longer has, and reads back what it wrote', async () => {
      await run(patch(srs.version, { scope: 'First paragraph.\n\nSecond paragraph.' }))
      srs.fake.resetCalls()

      const { code, json } = await run(patch(srs.version, { scope: 'Only paragraph.' }, { change: 'Back to one paragraph' }))

      expect(code).toBe(0)
      expect(json.changes[0].before).toBe('First paragraph.\n\nSecond paragraph.')
      expect(srs.fake.linesOf(srs.version)).toEqual(expect.arrayContaining(['Only paragraph.']))
      expect(srs.fake.linesOf(srs.version)).not.toContain('Second paragraph.')
      expect(mutating()).toContain('blocks.delete')
    })
  })

  describe('--dry-run', () => {
    it('prints the old to new plan and makes no mutating call', async () => {
      const { code, json } = await run(patch(srs.version, { scope: 'New scope.' }, { ticket: '2964' }), { dryRun: true })

      expect(code).toBe(0)
      expect(json.dryRun).toBe(true)
      expect(json.changes).toEqual([{ field: 'scope', where: `version "${VERSION_TITLE}" › Scope`, before: 'Routing by the cost of a call.', after: 'New scope.' }])
      expect(json.changeLine).toMatchObject({ status: 'would-add', text: 'Rescopes routing to delivered tickets (#2964)' })
      expect(mutating()).toEqual([])
      expect(srs.fake.linesOf(srs.version)).toContain('Routing by the cost of a call.')
    })

    it('plans the Changes line of a feature, and says it is present once the patch has been applied', async () => {
      const input = patch(srs.feature, { scope: 'Scope two.' }, { ticket: '2964' })

      const planned = await run(input, { dryRun: true })
      expect(planned.json.changeLine.status).toBe('would-add')

      await run(input)
      srs.fake.resetCalls()
      const again = await run(input, { dryRun: true })

      expect(again.json.changes).toEqual([])
      expect(again.json.changeLine.status).toBe('present')
      expect(mutating()).toEqual([])
    })
  })

  describe('what it refuses before any write', () => {
    it('a page without the section to reword', async () => {
      const { code, stderr } = await run(patch(srs.bare, { scope: 'A scope this version never had.' }))

      expect(code).toBe(2)
      expect(stderr).toContain(`version "v2 — Bare" › Scope: no "Scope" heading on the page`)
      expect(stderr).toContain('nothing was written')
      expect(mutating()).toEqual([])
    })

    it('a patch whose second section is missing, without having written the first', async () => {
      const { code } = await run(patch(srs.bare, { businessValue: 'A value.', scope: 'A scope.' }))

      expect(code).toBe(2)
      expect(mutating()).toEqual([])
    })

    it('a section that holds more than paragraphs', async () => {
      // A section edited by hand into a list is not prose: the patch does not guess which bullet to reword
      await srs.adapter.updatePage(srs.bare, {
        blocks: [
          { kind: 'heading', level: 2, text: 'Scope' },
          { kind: 'bulleted_list', items: ['one', 'two'] }
        ]
      })
      srs.fake.resetCalls()

      const { code, stderr } = await run(patch(srs.bare, { scope: 'A scope.' }))

      expect(code).toBe(2)
      expect(stderr).toContain('holds more than paragraphs')
      expect(mutating()).toEqual([])
    })

    it('an FR page, which update-fr amends', async () => {
      const { code, stderr } = await run(patch(srs.fr14, { scope: 'A scope.' }))

      expect(code).toBe(2)
      expect(stderr).toContain('is an FR page: amend an FR with an update-fr patch')
    })

    it('a page that is not in the SRS', async () => {
      const { code, stderr } = await run(patch('00000000000000000000000000000000', { scope: 'A scope.' }))

      expect(code).toBe(2)
      expect(stderr).toContain('is not a feature or version page of this SRS')
    })

    it('a malformed patch: unknown field, unknown section, nothing to change, no change line, a line on several lines, a bad ticket', async () => {
      const messages = [
        (await run({ ...patch(srs.version, { scope: 'x' }), extra: 1 })).stderr,
        (await run(patch(srs.version, { title: 'x' }))).stderr,
        (await run(patch(srs.version, {}))).stderr,
        (await run({ kind: 'update-epic', pageId: srs.version, changes: { scope: 'x' } })).stderr,
        (await run(patch(srs.version, { scope: 'x' }, { change: 'one\ntwo' }))).stderr,
        (await run(patch(srs.version, { scope: 'x' }, { ticket: 'soon' }))).stderr,
        (await run(patch(srs.version, { scope: '   ' }))).stderr
      ]

      expect(messages[0]).toContain('has unknown field "extra"')
      expect(messages[1]).toContain('cannot change "title" (changeable: businessValue, scope)')
      expect(messages[2]).toContain('has empty `changes`')
      expect(messages[3]).toContain('`change` must be a non-empty string')
      expect(messages[4]).toContain('`change` must be a single line')
      expect(messages[5]).toContain('`ticket` must be a ticket number')
      expect(messages[6]).toContain('`changes.scope` must be a non-empty string')
      expect(mutating()).toEqual([])
    })

    it('a manifest without the root page the page is found under', async () => {
      writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND } } }))

      const { code, stderr } = await run(patch(srs.version, { scope: 'x' }))

      expect(code).toBe(2)
      expect(stderr).toContain('tools.srs.rootPage.id')
    })
  })

  describe('a backend that cannot amend a page', () => {
    it('exits 5 with a clear error and writes nothing', async () => {
      const readOnly = Object.assign(Object.create(srs.adapter), { updateSections: undefined })
      unregisterSrsBackend(BACKEND)
      registerSrsBackend(BACKEND, () => readOnly)

      const { code, stderr } = await run(patch(srs.version, { scope: 'x' }))

      expect(code).toBe(5)
      expect(stderr).toContain('the "update-epic-backend" SRS backend cannot change a page that already exists')
      expect(mutating()).toEqual([])
    })

    it('reports the line to add by hand when the backend cannot add to a page, and still rewords the text', async () => {
      const noExtend = Object.assign(Object.create(srs.adapter), { extendSections: undefined })
      unregisterSrsBackend(BACKEND)
      registerSrsBackend(BACKEND, () => noExtend)

      const { code, json, stderr } = await run(patch(srs.feature, { scope: 'Scope two.' }, { ticket: '2964' }))

      expect(code).toBe(0)
      expect(json.changeLine.status).toBe('not-placed')
      expect(json.notPlaced).toEqual([expect.stringContaining('add this line to its "Changes" section by hand')])
      expect(stderr).toContain('Changed for #2964 — Rescopes routing to delivered tickets')
      expect(srs.fake.linesOf(srs.feature)).toContain('Scope two.')
    })
  })

  describe('a write that stops midway', () => {
    it('exits 6 when the line cannot be written, with the text already reworded; applying the patch again finishes it', async () => {
      srs.fake.failWhen = (method) => (method === 'blocks.children.append' ? new Error('append refused') : undefined)
      const input = patch(srs.version, { scope: 'New scope.' }, { ticket: '2964' })

      const stopped = await run(input)

      expect(stopped.code).toBe(6)
      expect(stopped.stderr).toContain('stopped at What changed in this version line: append refused')
      expect(stopped.json).toMatchObject({
        kind: 'update-epic',
        applied: [`version "${VERSION_TITLE}" › Scope`],
        pending: ['What changed in this version line'],
        before: { scope: 'Routing by the cost of a call.' }
      })
      expect(srs.fake.linesOf(srs.version)).toContain('New scope.')

      srs.fake.failWhen = undefined
      const finished = await run(input)

      expect(finished.code).toBe(0)
      expect(finished.json.changes).toEqual([])
      expect(srs.fake.linesOf(srs.version)).toContain('Rescopes routing to delivered tickets (#2964)')

      // the "before" of the stopped write is a patch that goes back
      const reverted = await run(patch(srs.version, stopped.json.before, { change: 'Back to the first scope' }))
      expect(reverted.code).toBe(0)
      expect(srs.fake.linesOf(srs.version)).toContain('Routing by the cost of a call.')
    })

    it('exits 6 when a section cannot be written, with the line still pending', async () => {
      srs.fake.failWhen = (method) => (method === 'blocks.update' ? new Error('Notion is down') : undefined)

      const { code, json } = await run(patch(srs.version, { scope: 'New scope.' }, { ticket: '2964' }))

      expect(code).toBe(6)
      expect(json.applied).toEqual([])
      expect(json.pending).toEqual(['Scope', 'What changed in this version line'])
      // the history does not claim a change the text lacks
      expect(srs.fake.linesOf(srs.version)).not.toContain('Rescopes routing to delivered tickets (#2964)')
    })
  })

  it('echoes the note and writes it nowhere', async () => {
    const { json } = await run(patch(srs.version, { scope: 'New scope.' }, { note: 'Asked for during the review' }))

    expect(json.note).toBe('Asked for during the review')
    expect(srs.fake.linesOf(srs.version).join('\n')).not.toContain('Asked for during the review')
  })
})
