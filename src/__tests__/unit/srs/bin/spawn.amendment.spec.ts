import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Complexity, FrItem, ResolvedParent, SrsAdapter } from '../../../../builders/srs/types'
import { registerSrsBackend, unregisterSrsBackend } from '../../../../srs'
import { ApplyIO, runApplyUpdate } from '../../../../srs/bin/apply-srs-update'
import { parseArgs, runSpawn, SpawnIO, SpawnOptions } from '../../../../srs/bin/spawn'
import { canonicalSrsIdentity, ExistingSrsTicket, ReconciliationRequirement } from '../../../../srs/spawn/reconciliation'
import { NotionSrsAdapter } from '../../../../tools/notion/srs.adapter'
import { FakeNotion } from '../../../helpers/fake-notion'

/**
 * #1445 — `spawn --amendment`: the one Story of the amendments made for an `srs:update` ticket.
 *
 * The SRS is the in-memory Notion fake, written by the adapter the way `sf srs write` writes it and
 * amended through `apply-update` with a ticket, exactly as an `srs:update` ticket does. The board is a
 * fake that keeps what spawn creates and answers `inspectTickets` the way `inspect-srs-tickets` does,
 * `amends` included. Nothing here reaches Notion or GitHub.
 */

const BACKEND = 'spawn-amendment-backend'
const FEATURE_TITLE = 'Agent execution'
const V1 = 'v1 — Routing'
const V2 = 'v2 — Ledger'
const TICKET = '2964'

const FR_14: FrItem = {
  id: 'FR-AEX-014',
  title: 'Routing adjustment',
  description: 'Routes by cost per call.',
  priority: 'P1',
  complexity: 'complex',
  acceptanceCriteria: ['Adjusts one step at a time', 'Compares the expected cost of a tier']
}
const FR_15: FrItem = {
  id: 'FR-AEX-015',
  title: 'Routing ledger',
  description: 'Records every routing decision.',
  priority: 'P2',
  complexity: 'medium',
  acceptanceCriteria: ['Records every decision']
}
const FR_16: FrItem = { id: 'FR-AEX-016', title: 'Routing report', description: 'Reports the decisions.', priority: 'P3', complexity: 'low', acceptanceCriteria: ['Lists the last ten decisions'] }
const FR_20: FrItem = {
  id: 'FR-AEX-020',
  title: 'Lease renewal',
  description: 'Renews a lease before it expires.',
  priority: 'P1',
  complexity: 'low',
  acceptanceCriteria: ['AC1: Renews at half the lease', 'AC2: Logs the renewal', 'AC3: Drops the lease on a refusal']
}
const FR_BIL: FrItem = { id: 'FR-BIL-001', title: 'Invoice export', description: 'Exports an invoice.', priority: 'P2', complexity: 'bug', acceptanceCriteria: ['Exports as PDF'] }

interface Srs {
  fake: FakeNotion
  adapter: NotionSrsAdapter
  root: string
  feature: string
  v1: string
  v2: string
  billing: string
}

const urlOf = (pageId: string): string => `https://notion.so/${pageId}`

async function seed(): Promise<Srs> {
  const fake = new FakeNotion()
  const adapter = new NotionSrsAdapter({ apiToken: 'secret', client: fake.client })
  const root = fake.addPage('SaaSFoundryAI-srs')
  const versionFrs = [
    { ...FR_14, version: V1 },
    { ...FR_15, version: V1 },
    { ...FR_20, version: V2 }
  ]
  const feature = await adapter.createEpicPage({ title: FEATURE_TITLE, parentPageId: root, urs: [], frs: [], versions: [V1, V2], versionFrs })
  const v1 = await adapter.createEpicPage({ title: V1, parentPageId: feature.id, parentId: 'AEX', urs: [], frs: [FR_14, FR_15], version: { changes: ['Routing by cost'] } })
  const v2 = await adapter.createEpicPage({ title: V2, parentPageId: feature.id, parentId: 'AEX', urs: [], frs: [FR_20], version: { changes: ['Leases'] } })
  for (const fr of [FR_14, FR_15]) await adapter.createFrPage({ parentEpicPageId: v1.id, fr })
  await adapter.createFrPage({ parentEpicPageId: v2.id, fr: FR_20 })
  // A feature that holds its FR pages directly: its own Epic is the holder of an amendment
  const billing = await adapter.createEpicPage({ title: 'Billing', parentPageId: root, urs: [], frs: [FR_BIL] })
  await adapter.createFrPage({ parentEpicPageId: billing.id, fr: FR_BIL })
  fake.resetCalls()
  return { fake, adapter, root, feature: feature.id, v1: v1.id, v2: v2.id, billing: billing.id }
}

