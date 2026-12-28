import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

import { renderEpicTicketBody } from '../../builders/srs/templates/tickets/epic.tpl'
import { renderStoryTicketBody } from '../../builders/srs/templates/tickets/story.tpl'
import { isOwnTicket, NUMBER_STYLE, ownTickets, ticketWriter } from '../../builders/srs/ticket-refs'
import { COMPLEXITIES, Complexity, isComplexity, PageRef } from '../../builders/srs/types'
import { expectedForm, readTicketKey, showTicket, TicketKeyStyle } from '../../workflow/ticket-key'
import { createSrsAdapter, SrsConfigError, SrsManifestSubset } from '../index'
import { runAmendmentSpawn } from '../spawn/amendment'
import { createThroughWorkflow, finishStory, mayExistHint, OLDER_EPIC_LINE, OLDER_SUBTASK_LINE } from '../spawn/creation'
import { EpicPageContent, FrPageContent, parseEpicPage, parseFrPage } from '../spawn/page-content'
import {
  canonicalSrsIdentity,
  ExistingSrsTicket,
  isAmendmentTicket,
  isClosedAsNotPlanned,
  lacksComplexity,
  loadReconciliationPlan,
  matchExistingTickets,
  reconcileRequirements,
  ReconciliationAction,
  ReconciliationError,
  ReconciliationRequirement
} from '../spawn/reconciliation'
import { SpawnLock, takeSpawnLock } from '../spawn/lock'
import { storySpecFromPages } from '../spawn/story-spec'
import { HeldText, heldStoryBody, heldTextOf } from '../held-text'
import { samePage } from '../page-key'
import { appendStoryMarker, FreshStory, freshStory, markerOf } from '../story-body'
import { parseFrPageTitle } from '../tree/fr-title'
import { readManifestJson, rejectUnknownOption, runFromCommandLine, SrsUsageError } from './args'

export interface SpawnOptions {
  /**
   * Existing ticket to hang the Stories under. Omit it and spawn creates the
   * Epic itself, named `<feature> - <version>` — the one thing the agent used to
   * have to remember and got wrong.
   */
  ticket?: string
  epic: string
  /**
   * Title, id or URL of a version page under `--epic`. Required when the feature
   * is versioned: a batch of tickets belongs to one version, never to the whole
   * feature, because `Epic = feature + version`.
   */
  version?: string
  /**
   * Release the spawned tickets belong to. Given, the milestone is created or
   * reused, the version page is associated to it, and everything this run
   * creates joins it.
   *
   * The CLI will not derive it from the version page title. A milestone names a
   * RELEASE (`v1.0.0`), a version page names a feature's version (`v2 — Prise de
   * notes vivante`), and several of the latter may point at one of the former —
   * see #542 R2. Choosing a release name is a decision, which is the same reason
   * `plan-milestone` emits `name: null` on every candidate it proposes.
   */
  milestone?: string
  dryRun: boolean
  manifestPath: string
  bypassReason: string
  /**
   * Evidence-backed classification for an existing SRS version. The plan is
   * deliberately external: board and SRS facts are deterministic, while
   * deciding that old code already delivers a newly-written FR is semantic.
   *
   * Without it spawn still reads the board and reuses every FR whose canonical
   * ticket exists; what it cannot do is skip an FR as delivered or superseded.
   */
  reconciliationPlanPath?: string
  /**
   * The SRS drafting ticket this spawn closes the lifecycle of. The version Epic spawn
   * creates names it, so GitHub links the two; it is never the Stories' parent (#855).
   */
  draftingTicket?: string
  /** Complexity for every Story whose FR page states none (#901). */
  complexity?: Complexity
  /**
   * Spawn the one Story of the amendments made for `--drafting-ticket` (#1445) instead of the
   * Stories of a version: the FRs amended for that ticket keep the Story they were spawned with,
   * so this one says what changed. It follows what the FR pages record, so it takes no
   * reconciliation plan.
   */
  amendment?: boolean
  /** With `--amendment`, the FRs to cover; every FR whose page records an amendment for the ticket when omitted. */
  frIds?: string[]
}

export interface PlannedCreation {
  frId: string
  title: string
  frPageUrl: string
  body: string
  /** From the FR page, else `--complexity`: the label the Story needs to leave Backlog (#901). */
  complexity?: Complexity
}

/**
 * What spawn does with one FR, whether it learned it from an evidence plan or from the board
 * alone. A closed ticket is reused all the same: it stays closed, and counts as delivered.
 */
interface FrDecision {
  frId: string
  action: ReconciliationAction
  ticket?: ExistingSrsTicket
  /** Set when spawn must stop rather than choose; the reason is the whole message. */
  blocked?: string
  /** The line the preview prints after the FR id. */
  summary: string
}

/** What `add-to-project --json` did to a ticket, and the status the board holds afterwards. */
export interface BoardPlacement {
  action: 'added' | 'status-set' | 'kept'
  status: string
}

