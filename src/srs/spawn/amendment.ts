import { AcChange, readAcEntries } from '../../builders/srs/acceptance-criteria'
import { ticketRefsOf } from '../../builders/srs/templates/pages/epic.tpl'
import { changeOfLine, FrChangeRecord } from '../../builders/srs/templates/pages/fr.tpl'
import { amendmentStoryTitle, renderAmendmentStoryBody } from '../../builders/srs/templates/tickets/story.tpl'
import { ownTickets, ticketWriter } from '../../builders/srs/ticket-refs'
import { AmendmentStoryFr, COMPLEXITIES, Complexity, PageRef, SrsAdapter } from '../../builders/srs/types'
import { showTicket, TicketKeyStyle } from '../../workflow/ticket-key'
import type { SpawnIO, SpawnOptions } from '../bin/spawn'
import { samePage } from '../page-key'
import { parseFrPageTitle } from '../tree/fr-title'
import { finishStory, mayExistHint } from './creation'
import { FrPageContent, parseEpicPage, parseFrPage } from './page-content'
import { canonicalSrsIdentity, ExistingSrsTicket, isClosedAsNotPlanned, lacksComplexity, MAINTAINER_ASSOCIATIONS, ReconciliationRequirement } from './reconciliation'

// `spawn --amendment` (#1445): the Story of an `srs:update` ticket. The FRs amended for the ticket
// keep the Story they were spawned with, whose body holds the text they had then; one Story, under the
// Epic of the version that records the change, says what to deliver now. The evidence comes from the
// SRS alone: an FR is amended for the ticket when its page holds a `Changed for #N` line, which
// `update-fr` writes with its `ticket`. The Story is found again by the marker of its body, so a re-run
// reuses it, and no FR matching ever mistakes it for the Story of an FR it links.

export interface AmendmentRun {
  options: SpawnOptions
  io: SpawnIO
  adapter: SrsAdapter
  /** How the project writes a ticket (`workflow.ticketKey`). */
  ticketKey: TicketKeyStyle
  feature: { id: string; title: string; url?: string }
  /** The pages under the feature: its version pages, or its FR pages when it holds them directly. */
  children: PageRef[]
}

/** What stops the run, with the exit code the caller returns: every step that reads or checks throws it before anything is written. */
class Refusal extends Error {
  constructor(
    readonly code: number,
    readonly lines: string[]
  ) {
    super(lines[0])
  }
}

interface FrSource {
  page: PageRef
  id: string
  title: string
  /** The version page the FR is listed under; absent when the feature holds its FRs directly. */
  version?: PageRef
}

interface AmendedFr extends FrSource {
  content: FrPageContent
  records: FrChangeRecord[]
}

function isDone(ticket: ExistingSrsTicket): boolean {
  return ticket.state === 'CLOSED' || (ticket.boardStatus ?? '').trim().toLowerCase() === 'done'
}

/** The Story of an amendment is created for an SRS ticket whose pages say so: it never needs another reason to skip the SRS gate. */
const AMENDMENT_BYPASS_REASON = 'spawned-from-srs'

/**
 * Whether a ticket that carries the amendment marker belongs to the board. The repository may be public and
 * the marker is plain text, so a ticket is adopted as the amendment Story only when a maintainer wrote it, or
 * the project board or an Epic of the version already holds it: someone who can write there put it there.
 */
function isTrusted(candidate: ExistingSrsTicket, epicNumbers: Set<string>): boolean {
  if (MAINTAINER_ASSOCIATIONS.has((candidate.authorAssociation ?? '').toUpperCase())) return true
  if (candidate.boardStatus !== null && candidate.boardStatus !== undefined) return true
  return candidate.parentNumber !== null && epicNumbers.has(candidate.parentNumber)
}

/**
 * The Epics of a holder (a version, or a feature that holds its FRs directly), open or Done: found by the
 * holder page link their body carries, which survives a page renamed since, then by their title. Several
 * on the link are told apart by the title, as the spawn of a version does.
 */
