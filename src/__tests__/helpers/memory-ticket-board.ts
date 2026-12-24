import { BoardError, type BoardCapabilities, type TicketBoard } from '../../security/blocker/ticket/board'
import type { ClassifiedAdvisory, ClassifyAnswer } from '../../security/blocker/contract'
import type { FindResult, FoundTicket } from '../../security/blocker/ticket/found'
import type { TicketDeps } from '../../security/blocker/ticket/run'

/**
 * A ticket tool in memory for the specs of `sf security ticket` (#1523): the tickets of a repository, the seven things the command asks of the tool, and the
 * hooks a spec needs to make something go wrong at the moment it matters. Nothing here reaches a forge, and no real ticket is read, created, edited or closed.
 *
 * It is not poorer than the real tool where the specs lean on it: a search returns every ticket whose body holds the text, a closed ticket is still in the
 * answer, an association is whatever the ticket says, and a creation gets the next number and the time of the clock the spec runs on.
 */

export interface MemoryTicket extends FoundTicket {
  /** The numbers of the tickets this one was closed as a duplicate of, and the comment of that closing. */
  duplicateOf?: number
  comments: string[]
}

export interface MemoryOptions {
  capabilities?: BoardCapabilities
  /** The association the tickets created through this board get (what the account of the developer is: a maintainer). */
  creator?: string
  /** A search that stops before the end of the list. */
  incomplete?: boolean
  /** The first searches of the board wait until this many of them are waiting: two runs that have both found nothing before either creates. */
  holdFirstFinds?: number
  /** A ticket created through the board is not in the answers of the first `n` searches that come after it (a search index that lags). `Infinity`: never. */
  hideCreatedFor?: number
  fail?: Partial<Record<'find' | 'read' | 'create' | 'edit' | 'close', true>>
  /** Called after every creation, with the new ticket: a concurrent run, a person closing it. */
  afterCreate?: (ticket: MemoryTicket, board: MemoryBoard) => void
  /** Called after every edit, with the number edited and how many edits there were: another writer landing over this one. */
  afterEdit?: (ticket: MemoryTicket, edits: number, board: MemoryBoard) => void
  /** The next ticket number. */
  next?: number
  /** `create` answers that a step after the creation failed. */
  incompleteCreation?: boolean
}

export interface MemoryBoard extends TicketBoard {
  tickets: Map<number, MemoryTicket>
  /** What was asked of it, in order: `capabilities`, `find`, `find since`, `read 12`, `create`, `edit 12`, `close 13 of 12`. */
  calls: string[]
  creations: Array<{ title: string; body: string; milestone: string | null }>
  clock: { time: number }
  /** Put a ticket in the repository. */
  seed(ticket: Partial<MemoryTicket> & { body: string }): MemoryTicket
}

