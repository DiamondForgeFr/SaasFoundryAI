import { plural } from '../../../ci/usage-core'
import type { ClassifiedAdvisory, ClassifyAnswer } from '../contract'
import { clean } from '../text'
import { showTicket } from '../../../workflow/ticket-key'
import { BoardError, type CloseMode, type TicketBoard } from './board'
import { holdsAddition, holdsDamagedListing, MARKER_NEEDLE, MAX_ADVISORIES, MAX_EARLIER, MAX_ROWS, mergeBody, parseBody, validAdvisoryId, type BodyAddition, type BodyAdded } from './body'
import {
  CREATE_UNCERTAIN_SENTENCE,
  LATE_SEARCH_SENTENCE,
  lockedSentence,
  REASON_SENTENCES,
  TICKET_VERSION,
  type FailedReason,
  type RefusedReason,
  type TicketAdded,
  type TicketAdvisory,
  type TicketAnswer,
  type TicketOutcome,
  type TicketReason,
  type UnsupportedReason
} from './contract'
import { canWriteTicket, isMaintainerTicket, type FindResult, type FoundTicket, type TicketId } from './found'
import { sameBody, SETTLE_MS, WRITE_ATTEMPTS, writeTicket, type Written } from './write'

/**
 * `sf security ticket` (#1523, FR-WORKFLOW-10, DS-WORKFLOW-02): one ticket per shared blocker, found or created through the ticket tool. The decisions
 * of the command, against a `TicketBoard` that a spec stands in for.
 *
 * The flow, for a check that `sf security classify` (run in process by the caller, never a verdict handed in) says is a shared blocker:
 *
 * 1. the ticket tool must declare the capability (`find-or-create`, and the ticket commands the flow sends): a tool that does not creates nothing and
 *    says which command it lacks (AC-6);
 * 2. the **open** tickets that list one of the advisories are looked for through the tool, strictly: the tool reads the open issues (no pull request) by
 *    cursor, which a close does not shift, and a search that is not complete (it stopped reading before the end of its list) creates nothing, because the
 *    ticket looked for could be in the rest;
 * 3. only the tickets of someone who can write to the repository count (`isMaintainerTicket`), and a ticket lists an advisory only through a marker line
 *    inside one generated block. A marker line is plain text anyone can type into an issue of a public repository, so a ticket of anyone else is reported
 *    (`ignored`) and used for nothing;
 * 4. an open ticket that lists any of the advisories is reused: it is read again right before the write, what it lacks is merged into **that** body (the
 *    advisories as rows and marker lines, the pull request in the list of blocked pull requests), and a ticket that lacks nothing is not written at all
 *    (AC-2). A ticket that is no longer the ticket by then (closed, rewritten, its author no longer believed) is not written to: the search is made once more.
 *    The earliest is the one; any other open ticket that lists the advisories stays as it is, and is named (`others`). Nothing but the ticket this run itself
 *    creates is ever closed;
 * 5. with none, the closed tickets that listed an advisory are read, best effort, to be linked in the new ticket and never reopened (AC-4): a list that cannot
 *    be read to its end only means that the earlier tickets are not linked, and a warning says so. A believed open ticket that holds the marker of an advisory
 *    and no generated block it can read is no ticket this run can write to, and no ticket to create beside: that is a refusal that names it. So is an account
 *    that cannot be told, or whose tickets nobody believes. Then one bug is created through the creation rules of the project, in the milestone being
 *    prepared, and no SRS page is asked for (AC-3);
 * 6. a run that created a ticket looks again, until the ticket it created is itself in the answer of the search: a ticket of a concurrent run is
 *    then in it too, and of the two the earlier one stays. The later one is closed as a duplicate of the earlier (AC-5) only when this run saw its creation
 *    answer with the number (a ticket found after a creation that said nothing may be another run's), it holds exactly the body this run wrote, and everything
 *    it holds is in the earlier ticket, read back. Otherwise both stay open, and the answer says so.
 *
 * The answer never says that nothing was created when a ticket exists: every message about a stop ends with what was done before it (`stop`).
 */

/** How long a run waits for the ticket it created to appear in the search, and how often it asks. */
export const SEEN_TIMEOUT_MS = 30_000
export const SEEN_POLL_MS = 2_000
/** How long after a late search named the ticket of this run it is asked again for the ticket of a concurrent one. */
export const SEARCH_AGAIN_MS = 5_000
/** The delay of the second reading and the number of writes, which `write.ts` applies to every write of the ticket. */
export { SETTLE_MS, WRITE_ATTEMPTS }
/** How many times the search is made when the ticket chosen is gone by the time it is written to. */
export const SEARCH_ROUNDS = 2
/** The search after a creation reads what was updated since the start of the run, less this much, for a clock that is not the forge's. */
const CLOCK_MARGIN_MS = 5 * 60_000
const MAX_IGNORED = 20
const TITLE_IDS = 3

