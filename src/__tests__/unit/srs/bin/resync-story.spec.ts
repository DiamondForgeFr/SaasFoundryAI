import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { renderStoryTicketBody } from '../../../../builders/srs/templates/tickets/story.tpl'
import { Complexity, FrItem } from '../../../../builders/srs/types'
import { registerSrsBackend, unregisterSrsBackend } from '../../../../srs'
import { runApplyUpdate } from '../../../../srs/bin/apply-srs-update'
import { SrsUsageError } from '../../../../srs/bin/args'
import { parseArgs, ResyncIO, ResyncOptions, runResyncStory } from '../../../../srs/bin/resync-story'
import { parseEpicPage, parseFrPage } from '../../../../srs/spawn/page-content'
import { ExistingSrsTicket } from '../../../../srs/spawn/reconciliation'
import { storySpecFromPages } from '../../../../srs/spawn/story-spec'
import { TextNotHeld } from '../../../../srs/held-text'
import { appendStoryMarker, freshStory, markerOf, parseStoryBody } from '../../../../srs/story-body'
import { TicketRecord } from '../../../../srs/story-resync'
import { NotionSrsAdapter } from '../../../../tools/notion/srs.adapter'
import { FakeNotion } from '../../../helpers/fake-notion'

// #1057 — `sf srs resync-story`: the Story spawned from an FR follows the FR page once it is amended. The SRS is the fake Notion workspace,
// written by the real adapter; the board is a double that records every write, so a run that touches a ticket it should not shows.

const BACKEND = 'resync-story-backend'
const VERSION_TITLE = 'v1 — Routing'
const FEATURE_TITLE = 'Agent execution'
const FR_ID = 'FR-AEX-014'
const STATUSES = ['Backlog', 'In progress', 'AI testing', 'In review', 'Done'].map((name) => ({ name }))

const FR_13: FrItem = { id: 'FR-AEX-013', title: 'Delegation ledger', description: 'Records every delegation.', priority: 'P1', complexity: 'medium', urRefs: ['UR-AEX-1'] }
const FR_14: FrItem = {
  id: FR_ID,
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
      tcItems: [{ id: 'TC-AEX-1', title: 'Routes by cost', version: VERSION_TITLE }],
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

/** The Story spawn files for the FR as the SRS reads now: the same functions, so a Story spawned just now is up to date. */
async function spawnedStory(srs: Srs, frPageId = srs.fr14, frId = FR_ID, title = 'Routing adjustment'): Promise<{ title: string; body: string; complexity?: Complexity }> {
  const story = storySpecFromPages({
    fr: { id: frId, title },
    page: parseFrPage(await srs.adapter.fetchPage(frPageId)),
    feature: parseEpicPage(await srs.adapter.fetchPage(srs.feature)),
    frPageUrl: notionUrl(frPageId),
    holderPageUrl: notionUrl(srs.version)
  })
  return { title: story.title, body: appendStoryMarker(renderStoryTicketBody(story.spec), markerOf(freshStory(frId, story))), complexity: story.complexity }
}

type Write = { kind: 'comment' | 'edit' | 'label'; ticket: string; detail?: string }

/** The board: every ticket it holds, and a record of what was written to them. */
class Board {
  readonly tickets = new Map<string, TicketRecord>()
  readonly writes: Write[] = []
  readonly reads: string[] = []
  failOn: 'comment' | 'edit' | 'label' | 'read' | 'inspect' | undefined
  /** The adapter commands the ticket tool does not declare, or the error reading its declaration gives. */
  undeclared: string[] | Error = []
  /** Replaces what a read returns, by the number of the read (1-based), to model an edit made while the command runs. */
  readHook: ((ticket: TicketRecord, nth: number) => TicketRecord) | undefined
  private readCount = 0

  add(overrides: Partial<TicketRecord> & { number: string }): TicketRecord {
    const ticket: TicketRecord = {
      title: 'Story',
      body: '',
      state: 'OPEN',
      stateReason: null,
      url: `https://github.test/${overrides.number}`,
      labels: [],
      boardStatus: 'Backlog',
      comments: [],
      ...overrides
    }
    this.tickets.set(ticket.number, ticket)
    return ticket
  }

  get(number: string): TicketRecord {
    const ticket = this.tickets.get(number)
    if (!ticket) throw new Error(`no ticket #${number}`)
    return ticket
  }

  writesOf(kind: Write['kind']): Write[] {
    return this.writes.filter((write) => write.kind === kind)
  }

  io(): Omit<ResyncIO, 'stdout' | 'stderr'> {
    return {
      inspectTickets: () => {
        if (this.failOn === 'inspect') throw new Error('gh: not logged in')
        return [...this.tickets.values()].map(
          (ticket): ExistingSrsTicket => ({
            number: ticket.number,
            title: ticket.title,
            state: ticket.state,
            stateReason: ticket.stateReason,
            boardStatus: ticket.boardStatus,
            parentNumber: '900',
            issueType: 'sf-story',
            url: ticket.url,
            srsLinks: ticket.body.match(/https?:\/\/[^\s)>\]]+/g) ?? [],
            amends: /^<!--\s*sf-srs-amendment: #(\d+)/.exec(ticket.body)?.[1] ?? null,
            frIds: ticket.title.match(/FR-[A-Z0-9-]+-\d+/g) ?? []
          })
        )
      },
      readTicket: (number) => {
        this.reads.push(number)
        if (this.failOn === 'read') throw new Error(`could not read #${number}`)
        const ticket = structuredClone(this.get(number))
        return this.readHook ? this.readHook(ticket, ++this.readCount) : ticket
      },
      editTicket: (number, change) => {
        if (this.failOn === 'edit') throw new Error('gh: HTTP 502')
        const ticket = this.get(number)
        if (change.title !== undefined) ticket.title = change.title
        if (change.body !== undefined) ticket.body = change.body
        this.writes.push({ kind: 'edit', ticket: number, detail: JSON.stringify(Object.keys(change)) })
      },
      comment: (number, body) => {
        if (this.failOn === 'comment') throw new Error('gh: HTTP 502')
        this.get(number).comments.push({ body, authorAssociation: 'OWNER' })
        this.writes.push({ kind: 'comment', ticket: number })
      },
      setComplexity: (number, level) => {
        if (this.failOn === 'label') throw new Error('gh: HTTP 502')
        const ticket = this.get(number)
        ticket.labels = [...ticket.labels.filter((label) => !label.startsWith('complexity:')), `complexity: ${level}`]
        this.writes.push({ kind: 'label', ticket: number, detail: level })
      },
      undeclaredCommands: (commands) => {
        if (this.undeclared instanceof Error) throw this.undeclared
        const undeclared = this.undeclared
        return commands.filter((command) => undeclared.includes(command))
      }
    }
  }
}