export function memoryBoard(options: MemoryOptions = {}): MemoryBoard {
  const tickets = new Map<number, MemoryTicket>()
  const calls: string[] = []
  const creations: MemoryBoard['creations'] = []
  const clock = { time: Date.parse('2026-12-23T12:00:00Z') }
  let next = options.next ?? 1
  let edits = 0
  const hidden = new Map<number, number>()
  const waiting: Array<() => void> = []
  let held = 0

  const seed: MemoryBoard['seed'] = (partial) => {
    const number = partial.number ?? next++
    const ticket: MemoryTicket = {
      number,
      open: true,
      stateReason: null,
      title: 'A ticket',
      association: 'OWNER',
      createdAt: clock.time,
      updatedAt: clock.time,
      comments: [],
      ...partial
    }
    if (number >= next) next = number + 1
    tickets.set(number, ticket)
    return ticket
  }

  const board: MemoryBoard = {
    tickets,
    calls,
    creations,
    clock,
    seed,

    async capabilities() {
      calls.push('capabilities')
      return options.capabilities ?? { ok: true }
    },

    async find({ since }) {
      calls.push(since === undefined ? 'find' : 'find since')
      if (options.fail?.find) throw new BoardError('search')
      if (options.holdFirstFinds !== undefined && since === undefined && held < options.holdFirstFinds) {
        held += 1
        if (held < options.holdFirstFinds) await new Promise<void>((resolve) => waiting.push(resolve))
        else for (const release of waiting.splice(0)) release()
      }
      const visible = [...tickets.values()].filter((ticket) => {
        const left = hidden.get(ticket.number)
        if (left === undefined) return true
        if (left === 0) return true
        hidden.set(ticket.number, left - 1)
        return false
      })
      const result: FindResult = { complete: options.incomplete !== true, tickets: visible.map((ticket) => ({ ...ticket })) }
      return result
    },

    async read(number) {
      calls.push(`read ${number}`)
      if (options.fail?.read) throw new BoardError('search')
      const ticket = tickets.get(number)
      return ticket === undefined ? null : { ...ticket }
    },

    async create(input) {
      calls.push('create')
      creations.push(input)
      if (options.fail?.create) throw new BoardError('create')
      const ticket = seed({ title: input.title, body: input.body, association: options.creator ?? 'OWNER', createdAt: clock.time })
      if (options.hideCreatedFor !== undefined) hidden.set(ticket.number, options.hideCreatedFor)
      options.afterCreate?.(ticket, board)
      return { ticket: ticket.number, complete: options.incompleteCreation !== true }
    },

    async edit(number, body) {
      calls.push(`edit ${number}`)
      if (options.fail?.edit) throw new BoardError('write')
      const ticket = tickets.get(number)
      if (ticket === undefined) throw new BoardError('write')
      ticket.body = body
      ticket.updatedAt = clock.time
      edits += 1
      options.afterEdit?.(ticket, edits, board)
    },

    async closeDuplicate(number, of, comment) {
      calls.push(`close ${number} of ${of}`)
      if (options.fail?.close) throw new BoardError('write')
      const ticket = tickets.get(number)
      if (ticket === undefined) throw new BoardError('write')
      ticket.open = false
      ticket.stateReason = 'duplicate'
      ticket.duplicateOf = of
      ticket.comments.push(comment)
    }
  }
  return board
}

/** The dependencies of a run on a clock that only the spec's sleeps move. */
export function runDeps(board: MemoryBoard, extra: Partial<TicketDeps> = {}): TicketDeps & { slept: () => number } {
  let slept = 0
  return {
    board,
    milestone: async () => 'v1.6.0',
    sleep: async (ms) => {
      slept += ms
      board.clock.time += ms
    },
    now: () => board.clock.time,
    slept: () => slept,
    ...extra
  }
}

/** An advisory of the report, as `classify` returns it. */
export function classifiedAdvisory(id: string, extra: Partial<ClassifiedAdvisory> = {}): ClassifiedAdvisory {
  return {
    id,
    ecosystem: 'npm',
    package: 'lodash',
    version: '4.17.20',
    fixedVersion: '4.17.21',
    severity: 'high',
    surface: 'shipped-runtime',
    location: 'web',
    reason: 'lockfile-entry-unchanged',
    files: [],
    ...extra
  }
}

/** The answer of `classify` for a pull request whose check is blocked by the advisories given. */
export function classifiedAnswer(shared: ClassifiedAdvisory[], extra: Partial<ClassifyAnswer> = {}): ClassifyAnswer {
  return {
    securityClassifyVersion: 1,
    pullRequest: 12,
    check: 'Dependency security / Dependency security',
    verdict: 'shared',
    classified: true,
    scan: true,
    reason: null,
    message: 'This blocker is shared.',
    head: { sha: 'a'.repeat(40), base: 'develop' },
    report: { status: 'blocked-policy', generatedAt: '2026-12-23T05:17:00Z', run: 555, artifact: 'dependency-security-report' },
    own: [],
    shared,
    counts: { blocking: shared.length, own: 0, shared: shared.length },
    ...extra
  }
}