export interface TicketDeps {
  board: TicketBoard
  /**
   * The title of the milestone being prepared, or `null` when the project has none. It rejects when the milestone could not be read: that is not the same as
   * a project with none, and a ticket is not created then.
   */
  milestone: () => Promise<string | null>
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** The columns of the project's workflow, in their order (`workflow.statuses`), to tell whether the fix of a ticket is under way. */
  statuses?: readonly string[]
}

/** The columns of the two workflows the harness generates, in their order: what a project that names no "In progress" of its own is judged by. */
const DEFAULT_COLUMNS = ['Backlog', 'Ready', 'In progress', 'AI testing', 'Human testing', 'In review', 'Done']
const column = (name: string): string => name.trim().toLowerCase().replace(/\s+/g, ' ')

/**
 * Whether a ticket in `status` is being delivered (In progress or a later column of `statuses`, the last one apart): `false` on an earlier column, on the last
 * one or on none, `null` for a column the workflow does not name, which says nothing either way. The ticket asked about is open and its check is red: in the
 * last column, nobody is delivering its fix.
 */
export function isFixUnderWay(status: string, statuses: readonly string[] = []): boolean | null {
  const named = statuses.map(column)
  const order = named.includes('in progress') ? named : DEFAULT_COLUMNS.map(column)
  if (column(status) === '') return false
  const at = order.indexOf(column(status))
  return at === -1 ? null : at >= order.indexOf('in progress') && at < order.length - 1
}

/** The outcomes after which a session decides whether to start a fix, so the board is asked about the ticket. */
const DECIDES_A_FIX: ReadonlySet<TicketOutcome> = new Set(['created', 'reused', 'would-reuse'])

export interface TicketInput {
  /** The answer of `sf security classify`, read by the caller in this process. */
  classified: ClassifyAnswer
  dryRun: boolean
}

interface State {
  ticket: TicketId | null
  milestone: string | null
  added: TicketAdded
  linked: TicketId[]
  duplicate: { closed: TicketId; of: TicketId } | null
  others: TicketId[]
  ignored: TicketAnswer['ignored']
  missing: string[]
  warnings: string[]
  /** The ticket this run created, and the last it wrote to: what a message about a stop says was done. */
  created: TicketId | null
  written: TicketId | null
  /** The ticket whose write got no answer: it may have been written. */
  uncertain: TicketId | null
}

/** The ticket a run was about to write to is no longer the ticket it chose: closed, gone, rewritten, or its author is no longer believed. */
class Gone extends Error {
  constructor(readonly ticket: TicketId) {
    super(`ticket ${showTicket(ticket)} is no longer the ticket this run chose`)
  }
}

/** A merge the bodies do not allow. */
class Refusal extends Error {
  constructor(
    readonly reason: RefusedReason,
    readonly ticket: TicketId,
    /** What the ticket holds that cannot be written again, for `ticket-locked`. */
    readonly kinds: string[] = []
  ) {
    super(reason)
  }
}

/** A ticket of this run that changed while it was folded into the earlier one. */
class Unstable extends Error {
  constructor(readonly ticket: TicketId) {
    super(`ticket ${showTicket(ticket)} changed`)
  }
}

/** A ticket of this run that holds more than what the run wrote (a note, a block a person edited): it is never closed as a duplicate. */
class Noted extends Error {
  constructor(readonly ticket: TicketId) {
    super(`ticket ${showTicket(ticket)} holds more than this run wrote`)
  }
}

const AGAIN = Symbol('search again')

/** The order in which the tool numbers its tickets: a key counts by its digits, or `PROJ-10` would come before `PROJ-9`. */
const rankOf = (ticket: TicketId): number => (typeof ticket === 'number' ? ticket : Number(ticket.slice(ticket.lastIndexOf('-') + 1)))

const byAge = (a: FoundTicket, b: FoundTicket): number => a.createdAt - b.createdAt || rankOf(a.number) - rankOf(b.number)

function advisoryOf(advisory: ClassifiedAdvisory): TicketAdvisory {
  const text = (value: string | null, max: number): string | null => (value === null ? null : clean(value, max))
  return {
    // an id that is not an advisory id is not echoed: the run is refused, and what it said is no word of the answer
    id: validAdvisoryId(advisory.id) ? advisory.id : '(not an advisory id)',
    package: clean(advisory.package, 100),
    version: text(advisory.version, 100),
    fixedVersion: text(advisory.fixedVersion, 100),
    surface: clean(advisory.surface, 50),
    location: clean(advisory.location, 200)
  }
}