function holderEpics(tickets: ExistingSrsTicket[], holderTitle: string, holderPageUrl: string | undefined): ExistingSrsTicket[] {
  const epics = tickets.filter((ticket) => ticket.issueType?.toLowerCase() === 'sf-epic' && !isClosedAsNotPlanned(ticket))
  const titled = (epic: ExistingSrsTicket): boolean => epic.title.trim() === holderTitle.trim()
  if (holderPageUrl) {
    const page = canonicalSrsIdentity(holderPageUrl)
    const linked = epics.filter((epic) => epic.srsLinks.some((link) => canonicalSrsIdentity(link) === page))
    const adopted = linked.length > 1 && linked.some(titled) ? linked.filter(titled) : linked
    if (adopted.length > 0) return adopted
  }
  return epics.filter(titled)
}

function matchVersion(versions: PageRef[], requested: string): PageRef | undefined {
  const needle = requested.trim().toLowerCase()
  return versions.find((version) => version.title.trim().toLowerCase() === needle || version.id === requested || version.url === requested || samePage(version.id, requested))
}

function listVersions(versions: PageRef[]): string[] {
  return versions.map((version) => `    ${version.title}${' '.repeat(Math.max(1, 36 - version.title.length))}${version.url}`)
}

function highest(levels: Array<Complexity | undefined>): Complexity | undefined {
  const known = levels.filter((level): level is Complexity => level !== undefined)
  return known.sort((a, b) => COMPLEXITIES.indexOf(b) - COMPLEXITIES.indexOf(a))[0]
}