export interface SpawnIO {
  stdout: (chunk: string) => void
  stderr: (chunk: string) => void
  /**
   * Creates a ticket. An empty number is an answer that could not be read: the ticket may exist. `incomplete` says that it does exist
   * and that a later step of its creation failed (#1575). A creation that throws may have created it or not.
   */
  createSubtask: (parent: string, title: string, body: string, bypassReason: string) => { childNumber: string; incomplete?: string }
  createEpic: (title: string, body: string, bypassReason: string) => { epicNumber: string; incomplete?: string }
  /**
   * Existing tickets for these FRs; `null` while the delivery parent does not exist yet. With `withParent`
   * the parent's own record (`isParent`) is appended, for a caller that has to read its state.
   */
  inspectTickets: (parent: string | null, requirements: ReconciliationRequirement[], options?: { withParent?: boolean }) => ExistingSrsTicket[]
  linkSubtask: (parent: string, child: string) => void
  /**
   * Put a ticket on the project board in Backlog; one already there keeps its status, and one
   * there with no status gets Backlog. Returns the status the board holds afterwards (#1118).
   */
  addToProject: (ticket: string) => BoardPlacement
  /**
   * Create the milestone, or report that it already existed. Reuse is the normal
   * case: re-spawning a version must not produce a second release.
   */
  ensureMilestone: (name: string) => { created: boolean }
  assignMilestone: (ticket: string, name: string) => void
  /** Link the SRS version page to the release. Already a no-op when repeated. */
  associateMilestone: (name: string, versionPageUrl: string) => void
  /** Label a Story with its complexity, which the workflow requires before it leaves Backlog. */
  setComplexity: (ticket: string, level: Complexity) => void
  /** The text as the ticket tool will give it back (#1579), or an error when it cannot hold it. Without one, the text is given back as it is. */
  heldText?: HeldText
  /** Taken by a run that writes, before it reads the board (#1579). Without one, or with no clone to keep it in, nothing is locked. */
  lock?: () => SpawnLock | undefined
}

function takeValue(argv: string[], i: number, flag: string): string {
  const next = argv[i + 1]
  if (next === undefined || next.startsWith('--')) {
    throw new SrsUsageError(`spawn: ${flag} requires a value`)
  }
  return next
}

export function parseArgs(argv: string[]): SpawnOptions {
  const opts: SpawnOptions = { epic: '', dryRun: false, manifestPath: '.saasfoundry.json', bypassReason: 'spawned-from-srs' }
  let reasonGiven = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--ticket') {
      opts.ticket = takeValue(argv, i, '--ticket')
      i++
    } else if (a === '--epic') {
      opts.epic = takeValue(argv, i, '--epic')
      i++
    } else if (a === '--version') {
      opts.version = takeValue(argv, i, '--version')
      i++
    } else if (a === '--milestone') {
      opts.milestone = takeValue(argv, i, '--milestone')
      i++
    } else if (a === '--dry-run') {
      opts.dryRun = true
    } else if (a === '--manifest') {
      opts.manifestPath = takeValue(argv, i, '--manifest')
      i++
    } else if (a === '--bypass-reason') {
      opts.bypassReason = takeValue(argv, i, '--bypass-reason')
      reasonGiven = true
      i++
    } else if (a === '--reconciliation-plan') {
      opts.reconciliationPlanPath = takeValue(argv, i, '--reconciliation-plan')
      i++
    } else if (a === '--drafting-ticket') {
      opts.draftingTicket = takeValue(argv, i, '--drafting-ticket')
      i++
    } else if (a === '--complexity') {
      const level = takeValue(argv, i, '--complexity')
      if (!isComplexity(level)) throw new SrsUsageError(`spawn: --complexity must be one of ${COMPLEXITIES.join(', ')} (got "${level}")`)
      opts.complexity = level
      i++
    } else if (a === '--amendment') {
      opts.amendment = true
    } else if (a === '--fr') {
      const ids = takeValue(argv, i, '--fr')
        .split(',')
        .map((id) => id.trim().toUpperCase())
        .filter(Boolean)
      if (ids.length === 0) throw new SrsUsageError('spawn: --fr requires at least one FR id (FR-A,FR-B)')
      opts.frIds = [...new Set([...(opts.frIds ?? []), ...ids])]
      i++
    } else {
      rejectUnknownOption('spawn', a)
    }
  }
  if (!opts.epic) throw new SrsUsageError('spawn: missing --epic <page-url-or-id>')
  if (opts.frIds && !opts.amendment) throw new SrsUsageError('spawn: --fr applies to --amendment only: a version spawn covers every FR of the version')
  if (opts.amendment && !opts.draftingTicket) throw new SrsUsageError('spawn: --amendment needs --drafting-ticket <n>, the ticket the amendments are made for')
  if (opts.amendment && opts.reconciliationPlanPath) {
    throw new SrsUsageError('spawn: --reconciliation-plan does not apply to --amendment: an amendment reconciles nothing, it follows what the FR pages record')
  }
  // The Story of an amendment is created for an SRS ticket whose pages say so: it never needs another reason to skip the SRS gate
  if (opts.amendment && reasonGiven) {
    throw new SrsUsageError('spawn: --bypass-reason does not apply to --amendment: the Story is always created as "spawned-from-srs"')
  }
  return opts
}

// The FR title parser lives in `src/srs/tree/fr-title.ts` and is shared with the
// inventory walk. This file used to carry a second one matching `FR-\d+` only, so
// every real id like FR-LIVE-007 failed it and got fabricated into a ticket from
// its raw title. One grammar, one parser.