/** The title: only advisory ids (checked), never a word of the report. */
function titleOf(ids: string[]): string {
  const shown = ids.slice(0, TITLE_IDS).join(', ')
  return `Shared dependency blocker: ${shown}${ids.length > TITLE_IDS ? ` and ${ids.length - TITLE_IDS} more` : ''}`
}

const FAILED: ReadonlySet<string> = new Set(['search-failed', 'create-failed', 'write-failed'])
const REFUSED: ReadonlySet<string> = new Set([
  'search-incomplete',
  'invalid-advisory',
  'too-many-advisories',
  'ticket-full',
  'ambiguous-block',
  'ticket-locked',
  'untrusted-account',
  'ticket-gate',
  'milestone-unreadable'
])
const reasonOutcome = (reason: TicketReason): TicketOutcome => (FAILED.has(reason) ? 'failed' : REFUSED.has(reason) ? 'refused' : 'unsupported')

/** Why a merge into a ticket that exists was refused, in the words of the answer: it is full, or it holds two generated blocks. */
const refusalOf = (reason: 'too-many-advisories' | 'too-large' | 'ambiguous-block'): RefusedReason => (reason === 'ambiguous-block' ? 'ambiguous-block' : 'ticket-full')

const fromAdded = (added: BodyAdded): TicketAdded => ({ advisories: added.advisories, pullRequest: added.pullRequests.length > 0 })