function uniqueChanges(changes: AcChange[]): AcChange[] {
  const seen = new Set<string>()
  return changes.filter((change) => {
    const key = `${change.id}|${change.kind}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The FR pages the feature lists, with the version each sits under: the pool the amendments are looked for in. */
async function listFrPages(adapter: SrsAdapter, children: PageRef[], versioned: boolean): Promise<FrSource[]> {
  const sources: FrSource[] = []
  const add = (page: PageRef, version?: PageRef): void => {
    const parsed = parseFrPageTitle(page.title)
    if (parsed) sources.push({ page, id: parsed.id, title: parsed.title, version })
  }
  try {
    if (versioned) {
      for (const version of children) for (const page of await adapter.listChildren(version.id)) add(page, version)
    } else {
      for (const page of children) add(page)
    }
  } catch (error) {
    throw new Refusal(7, [`✗ spawn: listChildren failed — ${messageOf(error)}`])
  }
  return sources
}

/** The FRs named by `--fr`, each found once; every FR when none is named. */
function narrow(sources: FrSource[], wanted: string[], featureTitle: string): FrSource[] {
  if (wanted.length === 0) return sources
  const chosen: FrSource[] = []
  for (const id of wanted) {
    const found = sources.filter((source) => source.id.toUpperCase() === id)
    if (found.length === 0) throw new Refusal(2, [`✗ spawn: ${id} is not an FR page under « ${featureTitle} ».`])
    if (found.length > 1) {
      const where = found.map((source) => `« ${source.version?.title ?? 'no version'} »`).join(', ')
      throw new Refusal(2, [`✗ spawn: ${id} is the id of ${found.length} FR pages (${where}): the amendment cannot be told apart. Nothing was created.`])
    }
    if (!chosen.includes(found[0])) chosen.push(found[0])
  }
  return chosen
}

/** Reads the candidates' pages and keeps those that record an amendment for the ticket. */
async function readAmended(adapter: SrsAdapter, candidates: FrSource[], ticket: string, key: TicketKeyStyle, named: boolean, featureTitle: string): Promise<AmendedFr[]> {
  const show = ticketWriter(key)
  const amended: AmendedFr[] = []
  const unrecorded: string[] = []
  try {
    for (const source of candidates) {
      const content = parseFrPage(await adapter.fetchPage(source.page.id), key)
      const records = content.changes.filter((record) => record.ticket === ticket)
      if (records.length > 0) amended.push({ ...source, content, records })
      else unrecorded.push(source.id)
    }
  } catch (error) {
    throw new Refusal(7, [`✗ spawn: could not read the SRS pages under « ${featureTitle} » — ${messageOf(error)}`, '  Nothing was created.'])
  }
  if (named && unrecorded.length > 0) {
    throw new Refusal(2, [
      `✗ spawn: ${unrecorded.join(', ')} ${unrecorded.length === 1 ? 'has' : 'have'} no "Changed for ${show(ticket)}" line on ${unrecorded.length === 1 ? 'its page' : 'their pages'}.`,
      `  An FR is spawned for an amendment once the SRS records it: apply an update-fr patch with "ticket": "${ticket}" (and "changes": {} with a "change" to record one already applied). Nothing was created.`
    ])
  }
  if (amended.length === 0) {
    throw new Refusal(2, [
      `✗ spawn: no FR page of « ${featureTitle} » records an amendment for ${show(ticket)} (no "Changed for ${show(ticket)}" line).`,
      `  Record each amendment with an update-fr patch carrying "ticket": "${ticket}", then spawn again. Nothing was created.`
    ])
  }
  return amended.sort((a, b) => a.id.localeCompare(b.id))
}

/** An FR id inside a line of text. */
const FR_ID_IN_TEXT = /\bFR-(?:[A-Za-z0-9]+-)+[0-9]+\b/gi

/** What the version pages say of the ticket: the versions whose "What changed" ends a line with `(#N)`, and the FR ids those lines name. */
interface VersionRecords {
  recorded: PageRef[]
  frIds: Set<string>
  /** True when a line of the ticket names no FR id, so the lines cannot say which FR pages to read. */
  unnamed: boolean
}

/**
 * Reads the version pages before any FR page: their `(#N)` lines name the FRs amended for the ticket, so
 * only those pages need reading (a feature of 48 FRs costs a handful of reads, not 48).
 */
async function readVersionRecords(adapter: SrsAdapter, versions: PageRef[], ticket: string, key: TicketKeyStyle, featureTitle: string): Promise<VersionRecords> {
  const records: VersionRecords = { recorded: [], frIds: new Set(), unnamed: false }
  try {
    for (const version of versions) {
      const lines = parseEpicPage(await adapter.fetchPage(version.id)).changes.filter((line) => ticketRefsOf(line, key).includes(ticket))
      if (lines.length === 0) continue
      records.recorded.push(version)
      for (const line of lines) {
        const ids = line.match(FR_ID_IN_TEXT) ?? []
        if (ids.length === 0) records.unnamed = true
        for (const id of ids) records.frIds.add(id.toUpperCase())
      }
    }
  } catch (error) {
    throw new Refusal(7, [`✗ spawn: could not read the version pages of « ${featureTitle} » — ${messageOf(error)}`, '  Nothing was created.'])
  }
  return records
}

/**
 * The FR pages to read for the ticket. An FR named by `--fr` is read; otherwise the FRs the version lines
 * name. When no version lists the ticket (or one of its lines names no FR), nothing narrows the search and
 * every FR page is read: an FR amended with `versionPageId` may sit under an older version than its line.
 */
function candidatesFor(pool: FrSource[], wanted: string[], records: VersionRecords | undefined): FrSource[] {
  if (wanted.length > 0 || !records || records.recorded.length === 0 || records.unnamed) return pool
  const named = pool.filter((source) => records.frIds.has(source.id.toUpperCase()))
  return named.length > 0 ? named : pool
}

/**
 * The version whose Epic holds the Story: the one named by `--version`, else the one whose "What changed"
 * ends a line with `(#N)`, else the version every amended FR belongs to. One run makes one Story under one
 * Epic, so FRs amended on different versions are refused.
 */
function selectVersion(records: VersionRecords, amended: AmendedFr[], reference: string, requested: PageRef | undefined): PageRef {
  if (requested) return requested
  const { recorded } = records
  const hint = `  One run makes one Story under one Epic: pass --version <title> to choose the version whose Epic holds it.`
  if (recorded.length === 1) return recorded[0]
  if (recorded.length > 1) throw new Refusal(2, [`✗ spawn: the change for ${reference} is recorded on several versions (${recorded.map((v) => `« ${v.title} »`).join(', ')}).`, hint])
  // No version lists the ticket: the FRs' own versions decide, and must agree
  const own = new Map(amended.flatMap((entry) => (entry.version ? [[entry.version.id, entry.version] as const] : [])))
  if (own.size === 1) return [...own.values()][0]
  throw new Refusal(2, [
    `✗ spawn: the FRs amended for ${reference} belong to ${own.size} versions (${[...own.values()].map((v) => `« ${v.title} »`).join(', ')}) and no version lists (${reference}).`,
    hint
  ])
}

function refusalOf(error: unknown): Refusal | undefined {
  return error instanceof Refusal ? error : undefined
}

export async function runAmendmentSpawn(run: AmendmentRun): Promise<number> {
  try {
    return await spawnAmendment(run)
  } catch (error) {
    const refusal = refusalOf(error)
    if (!refusal) throw error
    for (const line of refusal.lines) run.io.stderr(`${line}\n`)
    return refusal.code
  }
}

async function spawnAmendment({ options, io, adapter, ticketKey, feature, children }: AmendmentRun): Promise<number> {
  const show = ticketWriter(ticketKey)
  const ticket = options.draftingTicket
  if (!ticket) throw new Refusal(2, ['✗ spawn: --amendment needs --drafting-ticket <n>, the ticket the amendments are made for.'])
  if (options.reconciliationPlanPath) {
    throw new Refusal(2, ['✗ spawn: --reconciliation-plan does not apply to --amendment: an amendment reconciles nothing, it follows what the FR pages record.'])
  }
  const versioned = children.some((child) => parseFrPageTitle(child.title) === null)
  // As a version spawn does: loose FRs beside version pages belong to no version, so the amendment has no Epic to join
  if (versioned && children.some((child) => parseFrPageTitle(child.title) !== null)) {
    throw new Refusal(2, [
      `✗ spawn: « ${feature.title} » mixes loose FR page(s) with version page(s).`,
      "  Those FRs belong to no version. Run 'sf srs normalize --feature <url>' first, then spawn the amendment."
    ])
  }
  if (!versioned && options.version) {
    throw new Refusal(2, [`✗ spawn: « ${feature.title} » is not versioned — it holds its FR pages directly, so --version has nothing to select.`])
  }

  const sources = await listFrPages(adapter, children, versioned)
  const wanted = (options.frIds ?? []).map((id) => id.toUpperCase())
  const pool = narrow(sources, wanted, feature.title)

  // The version pages come first: their (#N) lines name the amended FRs, and only those pages are then read
  let requested: PageRef | undefined
  if (versioned && options.version) {
    requested = matchVersion(children, options.version)
    if (!requested) throw new Refusal(2, [`✗ spawn: no version "${options.version}" under « ${feature.title} ». Available:`, '', ...listVersions(children)])
  }
  // Every version is read, --version or not: the Story covers the FRs amended for the ticket on any of them
  const records = versioned ? await readVersionRecords(adapter, children, ticket, ticketKey, feature.title) : undefined
  const amended = await readAmended(adapter, candidatesFor(pool, wanted, records), ticket, ticketKey, wanted.length > 0, feature.title)

  const version = records ? selectVersion(records, amended, show(ticket), requested) : undefined
  const holderTitle = version ? `${feature.title} - ${version.title}` : feature.title
  const holderPageUrl = version?.url ?? feature.url

  // Only the amended FRs are searched for on the board: the Epic is found by the page link its body carries, which lists them all
  const requirementOf = (source: FrSource): ReconciliationRequirement => ({ frId: source.id, title: `${source.id}: ${source.title}`, frPageUrl: source.page.url })
  const requirements = amended.map(requirementOf)
  let tickets: ExistingSrsTicket[]
  let parentRecord: ExistingSrsTicket | undefined
  try {
    const inspected = ownTickets(io.inspectTickets(options.ticket ?? null, requirements, { withParent: Boolean(options.ticket) }), ticketKey)
    parentRecord = inspected.find((candidate) => candidate.isParent)
    tickets = inspected.filter((candidate) => !candidate.isParent)
  } catch (error) {
    throw new Refusal(10, [`✗ spawn: reconciliation preflight failed — ${messageOf(error)}`, '  Nothing was created. Restore every evidence source or resolve the ambiguity, then retry.'])
  }

  const epics = holderEpics(tickets, holderTitle, holderPageUrl)
  // The repository may be public: a ticket that merely carries the marker is adopted only when it belongs to the board's own
  const epicNumbers = new Set([...epics.map((epic) => epic.number), ...(options.ticket ? [options.ticket] : [])])
  const marked = tickets.filter((candidate) => candidate.amends === ticket && !isClosedAsNotPlanned(candidate))
  const stories = marked.filter((candidate) => isTrusted(candidate, epicNumbers))
  const ignored = marked.filter((candidate) => !isTrusted(candidate, epicNumbers))
  if (stories.length > 1) {
    throw new Refusal(10, [
      `✗ spawn: reconciliation blocked — ${stories.map((story) => showTicket(story.number)).join(', ')} all amend ${show(ticket)}.`,
      '  Keep one and close the others as not planned, then retry. Nothing was created.'
    ])
  }
  const existing = stories[0]

  const open = epics.filter((epic) => !isDone(epic))
  const done = epics.filter(isDone)
  if (!options.ticket && open.length > 1) {
    throw new Refusal(10, [`✗ spawn: « ${holderTitle} » has several open Epics (${open.map((epic) => showTicket(epic.number)).join(', ')}); pass --ticket <n> to choose one`, '  Nothing was created.'])
  }
  const doneEpic = (what: string): Refusal =>
    new Refusal(10, [
      `✗ spawn: ${what}: spawn never reopens an Epic.`,
      `  Two ways out: pass --ticket <open epic> to hang the amendment Story under another Epic, or record the change on a later version (update-fr with "versionPageId" and "ticket": "${ticket}") and spawn that version. Nothing was created.`
    ])
  let parent = options.ticket ?? open[0]?.number
  if (existing?.parentNumber) {
    if (parent && parent !== existing.parentNumber) {
      throw new Refusal(10, [
        `✗ spawn: reconciliation blocked — ${show(ticket)} is amended by ${showTicket(existing.number)}, which already belongs to parent ${showTicket(existing.parentNumber)}; it will not be reparented implicitly.`,
        '  Nothing was created.'
      ])
    }
    // The Story already hangs where it belongs, a Done Epic included: there is nothing to create or link there
    parent = existing.parentNumber
  } else if (options.ticket && parentRecord && isDone(parentRecord)) {
    // --ticket names the Epic the Story would be created or linked under
    throw doneEpic(`Epic ${show(options.ticket)}, the one --ticket names, is Done`)
  }
  if (!parent) {
    if (done.length > 0) throw doneEpic(`the Epic of « ${holderTitle} » is Done (${done.map((epic) => showTicket(epic.number)).join(', ')})`)
    throw new Refusal(10, [
      `✗ spawn: « ${holderTitle} » has no Epic on the board: its FRs were never spawned, so their Stories will carry the amended text.`,
      '  Spawn the version first, or pass --ticket <epic> to hang the amendment Story under an Epic that exists. Nothing was created.'
    ])
  }

  const entries: AmendmentStoryFr[] = amended.map((entry) => ({
    fr: { id: entry.id, title: entry.title, description: entry.content.description },
    frPageUrl: entry.page.url,
    changes: [...new Set(entry.records.map((record) => record.change))],
    acceptanceCriteria: readAcEntries(entry.content.acceptanceCriteria).map((ac) => ({ id: ac.id, text: ac.text.slice(ac.prefix.length).trim() || ac.text })),
    acChanges: uniqueChanges(entry.records.flatMap((record) => record.acChanges))
  }))
  const title = amendmentStoryTitle(
    ticket,
    entries.map((entry) => entry.fr.id)
  )
  const body = renderAmendmentStoryBody({ ticket, frs: entries, mainSpecUrl: holderPageUrl })
  const complexity = options.complexity ?? highest(amended.map((entry) => entry.content.complexity))
  // Before anything is created, a dry run included: the ticket tool may take no text that long (#1579)
  if (!existing && io.heldText) {
    try {
      io.heldText(body)
    } catch (error) {
      throw new Refusal(2, [`✗ spawn: the amendment Story: ${messageOf(error)}`, '  Nothing was created. Amend fewer FRs in one run with --fr, or shorten their pages, then spawn again.'])
    }
  }
  const notCovered = existing ? amended.filter((entry) => !existing.srsLinks.some((link) => canonicalSrsIdentity(link) === canonicalSrsIdentity(entry.page.url))) : []

  io.stdout(`spawn: amendment for ${show(ticket)} — « ${holderTitle} » — ${amended.length} FR page(s) amended; planning one Story under Epic ${show(parent)}\n`)
  for (const entry of amended) {
    io.stdout(`  • ${entry.id} — ${entry.records.map((record) => changeOfLine(record.line, ticketKey)).join('; ')} (${entry.page.url})\n`)
  }
  io.stdout(
    `  amendment Story: ${existing ? `exists ${showTicket(existing.number)}${existing.state === 'CLOSED' ? ' (closed)' : ''}, skipped${existing.parentNumber ? '' : ' (linked under the Epic)'}` : `new « ${title} » — ${complexity ? `complexity ${complexity}` : 'no complexity'}`}\n`
  )
  for (const stranger of ignored) {
    io.stdout(
      `  ! ${showTicket(stranger.number)} carries the amendment marker of ${show(ticket)} but no maintainer wrote it, the board does not hold it and no Epic of this version holds it: ignored, never adopted. Close it as not planned.\n`
    )
  }
  for (const entry of notCovered) {
    io.stdout(
      `  ! ${entry.id} is amended for ${show(ticket)} but ${showTicket(existing!.number)} does not list its page: the body keeps the text it was spawned with, so add the FR to it by hand (\`sf srs resync-story\` re-syncs the Story spawned from an FR, not the Story of an amendment).\n`
    )
  }
  if (options.milestone) io.stdout(`  release: « ${options.milestone} » — created or reused; the amendment Story joins it (Epic ${show(parent)} keeps its milestone)\n`)
  else io.stdout(`  release: none — pass --milestone <name> to declare what this Story ships in\n`)

  if (options.dryRun) {
    io.stdout(`\n[dry-run] No tickets created. Re-run without --dry-run to apply.\n`)
    return 0
  }

  // Before anything is created, so a failure here leaves an untouched board
  if (options.milestone) {
    try {
      const { created } = io.ensureMilestone(options.milestone)
      io.stdout(`  ✓ milestone « ${options.milestone} » ${created ? 'created' : 'reused'}\n`)
    } catch (error) {
      io.stderr(`✗ spawn: could not create or reuse milestone "${options.milestone}" — ${messageOf(error)}\n`)
      io.stderr(`  Nothing was created.\n`)
      return 8
    }
  }

  let story = ''
  let created = false
  let reused = existing
  if (existing) {
    story = existing.number
    if (!existing.parentNumber) {
      try {
        io.linkSubtask(parent, story)
        io.stdout(`  ↳ ${show(story)} linked under ${show(parent)}\n`)
      } catch (error) {
        io.stderr(`  ✗ could not link ${show(story)} under ${show(parent)}: ${messageOf(error)}\n`)
        return 8
      }
    }
  } else {
    // The body of the Story links every amended page: one of them is enough to find it
    const mayExist = mayExistHint(parent, requirements[0])
    let answer: { childNumber: string; incomplete?: string } | undefined
    try {
      answer = io.createSubtask(parent, title, body, AMENDMENT_BYPASS_REASON)
    } catch (error) {
      // An uncertain create response is recovered from the board: the marker finds the Story, and a second blind create never happens
      const recovered = recoverStory(io, parent, requirements, ticket, ticketKey)
      if (!recovered) {
        io.stderr(`  ✗ failed to create the amendment Story: ${messageOf(error)}\n${mayExist}`)
        return 8
      }
      story = recovered.number
      reused = recovered
      io.stdout(`  ↻ ${show(story)} recovered after an uncertain create response\n`)
      if (!recovered.parentNumber) {
        try {
          io.linkSubtask(parent, story)
          io.stdout(`  ↳ ${show(story)} linked under ${show(parent)}\n`)
        } catch (linkError) {
          io.stderr(`  ✗ could not link ${show(story)} under ${show(parent)}: ${messageOf(linkError)}\n`)
          return 8
        }
      }
    }
    if (answer) {
      if (!answer.childNumber) {
        io.stderr(`  ✗ could not determine the new ticket number from create-subtask output\n${mayExist}`)
        return 8
      }
      story = answer.childNumber
      created = true
      const refusal = answer.incomplete ? finishStory(io, parent, story, answer.incomplete, show) : undefined
      if (refusal) {
        io.stderr(`  ✗ ${refusal}`)
        return 8
      }
    }
  }
  io.stdout(`\nspawn: ${created ? 'created' : 'reused'} the amendment Story ${show(story)} under ${show(parent)}.\n`)

  try {
    const placement = io.addToProject(story)
    io.stdout(`spawn: ${show(story)} is on the project board in ${placement.status}.\n`)
  } catch (error) {
    io.stderr(`\n✗ spawn: ${show(story)} could not join the project board — ${messageOf(error)}\n`)
    io.stderr(
      `  The ticket exists. Finish with: workflow-cli.sh add-to-project ${story} --status Backlog${options.milestone ? `, then workflow-cli.sh milestone assign ${story} "${options.milestone}"` : ''}\n`
    )
    return 9
  }

  if (created) {
    if (complexity) {
      try {
        io.setComplexity(story, complexity)
        io.stdout(`spawn: the Story carries its complexity (${complexity}).\n`)
      } catch (error) {
        io.stderr(`  ✗ ${show(story)}: complexity ${complexity} not set — ${messageOf(error)}\n`)
        io.stdout(`spawn: ${show(story)} has no complexity — tag it before it leaves Backlog: workflow-cli.sh retag ${story} <${COMPLEXITIES.join('|')}>\n`)
      }
    } else {
      io.stdout(`spawn: ${show(story)} has no complexity — tag it before it leaves Backlog: workflow-cli.sh retag ${story} <${COMPLEXITIES.join('|')}>\n`)
    }
  } else if (reused && lacksComplexity(reused) && complexity) {
    // A run that was cut can leave it without its label. It may also have been taken off, so it is said and not written (#1579)
    io.stdout(`spawn: ${show(story)} already existed and has no complexity label. Set the one of the SRS with: workflow-cli.sh retag ${story} ${complexity}\n`)
  }

  // Only the Story joins the release: the Epic may span several, and keeps the milestone it has
  if (options.milestone) {
    try {
      io.assignMilestone(story, options.milestone)
      io.stdout(`spawn: ${show(story)} joined « ${options.milestone} ». Epic ${show(parent)} keeps its milestone.\n`)
    } catch (error) {
      io.stderr(`\n✗ spawn: ${show(story)} could not join « ${options.milestone} » — ${messageOf(error)}\n`)
      io.stderr(`  The ticket exists. Finish with: workflow-cli.sh milestone assign ${story} "${options.milestone}"\n`)
      return 9
    }
  }
  return 0
}

/** The one Story that amends the ticket, under the parent or none, when a create response was lost. A Story just created is recognised by who wrote it, as it holds no parent or board status yet. */
function recoverStory(io: SpawnIO, parent: string, requirements: ReconciliationRequirement[], ticket: string, key: TicketKeyStyle): ExistingSrsTicket | undefined {
  try {
    const found = ownTickets(io.inspectTickets(parent, requirements), key).filter(
      (candidate) => candidate.amends === ticket && !isClosedAsNotPlanned(candidate) && isTrusted(candidate, new Set([parent]))
    )
    return found.length === 1 && (!found[0].parentNumber || found[0].parentNumber === parent) ? found[0] : undefined
  } catch {
    // The original failure remains the useful diagnostic: recovery is a best-effort read, never a licence for a second blind create
    return undefined
  }
}