/** `ticketKey` is asked at each creation, and `heldText` at each body: both are known once the manifest is read. */
function defaultIO(ticketKey: () => TicketKeyStyle, heldText: HeldText): SpawnIO {
  return {
    heldText,
    lock: () => takeSpawnLock(),
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
    createSubtask: (parent, title, body, bypassReason) => {
      const { ticket, incomplete } = createThroughWorkflow(['create-subtask', parent, title, body, '--bypass-srs', bypassReason], ticketKey(), OLDER_SUBTASK_LINE)
      return { childNumber: ticket, incomplete }
    },
    createEpic: (title, body, bypassReason) => {
      const { ticket, incomplete } = createThroughWorkflow(['create-epic', title, body, '--bypass-srs', bypassReason], ticketKey(), OLDER_EPIC_LINE)
      return { epicNumber: ticket, incomplete }
    },
    inspectTickets: (parent, requirements, options) => {
      const output = execFileSync(
        '.claude/skills/sf-workflow/workflow-cli.sh',
        [
          'inspect-srs-tickets',
          parent ?? '--no-parent',
          ...requirements.flatMap((requirement) => ['--fr', `${requirement.frId}=${requirement.frPageUrl}`]),
          ...(options?.withParent && parent ? ['--with-parent'] : [])
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
      )
      const parsed = JSON.parse(output) as unknown
      if (!Array.isArray(parsed)) throw new Error('inspect-srs-tickets returned a non-array response')
      return parsed as ExistingSrsTicket[]
    },
    linkSubtask: (parent, child) => {
      execFileSync('.claude/skills/sf-workflow/workflow-cli.sh', ['link-subtask', parent, child], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
    },
    addToProject: (ticket) => {
      const output = execFileSync('.claude/skills/sf-workflow/workflow-cli.sh', ['add-to-project', ticket, '--status', 'Backlog', '--json'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit']
      })
      const parsed = JSON.parse(output.trim().split('\n').pop() ?? '') as Partial<BoardPlacement>
      if (!parsed || typeof parsed.status !== 'string' || !['added', 'status-set', 'kept'].includes(parsed.action ?? '')) {
        throw new Error(`add-to-project returned an unexpected response: ${output.trim()}`)
      }
      return { action: parsed.action as BoardPlacement['action'], status: parsed.status }
    },
    setComplexity: (ticket, level) => {
      execFileSync('.claude/skills/sf-workflow/workflow-cli.sh', ['retag', ticket, level], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
    },
    // `milestone create` refuses a name that already exists on purpose — two
    // releases sharing one milestone is a scope error. So reuse is detected by
    // asking first, never by swallowing the refusal.
    ensureMilestone: (name) => {
      try {
        execFileSync('.claude/skills/sf-workflow/workflow-cli.sh', ['milestone', 'show', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
        return { created: false }
      } catch {
        execFileSync('.claude/skills/sf-workflow/workflow-cli.sh', ['milestone', 'create', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
        return { created: true }
      }
    },
    assignMilestone: (ticket, name) => {
      execFileSync('.claude/skills/sf-workflow/workflow-cli.sh', ['milestone', 'assign', ticket, name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
    },
    associateMilestone: (name, versionPageUrl) => {
      execFileSync('.claude/skills/sf-workflow/workflow-cli.sh', ['milestone', 'associate', name, versionPageUrl], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
    }
  }
}

/**
 * Picks the version to spawn from, or explains why it cannot.
 *
 * A batch of tickets belongs to one version and never to the whole feature, so
 * pointing spawn at a versioned feature is an error — not a licence to guess. The
 * previous behaviour did guess: it created one ticket per version page, named
 * after the page, and none for the real FRs.
 */
async function selectVersion(
  adapter: { listChildren: (id: string) => Promise<PageRef[]> },
  versions: PageRef[],
  requested: string | undefined,
  featureTitle: string,
  io: SpawnIO
): Promise<{ version: PageRef; frPages: PageRef[] } | null> {
  const frPagesByVersion = new Map<string, PageRef[]>()
  const frPagesOf = async (version: PageRef): Promise<PageRef[]> => {
    const cached = frPagesByVersion.get(version.id)
    if (cached) return cached
    const children = await adapter.listChildren(version.id)
    frPagesByVersion.set(version.id, children)
    return children
  }

  // Listing costs one call per version, so it happens only when a list is what the
  // caller gets — an error. The happy path touches the selected version alone.
  const listVersions = async (): Promise<void> => {
    for (const version of versions) {
      const count = (await frPagesOf(version)).filter((page) => parseFrPageTitle(page.title) !== null).length
      io.stderr(`    ${version.title}${' '.repeat(Math.max(1, 36 - version.title.length))}(${count} FR)  ${version.url}\n`)
    }
  }

  if (!requested) {
    io.stderr(`✗ spawn: « ${featureTitle} » is a versioned feature, not an Epic.\n`)
    io.stderr(`  Pick the version to spawn:\n\n`)
    await listVersions()
    io.stderr(`\n  → sf srs spawn --epic <url> --version "${versions[0].title}"\n`)
    return null
  }

  // Exact matches only. A substring match on the URL would let `--version v1` pick
  // a page whose URL merely contains "v1" — a silent wrong target on a command that
  // writes to the board. A near-miss falls through to the list, which is help. An id
  // or URL matches by the page id it carries, dashed or not, on any Notion host (#927).
  const needle = requested.trim().toLowerCase()
  const match = versions.find((version) => version.title.trim().toLowerCase() === needle || version.id === requested || version.url === requested || samePage(version.id, requested))

  if (!match) {
    io.stderr(`✗ spawn: no version "${requested}" under « ${featureTitle} ». Available:\n\n`)
    await listVersions()
    return null
  }

  const frPages = await frPagesOf(match)
  if (frPages.length === 0) {
    io.stderr(`✗ spawn: version « ${match.title} » of « ${featureTitle} » holds no page — there is nothing to spawn.\n`)
    io.stderr(`  Creating an Epic with no Story would put a promise on the board that no page backs.\n`)
    return null
  }

  return { version: match, frPages }
}

/** ` #77`, or ` #77 (closed)`: a closed ticket is reused as it is, never reopened. */
function describeTicket(ticket: ExistingSrsTicket | undefined): string {
  if (!ticket) return ''
  return ` ${showTicket(ticket.number)}${ticket.state === 'CLOSED' ? ' (closed)' : ''}`
}

/** `; ignored #1028, #1029 (closed as not planned)`: duplicates the match left out, said rather than silent. */
function describeIgnored(ignored: ExistingSrsTicket[]): string {
  if (ignored.length === 0) return ''
  return `; ignored ${ignored.map((ticket) => showTicket(ticket.number)).join(', ')} (closed as not planned)`
}

/**
 * The open version Epic a previous spawn created for this holder (issue type sf-epic). Spawn
 * writes the holder page link into its body (`Main spec: …`), and that link is the signal read
 * first: it survives a version page renamed between two runs, where the `<feature> - <version>`
 * title no longer matches (#986). The title is the fallback, for an Epic whose body lost the
 * link. Two candidates on either signal is an ambiguity spawn will not resolve.
 */
function findVersionEpic(tickets: ExistingSrsTicket[], holderTitle: string, holderPageUrl: string | undefined): string | undefined {
  const openEpics = tickets.filter((ticket) => ticket.issueType?.toLowerCase() === 'sf-epic' && ticket.state === 'OPEN')
  const choose = (epics: ExistingSrsTicket[]): string | undefined => {
    if (epics.length > 1) throw new ReconciliationError(`« ${holderTitle} » has several open Epics (${epics.map((epic) => showTicket(epic.number)).join(', ')}); pass --ticket <n> to choose one`)
    return epics[0]?.number
  }
  const titled = (epic: ExistingSrsTicket): boolean => epic.title.trim() === holderTitle.trim()
  if (holderPageUrl) {
    const page = canonicalSrsIdentity(holderPageUrl)
    const linked = openEpics.filter((epic) => epic.srsLinks.some((link) => canonicalSrsIdentity(link) === page))
    // An aggregate Epic that lists several version pages links this one too: the title settles it
    const adopted = choose(linked.length > 1 && linked.some(titled) ? linked.filter(titled) : linked)
    if (adopted) return adopted
  }
  return choose(openEpics.filter(titled))
}

/**
 * One FR of a run without a plan: `exists #11, skipped` for a Story already on the board, `new`
 * for one this run creates. A Story that exists with no parent is linked, never created again.
 */
function describeMatch(ticket: ExistingSrsTicket | undefined, blocked: string | undefined, ignored: ExistingSrsTicket[]): string {
  if (blocked) return `blocked — ${blocked}${describeIgnored(ignored)}`
  if (!ticket) return `new${describeIgnored(ignored)}`
  return `exists${describeTicket(ticket)}, skipped${ticket.parentNumber ? '' : ' (linked under the delivery parent)'}${describeIgnored(ignored)}`
}

export async function runSpawn(options: SpawnOptions, given?: SpawnIO): Promise<number> {
  let release: (() => void) | undefined
  try {
    return await spawnVersion(options, given, (taken) => (release = taken))
  } finally {
    release?.()
  }
}

async function spawnVersion(options: SpawnOptions, given: SpawnIO | undefined, onLock: (release: () => void) => void): Promise<number> {
  let ticketKey = NUMBER_STYLE
  let tool: HeldText | undefined
  // The tool is known once the manifest is read
  const toolHolds = (): HeldText => (tool ??= heldTextOf(manifest.workflow?.tool))
  const io =
    given ??
    defaultIO(
      () => ticketKey,
      Object.assign((text: string) => toolHolds()(text), { title: (title: string) => toolHolds().title?.(title) })
    )
  const manifestPath = resolve(options.manifestPath)
  let manifest: SrsManifestSubset & { workflow?: { tool?: string } }
  try {
    manifest = readManifestJson(manifestPath, 'spawn')
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }

  // How the project writes a ticket (#1575), read before any call: a field that does not hold is refused, never read as a number
  const style = readTicketKey(manifest)
  if (!style.ok) {
    io.stderr(`✗ spawn: ${style.issue}.\n  ${style.remediation}\n`)
    return 2
  }
  ticketKey = style.key
  for (const [flag, ticket] of [
    ['--ticket', options.ticket],
    ['--drafting-ticket', options.draftingTicket]
  ] as const) {
    if (ticket === undefined || isOwnTicket(ticket, ticketKey)) continue
    io.stderr(`✗ spawn: ${flag} must be ${expectedForm(ticketKey)} (got ${JSON.stringify(ticket)})\n`)
    return 2
  }
  const show = ticketWriter(ticketKey)

  // Two runs at once would each read a board without the tickets of the other, and create them twice (#1579)
  const lock = options.dryRun ? undefined : io.lock?.()
  if (lock && 'heldBy' in lock) {
    const { pid, files } = lock.heldBy
    io.stderr(`✗ spawn: another spawn may be running in this clone${pid === undefined ? '' : ` (process ${pid})`}.\n`)
    io.stderr(`  Nothing was created. Wait until it ends, then run the command again. If none runs, remove ${files.join(' and ')}\n`)
    return 10
  }
  if (lock && 'unwritable' in lock) io.stderr(`Notice: spawn could not write ${lock.unwritable}, so nothing stops a second spawn in this clone. Run one at a time.\n`)
  if (lock && 'release' in lock) onLock(lock.release)

  let adapter
  try {
    adapter = await createSrsAdapter(manifest)
    await adapter.init()
  } catch (error) {
    if (error instanceof SrsConfigError) {
      io.stderr(`✗ ${error.message}\n`)
      return error.code === 'missing' ? 3 : 4
    }
    const message = error instanceof Error ? error.message : String(error)
    io.stderr(`✗ spawn: adapter init failed — ${message}\n`)
    return 5
  }

  let epicPageId: string
  let epicTitle: string
  let mainSpecUrl: string | undefined
  try {
    const resolved = await adapter.resolveParent(options.epic)
    epicPageId = resolved.id
    epicTitle = resolved.name
    mainSpecUrl = resolved.url
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    io.stderr(`✗ spawn: could not resolve epic "${options.epic}" — ${message}\n`)
    return 6
  }

  let children: PageRef[]
  try {
    children = await adapter.listChildren(epicPageId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    io.stderr(`✗ spawn: listChildren failed — ${message}\n`)
    return 7
  }

  // The Story of the amendments made for a ticket (#1445): its own flow, which reads the FR pages
  // for the amendments they record and never touches the Stories of the version
  if (options.amendment) {
    return runAmendmentSpawn({ options, io, adapter, ticketKey, feature: { id: epicPageId, title: epicTitle, url: mainSpecUrl }, children })
  }

  if (children.length === 0) {
    io.stdout(`spawn: epic has no child pages — nothing to spawn\n`)
    return 0
  }

  // Classify by position, exactly as the inventory walk does: under a feature, a
  // page that is not an FR is a version. The level is never read from the title —
  // a version is called MVP, V1 or "v2 — Titre" depending on who wrote it.
  const versionCandidates = children.filter((child) => parseFrPageTitle(child.title) === null)

  let holderTitle = epicTitle
  let holderPageUrl = mainSpecUrl
  let holderPageId = epicPageId

  if (versionCandidates.length > 0) {
    // A feature carrying both loose FRs and version pages is ambiguous: spawning
    // would silently pick one shape over the other.
    if (versionCandidates.length < children.length) {
      io.stderr(`✗ spawn: « ${epicTitle} » mixes ${children.length - versionCandidates.length} loose FR page(s) with ${versionCandidates.length} version page(s).\n`)
      io.stderr(`  Those FRs belong to no version. Run 'sf srs normalize --feature <url>' first, then spawn a version.\n`)
      return 2
    }

    const selected = await selectVersion(adapter, versionCandidates, options.version, epicTitle, io)
    if (!selected) return 2

    holderTitle = `${epicTitle} - ${selected.version.title}`
    holderPageUrl = selected.version.url
    holderPageId = selected.version.id
    children = selected.frPages
  } else if (options.version) {
    io.stderr(`✗ spawn: « ${epicTitle} » is not versioned — it holds its FR pages directly, so --version has nothing to select.\n`)
    return 2
  }

  // Read before anything is created: the ticket bodies come from these pages, a dry run
  // shows them as they will be, and a page that cannot be read stops the run with nothing
  // created. Spawn used to read titles only, so every body kept its placeholders (#837).
  let featureContent: EpicPageContent
  let holderContent: EpicPageContent
  const frContents = new Map<string, FrPageContent>()
  try {
    featureContent = parseEpicPage(await adapter.fetchPage(epicPageId))
    holderContent = holderPageId === epicPageId ? featureContent : parseEpicPage(await adapter.fetchPage(holderPageId))
    for (const child of children) {
      if (parseFrPageTitle(child.title)) frContents.set(child.id, parseFrPage(await adapter.fetchPage(child.id), ticketKey))
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    io.stderr(`✗ spawn: could not read the SRS pages under « ${holderTitle} » — ${message}\n`)
    io.stderr(`  Nothing was created.\n`)
    return 7
  }

  // Never fabricate. At this point every child must be an FR: either the feature
  // holds them directly, or we descended into the selected version.
  const planned: PlannedCreation[] = []
  /** What each marker is worked out from again, once it is known which Stories are created (#1579). */
  const unmarked = new Map<PlannedCreation, { text: string; proposed: FreshStory }>()
  for (const child of children) {
    const parsed = parseFrPageTitle(child.title)
    if (!parsed) {
      io.stderr(`✗ spawn: page "${child.title}" under « ${holderTitle} » is neither an FR nor a version page.\n`)
      io.stderr(`  Nothing was created. Producing a ticket from a raw title is worse than failing: it looks planned and is empty.\n`)
      return 2
    }
    // The Story is worked out by the function `sf srs resync-story` uses again once the FR is amended (#1057), and carries
    // the marker that records what the SRS proposed, so a later re-sync can tell what the developer has written since
    const story = storySpecFromPages({
      fr: { id: parsed.id, title: parsed.title },
      page: frContents.get(child.id),
      feature: featureContent,
      frPageUrl: child.url,
      holderPageUrl,
      fallbackComplexity: options.complexity
    })
    const text = renderStoryTicketBody(story.spec)
    const proposed = freshStory(parsed.id, story)
    const item: PlannedCreation = { frId: parsed.id, title: story.title, frPageUrl: child.url, body: appendStoryMarker(text, markerOf(proposed)), complexity: story.complexity }
    planned.push(item)
    unmarked.set(item, { text, proposed })
  }

  const epicBodyOf = (): string => {
    // The version states what this Epic delivers; the feature, why, when the version does not
    const scope = holderContent.scope ?? featureContent.scope
    const scopeIncluded = [...(scope ? [scope] : []), ...holderContent.changes]
    const body = renderEpicTicketBody({
      epic: {
        title: holderTitle,
        parentPageId: epicPageId,
        urs: [],
        frs: planned.map((p) => ({ id: p.frId, title: p.title })),
        businessValue: holderContent.businessValue ?? featureContent.businessValue
      },
      epicPageUrl: holderPageUrl,
      frPages: planned.map((p) => ({ frId: p.frId, frTitle: p.title, pageUrl: p.frPageUrl })),
      scopeIncluded: scopeIncluded.length > 0 ? scopeIncluded : undefined,
      definitionOfDone: ['Every Story below is Done, its acceptance criteria met.']
    })
    return options.draftingTicket ? `${body}\n\n_Drafted in ${show(options.draftingTicket)}._` : body
  }

  // The board is read in every mode, plan or not: an FR whose canonical ticket already exists
  // is reused and never created a second time. Only the evidence plan was inspecting it, so a
  // plan-less run created every FR again, and could create the version Epic again too (#1037).
  // The read is read-only; everything below it that writes waits for a clean verdict.
  let decisions: FrDecision[]
  let adoptedEpic: string | undefined
  let decisionsHeading: string
  try {
    const requirements = planned.map((item) => ({ frId: item.frId, title: item.title, frPageUrl: item.frPageUrl }))
    const plan = options.reconciliationPlanPath ? loadReconciliationPlan(resolve(options.reconciliationPlanPath)) : undefined
    // Without --ticket the version Epic is the delivery parent, and spawn creates it below.
    // A re-run finds the one it created before — its body lists these FR pages — and adopts
    // it instead of a second one. The plan used to require --ticket outright (#855).
    const tickets = ownTickets(io.inspectTickets(options.ticket ?? null, requirements), ticketKey)
    adoptedEpic = options.ticket ? undefined : findVersionEpic(tickets, holderTitle, holderPageUrl)
    const parentTicket = options.ticket ?? adoptedEpic ?? null
    if (plan) {
      decisionsHeading = 'reconciliation'
      decisions = reconcileRequirements(requirements, plan, tickets, parentTicket).map((result) => ({
        frId: result.requirement.frId,
        action: result.action,
        ticket: result.ticket,
        summary: `${result.decision.classification} → ${result.action}${describeTicket(result.ticket)}${describeIgnored(result.ignored)}`
      }))
    } else {
      decisionsHeading = 'existing tickets'
      decisions = matchExistingTickets(requirements, tickets, parentTicket).map((match) => ({
        frId: match.requirement.frId,
        action: match.ticket ? 'reuse' : 'create',
        ticket: match.ticket,
        blocked: match.blocked,
        summary: describeMatch(match.ticket, match.blocked, match.ignored)
      }))
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const prefix = error instanceof ReconciliationError ? 'reconciliation blocked' : 'reconciliation preflight failed'
    io.stderr(`✗ spawn: ${prefix} — ${message}\n`)
    io.stderr(`  Nothing was created. Restore every evidence source or resolve the ambiguity, then retry.\n`)
    return 10
  }

  const parentLabel = options.ticket ? show(options.ticket) : adoptedEpic ? `the existing Epic ${show(adoptedEpic)} « ${holderTitle} »` : `a new Epic « ${holderTitle} »`
  // The header counts what is new against what already has a ticket, and the list names only
  // the Stories this run would create: a re-run after one FR was added plans one Story, not all
  // of them again (#986).
  const isNew = (frId: string): boolean => decisions.some((decision) => decision.frId === frId && decision.action === 'create' && !decision.blocked)
  const fresh = planned.filter((p) => isNew(p.frId))
  const present = decisions.filter((decision) => decision.ticket && !decision.blocked).length
  io.stdout(`spawn: Epic « ${holderTitle} » — ${planned.length} FR page(s): ${fresh.length} new, ${present} already ticketed; planning Story tickets under ${parentLabel}\n`)
  for (const p of fresh) {
    io.stdout(`  • ${p.frId} → ${p.title} (${p.frPageUrl}) — ${p.complexity ? `complexity ${p.complexity}` : 'no complexity'}\n`)
  }

  io.stdout(`  ${decisionsHeading}:\n`)
  for (const decision of decisions) {
    io.stdout(`    ${decision.frId}: ${decision.summary}\n`)
  }

  // Said after the whole table, so a preview names every FR that blocks, not only the first
  const blocked = decisions.filter((decision) => decision.blocked)
  if (blocked.length > 0) {
    for (const decision of blocked) io.stderr(`✗ spawn: reconciliation blocked — ${decision.blocked}\n`)
    io.stderr(`  Nothing was created. Resolve the ambiguity, then retry.\n`)
    return 10
  }

  // An Epic may span several releases, and only its delivery children carry one: an Epic that
  // already exists keeps the milestone it has, and --milestone scopes this run's Stories (#1119)
  const existingEpic = options.ticket ?? adoptedEpic
  if (options.milestone) {
    const joining = existingEpic ? 'the Stories of this run join it' : 'the new Epic and the Stories of this run join it'
    io.stdout(`  release: « ${options.milestone} » — created or reused; ${joining}\n`)
    if (existingEpic) io.stdout(`  Epic ${show(existingEpic)} keeps its milestone: an Epic may span several releases\n`)
  } else {
    // Said out loud rather than left to be discovered later. A version spawned
    // into no release is the state #542 exists to prevent, and the moment to
    // raise it is now — not when somebody asks what v1 contains.
    io.stdout(`  release: none — pass --milestone <name> to declare what these tickets ship in\n`)
  }

  // Every FR already delivered or superseded, and no Epic yet: creating one would put a
  // promise on the board that nothing is left to keep.
  if (!options.ticket && !adoptedEpic && decisions.every((decision) => decision.action === 'skip')) {
    io.stdout(`\nspawn: every FR of « ${holderTitle} » is delivered or superseded — no Epic and no Story to create.\n`)
    return 0
  }

  // The body of the Epic this run creates, if it creates one
  const epicBody = existingEpic ? undefined : epicBodyOf()

  // Every text goes past the ticket tool before anything is created: it may take no text that long, and what it gives back is what
  // the marker of a Story must match (#1579). An FR that already has its ticket asks for nothing.
  if (io.heldText) {
    const refused: string[] = []
    const held = io.heldText
    const check = (what: string, run: () => void): void => {
      try {
        run()
      } catch (error) {
        refused.push(`${what}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (epicBody !== undefined) check(`the Epic « ${holderTitle} »`, () => void held(epicBody))
    for (const item of fresh) {
      const { text, proposed } = unmarked.get(item)!
      check(item.frId, () => {
        item.body = heldStoryBody(text, proposed, held)
      })
    }
    if (refused.length > 0) {
      for (const line of refused) io.stderr(`✗ spawn: ${line}\n`)
      io.stderr(`  Nothing was created. If a text is too long, shorten its SRS page, then spawn again.\n`)
      return 2
    }
  }

  if (options.dryRun) {
    io.stdout(`\n[dry-run] No tickets created. Re-run without --dry-run to apply.\n`)
    return 0
  }

  // Before anything is created, so a failure here leaves an untouched board.
  // The reverse order would put tickets on a board that belongs to a release
  // nobody declared, which is worse than not spawning at all.
  if (options.milestone) {
    try {
      const { created } = io.ensureMilestone(options.milestone)
      io.stdout(`  ✓ milestone « ${options.milestone} » ${created ? 'created' : 'reused'}\n`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      io.stderr(`✗ spawn: could not create or reuse milestone "${options.milestone}" — ${message}\n`)
      io.stderr(`  Nothing was created.\n`)
      return 8
    }
  }

  // Without --ticket, spawn owns the Epic too. Creating it here is what turns the
  // `<feature> - <version>` convention from something the agent has to remember
  // into something the tool guarantees.
  let parentTicket = existingEpic
  if (!parentTicket) {
    // The body of the Epic links every FR page: one of them is enough to find it
    const epicMayExist = mayExistHint(null, planned[0])
    try {
      const { epicNumber, incomplete } = io.createEpic(holderTitle, epicBody ?? '', options.bypassReason)
      if (!epicNumber) {
        io.stderr(`✗ spawn: could not determine the new Epic number from create-epic output\n${epicMayExist}`)
        return 8
      }
      if (incomplete) {
        // Not adopted by a later run on its own: the step that failed may be the type an Epic is recognised by
        io.stderr(`✗ spawn: Epic ${show(epicNumber)} « ${holderTitle} » exists, but its creation did not finish — ${incomplete}\n`)
        io.stderr(`  No Story was created. Finish the step that failed, then spawn again with --ticket ${epicNumber}, or a second Epic could be created.\n`)
        return 8
      }
      parentTicket = epicNumber
      io.stdout(`  ✓ Epic ${show(epicNumber)} « ${holderTitle} »\n`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      io.stderr(`✗ spawn: failed to create the Epic — ${message}\n${epicMayExist}`)
      return 8
    }
  }

  const created: string[] = []
  // A run that was cut can leave a Story without its label. It may also have been taken off, so it is said and not written (#1579)
  const unlabelled = decisions.flatMap(({ action, frId, ticket }) => {
    const level = planned.find((item) => item.frId === frId)?.complexity
    return action === 'reuse' && ticket && lacksComplexity(ticket) && level ? [{ ticket: ticket.number, level }] : []
  })
  const complexityOf = new Map<string, Complexity | undefined>()
  const reused = decisions.filter((decision) => decision.action === 'reuse' && decision.ticket).map((decision) => decision.ticket!.number)
  // A reused ticket with no parent joins the delivery parent: it was counted, never linked
  for (const decision of decisions) {
    if (decision.action !== 'reuse' || !decision.ticket || decision.ticket.parentNumber) continue
    try {
      io.linkSubtask(parentTicket, decision.ticket.number)
      io.stdout(`  ↳ ${show(decision.ticket.number)} linked under ${show(parentTicket)}\n`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      io.stderr(`  ✗ could not link ${show(decision.ticket.number)} under ${show(parentTicket)}: ${message}\n`)
      return 8
    }
  }
  const actionable = planned.filter((item) => decisions.find((decision) => decision.frId === item.frId)?.action === 'create')
  for (const p of actionable) {
    let story: { childNumber: string; incomplete?: string }
    try {
      story = io.createSubtask(parentTicket, p.title, p.body, options.bypassReason)
    } catch (error) {
      try {
        const requirements = planned.map((item) => ({ frId: item.frId, title: item.title, frPageUrl: item.frPageUrl }))
        const candidates: ExistingSrsTicket[] = ownTickets(io.inspectTickets(parentTicket, requirements), ticketKey)
        const expected = canonicalSrsIdentity(p.frPageUrl)
        // An amendment Story links the page too, and is not the FR's Story (#1445)
        const recovered = candidates.filter((ticket) => !isClosedAsNotPlanned(ticket) && !isAmendmentTicket(ticket) && ticket.srsLinks.some((link) => canonicalSrsIdentity(link) === expected))
        if (recovered.length === 1 && (!recovered[0].parentNumber || recovered[0].parentNumber === parentTicket)) {
          if (!recovered[0].parentNumber) io.linkSubtask(parentTicket, recovered[0].number)
          io.stdout(`  ↻ ${p.frId} → ${show(recovered[0].number)} recovered after an uncertain create response\n`)
          reused.push(recovered[0].number)
          if (lacksComplexity(recovered[0]) && p.complexity) unlabelled.push({ ticket: recovered[0].number, level: p.complexity })
          continue
        }
      } catch {
        // The original failure remains the useful diagnostic. Recovery is a
        // best-effort read; it never permits a second blind create.
      }
      const message = error instanceof Error ? error.message : String(error)
      io.stderr(`  ✗ failed to create ${p.frId}: ${message}\n${mayExistHint(parentTicket, p)}`)
      return 8
    }
    const { childNumber, incomplete } = story
    if (!childNumber) {
      io.stderr(`  ✗ ${p.frId}: could not determine new ticket number from create-subtask output\n${mayExistHint(parentTicket, p)}`)
      return 8
    }
    if (incomplete) {
      // The Story exists: its link is made again, which changes nothing when it was made, and the run goes on with it
      const refusal = finishStory(io, parentTicket, childNumber, incomplete, show)
      if (refusal) {
        io.stderr(`  ✗ ${p.frId}: ${refusal}`)
        return 8
      }
    }
    io.stdout(`  ✓ ${p.frId} → ${show(childNumber)}\n`)
    created.push(childNumber)
    complexityOf.set(childNumber, p.complexity)
  }

  io.stdout(`\nspawn: created ${created.length}, reused ${reused.length}, skipped ${planned.length - created.length - reused.length} Story ticket(s) under ${show(parentTicket)}.\n`)

  // The board is where the lifecycle reads a ticket's status: a ticket missing from it can
  // never leave Backlog through `update-status` (#836). Reused Stories keep their status; one
  // on the board with no status gets Backlog, and the summary states what the board holds (#1118).
  const toBoard = [...new Set([parentTicket, ...reused, ...created])]
  const boarded: string[] = []
  const boardStatuses = new Map<string, number>()
  const statusSet: string[] = []
  for (const ticket of toBoard) {
    try {
      const placement = io.addToProject(ticket)
      boarded.push(ticket)
      boardStatuses.set(placement.status, (boardStatuses.get(placement.status) ?? 0) + 1)
      if (placement.action === 'status-set') statusSet.push(ticket)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      io.stderr(`\n✗ spawn: ${show(ticket)} could not join the project board — ${message}\n`)
      io.stderr(`  The tickets exist. ${boarded.length} of ${toBoard.length} are on the board: ${boarded.map(show).join(', ') || 'none'}\n`)
      io.stderr(`  Finish with: workflow-cli.sh add-to-project <ticket> --status Backlog${options.milestone ? `, then workflow-cli.sh milestone assign <ticket> "${options.milestone}"` : ''}\n`)
      return 9
    }
  }
  const byStatus = [...boardStatuses.entries()].sort(([, a], [, b]) => b - a).map(([status, count]) => `${count} in ${status}`)
  io.stdout(`spawn: ${boarded.length} ticket(s) on the project board: ${byStatus.join(', ')}.\n`)
  if (statusSet.length > 0) {
    io.stdout(`spawn: ${statusSet.length} ticket(s) were on the board with no status and are now in Backlog: ${statusSet.map(show).join(', ')}\n`)
  }

  // A Story leaves Backlog only with a complexity label; the FR page states it, else
  // --complexity does, else the Story is named here rather than found by the guard (#901)
  const untagged: string[] = []
  for (const ticket of created) {
    const level = complexityOf.get(ticket)
    if (!level) {
      untagged.push(ticket)
      continue
    }
    try {
      io.setComplexity(ticket, level)
    } catch (error) {
      io.stderr(`  ✗ ${show(ticket)}: complexity ${level} not set — ${error instanceof Error ? error.message : String(error)}\n`)
      untagged.push(ticket)
    }
  }
  if (untagged.length > 0) {
    io.stdout(
      `spawn: ${untagged.length} Story ticket(s) without a complexity — tag each before it leaves Backlog: workflow-cli.sh retag <ticket> <${COMPLEXITIES.join('|')}>: ${untagged.map(show).join(', ')}\n`
    )
  } else if (created.length > 0) {
    io.stdout(`spawn: every created Story carries its complexity.\n`)
  }
  if (unlabelled.length > 0) {
    io.stdout(`spawn: ${unlabelled.length} Story ticket(s) that already existed have no complexity label. Set the one of the SRS with:\n`)
    for (const { ticket, level } of unlabelled) io.stdout(`  workflow-cli.sh retag ${ticket} ${level}\n`)
  }

  if (options.milestone) {
    // An Epic this run creates joins too: a milestone read after the release should show the
    // grouping that composed it, not a flat list of Stories. It closes on its own when its
    // children do, so it never holds the percentage back. An Epic that already existed keeps
    // its milestone: its earlier Stories stay in their own release (#1119).
    const toAssign = [...new Set([...(existingEpic ? [] : [parentTicket]), ...reused, ...created])]
    const assigned: string[] = []
    for (const ticket of toAssign) {
      try {
        io.assignMilestone(ticket, options.milestone)
        assigned.push(ticket)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        io.stderr(`\n✗ spawn: ${show(ticket)} could not join « ${options.milestone} » — ${message}\n`)
        io.stderr(`  The tickets exist. ${assigned.length} of ${toAssign.length} joined the release: ${assigned.map(show).join(', ') || 'none'}\n`)
        io.stderr(`  Finish with: workflow-cli.sh milestone assign <ticket> "${options.milestone}"\n`)
        return 9
      }
    }
    io.stdout(`spawn: ${assigned.length} ticket(s) joined « ${options.milestone} ».\n`)
    if (existingEpic) io.stdout(`spawn: Epic ${show(existingEpic)} keeps its milestone.\n`)

    // Last because it is the only step that is idempotent on its own, so it is
    // the safe one to be retried by a re-run.
    if (holderPageUrl) {
      try {
        io.associateMilestone(options.milestone, holderPageUrl)
        io.stdout(`spawn: « ${options.milestone} » carries ${holderPageUrl}\n`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        io.stderr(`\n✗ spawn: could not link ${holderPageUrl} to « ${options.milestone} » — ${message}\n`)
        io.stderr(`  Tickets and milestone are correct; only the SRS link is missing.\n`)
        io.stderr(`  Finish with: workflow-cli.sh milestone associate "${options.milestone}" ${holderPageUrl}\n`)
        return 9
      }
    }
  }

  return 0
}

if (require.main === module) {
  runFromCommandLine(
    'spawn',
    (argv) => runSpawn(parseArgs(argv)),
    'Usage: spawn.ts --epic <page-url-or-id> [--ticket <ticket-number>] [--version <title-url-or-id>] [--milestone <name>] [--complexity <bug|low|medium|complex>] [--reconciliation-plan <path>] [--drafting-ticket <n>] [--dry-run] [--manifest <path>] [--bypass-reason <text>]'
  )
}