/** What a run does, from the verdict to the ticket. Never throws for what the ticket tool does: that is an outcome. */
export async function fileBlocker(input: TicketInput, deps: TicketDeps): Promise<TicketAnswer> {
  const { classified, dryRun } = input
  const { board } = deps
  const shared = classified.verdict === 'shared' || classified.verdict === 'split' ? classified.shared : []
  const advisories = shared.map(advisoryOf)
  const state: State = {
    ticket: null,
    milestone: null,
    added: { advisories: [], pullRequest: false },
    linked: [],
    duplicate: null,
    others: [],
    ignored: [],
    missing: [],
    warnings: [],
    created: null,
    written: null,
    uncertain: null
  }
  const resetRound = (): void => {
    state.ticket = null
    state.milestone = null
    state.added = { advisories: [], pullRequest: false }
    state.linked = []
    state.duplicate = null
    state.others = []
    state.ignored = []
  }

  const answer = (outcome: TicketOutcome, reason: TicketReason | null, message: string): TicketAnswer => ({
    securityTicketVersion: TICKET_VERSION,
    pullRequest: classified.pullRequest,
    check: classified.check,
    dryRun,
    outcome,
    reason,
    message,
    verdict: classified.verdict,
    ticket: state.ticket,
    ticketStatus: null,
    fixUnderWay: null,
    milestone: state.milestone,
    added: state.added,
    linked: state.linked,
    duplicate: state.duplicate,
    others: state.others,
    ignored: state.ignored,
    advisories,
    missing: state.missing,
    warnings: state.warnings
  })
  /** What was done before the run stopped: a message that says "nothing" when a ticket was created is a lie that sends a person to create it again. */
  const ledger = (): string => {
    const notes: string[] = []
    if (state.created !== null) notes.push(`Ticket ${showTicket(state.created)} was created before this.`)
    if (state.written !== null && state.written !== state.created) notes.push(`Ticket ${showTicket(state.written)} was written before this.`)
    if (state.uncertain !== null && state.uncertain !== state.written) notes.push(`Ticket ${showTicket(state.uncertain)} may have been written: read it.`)
    return notes.length > 0 ? ` ${notes.join(' ')}` : ' Nothing was created or changed.'
  }
  /** A refusal about a ticket names it: the reader is sent to a ticket, not to a search. */
  const named = (reason: string): string =>
    (reason === 'ambiguous-block' || reason === 'untrusted-account' || reason === 'ticket-locked') && state.ticket !== null ? ` Ticket ${showTicket(state.ticket)} is the one.` : ''
  const sentenceOf = (reason: UnsupportedReason | RefusedReason | FailedReason): string => (reason === 'search-incomplete' && board.late === true ? LATE_SEARCH_SENTENCE : REASON_SENTENCES[reason])
  const stop = (reason: UnsupportedReason | RefusedReason | FailedReason, kinds: string[] = []): TicketAnswer =>
    answer(reasonOutcome(reason), reason, `${sentenceOf(reason)}${lockedSentence(kinds)}${named(reason)}${ledger()}`)

  if (shared.length === 0) return answer('not-shared', classified.reason ?? classified.verdict, classified.message)

  const ids = [...new Set(advisories.map((advisory) => advisory.id))]
  if (shared.some((advisory) => !validAdvisoryId(advisory.id))) return stop('invalid-advisory')
  if (ids.length > MAX_ADVISORIES || advisories.length > MAX_ROWS) return stop('too-many-advisories')

  const capabilities = await board.capabilities()
  if (!capabilities.ok) {
    state.missing = capabilities.missing
    return stop(capabilities.reason)
  }

  const wanted = new Set(ids)
  /** The advisories of this run that a ticket lists, in its one generated block. */
  const listedBy = (ticket: FoundTicket): string[] => parseBody(ticket.body).advisories.filter((id) => wanted.has(id))
  const addition: BodyAddition = { advisories, pullRequests: [classified.pullRequest], earlier: [] }
  const note = (number: TicketId): void => {
    if (state.ignored.length < MAX_IGNORED && !state.ignored.some((entry) => entry.ticket === number)) state.ignored.push({ ticket: number, reason: 'author-not-maintainer' })
  }
  /** The tickets the tool dropped, and the ones it kept whose author is not believed: reported, and used for nothing. */
  const noteIgnored = (found: FindResult, untrusted: FoundTicket[]): void => {
    for (const entry of found.ignored) note(entry.number)
    for (const ticket of untrusted) note(ticket.number)
  }

  try {
    for (let round = 1; ; round++) {
      const result = await attempt(round)
      if (result !== AGAIN) return await withFixProgress(result)
    }
  } catch (error) {
    if (error instanceof BoardError) return stop(error.kind === 'search' ? 'search-failed' : error.kind === 'create' ? 'create-failed' : 'write-failed')
    if (error instanceof Refusal) {
      state.ticket = error.ticket
      return stop(error.reason, error.kinds)
    }
    if (error instanceof Gone || error instanceof Unstable) {
      state.ticket = error.ticket
      return stop('write-failed')
    }
    throw error
  }

  /**
   * The column of the ticket, read after the ticket was found or created (#1524): a session that reused it starts no second fix of one that is under way. A board
   * that cannot be read changes nothing of what the run did: it says so, and leaves the question open.
   */
  async function withFixProgress(result: TicketAnswer): Promise<TicketAnswer> {
    if (result.ticket === null || !DECIDES_A_FIX.has(result.outcome)) return result
    try {
      const status = await board.status(result.ticket)
      return { ...result, ticketStatus: status === '' ? null : clean(status, 100), fixUnderWay: isFixUnderWay(status, deps.statuses) }
    } catch (error) {
      if (!(error instanceof BoardError)) throw error
      state.warnings.push(`The board status of ${showTicket(result.ticket)} could not be read, so this run cannot say whether its fix is under way: read it before you start one.`)
      return result
    }
  }

  /** One search, and what follows from it. `AGAIN` when the ticket it chose is gone by the time it is written to, and it is the first round. */
  async function attempt(round: number): Promise<TicketAnswer | typeof AGAIN> {
    resetRound()
    const searchStart = deps.now()
    // The open tickets, and nothing else when one of them is the ticket. The tool reads them by cursor (open issues only, no pull request): an issue closed
    // while the pages are read does not move the next page, so a list that says it reached its end holds every open ticket there was, and a list that does not
    // reach its end creates nothing.
    const open = await board.find({ contains: MARKER_NEEDLE, state: 'open' })
    if (!open.complete) return stop('search-incomplete')
    const reused = await pick(open, round)
    if (reused !== null) return reused

    const openTickets = open.tickets.filter((ticket) => ticket.open)
    // a ticket that holds the marker of an advisory and no block this command can read: it is not nothing, so no ticket is created beside it, and it is not
    // written to either. Only the tickets of someone who is believed count: a stranger's is in `ignored`, and never stops a run.
    const damaged = openTickets.filter((ticket) => isMaintainerTicket(ticket) && holdsDamagedListing(ticket.body, wanted)).sort(byAge)
    if (damaged.length > 0) {
      state.ticket = damaged[0].number
      return stop('ambiguous-block')
    }

    // A creation needs to know whose tickets it will look for next time. An account that cannot be told (a token of an app has none, or reading it failed) is
    // not "no account": it would create one more ticket for every pull request.
    if (open.viewer === null) return stop('untrusted-account')
    // a ticket this account created for these advisories that the repository does not believe: it would create one more for every pull request
    const own = openTickets.filter((ticket) => ticket.author === open.viewer && listedBy(ticket).length > 0).sort(byAge)
    if (own.length > 0) {
      state.ticket = own[0].number
      return stop('untrusted-account')
    }
    return await create(open, searchStart)
  }

  /** The earliest open ticket of a maintainer that lists an advisory of this run is the one, and it gets what it lacks. `null` when there is none. */
  async function pick(found: FindResult, round: number): Promise<TicketAnswer | typeof AGAIN | null> {
    const listing = found.tickets.filter((ticket) => ticket.open && listedBy(ticket).length > 0)
    noteIgnored(
      found,
      listing.filter((ticket) => !isMaintainerTicket(ticket))
    )
    const trusted = listing.filter(isMaintainerTicket).sort(byAge)
    if (trusted.length === 0) return null
    try {
      return await reuse(trusted)
    } catch (error) {
      if (!(error instanceof Gone) || error.ticket !== trusted[0].number) throw error
      if (round < SEARCH_ROUNDS) return AGAIN
      state.ticket = error.ticket
      return stop('write-failed')
    }
  }

  /** An open ticket lists an advisory: it is the one, and it gets what it lacks. Every other open ticket that lists one stays as it is, and is named. */
  async function reuse(open: FoundTicket[]): Promise<TicketAnswer> {
    const target = open[0]
    state.ticket = target.number
    state.others = open.slice(1).map((ticket) => ticket.number)
    if (dryRun) {
      const merged = mergeBody(target.body, addition)
      if (!merged.ok) throw new Refusal(refusalOf(merged.reason), target.number)
      state.added = fromAdded(merged.added)
      return answer(
        'would-reuse',
        null,
        merged.changed ? `Would add ${describeAdded(state.added)} to ${showTicket(target.number)}.` : `Would reuse ${showTicket(target.number)}: it lists everything already, nothing would be written.`
      )
    }

    const written = await writeInto(target.number, addition)
    state.added = fromAdded(written.added)
    if (state.others.length > 0) {
      state.warnings.push(
        `${plural(state.others.length, 'other open ticket', 'other open tickets')} (${state.others.map((number) => showTicket(number)).join(', ')}) also list these advisories: they were left open, as they are.`
      )
    }
    if (!written.wrote) return answer('reused', null, `${showTicket(target.number)} already tracks this blocker and lists pull request #${classified.pullRequest}: nothing was written.`)
    return answer('reused', null, `Added ${describeAdded(state.added)} to ${showTicket(target.number)}.`)
  }

  /**
   * What this run adds, written into the ticket as `write.ts` writes: the ticket is checked again before every write (open, believed, still listing an
   * advisory of this run), and read back after it.
   */
  function writeInto(number: TicketId, adding: BodyAddition): Promise<Written<BodyAdded>> {
    const stillThere = (back: FoundTicket): void => {
      if (!back.open) throw new Gone(number)
    }
    return writeTicket(
      {
        number,
        accept(current) {
          if (current === null || !current.open || !isMaintainerTicket(current) || listedBy(current).length === 0) throw new Gone(number)
          // a member or a collaborator whose permission could not be read is no proof of write access: an association alone writes nothing, and closes nothing
          if (!canWriteTicket(current)) throw new BoardError('search')
          return current
        },
        merge(body) {
          const merged = mergeBody(body, adding)
          if (!merged.ok) throw new Refusal(refusalOf(merged.reason), number)
          return { body: merged.body, changed: merged.changed, added: merged.added }
        },
        holds: (body) => holdsAddition(body, adding),
        checkBack: stillThere,
        saved() {
          state.written = number
        },
        uncertain() {
          state.uncertain = number
        },
        refuse: (reason, kinds) => new Refusal(reason === 'locked' ? 'ticket-locked' : 'ticket-full', number, kinds)
      },
      { board, sleep: deps.sleep, warnings: state.warnings }
    )
  }

  async function readOurs(number: TicketId): Promise<FoundTicket> {
    const ticket = await board.read(number)
    if (ticket === null) throw new BoardError('search')
    if (!ticket.open) throw new Gone(number)
    return ticket
  }

  /**
   * Close `mine`, the ticket this run created, as a duplicate of `target`, the earlier ticket of a concurrent run: the only close this command ever makes. It is
   * made only when `mine` holds exactly the body this run rendered for it (a line typed anywhere in it, inside the generated block too, or an advisory another
   * run added, means it is not closed), and then what this run listed in it, which is all it holds, is written into `target` and read back. `mine` is read
   * again before the close: if it changed meanwhile, it stays open, and says so.
   */
  async function foldAndClose(mine: TicketId, target: TicketId, base: BodyAddition): Promise<{ added: BodyAdded; wrote: boolean; mode: CloseMode | null }> {
    // never itself: a ticket is not the duplicate of itself
    if (mine === target) throw new Unstable(mine)
    const own = await readOurs(mine)
    const rendered = mergeBody(null, base)
    // in the words the tool gives back: Jira keeps another format, and a ticket nobody touched would read as edited
    const held = rendered.ok ? await board.held(rendered.body) : null
    if (held === null || !sameBody(own.body, held)) throw new Noted(mine)
    const written = await writeInto(target, base)
    if ((await readOurs(mine)).body !== own.body) throw new Unstable(mine)
    try {
      const mode = await board.closeDuplicate(
        mine,
        target,
        `Closed as a duplicate of ${showTicket(target)}: both were created by runs of sf security ticket for the same advisories, and ${showTicket(target)} is the earlier. What this ticket listed was added there.`
      )
      return { added: written.added, wrote: written.wrote, mode }
    } catch (error) {
      if (!(error instanceof BoardError)) throw error
      // a key tool refuses when one of the two was closed or moved meanwhile: then it is not `mine` that is left to close
      if (board.late === true) for (const number of [target, mine]) if ((await board.read(number).catch(() => null))?.open === false) throw new Gone(number)
      return { added: written.added, wrote: written.wrote, mode: null }
    }
  }

  /** What a close says: closed as a duplicate, closed as not planned (a gh with no `--duplicate-of`), or not closed (it stays open, and is named). */
  function concludeDuplicate(mine: TicketId, target: TicketId, mode: CloseMode | null): void {
    if (mode === null) {
      if (!state.others.includes(mine)) state.others = [mine, ...state.others]
      state.warnings.push(
        `Ticket ${showTicket(mine)} could not be closed as a duplicate of ${showTicket(target)}: what it lists is in ${showTicket(target)} now, so close ${showTicket(mine)} by hand.`
      )
      return
    }
    state.duplicate = { closed: mine, of: target }
    state.others = state.others.filter((number) => number !== mine)
    if (mode === 'not-planned') {
      state.warnings.push(`This gh cannot close a ticket as a duplicate (no --duplicate-of): ${showTicket(mine)} was closed as not planned, with a comment that names ${showTicket(target)}.`)
    }
  }

  /** The words of a fold that stopped for what the tickets are, `null` for anything else (an error of the ticket tool, which is an outcome of its own). */
  function foldStop(error: unknown, mine: TicketId, target: TicketId): string | null {
    if (error instanceof Gone) {
      return error.ticket === mine
        ? `Ticket ${showTicket(mine)} was closed while this run was using it: check that ${showTicket(target)} is the ticket of this blocker.`
        : `Ticket ${showTicket(target)} was closed while this run was using it: ${showTicket(mine)} was kept open.`
    }
    if (error instanceof Refusal) {
      if (error.reason === 'ticket-locked') {
        return `Ticket ${showTicket(target)} holds what cannot be written again, so what ${showTicket(mine)} lists was not added to it: ${showTicket(mine)} was kept open.${lockedSentence(error.kinds)}`
      }
      return error.reason === 'ambiguous-block'
        ? `Ticket ${showTicket(target)} holds more than one generated block, so what ${showTicket(mine)} lists was not added to it: ${showTicket(mine)} was kept open.`
        : `Ticket ${showTicket(target)} is full, so what ${showTicket(mine)} lists was not added to it: ${showTicket(mine)} was kept open.`
    }
    if (error instanceof Noted) {
      return `Ticket ${showTicket(mine)} holds more than this run wrote (a note, an edited block, or what another run added): it was kept open, and not closed as a duplicate of ${showTicket(target)}. Move what is not generated, then close it by hand.`
    }
    if (error instanceof Unstable)
      return `Ticket ${showTicket(mine)} changed while this run added it to ${showTicket(target)}: it was kept open, and ${showTicket(target)} lists what it held when it was last read.`
    return null
  }

  /** No open ticket lists these advisories (and none of this account's is unbelieved): link the closed ones, and create the ticket. */
  async function create(open: FindResult, searchStart: number): Promise<TicketAnswer> {
    // The closed tickets are linked, never reopened, and that is all they are for: a list of them that cannot be read to its end (a repository that holds more
    // closed issues and pull requests than the tool reads) only means that the earlier tickets are not linked, and a warning says so. It stops nothing.
    try {
      const closed = await board.find({ contains: MARKER_NEEDLE, state: 'closed' })
      if (closed.complete) {
        const listing = closed.tickets.filter((ticket) => !ticket.open && listedBy(ticket).length > 0)
        noteIgnored(
          closed,
          listing.filter((ticket) => !isMaintainerTicket(ticket))
        )
        state.linked = listing
          .filter(isMaintainerTicket)
          .sort((a, b) => rankOf(b.number) - rankOf(a.number))
          .slice(0, MAX_EARLIER)
          .map((ticket) => ticket.number)
      } else {
        state.warnings.push('The closed tickets could not be read to the end, so the earlier tickets of these advisories are not linked in the new ticket.')
      }
    } catch (error) {
      if (!(error instanceof BoardError)) throw error
      state.warnings.push('The closed tickets could not be read, so the earlier tickets of these advisories are not linked in the new ticket.')
    }

    try {
      state.milestone = await deps.milestone()
    } catch {
      // a milestone that could not be read is not a project with none: the ticket would land in no milestone, and nobody would be told why
      return stop('milestone-unreadable')
    }
    const created: BodyAddition = { ...addition, earlier: state.linked }
    const first = mergeBody(null, created)
    // the body limit is the one of the tool: known before anything is created
    if (!first.ok || (await board.held(first.body)) === null) return stop('too-many-advisories')
    state.added = { advisories: ids, pullRequest: true }
    if (dryRun) return answer('would-create', null, `Would create one bug for ${plural(ids.length, 'advisory', 'advisories')} and list pull request #${classified.pullRequest} in it.`)

    if (state.milestone === null) state.warnings.push('No milestone is being prepared in this project: the ticket was created without one.')
    const since = new Date(searchStart - CLOCK_MARGIN_MS).toISOString()
    let made: { ticket: TicketId; complete: boolean }
    /** Did this run see its own creation answer with the number? A ticket found afterwards, by its author and its advisories, may be a concurrent run's: it is never closed. */
    let certain = true
    try {
      made = await board.create({ title: titleOf(ids), body: first.body, milestone: state.milestone })
    } catch (error) {
      if (!(error instanceof BoardError) || error.kind !== 'create') throw error
      // the creation rules of the project said no: running it again changes nothing, and the gate is the developer's
      if (error.detail.rules === true) return stop('ticket-gate')
      // any other end says nothing about the issue (cut, or an exit that printed no number): look for it before saying anything
      const known = new Set([...open.tickets.map((ticket) => ticket.number), ...open.ignored.map((entry) => entry.number)])
      const recovered = await recover(known, since)
      if (recovered === null) return answer('failed', 'create-failed', CREATE_UNCERTAIN_SENTENCE)
      state.warnings.push(`The creation of the ticket did not answer, but ${showTicket(recovered)}, created by this account for these advisories, was found: it was kept, and no other was created.`)
      state.ticket = recovered
      state.created = recovered
      certain = false
      // that ticket was written by a call that said nothing: it is not known to list this pull request, so what this run adds is written, or not claimed
      state.added = { advisories: [], pullRequest: false }
      try {
        state.added = fromAdded((await writeInto(recovered, addition)).added)
      } catch (writeError) {
        if (!(writeError instanceof Gone)) throw writeError
        return stop('write-failed')
      }
      made = { ticket: recovered, complete: true }
    }
    state.ticket = made.ticket
    state.created = made.ticket
    if (!made.complete) state.warnings.push(`Ticket ${showTicket(made.ticket)} was created, but a step after its creation (milestone, label or board) failed: check it.`)
    return await settle(made.ticket, created, since, certain)
  }

  /** The ticket of this account that a creation that said nothing made, if the search returns it within the time a creation is waited for. */
  async function recover(known: Set<TicketId>, since: string): Promise<TicketId | null> {
    const deadline = deps.now() + SEEN_TIMEOUT_MS
    for (;;) {
      let result: FindResult
      try {
        result = await board.find({ contains: MARKER_NEEDLE, since, state: 'open' })
      } catch (error) {
        // a search that cannot be made says nothing more than the creation did
        if (error instanceof BoardError) return null
        throw error
      }
      if (result.complete && result.viewer !== null) {
        const mine = result.tickets
          .filter((ticket) => ticket.open && ticket.author === result.viewer && !known.has(ticket.number) && ids.every((id) => parseBody(ticket.body).advisories.includes(id)))
          .sort(byAge)[0]
        if (mine !== undefined) return mine.number
      }
      if (deps.now() >= deadline) return null
      await deps.sleep(SEEN_POLL_MS)
    }
  }

  /** The ticket this run created exists: wait for the search to return it, then keep the earliest open ticket. */
  async function settle(mine: TicketId, adding: BodyAddition, since: string, certain: boolean): Promise<TicketAnswer> {
    // `certain`: whether this run saw its creation answer with the number, and so knows the ticket is its own
    const deadline = deps.now() + SEEN_TIMEOUT_MS
    let seen: FindResult | null = null
    for (;;) {
      const result = await board.find({ contains: MARKER_NEEDLE, since, state: 'all' }).catch(() => null)
      // the ticket is in the answer, kept or dropped: a dropped one is an account whose tickets the repository does not believe. One the tool knows of by itself,
      // and which its search does not name yet, proves nothing: the ticket of another machine could be missing too
      if (result !== null && result.complete && (result.tickets.some((ticket) => ticket.number === mine && ticket.unindexed !== true) || result.ignored.some((entry) => entry.number === mine))) {
        seen = result
        break
      }
      if (deps.now() >= deadline) break
      await deps.sleep(SEEN_POLL_MS)
    }
    if (seen === null) {
      state.warnings.push(
        `Ticket ${showTicket(mine)} was not returned by the search within ${SEEN_TIMEOUT_MS / 1000} s, so a ticket of a concurrent run was not looked for: check the open tickets that list these advisories.`
      )
      return answer('created', null, `Created ${showTicket(mine)}, but could not check that no concurrent run created another.`)
    }
    if (board.late === true) {
      // that such a search names this ticket does not say that it names one created a moment before: it is asked once more, a little later
      await deps.sleep(SEARCH_AGAIN_MS)
      const again = await board.find({ contains: MARKER_NEEDLE, since, state: 'all' }).catch(() => null)
      if (again !== null && again.complete && again.tickets.some((ticket) => ticket.number === mine)) seen = again
    }
    const own = seen.tickets.find((ticket) => ticket.number === mine)
    if (own === undefined || !isMaintainerTicket(own)) {
      state.warnings.push(
        `Ticket ${showTicket(mine)} was created, but the repository does not report its author as someone who can write to it: the next run will not find it, and will create another ticket for the same advisories. Use an account that can write to the repository.`
      )
      return answer('created', null, `Created ${showTicket(mine)} for ${plural(ids.length, 'advisory', 'advisories')}; pull request #${classified.pullRequest} is listed in it.`)
    }
    const listing = seen.tickets.filter((ticket) => ticket.number !== mine && ticket.open && listedBy(ticket).length > 0)
    noteIgnored(
      seen,
      listing.filter((ticket) => !isMaintainerTicket(ticket))
    )
    const rivals = listing.filter(isMaintainerTicket)
    const earliest = [own, ...rivals].sort(byAge)[0]
    state.others = rivals.filter((ticket) => ticket.number !== earliest.number).map((ticket) => ticket.number)
    if (earliest.number === mine)
      return answer('created', null, `Created ${showTicket(mine)} for ${plural(ids.length, 'advisory', 'advisories')}; pull request #${classified.pullRequest} is listed in it.`)
    if (!certain) {
      // the only ticket this command closes is one it saw itself create: this one was found, and may be another run's
      state.warnings.push(
        `Ticket ${showTicket(mine)} was found after a creation that did not answer, so it is not known to be this run's: it was kept open, and ${showTicket(earliest.number)} is earlier and lists the same advisories.`
      )
      state.others = rivals.map((ticket) => ticket.number)
      return answer('created', null, `Created ${showTicket(mine)}; ${showTicket(earliest.number)} is earlier and lists the same advisories.`)
    }

    // a ticket of a concurrent run was created before ours: ours joins it, then is closed as its duplicate when it holds nothing but what this run wrote
    try {
      const folded = await foldAndClose(mine, earliest.number, adding)
      state.ticket = earliest.number
      state.added = fromAdded(folded.added)
      concludeDuplicate(mine, earliest.number, folded.mode)
      if (state.duplicate === null) return answer('reused', null, `A concurrent run created ${showTicket(earliest.number)} first and it lists everything, but ${showTicket(mine)} could not be closed.`)
      return answer(
        'reused',
        null,
        `A concurrent run created ${showTicket(earliest.number)} first: ${showTicket(mine)} was closed as its duplicate, and ${showTicket(earliest.number)} lists everything.`
      )
    } catch (error) {
      if (error instanceof Gone && error.ticket === mine) {
        // ours was closed while this one waited: by another run, or by a person. The earlier ticket is the ticket, and this run's pull request is put in it if it is not
        state.warnings.push(`Ticket ${showTicket(mine)}, which this run created, was closed meanwhile.`)
        return await reuse([earliest, ...rivals.filter((ticket) => ticket.number !== earliest.number)])
      }
      const warning = foldStop(error, mine, earliest.number)
      if (warning === null) throw error
      state.warnings.push(warning)
      state.ticket = mine
      state.others = rivals.map((ticket) => ticket.number)
      return answer('created', null, `Created ${showTicket(mine)}; ${showTicket(earliest.number)} is earlier and lists the same advisories.`)
    }
  }
}

function describeAdded(added: TicketAdded): string {
  const parts: string[] = []
  if (added.advisories.length > 0) parts.push(plural(added.advisories.length, 'advisory', 'advisories'))
  if (added.pullRequest) parts.push('the pull request')
  return parts.join(' and ')
}
