import { plural } from '../../../ci/usage-core'
import type { ClassifiedAdvisory, ClassifyAnswer } from '../contract'
import { clean } from '../text'
import { BoardError, type TicketBoard } from './board'
import { holdsAddition, MARKER_NEEDLE, MAX_ADVISORIES, MAX_EARLIER, MAX_ROWS, mergeBody, parseBody, validAdvisoryId, type BodyAddition } from './body'
import {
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
import { isMaintainerTicket, type FindResult, type FoundTicket } from './found'

/**
 * `sf security ticket` (#1523, FR-WORKFLOW-10, DS-WORKFLOW-02): one ticket per shared blocker, found or created through the ticket tool. The decisions
 * of the command, against a `TicketBoard` that a spec stands in for.
 *
 * The flow, for a check that `sf security classify` (run in process by the caller, never a verdict handed in) says is a shared blocker:
 *
 * 1. the ticket tool must declare the capability (`find-or-create`, and the ticket commands the flow sends): a tool that does not creates nothing and
 *    says which command it lacks (AC-6);
 * 2. the open tickets that list one of the advisories are looked for through the tool, once, strictly: a search that is not complete (the tool stopped
 *    reading before the end of its list) creates nothing, because the ticket looked for could be in the rest;
 * 3. only the tickets of someone who can write to the repository count (`isMaintainerTicket`). A marker line is plain text anyone can type into an issue
 *    of a public repository, so a ticket of anyone else is reported (`ignored`) and used for nothing;
 * 4. an open ticket that lists any of the advisories is reused: what it lacks is added (the advisories as rows and marker lines, the pull request in the
 *    list of blocked pull requests), and a ticket that lacks nothing is not written at all (AC-2);
 * 5. with none, one bug is created through the creation rules of the project, in the milestone being prepared, and no SRS page is asked for (AC-3). A
 *    closed ticket that listed an advisory is linked and never reopened (AC-4);
 * 6. a run that created a ticket looks again, until the ticket it created is itself in the answer of the search: a ticket of a concurrent run is
 *    then in it too, and of the two the earlier one stays. The later one is, if it is this run's, merged into the earlier and closed as its duplicate,
 *    with a comment (AC-5). A ticket this run did not create is never closed.
 */

/** How long a run waits for the ticket it created to appear in the search, and how often it asks. */
export const SEEN_TIMEOUT_MS = 30_000
export const SEEN_POLL_MS = 2_000
/** A second reading of an edited ticket, after this long, catches a concurrent edit that landed over ours. */
export const SETTLE_MS = 2_000
/** How many times a write is retried when a concurrent edit took it. */
export const WRITE_ATTEMPTS = 3
/** The search after a creation reads what was updated since the start of the run, less this much, for a clock that is not the forge's. */
const CLOCK_MARGIN_MS = 5 * 60_000
const MAX_IGNORED = 20
const TITLE_IDS = 3

export interface TicketDeps {
  board: TicketBoard
  /** The title of the milestone being prepared, or `null` when the project has none; a failure to read it is `null` too. */
  milestone: () => Promise<string | null>
  sleep: (ms: number) => Promise<void>
  now: () => number
}

export interface TicketInput {
  /** The answer of `sf security classify`, read by the caller in this process. */
  classified: ClassifyAnswer
  dryRun: boolean
}

interface State {
  ticket: number | null
  milestone: string | null
  added: TicketAdded
  linked: number[]
  duplicate: { closed: number; of: number } | null
  others: number[]
  ignored: TicketAnswer['ignored']
  missing: string[]
  warnings: string[]
}

const byAge = (a: FoundTicket, b: FoundTicket): number => a.createdAt - b.createdAt || a.number - b.number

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

const reasonOutcome = (reason: TicketReason): TicketOutcome => {
  if (['search-failed', 'create-failed', 'write-failed'].includes(reason)) return 'failed'
  if (['search-incomplete', 'invalid-advisory', 'too-many-advisories', 'ticket-full'].includes(reason)) return 'refused'
  return 'unsupported'
}

/** What a run does, from the verdict to the ticket. Never throws for what the ticket tool does: that is an outcome. */
export async function fileBlocker(input: TicketInput, deps: TicketDeps): Promise<TicketAnswer> {
  const { classified, dryRun } = input
  const { board } = deps
  const shared = classified.verdict === 'shared' || classified.verdict === 'split' ? classified.shared : []
  const advisories = shared.map(advisoryOf)
  const state: State = { ticket: null, milestone: null, added: { advisories: [], pullRequest: false }, linked: [], duplicate: null, others: [], ignored: [], missing: [], warnings: [] }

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
  const stop = (reason: UnsupportedReason | RefusedReason | FailedReason): TicketAnswer => {
    const note = reason === 'search-failed' || state.ticket === null ? '' : ` Ticket #${state.ticket} was written before this.`
    return answer(reasonOutcome(reason), reason, `${REASON_SENTENCES[reason]}${note}`)
  }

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
  const listedBy = (ticket: FoundTicket): string[] => parseBody(ticket.body).advisories.filter((id) => wanted.has(id))
  const addition: BodyAddition = { advisories, pullRequests: [classified.pullRequest], earlier: [] }

  try {
    const searchStart = deps.now()
    const found = await board.find({ contains: MARKER_NEEDLE })
    if (!found.complete) return stop('search-incomplete')

    const matches = found.tickets.filter((ticket) => listedBy(ticket).length > 0)
    state.ignored = matches
      .filter((ticket) => !isMaintainerTicket(ticket))
      .slice(0, MAX_IGNORED)
      .map((ticket) => ({ ticket: ticket.number, reason: 'author-not-maintainer' as const }))
    const trusted = matches.filter(isMaintainerTicket)
    const open = trusted.filter((ticket) => ticket.open).sort(byAge)
    const closed = trusted
      .filter((ticket) => !ticket.open)
      .sort((a, b) => b.number - a.number)
      .slice(0, MAX_EARLIER)

    if (open.length > 0) return await reuse(open, addition)

    state.linked = closed.map((ticket) => ticket.number)
    const created: BodyAddition = { ...addition, earlier: state.linked }
    const first = mergeBody(null, created)
    if (!first.ok) return stop('too-many-advisories')
    state.added = { advisories: ids, pullRequest: true }
    state.milestone = await deps.milestone().catch(() => null)
    if (dryRun) return answer('would-create', null, `Would create one bug for ${plural(ids.length, 'advisory', 'advisories')} and list pull request #${classified.pullRequest} in it.`)

    if (state.milestone === null) state.warnings.push('No milestone is being prepared in this project: the ticket was created without one.')
    const made = await board.create({ title: titleOf(ids), body: first.body, milestone: state.milestone })
    state.ticket = made.ticket
    if (!made.complete) state.warnings.push(`Ticket #${made.ticket} was created, but a step after its creation (milestone, label or board) failed: check it.`)
    return await settle(made.ticket, created, searchStart)
  } catch (error) {
    if (error instanceof BoardError) return stop(error.kind === 'search' ? 'search-failed' : error.kind === 'create' ? 'create-failed' : 'write-failed')
    throw error
  }

  /** An open ticket lists an advisory: it is the one, and it gets what it lacks. */
  async function reuse(open: FoundTicket[], adding: BodyAddition): Promise<TicketAnswer> {
    const target = open[0]
    state.ticket = target.number
    state.others = open.slice(1).map((ticket) => ticket.number)
    const merged = mergeBody(target.body, adding)
    if (!merged.ok) return stop('ticket-full')
    state.added = { advisories: merged.added.advisories, pullRequest: merged.added.pullRequests.length > 0 }
    const nothing = !merged.changed
    if (dryRun)
      return answer(
        'would-reuse',
        null,
        nothing ? `Would reuse #${target.number}: it lists everything already, nothing would be written.` : `Would add ${describeAdded(state.added)} to #${target.number}.`
      )
    if (nothing) return answer('reused', null, `#${target.number} already tracks this blocker and lists pull request #${classified.pullRequest}: nothing was written.`)
    await write(target.number, target.body, adding)
    return answer('reused', null, `Added ${describeAdded(state.added)} to #${target.number}.`)
  }

  /**
   * Write the merge into a ticket and read it back: a body edited by someone else between our read and our write is overwritten by ours, or overwrites
   * ours, and the edit tool says nothing of it. Whatever is not in the ticket afterwards is merged again, on top of what it holds then.
   */
  async function write(ticket: number, current: string, adding: BodyAddition): Promise<FoundTicket> {
    let body = current
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const merged = mergeBody(body, adding)
      if (!merged.ok) throw new BoardError('write')
      if (merged.changed) await board.edit(ticket, merged.body)
      let back = await board.read(ticket)
      if (back === null) throw new BoardError('write')
      if (holdsAddition(back.body, adding)) {
        // a concurrent edit that read the old body writes after ours: read once more after a moment
        await deps.sleep(SETTLE_MS)
        back = await board.read(ticket)
        if (back === null) throw new BoardError('write')
        if (holdsAddition(back.body, adding)) return back
      }
      body = back.body
    }
    throw new BoardError('write')
  }

  /** The ticket this run created exists: wait for the search to return it, then keep the earliest open ticket. */
  async function settle(mine: number, adding: BodyAddition, searchStart: number): Promise<TicketAnswer> {
    const since = new Date(searchStart - CLOCK_MARGIN_MS).toISOString()
    const deadline = deps.now() + SEEN_TIMEOUT_MS
    let seen: FindResult | null = null
    for (;;) {
      const result = await board.find({ contains: MARKER_NEEDLE, since }).catch(() => null)
      if (result !== null && result.complete && result.tickets.some((ticket) => ticket.number === mine)) {
        seen = result
        break
      }
      if (deps.now() >= deadline) break
      await deps.sleep(SEEN_POLL_MS)
    }
    if (seen === null) {
      state.warnings.push(
        `Ticket #${mine} was not returned by the search within ${SEEN_TIMEOUT_MS / 1000} s, so a ticket of a concurrent run was not looked for: check the open tickets that list these advisories.`
      )
      return answer('created', null, `Created #${mine}, but could not check that no concurrent run created another.`)
    }
    const own = seen.tickets.find((ticket) => ticket.number === mine) as FoundTicket
    const rivals = seen.tickets.filter((ticket) => ticket.number !== mine && ticket.open && isMaintainerTicket(ticket) && listedBy(ticket).length > 0)
    const earliest = [own, ...rivals].sort(byAge)[0]
    state.others = rivals.filter((ticket) => ticket.number !== earliest.number).map((ticket) => ticket.number)
    if (earliest.number === mine) return answer('created', null, `Created #${mine} for ${plural(ids.length, 'advisory', 'advisories')}; pull request #${classified.pullRequest} is listed in it.`)

    // a ticket of a concurrent run was created before ours: ours joins it, then is closed as its duplicate
    const merged = mergeBody(earliest.body, adding)
    if (!merged.ok) {
      state.warnings.push(`Ticket #${earliest.number} was created before #${mine} and lists the same advisories, but it is full: #${mine} was kept open.`)
      return answer('created', null, `Created #${mine}; #${earliest.number} is earlier and lists the same advisories.`)
    }
    const back = merged.changed ? await write(earliest.number, earliest.body, adding) : earliest
    if (!back.open) {
      state.warnings.push(`Ticket #${earliest.number} was closed while this run was using it: #${mine} was kept open.`)
      return answer('created', null, `Created #${mine}.`)
    }
    await board.closeDuplicate(
      mine,
      earliest.number,
      `Closed as a duplicate of #${earliest.number}: a run of sf security ticket for the same advisories created it first. This ticket's advisories and pull requests were added there.`
    )
    state.duplicate = { closed: mine, of: earliest.number }
    state.ticket = earliest.number
    state.added = { advisories: merged.added.advisories, pullRequest: merged.added.pullRequests.length > 0 }
    return answer('reused', null, `A concurrent run created #${earliest.number} first: #${mine} was closed as its duplicate, and #${earliest.number} lists everything.`)
  }
}

function describeAdded(added: TicketAdded): string {
  const parts: string[] = []
  if (added.advisories.length > 0) parts.push(plural(added.advisories.length, 'advisory', 'advisories'))
  if (added.pullRequest) parts.push('the pull request')
  return parts.join(' and ')
}