/** Notion ids of the fake are not 32-hex: the pages are resolved by the fake, everything else is the adapter itself. */
function resolvable(srs: Srs): SrsAdapter {
  return new Proxy(srs.adapter, {
    get(target, property) {
      if (property === 'resolveParent') {
        return async (input: string): Promise<ResolvedParent> => {
          const id = input.replace('https://notion.so/', '')
          return { id, name: srs.fake.titleOf(id), url: urlOf(id) }
        }
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

interface Issue {
  number: string
  title: string
  body: string
  issueType: 'sf-epic' | 'sf-story'
  parentNumber: string | null
  state: 'OPEN' | 'CLOSED'
  stateReason: string | null
  /** Null for a ticket nobody put on the project board. */
  boardStatus: string | null
  /** Who wrote it, as GitHub's `author_association` says. */
  authorAssociation: string | null
}

const AMENDMENT_MARKER = /<!--\s*sf-srs-amendment:\s*(?:#(?=\d)|(?=PROJ-))(\S+)\s*-->/

/** The board spawn writes to, read back the way `inspect-srs-tickets` reads GitHub. */
class FakeBoard {
  readonly issues: Issue[] = []
  readonly out: string[] = []
  readonly err: string[] = []
  readonly complexities = new Map<string, Complexity>()
  readonly assigned: Array<{ ticket: string; milestone: string }> = []
  readonly associated: string[] = []
  readonly ensured: string[] = []
  readonly bypassReasons: string[] = []
  /** Set to make the next Story creation write the issue and then fail, as a lost response does. */
  loseNextCreateResponse = false
  /** Set to make the Story be created and not linked, as a create that stopped before its link does. */
  createUnlinked = false
  /** Set to make every link of a Story under its parent fail. */
  failLinks = false
  /** What a ticket is written with before its number: `PROJ-` in a project whose tickets are keys (#1575). */
  prefix = ''
  /** What the next Story creation answers besides the ticket: `incomplete`, or a number that cannot be read. */
  answer: { childNumber?: string; incomplete?: string } = {}
  /** What the tool says of the complexity label of every ticket. GitHub says nothing. */
  saidComplexity: string | null | undefined
  writes = 0
  private next = 10

  add(issue: Partial<Issue> & Pick<Issue, 'title' | 'issueType'>): string {
    const number = `${this.prefix}${this.next++}`
    this.issues.push({ number, body: '', parentNumber: null, state: 'OPEN', stateReason: null, boardStatus: 'Backlog', authorAssociation: 'OWNER', ...issue })
    this.writes++
    return number
  }

  find(number: string): Issue {
    const issue = this.issues.find((candidate) => candidate.number === number)
    if (!issue) throw new Error(`no issue #${number}`)
    return issue
  }

  epics(): Issue[] {
    return this.issues.filter((issue) => issue.issueType === 'sf-epic')
  }

  /** The Stories carrying the amendment marker of a ticket. */
  amendmentStories(ticket: string = TICKET): Issue[] {
    return this.issues.filter((issue) => issue.issueType === 'sf-story' && AMENDMENT_MARKER.exec(issue.body)?.[1] === ticket)
  }

  storiesFor(frId: string): Issue[] {
    return this.issues.filter((issue) => issue.issueType === 'sf-story' && issue.title.startsWith(`${frId}:`))
  }

  done(number: string): void {
    const issue = this.find(number)
    issue.state = 'CLOSED'
    issue.stateReason = 'completed'
    issue.boardStatus = 'Done'
  }

  /** The ticket numbers the board was asked about, one list per `inspectTickets` call, and the FRs each asked for. */
  readonly inspections: Array<{ parent: string | null; frIds: string[] }> = []

  inspect(parent: string | null, requirements: ReconciliationRequirement[], options?: { withParent?: boolean }): ExistingSrsTicket[] {
    this.inspections.push({ parent, frIds: requirements.map((requirement) => requirement.frId) })
    const terms = requirements.flatMap((requirement) => [requirement.frId.toLowerCase(), canonicalSrsIdentity(requirement.frPageUrl)])
    const links = (text: string): string[] => [...new Set((text.match(/https?:\/\/[^\][()<>\s]+/g) ?? []).map((link) => link.replace(/[.,;]+$/, '')))]
    const record = (issue: Issue): ExistingSrsTicket => ({
      number: issue.number,
      ...(this.saidComplexity === undefined ? {} : { complexity: this.saidComplexity }),
      title: issue.title,
      body: issue.body,
      state: issue.state,
      stateReason: issue.stateReason,
      boardStatus: issue.boardStatus,
      authorAssociation: issue.authorAssociation,
      parentNumber: issue.parentNumber,
      issueType: issue.issueType,
      url: `https://github.test/issues/${issue.number}`,
      srsLinks: links(issue.body),
      // As the board CLI reads it: the marker counts on the first line of the body only
      amends: AMENDMENT_MARKER.exec(issue.body.split('\n')[0])?.[1] ?? null,
      frIds: [...new Set((`${issue.title}\n${issue.body}`.replace(/https?:\/\/[^\][()<>\s]+/g, '').match(/FR-(?:[A-Za-z0-9]+-)+[0-9]+/gi) ?? []).map((id) => id.toUpperCase()))]
    })
    const found = this.issues
      .filter((issue) => issue.number !== parent)
      .filter((issue) => (parent !== null && issue.parentNumber === parent) || terms.some((term) => `${issue.title}\n${issue.body}`.toLowerCase().includes(term)))
      .map(record)
    const own = options?.withParent && parent ? this.issues.find((issue) => issue.number === parent) : undefined
    return own ? [...found, { ...record(own), isParent: true }] : found
  }

  io(): SpawnIO {
    return {
      stdout: (chunk) => void this.out.push(chunk),
      stderr: (chunk) => void this.err.push(chunk),
      createEpic: (title, body) => ({ epicNumber: this.add({ title, body, issueType: 'sf-epic' }) }),
      createSubtask: (parent, title, body, bypassReason) => {
        this.bypassReasons.push(bypassReason)
        const childNumber = this.add({ title, body, issueType: 'sf-story', parentNumber: this.createUnlinked ? null : parent })
        if (this.loseNextCreateResponse) {
          this.loseNextCreateResponse = false
          throw new Error('the response of create-subtask was lost')
        }
        return { childNumber, ...this.answer }
      },
      inspectTickets: (parent, requirements, options) => this.inspect(parent, requirements, options),
      linkSubtask: (parent, child) => {
        if (this.failLinks) throw new Error('GitHub refused the link')
        this.writes++
        this.find(child).parentNumber = parent
      },
      addToProject: () => ({ action: 'kept', status: 'Backlog' }),
      ensureMilestone: (name) => {
        this.ensured.push(name)
        return { created: false }
      },
      assignMilestone: (ticket, milestone) => void this.assigned.push({ ticket, milestone }),
      associateMilestone: (name) => void this.associated.push(name),
      setComplexity: (ticket, level) => void this.complexities.set(ticket, level)
    }
  }

  /** Output of the runs since the last call. */
  drain(): string {
    const text = this.out.join('')
    this.out.length = 0
    return text
  }

  stderr(): string {
    return this.err.join('')
  }
}

describe('sf srs spawn --amendment (#1445)', () => {
  let dir: string
  let manifestPath: string
  let srs: Srs
  let board: FakeBoard

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sf-spawn-amendment-'))
    manifestPath = join(dir, '.saasfoundry.json')
    srs = await seed()
    board = new FakeBoard()
    writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND, rootPage: { id: srs.root } } } }))
    registerSrsBackend(BACKEND, () => resolvable(srs))
  })
  afterEach(() => {
    unregisterSrsBackend(BACKEND)
    rmSync(dir, { recursive: true, force: true })
  })

  const spawn = (overrides: Partial<SpawnOptions> = {}): Promise<number> =>
    runSpawn({ epic: urlOf(srs.feature), dryRun: false, manifestPath, bypassReason: 'spawned-from-srs', ...overrides }, board.io())
  const spawnVersion = (version: string): Promise<number> => spawn({ version })
  const spawnAmendment = (overrides: Partial<SpawnOptions> = {}): Promise<number> => spawn({ amendment: true, draftingTicket: TICKET, ...overrides })

  /** An `srs:update` ticket amends an FR: update-fr with the ticket, which records the change on its page and on the version. */
  async function amend(frId: string, changes: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<void> {
    const err: string[] = []
    const io: ApplyIO = {
      stdout: () => undefined,
      stderr: (chunk) => err.push(chunk),
      readStdin: () => JSON.stringify({ kind: 'update-fr', frId, changes, ticket: TICKET, change: `Amends ${frId} — routing by delivered ticket`, ...extra })
    }
    const code = await runApplyUpdate({ patchPath: '', manifestPath }, io)
    if (code !== 0) throw new Error(`amend ${frId} failed (${code}): ${err.join('')}`)
  }
  const amendRouting = (): Promise<void> =>
    amend('FR-AEX-014', { acceptanceCriteria: { replace: [{ id: 'AC-2', text: 'Compares the expected cost of delivering a ticket' }], add: ['Keeps the ceiling'] } })

  /** The version spawned first, as it is before anything is amended: its Epic and a Story per FR. */
  async function spawnedV1(): Promise<{ epic: string; stories: string[] }> {
    await expect(spawnVersion(V1)).resolves.toBe(0)
    const epic = board.epics()[0].number
    const stories = board.issues.filter((issue) => issue.issueType === 'sf-story').map((issue) => issue.number)
    expect(stories).toHaveLength(2)
    board.drain()
    return { epic, stories }
  }

  describe('a Story for the amendments of a ticket', () => {
    it('creates one Story under the Epic of the version, saying what changed and what to deliver now', async () => {
      const { epic, stories } = await spawnedV1()
      await amendRouting()
      await amend('FR-AEX-015', { priority: 'P1' })

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.stderr()).toBe('')
      const created = board.amendmentStories()
      expect(created).toHaveLength(1)
      expect(created[0]).toMatchObject({ title: `SRS amendment #${TICKET} — FR-AEX-014, FR-AEX-015`, parentNumber: epic, issueType: 'sf-story' })
      expect(created[0].body.split('\n')[0]).toBe(`<!-- sf-srs-amendment: #${TICKET} -->`)
      expect(created[0].body).toContain('| AC-2 | Compares the expected cost of delivering a ticket | replaced |')
      expect(created[0].body).toContain('| AC-3 | Keeps the ceiling | added |')
      expect(created[0].body).toContain('| AC-1 | Adjusts one step at a time | — |')
      expect(created[0].body).toContain('Routes by cost per call.')
      // one Epic, the two Stories of the version untouched, and one more
      expect(board.epics()).toHaveLength(1)
      expect(board.issues.filter((issue) => issue.issueType === 'sf-story')).toHaveLength(3)
      expect(board.storiesFor('FR-AEX-014')[0].number).toBe(stories[0])
      expect(board.storiesFor('FR-AEX-014')[0].body).not.toContain('Keeps the ceiling')
      // the Story needs a complexity before it leaves Backlog: the highest of the FRs it amends
      expect(board.complexities.get(created[0].number)).toBe('complex')
      // no plan and no hatch of the caller's: spawn files its Stories under its own reason
      expect(board.bypassReasons.at(-1)).toBe('spawned-from-srs')
      expect(board.drain()).toContain(`created the amendment Story #${created[0].number} under #${epic}`)
    })

    it('quotes a removed criterion, since the page no longer holds it', async () => {
      await expect(spawnVersion(V2)).resolves.toBe(0)
      const epic = board.epics()[0].number
      await amend('FR-AEX-020', { acceptanceCriteria: { replace: [{ id: 'AC-2', text: 'Logs the renewal and its duration' }], remove: [{ id: 'AC-3' }] } })

      await expect(spawnAmendment({ version: V2 })).resolves.toBe(0)

      const [story] = board.amendmentStories()
      expect(story.parentNumber).toBe(epic)
      expect(story.body).toContain('| AC-2 | Logs the renewal and its duration | replaced |')
      expect(story.body).toContain('| AC-1 | Renews at half the lease | — |')
      expect(story.body).toContain('**Removed criteria**')
      expect(story.body).toContain('- AC-3 — "Drops the lease on a refusal"')
      expect(story.body).not.toContain('| AC-3 |')
    })

    it('labels the Story with --complexity when the caller gives one, over the complexity of the FR pages', async () => {
      await spawnedV1()
      await amend('FR-AEX-015', { priority: 'P1' })

      await expect(spawnAmendment({ complexity: 'low' })).resolves.toBe(0)

      expect(board.complexities.get(board.amendmentStories()[0].number)).toBe('low')
    })

    it('labels the Story with the complexity the FR pages state, the highest of them, when none is given', async () => {
      await spawnedV1()
      await amend('FR-AEX-015', { priority: 'P1' })

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.complexities.get(board.amendmentStories()[0].number)).toBe('medium')
    })

    it('files the Story of a feature that holds its FR pages directly under the Epic of the feature', async () => {
      await expect(spawn({ epic: urlOf(srs.billing) })).resolves.toBe(0)
      const epic = board.epics()[0]
      expect(epic.title).toBe('Billing')
      await amend('FR-BIL-001', { priority: 'P1' })

      await expect(spawn({ epic: urlOf(srs.billing), amendment: true, draftingTicket: TICKET })).resolves.toBe(0)

      expect(board.amendmentStories()[0]).toMatchObject({ title: `SRS amendment #${TICKET} — FR-BIL-001`, parentNumber: epic.number })
    })
  })

  describe('a re-run', () => {
    it('reuses the Story and creates nothing', async () => {
      await spawnedV1()
      await amendRouting()
      await expect(spawnAmendment()).resolves.toBe(0)
      const count = board.issues.length
      const writes = board.writes
      board.drain()

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.issues).toHaveLength(count)
      expect(board.writes).toBe(writes)
      expect(board.drain()).toMatch(/amendment Story: exists #\d+, skipped/)
      expect(board.stderr()).toBe('')
    })

    it('names an FR amended later that the reused Story does not cover, and does not touch the Story', async () => {
      await spawnedV1()
      await amendRouting()
      await expect(spawnAmendment()).resolves.toBe(0)
      const [story] = board.amendmentStories()
      const body = story.body
      await amend('FR-AEX-015', { priority: 'P1' })
      board.drain()

      await expect(spawnAmendment()).resolves.toBe(0)

      const out = board.drain()
      expect(out).toContain(`! FR-AEX-015 is amended for #${TICKET} but #${story.number} does not list its page`)
      expect(out).toContain('`sf srs resync-story` re-syncs the Story spawned from an FR, not the Story of an amendment')
      expect(board.amendmentStories()).toHaveLength(1)
      expect(board.find(story.number).body).toBe(body)
    })

    it('links a Story left without a parent under the Epic, instead of creating another', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      await expect(spawnAmendment()).resolves.toBe(0)
      const [story] = board.amendmentStories()
      story.parentNumber = null
      const count = board.issues.length

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.issues).toHaveLength(count)
      expect(board.find(story.number).parentNumber).toBe(epic)
    })

    it('ignores a Story closed as not planned, and creates a fresh one', async () => {
      await spawnedV1()
      await amendRouting()
      await expect(spawnAmendment()).resolves.toBe(0)
      const [first] = board.amendmentStories()
      first.state = 'CLOSED'
      first.stateReason = 'not_planned'

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.amendmentStories()).toHaveLength(2)
    })

    it('recovers the Story it created when the create response was lost, and creates no second one', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      board.loseNextCreateResponse = true

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.amendmentStories()).toHaveLength(1)
      expect(board.amendmentStories()[0].parentNumber).toBe(epic)
      expect(board.drain()).toMatch(/recovered after an uncertain create response/)
    })

    it('blocks (10) on two Stories that amend the same ticket, and creates nothing', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      const marker = `<!-- sf-srs-amendment: #${TICKET} -->`
      const a = board.add({ title: 'SRS amendment #2964 — FR-AEX-014', issueType: 'sf-story', body: marker, parentNumber: epic })
      const b = board.add({ title: 'SRS amendment #2964 — FR-AEX-014 (again)', issueType: 'sf-story', body: marker, parentNumber: epic })
      const count = board.issues.length

      await expect(spawnAmendment()).resolves.toBe(10)

      expect(board.stderr()).toContain(`#${a}, #${b} all amend #${TICKET}`)
      expect(board.issues).toHaveLength(count)
    })
  })

  describe('a dry run', () => {
    it('shows the Story and writes nothing, neither to the board nor to the SRS', async () => {
      await spawnedV1()
      await amendRouting()
      const count = board.issues.length
      const writes = board.writes
      srs.fake.resetCalls()

      await expect(spawnAmendment({ dryRun: true })).resolves.toBe(0)

      const out = board.drain()
      expect(out).toContain(`amendment for #${TICKET}`)
      expect(out).toContain(`new « SRS amendment #${TICKET} — FR-AEX-014 » — complexity complex`)
      expect(out).toContain('[dry-run] No tickets created')
      expect(board.issues).toHaveLength(count)
      expect(board.writes).toBe(writes)
      expect(srs.fake.mutations).toEqual([])
    })
  })

  describe('--fr', () => {
    it('narrows the Story to the FRs it names', async () => {
      await spawnedV1()
      await amendRouting()
      await amend('FR-AEX-015', { priority: 'P1' })

      await expect(spawnAmendment({ frIds: ['FR-AEX-015'] })).resolves.toBe(0)

      const [story] = board.amendmentStories()
      expect(story.title).toBe(`SRS amendment #${TICKET} — FR-AEX-015`)
      expect(story.body).not.toContain('FR-AEX-014')
    })

    it('refuses (2) an FR whose page records no amendment for the ticket, and creates nothing', async () => {
      await spawnedV1()
      await amendRouting()
      const count = board.issues.length

      await expect(spawnAmendment({ frIds: ['FR-AEX-014', 'FR-AEX-015'] })).resolves.toBe(2)

      expect(board.stderr()).toContain(`FR-AEX-015 has no "Changed for #${TICKET}" line on its page`)
      expect(board.stderr()).toContain('update-fr patch with "ticket"')
      expect(board.issues).toHaveLength(count)
    })

    it('refuses (2) an id that is not an FR page of the feature', async () => {
      await spawnedV1()
      await amendRouting()

      await expect(spawnAmendment({ frIds: ['FR-NOPE-001'] })).resolves.toBe(2)

      expect(board.stderr()).toContain('FR-NOPE-001 is not an FR page under « Agent execution ».')
    })
  })

  describe('when nothing is recorded or no Epic exists', () => {
    it('refuses (2) when no FR page records an amendment for the ticket', async () => {
      await spawnedV1()
      const count = board.issues.length

      await expect(spawnAmendment()).resolves.toBe(2)

      expect(board.stderr()).toContain(`no FR page of « ${FEATURE_TITLE} » records an amendment for #${TICKET}`)
      expect(board.issues).toHaveLength(count)
    })

    it('refuses (10) when the version was never spawned: its Stories will carry the amended text', async () => {
      await amendRouting()

      await expect(spawnAmendment()).resolves.toBe(10)

      expect(board.stderr()).toContain('has no Epic on the board')
      expect(board.issues).toHaveLength(0)
    })

    it('refuses (2) --reconciliation-plan and a missing drafting ticket on the command line', () => {
      expect(() => parseArgs(['--epic', 'x', '--amendment'])).toThrow('--amendment needs --drafting-ticket')
      expect(() => parseArgs(['--epic', 'x', '--drafting-ticket', '1', '--amendment', '--reconciliation-plan', 'plan.json'])).toThrow('--reconciliation-plan does not apply to --amendment')
      expect(() => parseArgs(['--epic', 'x', '--fr', 'FR-A-1'])).toThrow('--fr applies to --amendment only')
      expect(() => parseArgs(['--epic', 'x', '--drafting-ticket', '1', '--amendment', '--fr', ' , '])).toThrow('--fr requires at least one FR id')
    })

    it('reads --fr as a comma-separated list of ids, upper-cased and without repeats', () => {
      const options = parseArgs(['--epic', 'x', '--drafting-ticket', '1', '--amendment', '--fr', 'fr-aex-014, FR-AEX-015', '--fr', 'FR-AEX-014'])

      expect(options.amendment).toBe(true)
      expect(options.frIds).toEqual(['FR-AEX-014', 'FR-AEX-015'])
    })

    it('refuses --version on a feature that holds its FR pages directly', async () => {
      await expect(spawn({ epic: urlOf(srs.billing), amendment: true, draftingTicket: TICKET, version: 'v1' })).resolves.toBe(2)

      expect(board.stderr()).toContain('is not versioned')
    })
  })

  describe('a Done Epic', () => {
    it('is never reopened: refuses (10) with the two ways out, and creates nothing', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      board.done(epic)
      const count = board.issues.length

      await expect(spawnAmendment()).resolves.toBe(10)

      const err = board.stderr()
      expect(err).toContain(`the Epic of « ${FEATURE_TITLE} - ${V1} » is Done (#${epic}): spawn never reopens an Epic`)
      expect(err).toContain('--ticket <open epic>')
      expect(err).toContain('record the change on a later version')
      expect(board.issues).toHaveLength(count)
    })

    it('takes the Story under the open Epic that --ticket names', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      board.done(epic)
      const open = board.add({ title: 'Agent execution - v3', issueType: 'sf-epic' })

      await expect(spawnAmendment({ ticket: open })).resolves.toBe(0)

      expect(board.amendmentStories()[0].parentNumber).toBe(open)
      expect(board.find(epic).state).toBe('CLOSED')
    })

    it('keeps a Story that already hangs under it: nothing to create, nothing to reopen', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      await expect(spawnAmendment()).resolves.toBe(0)
      board.done(epic)
      const count = board.issues.length

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.issues).toHaveLength(count)
      expect(board.find(epic).boardStatus).toBe('Done')
    })

    it('does not move a Story to another Epic implicitly: blocks (10)', async () => {
      await spawnedV1()
      await amendRouting()
      await expect(spawnAmendment()).resolves.toBe(0)
      const [story] = board.amendmentStories()
      const other = board.add({ title: 'Agent execution - v3', issueType: 'sf-epic' })

      await expect(spawnAmendment({ ticket: other })).resolves.toBe(10)

      expect(board.stderr()).toContain(`#${story.number}, which already belongs to parent #${story.parentNumber}`)
      expect(board.find(story.number).parentNumber).not.toBe(other)
    })
  })

  describe('amendments recorded on several versions', () => {
    it('refuses (2) without --version, and files one Story under the version --version names', async () => {
      await expect(spawnVersion(V1)).resolves.toBe(0)
      const epicV1 = board.epics()[0].number
      await expect(spawnVersion(V2)).resolves.toBe(0)
      await amend('FR-AEX-014', { priority: 'P2' })
      await amend('FR-AEX-020', { priority: 'P2' })
      const count = board.issues.length
      board.drain()

      await expect(spawnAmendment()).resolves.toBe(2)

      expect(board.stderr()).toContain(`the change for #${TICKET} is recorded on several versions (« ${V1} », « ${V2} »)`)
      expect(board.stderr()).toContain('pass --version <title>')
      expect(board.issues).toHaveLength(count)

      await expect(spawnAmendment({ version: V1 })).resolves.toBe(0)

      const [story] = board.amendmentStories()
      expect(story.parentNumber).toBe(epicV1)
      expect(story.title).toBe(`SRS amendment #${TICKET} — FR-AEX-014, FR-AEX-020`)
    })

    it('refuses (2) a version the feature does not have, and lists the ones it has', async () => {
      await spawnedV1()
      await amendRouting()

      await expect(spawnAmendment({ version: 'v9' })).resolves.toBe(2)

      expect(board.stderr()).toContain('no version "v9" under « Agent execution ». Available:')
      expect(board.stderr()).toContain(V1)
      expect(board.stderr()).toContain(V2)
    })
  })

  describe('the Stories of the version', () => {
    it('are not confused with the amendment Story: a later spawn of the version is not blocked by it', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      await expect(spawnAmendment()).resolves.toBe(0)
      const [story] = board.amendmentStories()
      // The amendment Story links the page of FR-AEX-014 and names its id, as the FR's own Story does
      expect(story.body).toContain('FR-AEX-014')
      await srs.adapter.createFrPage({ parentEpicPageId: srs.v1, fr: FR_16 })
      board.drain()

      await expect(spawnVersion(V1)).resolves.toBe(0)

      expect(board.stderr()).toBe('')
      expect(board.storiesFor('FR-AEX-014')).toHaveLength(1)
      expect(board.storiesFor('FR-AEX-016')).toHaveLength(1)
      expect(board.storiesFor('FR-AEX-016')[0].parentNumber).toBe(epic)
      expect(board.drain()).toContain('created 1, reused 2, skipped 0 Story ticket(s)')
    })
  })

  // The repository may be public and the marker is plain text: a ticket that carries it is not the Story unless the board's own
  describe('a ticket that only carries the amendment marker', () => {
    const marker = `<!-- sf-srs-amendment: #${TICKET} -->`
    const crafted = (extra: Partial<Issue> = {}): string =>
      board.add({ title: `SRS amendment #${TICKET} — FR-AEX-014`, issueType: 'sf-story', body: `${marker}\nFR-AEX-014`, authorAssociation: 'NONE', boardStatus: null, ...extra })

    it('written by a stranger is ignored and named, and the real Story is created beside it', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      const stranger = crafted()

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.stderr()).toBe('')
      expect(board.drain()).toContain(`! #${stranger} carries the amendment marker of #${TICKET}`)
      const real = board.amendmentStories().filter((story) => story.number !== stranger)
      expect(real).toHaveLength(1)
      expect(real[0].parentNumber).toBe(epic)
      expect(board.find(stranger).parentNumber).toBeNull()
    })

    it('closed as completed by a stranger does not hide the real Story', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      const stranger = crafted({ state: 'CLOSED', stateReason: 'completed' })

      await expect(spawnAmendment()).resolves.toBe(0)

      const real = board.amendmentStories().filter((story) => story.number !== stranger)
      expect(real).toHaveLength(1)
      expect(real[0].parentNumber).toBe(epic)
    })

    it('written by several strangers never blocks the run', async () => {
      await spawnedV1()
      await amendRouting()
      crafted()
      crafted()

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.stderr()).toBe('')
      expect(board.amendmentStories()).toHaveLength(3)
    })

    it.each([
      ['the project board holds it', { boardStatus: 'Backlog' }],
      ['a collaborator wrote it', { authorAssociation: 'COLLABORATOR' }],
      ['a member wrote it', { authorAssociation: 'MEMBER' }]
    ])('is the Story when %s: linked under the Epic, and none is created', async (_why, extra) => {
      const { epic } = await spawnedV1()
      await amendRouting()
      const held = crafted(extra as Partial<Issue>)
      const count = board.issues.length

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.issues).toHaveLength(count)
      expect(board.find(held).parentNumber).toBe(epic)
      expect(board.drain()).not.toContain('carries the amendment marker')
    })

    it('is the Story when it already hangs under the Epic of the version', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      const child = crafted({ parentNumber: epic })
      const count = board.issues.length

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.issues).toHaveLength(count)
      expect(board.find(child).parentNumber).toBe(epic)
    })

    it('quoted lower in the body of an FR Story marks nothing: that Story stays the Story of its FR', async () => {
      await spawnedV1()
      const [story] = board.storiesFor('FR-AEX-014')
      story.body = `${story.body}\n\nQuoted from the amendment: ${marker}`

      await expect(spawnVersion(V1)).resolves.toBe(0)

      expect(board.storiesFor('FR-AEX-014')).toHaveLength(1)
      expect(board.drain()).toContain('created 0, reused 2, skipped 0 Story ticket(s)')
    })

    it('is not recovered after a lost create response: only the Story the run wrote is', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      const stranger = crafted()
      board.loseNextCreateResponse = true

      await expect(spawnAmendment()).resolves.toBe(0)

      const real = board.amendmentStories().filter((story) => story.number !== stranger)
      expect(real).toHaveLength(1)
      expect(real[0].parentNumber).toBe(epic)
      expect(board.drain()).toMatch(/recovered after an uncertain create response/)
    })
  })

  describe('a Story recovered after a lost create response', () => {
    // #1579 — only a tool that says the level of a ticket: GitHub does not
    it.each([[null], [undefined]])('is named by the same run when it has no complexity label (%s)', async (complexity) => {
      await spawnedV1()
      await amendRouting()
      board.loseNextCreateResponse = true
      board.saidComplexity = complexity

      await expect(spawnAmendment({ complexity: 'medium' })).resolves.toBe(0)

      const story = board.amendmentStories()[0].number
      const said = `has no complexity label. Set the one of the SRS with: workflow-cli.sh retag ${story} medium\n`
      expect(board.drain().includes(said)).toBe(complexity === null)
      expect(board.complexities.has(story)).toBe(false)
    })

    it('that cannot be linked under the Epic ends in exit 8 with the message of the link, not a stack trace', async () => {
      await spawnedV1()
      await amendRouting()
      board.loseNextCreateResponse = true
      board.createUnlinked = true
      board.failLinks = true

      await expect(spawnAmendment()).resolves.toBe(8)

      expect(board.stderr()).toMatch(/could not link #\d+ under #\d+: GitHub refused the link/)
    })
  })

  describe('the Epic --ticket names', () => {
    it('is never reopened: refuses (10) with the two ways out when it is Done', async () => {
      await spawnedV1()
      await amendRouting()
      const other = board.add({ title: 'Agent execution - v3', issueType: 'sf-epic' })
      board.done(other)
      const count = board.issues.length

      await expect(spawnAmendment({ ticket: other })).resolves.toBe(10)

      const err = board.stderr()
      expect(err).toContain(`Epic #${other}, the one --ticket names, is Done: spawn never reopens an Epic`)
      expect(err).toContain('--ticket <open epic>')
      expect(err).toContain('record the change on a later version')
      expect(board.issues).toHaveLength(count)
    })

    it('is refused as well when the board says Done and GitHub keeps it open', async () => {
      await spawnedV1()
      await amendRouting()
      const other = board.add({ title: 'Agent execution - v3', issueType: 'sf-epic', boardStatus: 'Done' })
      const count = board.issues.length

      await expect(spawnAmendment({ ticket: other })).resolves.toBe(10)

      expect(board.issues).toHaveLength(count)
    })

    it('is read only by an amendment: the board is asked for the parent record with --ticket, and not without', async () => {
      await spawnedV1()
      await amendRouting()
      const withTicket = board.add({ title: 'Agent execution - v3', issueType: 'sf-epic' })
      const asked: Array<boolean | undefined> = []
      const io = board.io()
      const inspect = io.inspectTickets
      io.inspectTickets = (parent, requirements, options) => {
        asked.push(options?.withParent)
        return inspect(parent, requirements, options)
      }

      await runSpawn({ epic: urlOf(srs.feature), dryRun: true, manifestPath, bypassReason: 'spawned-from-srs', amendment: true, draftingTicket: TICKET }, io)
      await runSpawn({ epic: urlOf(srs.feature), dryRun: true, manifestPath, bypassReason: 'spawned-from-srs', amendment: true, draftingTicket: TICKET, ticket: withTicket }, io)

      expect(asked).toEqual([false, true])
    })
  })

  describe('the reason the Story is created with', () => {
    it('is spawned-from-srs: the command line takes no --bypass-reason with --amendment', () => {
      const base = ['--epic', 'https://notion.so/x', '--amendment', '--drafting-ticket', TICKET]
      expect(() => parseArgs([...base, '--bypass-reason', 'because'])).toThrow(/--bypass-reason does not apply to --amendment/)
      expect(parseArgs(base)).toMatchObject({ amendment: true, bypassReason: 'spawned-from-srs' })
      // a version spawn keeps its flag
      expect(parseArgs(['--epic', 'https://notion.so/x', '--bypass-reason', 'because']).bypassReason).toBe('because')
    })

    it('stays spawned-from-srs whatever a caller puts in the options', async () => {
      await spawnedV1()
      await amendRouting()

      await expect(spawnAmendment({ bypassReason: 'because' })).resolves.toBe(0)

      expect(board.bypassReasons.at(-1)).toBe('spawned-from-srs')
    })
  })

  describe('what the run reads', () => {
    const pageOf = async (version: string, frId: string): Promise<string> => (await srs.adapter.listChildren(version)).find((page) => page.title.startsWith(frId))!.id

    it('is the FR pages the lines of the versions name, not every FR page of the feature', async () => {
      await spawnedV1()
      await amendRouting()
      const fetchPage = jest.spyOn(srs.adapter, 'fetchPage')

      await expect(spawnAmendment()).resolves.toBe(0)

      const read = fetchPage.mock.calls.map((call) => call[0])
      expect(read).toContain(await pageOf(srs.v1, 'FR-AEX-014'))
      expect(read).not.toContain(await pageOf(srs.v1, 'FR-AEX-015'))
      expect(read).not.toContain(await pageOf(srs.v2, 'FR-AEX-020'))
      // both versions were read first: the Story may cover FRs recorded on either
      expect(read).toEqual(expect.arrayContaining([srs.v1, srs.v2]))
    })

    it('asks the board about the amended FRs only', async () => {
      await spawnedV1()
      await amendRouting()

      await expect(spawnAmendment()).resolves.toBe(0)

      expect(board.inspections.at(-1)?.frIds).toEqual(['FR-AEX-014'])
    })

    it('is every FR page when a line of the ticket names no FR, since nothing says which pages to read', async () => {
      await spawnedV1()
      await amend('FR-AEX-014', { priority: 'P2' }, { change: 'Routing reworded' })
      const fetchPage = jest.spyOn(srs.adapter, 'fetchPage')

      await expect(spawnAmendment()).resolves.toBe(0)

      const read = fetchPage.mock.calls.map((call) => call[0])
      for (const [version, frId] of [
        [srs.v1, 'FR-AEX-014'],
        [srs.v1, 'FR-AEX-015'],
        [srs.v2, 'FR-AEX-020']
      ]) {
        expect(read).toContain(await pageOf(version, frId))
      }
      expect(board.amendmentStories()[0].title).toBe(`SRS amendment #${TICKET} — FR-AEX-014`)
    })
  })

  // #1575 — a creation that did not finish, or whose answer could not be read, never leads to a second Story
  describe('a creation that did not finish', () => {
    it('goes on with the Story that exists, linked under the Epic', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      board.createUnlinked = true
      board.answer = { incomplete: 'create-subtask exited 1 after creating it' }

      await expect(spawnAmendment({ milestone: 'v1.6.0' })).resolves.toBe(0)

      const stories = board.amendmentStories()
      expect(stories).toHaveLength(1)
      expect(stories[0].parentNumber).toBe(epic)
      const out = board.drain()
      expect(out).toContain(`#${stories[0].number} exists but its creation did not finish (create-subtask exited 1 after creating it): linked under #${epic}`)
      expect(out).toContain(`\nspawn: created the amendment Story #${stories[0].number} under #${epic}.\nspawn: #${stories[0].number} is on the project board in Backlog.\n`)
      expect(out).toContain(`spawn: #${stories[0].number} joined « v1.6.0 ». Epic #${epic} keeps its milestone.\n`)
    })

    it('stops when it cannot be linked, and names the ticket', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      board.failLinks = true
      board.answer = { incomplete: 'create-subtask exited 1 after creating it' }

      await expect(spawnAmendment()).resolves.toBe(8)

      const [story] = board.amendmentStories()
      expect(board.amendmentStories()).toHaveLength(1)
      expect(board.stderr()).toContain(`workflow-cli.sh link-subtask ${epic} ${story.number}\n`)
    })

    it('stops when no ticket can be read from the answer, and says how to look for it', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      board.answer = { childNumber: '' }

      await expect(spawnAmendment()).resolves.toBe(8)

      expect(board.amendmentStories()).toHaveLength(1)
      expect(board.stderr()).toContain('A ticket may exist all the same.')
      expect(board.stderr()).toContain(`inspect-srs-tickets ${epic} --fr 'FR-AEX-014=`)
    })
  })

  // #1575 — the same flow in a project whose tickets are keys, whose pages may still hold numbers from before
  describe('in key style', () => {
    const KEY_TICKET = 'PROJ-2964'
    const useKeys = (): void => {
      board.prefix = 'PROJ-'
      const workflow = { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } }
      writeFileSync(manifestPath, JSON.stringify({ tools: { srs: { backend: BACKEND, rootPage: { id: srs.root } } }, workflow }))
    }

    it('records the key on the pages, spawns the one Story from them, and reuses it', async () => {
      useKeys()
      const { epic } = await spawnedV1()
      await amend('FR-AEX-014', { priority: 'P2' }, { ticket: KEY_TICKET })
      expect(srs.fake.linesOf(srs.v1)).toContain(`Amends FR-AEX-014 — routing by delivered ticket (${KEY_TICKET})`)

      await expect(spawnAmendment({ draftingTicket: KEY_TICKET })).resolves.toBe(0)
      await expect(spawnAmendment({ draftingTicket: KEY_TICKET })).resolves.toBe(0)

      const stories = board.amendmentStories(KEY_TICKET)
      expect(stories).toHaveLength(1)
      expect(stories[0]).toMatchObject({ title: `SRS amendment ${KEY_TICKET} — FR-AEX-014`, parentNumber: epic })
      const out = board.drain()
      expect(out).toContain(`spawn: amendment for ${KEY_TICKET} — `)
      expect(out).toContain('  • FR-AEX-014 — Amends FR-AEX-014 — routing by delivered ticket (')
      expect(out).toContain(`amendment Story: exists ${stories[0].number}, skipped`)
      expect(out).not.toMatch(/#(?:PROJ|\d)/)
      expect(board.stderr()).toBe('')
    })

    it('does not take a line written for a number for one of the key with that number', async () => {
      await amendRouting()
      useKeys()
      await spawnedV1()

      await expect(spawnAmendment({ draftingTicket: KEY_TICKET })).resolves.toBe(2)

      expect(board.stderr()).toContain(`records an amendment for ${KEY_TICKET} (no "Changed for ${KEY_TICKET}" line)`)
      expect(board.amendmentStories(KEY_TICKET)).toEqual([])
    })

    it('hangs the Story under the version whose line ends with the key, not the one the FR belongs to', async () => {
      useKeys()
      const { epic } = await spawnedV1()
      await amend('FR-AEX-020', { priority: 'P2' }, { ticket: KEY_TICKET, versionPageId: srs.v1 })

      await expect(spawnAmendment({ draftingTicket: KEY_TICKET, ticket: epic })).resolves.toBe(0)

      expect(board.drain()).toContain(`spawn: amendment for ${KEY_TICKET} — « ${FEATURE_TITLE} - ${V1} » — `)
      expect(board.amendmentStories(KEY_TICKET)[0].parentNumber).toBe(epic)
    })

    it('creates nothing when the board answers with a ticket of another project', async () => {
      useKeys()
      await spawnedV1()
      await amend('FR-AEX-014', { priority: 'P2' }, { ticket: KEY_TICKET })
      board.prefix = 'OTHER-'
      board.add({ title: 'FR-AEX-014: a stranger', issueType: 'sf-story' })
      const count = board.issues.length

      await expect(spawnAmendment({ draftingTicket: KEY_TICKET })).resolves.toBe(10)

      expect(board.stderr()).toContain('which is no ticket of this project')
      expect(board.issues).toHaveLength(count)
    })

    it('does not take a ticket of another project for the Story whose create response was lost', async () => {
      useKeys()
      await spawnedV1()
      await amend('FR-AEX-014', { priority: 'P2' }, { ticket: KEY_TICKET })
      board.prefix = 'OTHER-'
      board.loseNextCreateResponse = true

      await expect(spawnAmendment({ draftingTicket: KEY_TICKET })).resolves.toBe(8)

      expect(board.stderr()).toContain('A ticket may exist all the same.')
    })

    it('refuses a patch whose ticket is no key of the project, before a page is written', async () => {
      useKeys()
      for (const ticket of ['2964', '#PROJ-2964', 'OTHER-2964']) {
        await expect(amend('FR-AEX-014', { priority: 'P2' }, { ticket })).rejects.toThrow('`ticket` must be a ticket key such as PROJ-12')
      }
      expect(srs.fake.mutations).toEqual([])
    })
  })

  describe('--milestone', () => {
    it('adds the Story to the release and nothing else: the Epic keeps its own', async () => {
      const { epic } = await spawnedV1()
      await amendRouting()
      board.assigned.length = 0
      board.associated.length = 0

      await expect(spawnAmendment({ milestone: 'v1.6.0' })).resolves.toBe(0)

      const [story] = board.amendmentStories()
      expect(board.ensured).toContain('v1.6.0')
      expect(board.assigned).toEqual([{ ticket: story.number, milestone: 'v1.6.0' }])
      expect(board.assigned.some((assignment) => assignment.ticket === epic)).toBe(false)
      expect(board.associated).toEqual([])
      expect(board.drain()).toContain(`Epic #${epic} keeps its milestone`)
    })

    it('says so when no release is given', async () => {
      await spawnedV1()
      await amendRouting()

      await expect(spawnAmendment({ dryRun: true })).resolves.toBe(0)

      expect(board.drain()).toContain('release: none — pass --milestone <name>')
    })
  })
})