describe('sf srs resync-story', () => {
  let dir: string
  let manifestPath: string
  let srs: Srs
  let board: Board

  const writeManifest = (extra: Record<string, unknown> = { workflow: { statuses: STATUSES } }): void => {
    writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND, rootPage: { id: srs.root } } }, ...extra }))
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sf-resync-story-'))
    manifestPath = join(dir, 'manifest.json')
    srs = await seed()
    board = new Board()
    writeManifest()
    registerSrsBackend(BACKEND, () => srs.adapter)
  })
  afterEach(() => {
    unregisterSrsBackend(BACKEND)
    rmSync(dir, { recursive: true, force: true })
  })

  const amend = async (changes: Record<string, unknown>, frId = FR_ID): Promise<void> => {
    const patch = JSON.stringify({ kind: 'update-fr', frId, changes })
    const code = await runApplyUpdate({ patchPath: '', manifestPath }, { stdout: () => undefined, stderr: () => undefined, readStdin: () => patch })
    expect(code).toBe(0)
  }
  /** The amendment the ticket is about: the description is reworded and a criterion gained. */
  const amendRouting = (): Promise<void> => amend({ description: 'Routes by the cost of delivering a ticket.', acceptanceCriteria: { add: ['Durations break ties between tiers'] } })

  const resync = async (options: Partial<ResyncOptions> = {}, io: Partial<ResyncIO> = {}) => {
    const out: string[] = []
    const err: string[] = []
    const code = await runResyncStory({ frId: FR_ID, dryRun: false, manifestPath, ...options }, { ...board.io(), stdout: (chunk) => out.push(chunk), stderr: (chunk) => err.push(chunk), ...io })
    const stdout = out.join('')
    return { code, stdout, stderr: err.join(''), json: stdout ? JSON.parse(stdout) : undefined }
  }

  /** The Story of FR-AEX-014 as spawn filed it from the FR as it was, on the board at the given status. */
  const spawnInto = async (overrides: Partial<TicketRecord> = {}): Promise<TicketRecord> => {
    const story = await spawnedStory(srs)
    return board.add({ number: '1017', title: story.title, body: story.body, labels: story.complexity ? [`complexity: ${story.complexity}`] : [], ...overrides })
  }
  const sectionOf = (body: string, heading: string): string | undefined => parseStoryBody(body).sections.find((section) => section.heading === heading)?.text
  const lastComment = (number = '1017'): string => board.get(number).comments.at(-1)?.body ?? ''

  describe('a Story in Backlog', () => {
    it('is rewritten where the SRS wrote it and no one has since, and the change is recorded in a comment', async () => {
      await spawnInto()
      await amendRouting()

      const { code, json, stderr } = await resync()

      expect(code).toBe(0)
      const story = board.get('1017')
      expect(sectionOf(story.body, 'Objective')).toBe('Routes by the cost of delivering a ticket.')
      expect(sectionOf(story.body, 'Acceptance Criteria')).toContain('| AC-3 | Durations break ties between tiers | FR-AEX-014 |')
      // what the FR did not change is where it was
      expect(sectionOf(story.body, 'Dependencies')).toBe('_List upstream tickets or services this Story depends on._')
      expect(sectionOf(story.body, 'Constraints')).toBe('- A tier above the ceiling is not chosen')
      expect(story.title).toBe('FR-AEX-014: Routing adjustment')
      // the order of the writes: the record first, then the body
      expect(board.writes.map((write) => write.kind)).toEqual(['comment', 'edit'])
      expect(board.writes[1].detail).toBe('["body"]')
      const comment = lastComment()
      expect(comment).toMatch(/^<!-- sf-srs-story-sync: FR-AEX-014 /)
      expect(comment).toContain('### Rewritten')
      expect(comment).toContain('Routes by cost per call.')
      expect(comment).toContain('Routes by the cost of delivering a ticket.')
      expect(json).toMatchObject({ kind: 'resync-story', frId: FR_ID, dryRun: false })
      expect(json.stories).toHaveLength(1)
      expect(json.stories[0]).toMatchObject({ number: '1017', mode: 'rewrite', body: { status: 'written' }, comment: { status: 'posted' } })
      expect(json.stories[0].sections.filter((section: { outcome: string }) => section.outcome === 'rewritten').map((section: { field: string }) => section.field)).toEqual(['objective', 'criteria'])
      expect(stderr).toContain('#1017 (Backlog; rewrite)')
    })

    it('records what the SRS proposed, and a second run finds nothing to write', async () => {
      await spawnInto()
      await amendRouting()
      await resync()
      board.writes.length = 0

      const { code, json } = await resync()

      expect(code).toBe(0)
      expect(board.writes).toEqual([])
      expect(json.stories[0]).toMatchObject({ mode: 'rewrite', body: { status: 'unchanged' }, comment: { status: 'none' } })
      // the marker holds what the SRS proposed now: the Story is what spawn would file today
      expect(board.get('1017').body).toBe((await spawnedStory(srs)).body)
    })

    it('finds a Story that was just spawned already up to date', async () => {
      await spawnInto()

      const { code, json } = await resync()

      expect(code).toBe(0)
      expect(board.writes).toEqual([])
      expect(json.stories[0].sections.every((section: { outcome: string }) => section.outcome === 'unchanged')).toBe(true)
      expect(json.stories[0].title).toBeUndefined()
    })

    it('rewrites the title of the Story when the FR is renamed', async () => {
      await spawnInto()
      await amend({ title: 'Routing by delivery cost' })

      const { code, json } = await resync()

      expect(code).toBe(0)
      expect(board.get('1017').title).toBe('FR-AEX-014: Routing by delivery cost')
      // the Specifications and the Scope name the FR with its title, so the body follows it
      expect(board.writes.map((write) => [write.kind, write.detail])).toEqual([
        ['comment', undefined],
        ['edit', '["title","body"]']
      ])
      expect(json.stories[0].title).toMatchObject({ outcome: 'rewritten', from: 'FR-AEX-014: Routing adjustment', to: 'FR-AEX-014: Routing by delivery cost' })
    })

    it('keeps Dependencies, a preamble and a section of its own, and holds a section the developer wrote in', async () => {
      const story = await spawnInto()
      const edited = story.body
        .replace('_List upstream tickets or services this Story depends on._', '- #1020 must land first')
        .replace('## Constraints', '## Notes\n\nAgreed with the PO on Monday.\n\n## Constraints')
        .replace('| AC-2 | Compares the expected cost of a tier | FR-AEX-014 |', '| AC-2 | Compares the expected cost of a tier | FR-AEX-014 |\n| AC-9 | Added by the developer | FR-AEX-014 |')
      story.body = `Heads-up from the developer.\n\n${edited}`
      await amendRouting()

      const { code, json } = await resync()

      expect(code).toBe(0)
      const after = parseStoryBody(board.get('1017').body)
      expect(after.preamble).toBe('Heads-up from the developer.')
      expect(sectionOf(board.get('1017').body, 'Dependencies')).toBe('- #1020 must land first')
      expect(sectionOf(board.get('1017').body, 'Notes')).toBe('Agreed with the PO on Monday.')
      // the objective was the SRS's: rewritten. The criteria hold a row of the developer's: held, as they are
      expect(sectionOf(board.get('1017').body, 'Objective')).toBe('Routes by the cost of delivering a ticket.')
      expect(sectionOf(board.get('1017').body, 'Acceptance Criteria')).toContain('AC-9')
      expect(sectionOf(board.get('1017').body, 'Acceptance Criteria')).not.toContain('AC-3')
      expect(json.stories[0].sections.find((section: { field: string }) => section.field === 'criteria')).toMatchObject({ outcome: 'held', reason: 'edited since the last sync' })
      const comment = lastComment()
      expect(comment).toContain('### Held: merge by hand')
      expect(comment).toContain('AC-9')
      expect(comment).toContain('AC-3')
    })

    it('does not say a held section again, whether the run is repeated or not', async () => {
      const story = await spawnInto()
      story.body = story.body.replace(
        '| AC-2 | Compares the expected cost of a tier | FR-AEX-014 |',
        '| AC-2 | Compares the expected cost of a tier | FR-AEX-014 |\n| AC-9 | Added by the developer | FR-AEX-014 |'
      )
      await amendRouting()
      await resync()
      board.writes.length = 0

      const again = await resync()

      expect(again.code).toBe(0)
      expect(board.writes).toEqual([])
      expect(again.json.stories[0]).toMatchObject({ body: { status: 'unchanged' }, comment: { status: 'present' } })
    })

    it('says a held section again when the FR moves on', async () => {
      const story = await spawnInto()
      story.body = story.body.replace(
        '| AC-2 | Compares the expected cost of a tier | FR-AEX-014 |',
        '| AC-2 | Compares the expected cost of a tier | FR-AEX-014 |\n| AC-9 | Added by the developer | FR-AEX-014 |'
      )
      await amendRouting()
      await resync()
      await amend({ acceptanceCriteria: { add: ['Ties are broken in tier order'] } })
      board.writes.length = 0

      await resync()

      expect(board.writesOf('comment')).toHaveLength(1)
      expect(lastComment()).toContain('Ties are broken in tier order')
    })

    it('is rewritable again once the developer reverts what they wrote', async () => {
      const story = await spawnInto()
      const original = story.body
      story.body = original.replace(
        '| AC-2 | Compares the expected cost of a tier | FR-AEX-014 |',
        '| AC-2 | Compares the expected cost of a tier | FR-AEX-014 |\n| AC-9 | Added by the developer | FR-AEX-014 |'
      )
      await amendRouting()
      await resync()
      // the developer takes their row out: the section reads as the SRS wrote it again
      board.get('1017').body = board.get('1017').body.replace('\n| AC-9 | Added by the developer | FR-AEX-014 |', '')

      await resync()

      expect(sectionOf(board.get('1017').body, 'Acceptance Criteria')).toContain('AC-3')
    })

    it('rewrites a Story with no marker, Objective and Constraints included, and adds the marker', async () => {
      // spawned before #1057: the same body, with no marker line
      const story = await spawnInto()
      story.body = story.body.split('\n').slice(0, -1).join('\n').trimEnd()
      await amend({ description: 'Routes by the cost of delivering a ticket.', validationRules: { add: ['A tier is never chosen twice in a row'] } })

      const { code, json } = await resync()

      expect(code).toBe(0)
      expect(sectionOf(board.get('1017').body, 'Objective')).toBe('Routes by the cost of delivering a ticket.')
      expect(sectionOf(board.get('1017').body, 'Constraints')).toContain('A tier is never chosen twice in a row')
      expect(parseStoryBody(board.get('1017').body).marker?.frId).toBe(FR_ID)
      expect(json.stories[0].sections.filter((section: { outcome: string }) => section.outcome === 'rewritten').map((section: { field: string }) => section.field)).toEqual([
        'objective',
        'constraints'
      ])
      expect(lastComment()).toContain('this Story has no sync marker')
    })

    it('holds a section of a Story with no marker that holds text the template does not write', async () => {
      const story = await spawnInto()
      story.body = story.body.split('\n').slice(0, -1).join('\n').trimEnd().replace('- **UR-AEX-2** — Route by cost', '- **UR-AEX-2** — Route by cost\n\nSee the thread with the PO about UR-AEX-2.')
      await amendRouting()

      await resync()

      expect(sectionOf(board.get('1017').body, 'Context (User Requirements)')).toContain('See the thread with the PO')
      expect(sectionOf(board.get('1017').body, 'Objective')).toBe('Routes by the cost of delivering a ticket.')
    })

    it('follows the references of the FR: a user requirement gained brings its narrative, a design specification changed its title', async () => {
      await spawnInto()
      await amend({ urRefs: { add: ['UR-AEX-3'] }, dsRefs: ['DS-AEX-2'] })

      const { code, json } = await resync()

      expect(code).toBe(0)
      const body = board.get('1017').body
      expect(sectionOf(body, 'Context (User Requirements)')).toContain('- **UR-AEX-3** — Cap the cost per step')
      expect(sectionOf(body, 'Context (User Requirements)')).toContain('- **UR-AEX-2** — Route by cost')
      expect(sectionOf(body, 'Design References')).toContain('DS-AEX-2')
      expect(sectionOf(body, 'Design References')).not.toContain('DS-AEX-1')
      expect(json.stories[0].sections.filter((section: { outcome: string }) => section.outcome === 'rewritten').map((section: { field: string }) => section.field)).toEqual(['context', 'design'])
    })

    it('finds nothing to do when only the test cases of the FR changed: a Story shows none', async () => {
      await spawnInto()
      await amend({ tcRefs: ['TC-AEX-1'] })

      const { code, json } = await resync()

      expect(code).toBe(0)
      expect(board.writes).toEqual([])
      expect(json.stories[0]).toMatchObject({ body: { status: 'unchanged' }, comment: { status: 'none' } })
    })

    it('holds the title when the developer renamed the ticket, and still rewrites the sections', async () => {
      await spawnInto({ title: 'FR-AEX-014: Routing, as the team calls it' })
      await amend({ title: 'Routing by delivery cost' })

      const { json } = await resync()

      expect(board.get('1017').title).toBe('FR-AEX-014: Routing, as the team calls it')
      expect(json.stories[0].title).toMatchObject({ outcome: 'held', reason: 'edited since the last sync' })
      expect(lastComment()).toContain('**Title**')
    })

    it('reads a body that GitHub returns with CRLF line endings as the one spawn filed', async () => {
      const story = await spawnInto()
      story.body = story.body.replace(/\n/g, '\r\n')

      const { code, json } = await resync()

      expect(code).toBe(0)
      expect(board.writes).toEqual([])
      expect(json.stories[0].sections.every((section: { outcome: string }) => section.outcome === 'unchanged')).toBe(true)
    })

    it('rewrites a Story that is not on the board: nothing has started', async () => {
      await spawnInto({ boardStatus: null })
      await amendRouting()

      const { json } = await resync()

      expect(json.stories[0]).toMatchObject({ mode: 'rewrite', boardStatus: null, body: { status: 'written' } })
    })
  })

  describe('a Story past Backlog', () => {
    it.each(['In progress', 'AI testing', 'In review', 'Done'])('is told by a comment and never rewritten, in %s', async (status) => {
      const story = await spawnInto({ boardStatus: status })
      const before = { title: story.title, body: story.body }
      await amendRouting()

      const { code, json } = await resync()

      expect(code).toBe(0)
      expect(board.get('1017')).toMatchObject(before)
      expect(board.writes.map((write) => write.kind)).toEqual(['comment'])
      const comment = lastComment()
      expect(comment).toContain('### What the FR page says now')
      expect(comment).toContain('its body is not rewritten')
      expect(comment).toContain('Routes by the cost of delivering a ticket.')
      expect(comment).toContain('Durations break ties between tiers')
      expect(json.stories[0]).toMatchObject({ mode: 'comment-only', body: { status: 'unchanged' }, comment: { status: 'posted' } })
    })

    it('says nothing a second time', async () => {
      await spawnInto({ boardStatus: 'In progress' })
      await amendRouting()
      await resync()
      board.writes.length = 0

      const { json } = await resync()

      expect(board.writes).toEqual([])
      expect(json.stories[0].comment.status).toBe('present')
    })

    it('says again what the FR says when it moves on, and again when it comes back to a text already said', async () => {
      await spawnInto({ boardStatus: 'In progress' })
      await amendRouting()
      await resync()
      await amend({ description: 'Routes by cost, then by duration.' })
      await resync()
      expect(board.writesOf('comment')).toHaveLength(2)
      // back to the first amendment: the latest comment of a maintainer no longer records it
      await amend({ description: 'Routes by the cost of delivering a ticket.' })
      await resync()
      expect(board.writesOf('comment')).toHaveLength(3)
      // and the same run again is silent
      await resync()
      expect(board.writesOf('comment')).toHaveLength(3)
    })

    it('does not take a comment of someone who cannot write to the repository for the record', async () => {
      await spawnInto({ boardStatus: 'In progress' })
      await amendRouting()
      await resync()
      board.get('1017').comments[0].authorAssociation = 'NONE'
      board.writes.length = 0

      await resync()

      expect(board.writesOf('comment')).toHaveLength(1)
    })

    it('treats a status the workflow does not list as past Backlog, and a manifest with no statuses as unable to tell', async () => {
      await spawnInto({ boardStatus: 'Triage' })
      await amendRouting()
      expect((await resync()).json.stories[0].mode).toBe('comment-only')

      board.get('1017').comments.length = 0
      board.get('1017').boardStatus = 'Backlog'
      writeManifest({})
      const bare = await resync()
      expect(bare.json.stories[0].mode).toBe('comment-only')
      expect(bare.stderr).toContain('declares no workflow.statuses')
      expect(board.get('1017').body).not.toContain('Durations break ties')
    })

    it('reads the first status from the manifest, not from a name it knows', async () => {
      writeManifest({ workflow: { statuses: [{ name: 'Inbox' }, { name: 'Doing' }, { name: 'Done' }] } })
      await spawnInto({ boardStatus: 'Inbox' })
      await amendRouting()

      const { json } = await resync()

      expect(json.stories[0]).toMatchObject({ mode: 'rewrite', body: { status: 'written' } })
    })

    it('matches the first status whatever its case', async () => {
      await spawnInto({ boardStatus: 'BACKLOG' })
      await amendRouting()

      expect((await resync()).json.stories[0].mode).toBe('rewrite')
    })
  })

  describe('a closed Story', () => {
    it('is named, with why it is left alone, and nothing is written', async () => {
      await spawnInto({ state: 'CLOSED', stateReason: 'completed', boardStatus: 'Done' })
      await amendRouting()

      const { code, json, stderr } = await resync()

      expect(code).toBe(0)
      expect(board.writes).toEqual([])
      expect(json.stories[0]).toMatchObject({ number: '1017', state: 'CLOSED', mode: 'closed' })
      expect(json.stories[0].hint).toContain('srs:update')
      expect(stderr).toContain('#1017 (closed): left as it is')
    })

    it('leaves a Story closed as not planned out of the report altogether', async () => {
      await spawnInto({ state: 'CLOSED', stateReason: 'not_planned' })
      await amendRouting()

      const { code, json, stderr } = await resync()

      expect(code).toBe(0)
      expect(json.stories).toEqual([])
      expect(stderr).toContain('no Story spawned from FR-AEX-014 was found on the board')
    })

    it('updates the open Story and only names the closed one that came before it', async () => {
      await spawnInto({ number: '1001', state: 'CLOSED', stateReason: 'completed', boardStatus: 'Done' })
      await spawnInto({ number: '1017' })
      await amendRouting()

      const { json } = await resync()

      expect(json.stories.map((story: { number: string; mode: string }) => [story.number, story.mode])).toEqual([
        ['1001', 'closed'],
        ['1017', 'rewrite']
      ])
      expect(board.writes.every((write) => write.ticket === '1017')).toBe(true)
    })
  })

  describe('the complexity label', () => {
    it('is set when the Story has none and the FR states one', async () => {
      await spawnInto({ labels: [] })
      await amend({ complexity: 'low' })

      const { json } = await resync()

      expect(board.get('1017').labels).toEqual(['complexity: low'])
      expect(json.stories[0].complexity).toMatchObject({ proposed: 'low', action: 'set', applied: true })
    })

    it('is replaced when it is still what the SRS proposed, in Backlog', async () => {
      await spawnInto({ labels: ['complexity: complex', 'srs:new'] })
      await amend({ complexity: 'low' })

      await resync()

      expect(board.get('1017').labels).toEqual(['srs:new', 'complexity: low'])
      expect(board.writesOf('label')).toEqual([{ kind: 'label', ticket: '1017', detail: 'low' }])
      expect(lastComment()).toContain('`complexity: complex` → `complexity: low`')
      expect(parseStoryBody(board.get('1017').body).marker?.complexity).toBe('low')
    })

    it('is not replaced when the developer retagged the Story', async () => {
      await spawnInto({ labels: ['complexity: medium'] })
      await amend({ complexity: 'low' })

      const { json } = await resync()

      expect(board.get('1017').labels).toEqual(['complexity: medium'])
      expect(board.writesOf('label')).toEqual([])
      expect(json.stories[0].complexity).toMatchObject({ action: 'keep' })
    })

    it('is replaced on a Story with no marker, and the comment says why', async () => {
      const story = await spawnInto({ labels: ['complexity: complex'] })
      story.body = story.body.split('\n').slice(0, -1).join('\n').trimEnd()
      await amend({ complexity: 'low' })

      await resync()

      expect(board.get('1017').labels).toEqual(['complexity: low'])
      expect(lastComment()).toContain('has no sync marker: the label is replaced')
    })

    it('is named, never changed, past Backlog', async () => {
      await spawnInto({ boardStatus: 'In progress', labels: ['complexity: complex'] })
      await amend({ complexity: 'low' })

      const { json } = await resync()

      expect(board.get('1017').labels).toEqual(['complexity: complex'])
      expect(board.writesOf('label')).toEqual([])
      expect(json.stories[0].complexity).toMatchObject({ action: 'report', proposed: 'low' })
      expect(lastComment()).toContain('workflow-cli.sh retag 1017 low')
    })

    it('leaves a level the FR does not state alone', async () => {
      await spawnInto({ labels: ['complexity: complex'] })

      const { json } = await resync()

      expect(board.writes).toEqual([])
      expect(json.stories[0].complexity).toBeUndefined()
    })
  })

  describe('--dry-run', () => {
    it('reads everything and writes nothing, and says what it would do', async () => {
      const story = await spawnInto()
      const before = structuredClone(story)
      await amendRouting()
      const mutations = srs.fake.mutations.length

      const { code, json, stderr } = await resync({ dryRun: true })

      expect(code).toBe(0)
      expect(board.writes).toEqual([])
      expect(board.get('1017')).toEqual(before)
      expect(srs.fake.mutations.length).toBe(mutations)
      expect(json.dryRun).toBe(true)
      expect(json.stories[0]).toMatchObject({ mode: 'rewrite', body: { status: 'would-write' }, comment: { status: 'would-post' } })
      expect(json.stories[0].sections.filter((section: { outcome: string }) => section.outcome === 'would-rewrite').map((section: { field: string }) => section.field)).toEqual([
        'objective',
        'criteria'
      ])
      expect(stderr).toContain('dry run, nothing written')
    })

    it('answers the same as the run that follows it', async () => {
      await spawnInto()
      await amendRouting()
      const dry = await resync({ dryRun: true })

      const real = await resync()

      const fields = (json: { stories: Array<{ sections: Array<{ field: string; outcome: string }> }> }): string[] =>
        json.stories[0].sections.map((section) => `${section.field}:${section.outcome.replace('would-rewrite', 'rewritten')}`)
      expect(fields(dry.json)).toEqual(fields(real.json))
    })
  })

  describe('choosing the Story', () => {
    it('refuses two open Stories of the FR, and names them', async () => {
      await spawnInto({ number: '1017' })
      await spawnInto({ number: '1018' })
      await amendRouting()

      const { code, stderr } = await resync()

      expect(code).toBe(2)
      expect(stderr).toContain('several open Stories (#1017, #1018)')
      expect(stderr).toContain('--ticket <n>')
      expect(board.writes).toEqual([])
    })

    it('takes the Story --ticket names, without asking the board to search', async () => {
      await spawnInto({ number: '1017' })
      await spawnInto({ number: '1018' })
      await amendRouting()
      const inspect = jest.fn(() => [])

      const { code, json } = await resync({ ticket: '1018' }, { inspectTickets: inspect })

      expect(code).toBe(0)
      expect(inspect).not.toHaveBeenCalled()
      expect(json.stories.map((story: { number: string }) => story.number)).toEqual(['1018'])
      expect(board.writes.every((write) => write.ticket === '1018')).toBe(true)
    })

    it('refuses a --ticket that does not link the page of the FR', async () => {
      board.add({ number: '1030', title: 'Unrelated', body: 'Nothing to do with the SRS.' })

      const { code, stderr } = await resync({ ticket: '1030' })

      expect(code).toBe(2)
      expect(stderr).toContain('#1030 does not link the page of FR-AEX-014')
      expect(board.writes).toEqual([])
    })

    it('refuses the Story of an amendment, which links the page without being the Story of the FR', async () => {
      board.add({ number: '1030', title: 'Amendment', body: `<!-- sf-srs-amendment: #1500 -->\n\nSee ${notionUrl(srs.fr14)}` })

      const { code, stderr } = await resync({ ticket: '1030' })

      expect(code).toBe(2)
      expect(stderr).toContain('is the Story of an SRS amendment')
    })

    it('refuses a --ticket whose marker names another FR', async () => {
      const story = await spawnInto()
      story.body = story.body.replace('<!-- sf-srs-story: FR-AEX-014', '<!-- sf-srs-story: FR-AEX-013')

      const { code, stderr } = await resync({ ticket: '1017' })

      expect(code).toBe(2)
      expect(stderr).toContain('carries the sync marker of FR-AEX-013')
    })

    it('says so when no Story was found, and exits 0 with nothing to report', async () => {
      const { code, json, stderr } = await resync()

      expect(code).toBe(0)
      expect(json.stories).toEqual([])
      expect(stderr).toContain('--ticket <n>')
    })

    it('does not mistake a Story of another FR for the Story of this one', async () => {
      const other = await spawnedStory(srs, srs.fr13, 'FR-AEX-013', 'Delegation ledger')
      board.add({ number: '1012', title: other.title, body: other.body })
      await amendRouting()

      const { json } = await resync()

      expect(json.stories).toEqual([])
      expect(board.writes).toEqual([])
    })
  })

  // #1575 — a project whose tickets are keys
  describe('in key style', () => {
    const KEYED = { workflow: { statuses: STATUSES, tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } } }

    it('re-syncs the Story --ticket names, and writes the key as it is', async () => {
      writeManifest(KEYED)
      await spawnInto({ number: 'PROJ-17' })
      await amendRouting()

      const { code, json, stderr } = await resync({ ticket: 'PROJ-17' })

      expect(code).toBe(0)
      expect(json.stories[0]).toMatchObject({ number: 'PROJ-17', body: { status: 'written' } })
      expect(stderr).toContain('  PROJ-17 (Backlog; rewrite)')
      expect(board.writes.every((write) => write.ticket === 'PROJ-17')).toBe(true)
    })

    it('names the Stories it cannot choose between, and the step that failed, by their keys', async () => {
      writeManifest(KEYED)
      await spawnInto({ number: 'PROJ-17' })
      await spawnInto({ number: 'PROJ-18' })
      await amendRouting()

      expect((await resync()).stderr).toContain('several open Stories (PROJ-17, PROJ-18)')
      board.failOn = 'edit'
      const { code, stderr, json } = await resync({ ticket: 'PROJ-17' })
      expect(code).toBe(6)
      expect(stderr).toContain('the re-sync of PROJ-17 stopped')
      expect(json).toMatchObject({ applied: ['PROJ-17 comment'], pending: ['PROJ-17 title and body'] })
    })

    it.each(['17', 'OTHER-17', 'proj-12', '#PROJ-12', 'abc'])('refuses --ticket %s before anything is read', async (ticket) => {
      writeManifest(KEYED)
      await expect(resync({ ticket })).rejects.toThrow(new SrsUsageError(`resync-story: --ticket must be a ticket key such as PROJ-12 (got "${ticket}")`))
      expect(board.reads).toEqual([])
    })

    it('writes nothing when the board answers with a ticket of another project', async () => {
      writeManifest(KEYED)
      await spawnInto({ number: 'OTHER-17' })
      await amendRouting()

      expect((await resync()).code).toBe(5)
      const story = board.get('OTHER-17')
      const { code, stderr } = await resync({ ticket: 'PROJ-17' }, { readTicket: () => structuredClone(story) })
      expect(code).toBe(5)
      expect(stderr).toContain('"OTHER-17", which is no ticket of this project')
      expect(board.writes).toEqual([])
    })

    it.each([
      ['PROJ-17', 'PROJ-17'],
      ['#PROJ-17', 'PROJ-17'],
      ['proj-17', 'proj-17'],
      ['abc', 'abc'],
      ['#0', '0']
    ])('refuses --ticket %s in number style in the words it always had', async (written, got) => {
      const { ticket } = parseArgs(['--fr', 'FR-AEX-014', '--ticket', written])
      await expect(resync({ ticket })).rejects.toThrow(new SrsUsageError(`resync-story: --ticket must be a ticket number (got "${got}")`))
      expect(board.reads).toEqual([])
    })

    it('refuses a field that does not hold', async () => {
      writeManifest({ workflow: { ticketKey: 'PROJ' } })
      const { code, stderr } = await resync()
      expect(code).toBe(2)
      expect(stderr).toContain('workflow.ticketKey is not an object')
    })
  })

  describe('what stops it', () => {
    it('refuses an FR the SRS does not hold, before the board is read', async () => {
      const inspect = jest.fn(() => [])

      const { code, stderr } = await resync({ frId: 'FR-AEX-099' }, { inspectTickets: inspect })

      expect(code).toBe(2)
      expect(stderr).toContain('FR-AEX-099 is not an FR of this SRS')
      expect(inspect).not.toHaveBeenCalled()
    })

    it('refuses an FR page it cannot read as one, so a Story is never rewritten from nothing', async () => {
      await spawnInto()
      jest
        .spyOn(srs.adapter, 'fetchPage')
        .mockImplementation(async (pageId) => ({ pageId, title: 'FR-AEX-014 — Routing adjustment', url: notionUrl(pageId), blocks: [{ kind: 'paragraph', text: 'Moved to a wiki.' }] }))

      const { code, stderr } = await resync()

      expect(code).toBe(2)
      expect(stderr).toContain('has no Field/Value table')
      expect(board.writes).toEqual([])
    })

    it('stops, writing nothing, when the SRS pages cannot be read', async () => {
      await spawnInto()
      jest.spyOn(srs.adapter, 'fetchPage').mockRejectedValue(new Error('Notion is down'))

      const { code, stderr } = await resync()

      expect(code).toBe(5)
      expect(stderr).toContain('could not read the SRS pages of FR-AEX-014')
      expect(board.writes).toEqual([])
    })

    it('stops, writing nothing, when the board cannot be searched', async () => {
      await spawnInto()
      await amendRouting()
      board.failOn = 'inspect'

      const { code, stderr } = await resync()

      expect(code).toBe(5)
      expect(stderr).toContain('the board could not be read for the Story of FR-AEX-014 (gh: not logged in)')
      expect(board.writes).toEqual([])
    })

    it('stops, writing nothing, when the Story cannot be read', async () => {
      await spawnInto()
      await amendRouting()
      board.failOn = 'read'

      const { code, stderr } = await resync()

      expect(code).toBe(5)
      expect(stderr).toContain('could not read the Story of FR-AEX-014')
      expect(stderr).toContain('Nothing was written')
      expect(board.writes).toEqual([])
    })

    it('exits 3 and 4 as the other bins do when the backend is missing or unknown', async () => {
      writeFileSync(manifestPath, JSON.stringify({ tools: {} }))
      expect((await resync()).code).toBe(3)
      writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: 'nothing-registered' } } }))
      expect((await resync()).code).toBe(4)
    })

    it('needs the root page of the SRS, to find the FR by its id', async () => {
      writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND } } }))

      const { code, stderr } = await resync()

      expect(code).toBe(2)
      expect(stderr).toContain('tools.srs.rootPage.id')
    })

    it('exits 2 when the manifest cannot be read', async () => {
      const { code, stderr } = await resync({ manifestPath: join(dir, 'missing.json') })

      expect(code).toBe(2)
      expect(stderr).toContain('could not read')
    })
  })

  // Jira (#1579): it gives a `revision` with each read, names what a rewrite would destroy, and takes shorter texts
  describe('a ticket tool that gives a revision', () => {
    const jira = { workflow: { tool: 'jira', statuses: STATUSES } }
    const refusal = (status?: number): Error => Object.assign(new Error('Command failed'), status === undefined ? {} : { status })
    beforeEach(() => writeManifest(jira))

    it('is asked first whether it takes the change, then told the revision it was made on', async () => {
      await spawnInto({ revision: '10-20' })
      await amendRouting()
      const said: unknown[] = []

      const { code } = await resync(
        {},
        {
          checkEdit: (number, change) => {
            said.push(['check', number, Object.keys(change), change.revision])
            return undefined
          },
          comment: () => void said.push(['comment']),
          editTicket: (number, change) => void said.push(['edit', number, Object.keys(change), change.revision])
        }
      )

      expect(code).toBe(0)
      expect(said).toEqual([['check', '1017', ['body', 'revision'], '10-20'], ['comment'], ['edit', '1017', ['body', 'revision'], '10-20']])
    })

    it.each([
      ['refuses it', 2, 2, 'the ticket tool refuses its new text'],
      ['cannot say', 1, 5, 'could not say whether it takes its new text'],
      ['does not run', undefined, 5, 'could not say whether it takes its new text']
    ])('posts no comment and writes nothing when the tool %s', async (_name, status, expected, says) => {
      await spawnInto({ revision: '10-20' })
      await amendRouting()
      const checkEdit = (): never => {
        throw refusal(status)
      }

      const { code, stderr, stdout } = await resync({}, { checkEdit })

      expect([code, stdout, board.writes]).toEqual([expected, '', []])
      expect(stderr).toContain(says)
      expect(stderr).toContain('Nothing was written, and no comment was posted.')
      const dry = await resync({ dryRun: true }, { checkEdit })
      expect(dry.code).toBe(0)
      expect(dry.stderr).toContain('The run without --dry-run is refused')
    })

    it('writes nothing when the revision changed between the plan and the write, even with the same text', async () => {
      await spawnInto({ revision: '10-20' })
      await amendRouting()
      board.readHook = (ticket, nth) => (nth === 1 ? ticket : { ...ticket, revision: '10-21' })

      const { code, stderr } = await resync({}, { checkEdit: () => undefined })

      expect(code).toBe(6)
      expect(stderr).toContain('the ticket changed since it was read')
      expect(board.writes).toEqual([])
    })

    it('tells a Story whose description a rewrite would destroy, once, with the reason, and rewrites nothing', async () => {
      const story = await spawnInto({ revision: '10-20', bodyLocked: ['media'] })
      await amend({ description: 'Routes by the cost of delivering a ticket.', complexity: 'low' })
      const { body, title } = story

      const first = await resync()
      const second = await resync()

      expect([first.code, second.code]).toEqual([0, 0])
      expect(first.json.stories[0].mode).toBe('comment-only')
      expect(lastComment()).toContain('its description holds what a rewrite would destroy (media)')
      expect(lastComment()).not.toContain('past "Backlog"')
      expect(board.writes.map(({ kind }) => kind)).toEqual(['comment'])
      expect(board.get('1017')).toMatchObject({ body, title })
      expect(second.json.stories[0].comment.status).toBe('present')
    })

    it('tells a Story whose description has marks of Markdown typed in it, in words, and rewrites nothing', async () => {
      await spawnInto({ revision: '10-20', bodyLocked: ['markdown'] })
      await amendRouting()

      expect((await resync()).code).toBe(0)

      expect(lastComment()).toContain('marks of Markdown typed in it (a line of three backticks, a "1.") would become code or a list, and two lists that follow each other would become one')
      expect(board.writes.map(({ kind }) => kind)).toEqual(['comment'])
    })

    it('writes nothing that would take away what a person added, and says it in one comment, the plan first', async () => {
      const { body } = await spawnInto({ revision: '10-20' })
      await amend({ description: 'Routes by the cost of delivering a ticket.', complexity: 'low' })
      const checkEdit = (): string[] => ['alignment', 'link']

      const dry = await resync({ dryRun: true }, { checkEdit })
      const first = await resync({}, { checkEdit })
      const second = await resync({}, { checkEdit })

      expect(dry.json.stories[0]).toMatchObject({ mode: 'comment-only', body: { status: 'unchanged' }, comment: { status: 'would-post' } })
      expect([first.code, first.json.stories[0].mode, second.json.stories[0].comment.status]).toEqual([0, 'comment-only', 'present'])
      expect(lastComment()).toContain('a rewrite would take away what somebody gave its text in the ticket tool, and Markdown cannot say (alignment, link)')
      expect(lastComment()).not.toMatch(/re-synced|your own/)
      expect(board.writes.map(({ kind }) => kind)).toEqual(['comment'])
      expect(board.get('1017').body).toBe(body)
    })

    it('says of a rewrite that the text of the other sections was kept, and to GitHub what it always said', async () => {
      await spawnInto({ revision: '10-20' })
      await amendRouting()
      await resync()
      expect(lastComment()).toContain('The text of Dependencies and of every section of your own was kept.')

      writeManifest()
      board.get('1017').comments = []
      delete board.get('1017').revision
      await amend({ description: 'Routes by something else.' })
      await resync()
      expect(lastComment()).toContain('Dependencies and every section of your own were left as they were.')
    })

    it('shortens the comment until the tool takes it, so that a rerun finds its marker', async () => {
      await spawnInto({ boardStatus: 'In progress' })
      await amend({ description: 'word '.repeat(1500) })
      // Of a comment only: the text of the Story has no marker of this kind
      const heldText = (limit: number) => (text: string) => {
        if (text.includes('sf-srs-story-sync') && text.length > limit) throw new Error('too long')
        return text
      }

      await resync({}, { heldText: heldText(100_000) })
      const whole = lastComment().length
      board.get('1017').comments = []
      await resync({}, { heldText: heldText(whole - 1) })

      expect(lastComment().length).toBeLessThan(whole)
      expect(lastComment()).toMatch(/^<!-- sf-srs-story-sync: FR-AEX-014 /)
    })

    it.each([
      ['Backlog', 2, []],
      ['In progress', 0, ['comment']]
    ])('a text the tool cannot hold, for a Story in %s', async (boardStatus, expected, writes) => {
      await spawnInto({ revision: '10-20', boardStatus })
      await amendRouting()
      // The Story whole, or its Objective, is too long. A comment is shorter
      const heldText = (text: string): string => {
        if (text.startsWith('## Objective')) throw new TextNotHeld('the text is 40000 characters long')
        return text
      }

      for (const dryRun of [true, false]) {
        const { code, stderr } = await resync({ dryRun }, { heldText })
        expect(code).toBe(expected)
        if (expected === 2) expect(stderr).toContain('cannot hold the text of FR-AEX-014 — the text is 40000 characters long')
      }
      expect(board.writes.map(({ kind }) => kind)).toEqual(writes)
      if (writes.length > 0) expect((await resync({}, { heldText })).json.stories[0].comment.status).toBe('present')
    })

    it('says that an adapter gave no answer for the text of the FR, and reads no ticket', async () => {
      await spawnInto()

      const { code, stderr } = await resync(
        {},
        {
          heldText: () => {
            throw new Error('the text is 40000 characters long')
          }
        }
      )

      expect([code, board.reads, board.writes]).toEqual([2, [], []])
      expect(stderr).toContain('cannot hold the text of FR-AEX-014 — the text is 40000 characters long')
    })
  })

  // A tool that posts a comment and cannot edit a ticket (an older Jira adapter): "its body was re-synced" was posted, the edit refused, and again on every retry
  describe('a ticket tool that does not declare what the run needs', () => {
    const jira = { workflow: { tool: 'jira', statuses: STATUSES } }

    it.each([
      ['edit-ticket', 'the title and body of #1017 (`edit-ticket`)'],
      ['set-complexity', 'the complexity label of #1017 (`set-complexity`)'],
      ['comment', 'the comment of #1017 (`comment`)']
    ])('refuses before any write when %s is missing, and names it', async (command, named) => {
      writeManifest(jira)
      board.undeclared = [command]
      await spawnInto()
      await amend({ description: 'Routes by the cost of delivering a ticket.', complexity: 'low' })

      const { code, stderr, stdout } = await resync()

      expect(code).toBe(2)
      expect(board.writes).toEqual([])
      expect(stdout).toBe('')
      expect(stderr).toContain(named)
      expect(stderr).toContain('a limit of the jira adapter')
      expect(stderr).toContain('Nothing was written, and no comment was posted')
    })

    it('still shows the plan with --dry-run, and says that the run is refused', async () => {
      writeManifest(jira)
      board.undeclared = ['edit-ticket']
      await spawnInto()
      await amendRouting()
      const { code, json, stderr } = await resync({ dryRun: true })
      expect(code).toBe(0)
      expect(json.stories[0].body.status).toBe('would-write')
      expect(stderr).toContain('The run without --dry-run is refused')
    })

    it('still tells a Story past Backlog, which needs only a comment, and once', async () => {
      writeManifest(jira)
      board.undeclared = ['edit-ticket']
      const story = await spawnInto({ boardStatus: 'In progress' })
      await amendRouting()
      expect((await resync()).code).toBe(0)
      // Jira says of no author what they are to the project
      story.comments[0].authorAssociation = null

      const { code, json } = await resync()

      expect(code).toBe(0)
      expect(json.stories[0].comment.status).toBe('present')
      expect(board.writes.map((write) => write.kind)).toEqual(['comment'])
    })

    it('does not take an author GitHub says nothing of for a maintainer', async () => {
      writeManifest({ workflow: { tool: 'github-projects', statuses: STATUSES } })
      const story = await spawnInto({ boardStatus: 'In progress' })
      await amendRouting()
      await resync()
      story.comments[0].authorAssociation = null
      await resync()
      expect(board.writesOf('comment')).toHaveLength(2)
    })

    it('writes nothing when what the adapter declares cannot be read', async () => {
      writeManifest(jira)
      board.undeclared = new Error('Unexpected token')
      await spawnInto()
      await amendRouting()
      const { code, stderr } = await resync()
      expect(code).toBe(5)
      expect(stderr).toContain('Nothing was written')
      expect(board.writes).toEqual([])
    })
  })

  describe('a run that stops halfway', () => {
    it('reports what was written and what is left, and the same command finishes it', async () => {
      await spawnInto()
      await amendRouting()
      board.failOn = 'edit'

      const failed = await resync()

      expect(failed.code).toBe(6)
      expect(failed.stderr).toContain('the re-sync of #1017 stopped')
      expect(failed.json).toMatchObject({ kind: 'resync-story', frId: FR_ID, applied: ['#1017 comment'], pending: ['#1017 title and body'] })
      expect(failed.json.rollbackHint).toContain('Run the same command again')
      expect(board.writesOf('comment')).toHaveLength(1)

      board.failOn = undefined
      const finished = await resync()

      expect(finished.code).toBe(0)
      // the record is already there: it is not posted twice
      expect(board.writesOf('comment')).toHaveLength(1)
      expect(sectionOf(board.get('1017').body, 'Objective')).toBe('Routes by the cost of delivering a ticket.')
    })

    it('stops before anything when the comment cannot be posted, so the body is never rewritten unrecorded', async () => {
      await spawnInto()
      const story = structuredClone(board.get('1017'))
      await amendRouting()
      board.failOn = 'comment'

      const { code, json } = await resync()

      expect(code).toBe(6)
      expect(json).toMatchObject({ applied: [], pending: ['#1017 comment', '#1017 title and body'] })
      expect(board.get('1017').body).toBe(story.body)
    })

    it('says what is left of the label, once the body is written', async () => {
      await spawnInto({ labels: ['complexity: complex'] })
      await amend({ complexity: 'low' })
      board.failOn = 'label'

      const { code, json } = await resync()

      expect(code).toBe(6)
      expect(json.applied).toEqual(['#1017 comment', '#1017 title and body'])
      expect(json.pending).toEqual(['#1017 complexity label'])
    })

    it('refuses to write when the ticket changed since it was read, and says so', async () => {
      await spawnInto()
      await amendRouting()
      board.readHook = (ticket, nth) => (nth === 2 ? { ...ticket, body: `${ticket.body}\n\nAdded while the command ran.` } : ticket)

      const { code, stderr, json } = await resync()

      expect(code).toBe(6)
      expect(stderr).toContain('the ticket changed since it was read; run the command again')
      expect(json.applied).toEqual([])
      expect(board.writes).toEqual([])
    })
  })

  describe('parseArgs', () => {
    it('reads the FR, upper-cased, and its options', () => {
      expect(parseArgs(['--fr', 'fr-aex-014', '--ticket', '#1017', '--page', 'abc', '--dry-run', '--manifest', 'm.json'])).toEqual({
        frId: 'FR-AEX-014',
        ticket: '1017',
        pageId: 'abc',
        dryRun: true,
        manifestPath: 'm.json'
      })
      expect(parseArgs(['--fr=FR-A-1', '--ticket=7', '--manifest=x.json'])).toMatchObject({ frId: 'FR-A-1', ticket: '7', manifestPath: 'x.json', dryRun: false })
      // the ticket is checked against the project once the manifest is read (#1575): what is no number is kept as it was written
      expect(parseArgs(['--fr', 'FR-A-1', '--ticket', 'PROJ-7'])).toMatchObject({ ticket: 'PROJ-7' })
      expect(parseArgs(['--fr', 'FR-A-1', '--ticket', '#PROJ-7'])).toMatchObject({ ticket: '#PROJ-7' })
    })

    it.each([
      [[], 'missing --fr <FR-ID>'],
      [['--fr'], '--fr requires a value'],
      [['--fr', '--dry-run'], '--fr requires a value'],
      [['--fr='], '--fr= requires a value'],
      [['--fr', 'FR-A-1', '--ticket'], '--ticket requires a value'],
      [['--fr', 'FR-A-1', '--dry-run=true'], "unknown option '--dry-run=true'"],
      [['--fr', 'FR-A-1', '--force'], "unknown option '--force'"]
    ])('refuses %j as bad input', (argv, message) => {
      expect(() => parseArgs(argv)).toThrow(SrsUsageError)
      expect(() => parseArgs(argv)).toThrow(message)
    })
  })

  // The default IO runs the workflow CLI of the project it is run in, through execFileSync: the body goes on stdin, never in the arguments
  describe('through the workflow CLI', () => {
    let project: string
    let previousCwd: string

    beforeEach(() => {
      previousCwd = process.cwd()
      project = mkdtempSync(join(tmpdir(), 'sf-resync-project-'))
      mkdirSync(join(project, '.claude/skills/sf-workflow'), { recursive: true })
    })
    afterEach(() => {
      process.chdir(previousCwd)
      rmSync(project, { recursive: true, force: true })
      jest.restoreAllMocks()
    })

    it('asks the installed adapter what it declares, and posts nothing when it cannot edit a ticket', async () => {
      const story = await spawnedStory(srs)
      writeFileSync(join(project, 'ticket.json'), JSON.stringify({ ...story, number: 1017, state: 'OPEN', labels: ['complexity: complex'], boardStatus: 'Backlog', comments: [] }))
      const cli = join(project, '.claude/skills/sf-workflow/workflow-cli.sh')
      writeFileSync(cli, '#!/usr/bin/env bash\necho "$1" >> calls.log\ntr -d "\\n" < ticket.json\n')
      chmodSync(cli, 0o755)
      const skill = join(project, '.claude/skills/sf-tool-jira')
      cpSync(join(__dirname, '../../../../../scaffolds/skills-templates/tools/jira'), skill, { recursive: true })
      // The adapter as it was before it could edit a ticket
      const real = readFileSync(join(skill, 'jira-cli.sh'), 'utf8')
      expect(real).toContain('"edit-ticket", ')
      writeFileSync(join(skill, 'jira-cli.sh'), real.replace('"edit-ticket", ', ''))
      writeManifest({ workflow: { tool: 'jira', statuses: STATUSES } })
      await amendRouting()
      process.chdir(project)
      const err: string[] = []
      jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        err.push(String(chunk))
        return true
      })

      const code = await runResyncStory({ frId: FR_ID, ticket: '1017', dryRun: false, manifestPath })

      expect(err.join('')).toContain('the title and body of #1017 (`edit-ticket`)')
      expect(code).toBe(2)
      expect(new Set(readFileSync(join(project, 'calls.log'), 'utf8').trim().split('\n'))).toEqual(new Set(['get-ticket']))
    })

    it('searches, reads, comments, edits and relabels with the commands the CLI documents, and sends texts on stdin', async () => {
      const story = await spawnedStory(srs)
      const ticket = {
        number: 1017,
        title: story.title,
        body: story.body,
        state: 'OPEN',
        stateReason: null,
        url: 'https://github.test/1017',
        labels: ['complexity: complex'],
        boardStatus: 'Backlog',
        comments: []
      }
      const found = [
        { number: '1017', title: story.title, state: 'OPEN', boardStatus: 'Backlog', parentNumber: '900', issueType: 'sf-story', url: ticket.url, srsLinks: [notionUrl(srs.fr14)], frIds: [FR_ID] }
      ]
      writeFileSync(join(project, 'ticket.json'), JSON.stringify(ticket))
      writeFileSync(join(project, 'found.json'), JSON.stringify(found))
      const script = [
        '#!/usr/bin/env bash',
        'set -eu',
        'printf "%s\\n" "$*" >> calls.log',
        'case "$1" in',
        '  inspect-srs-tickets) cat found.json ;;',
        '  get-ticket) tr -d "\\n" < ticket.json ;;',
        '  comment) cat > "comment-$2.md" ;;',
        '  edit-ticket) cat > "edit-$2.md" ;;',
        '  retag) ;;',
        '  *) echo "unexpected $1" >&2; exit 9 ;;',
        'esac',
        ''
      ].join('\n')
      const cli = join(project, '.claude/skills/sf-workflow/workflow-cli.sh')
      writeFileSync(cli, script)
      chmodSync(cli, 0o755)
      await amend({ description: 'Routes by the cost of delivering a ticket.', complexity: 'low' })
      process.chdir(project)
      const out: string[] = []
      jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        out.push(String(chunk))
        return true
      })
      jest.spyOn(process.stderr, 'write').mockImplementation(() => true)

      const code = await runResyncStory({ frId: FR_ID, dryRun: false, manifestPath })

      expect(code).toBe(0)
      const calls = readFileSync(join(project, 'calls.log'), 'utf8').trim().split('\n')
      expect(calls[0]).toMatch(/^inspect-srs-tickets --no-parent --fr FR-AEX-014=https:\/\/www\.notion\.so\//)
      expect(calls).toEqual(expect.arrayContaining(['get-ticket 1017 --json', 'comment 1017 -', 'edit-ticket 1017 --body-file -', 'retag 1017 low']))
      // the texts travel on stdin: the arguments carry no body
      expect(calls.join('\n')).not.toContain('Routes by the cost')
      expect(readFileSync(join(project, 'comment-1017.md'), 'utf8')).toMatch(/^<!-- sf-srs-story-sync: FR-AEX-014 /)
      expect(sectionOf(readFileSync(join(project, 'edit-1017.md'), 'utf8'), 'Objective')).toBe('Routes by the cost of delivering a ticket.')
      expect(JSON.parse(out.join('')).stories[0]).toMatchObject({ number: '1017', body: { status: 'written' } })
    })
  })
})
