import { BoardError, type BoardCapabilities, type CloseMode, type TicketBoard } from '../../security/blocker/ticket/board'
import type { ClassifiedAdvisory, ClassifyAnswer } from '../../security/blocker/contract'
import { WRITE_ASSOCIATIONS, type FindResult, type FoundTicket, type TicketEdit, type TicketId } from '../../security/blocker/ticket/found'
import type { TicketDeps } from '../../security/blocker/ticket/run'

/**
 * A ticket tool in memory for the specs of `sf security ticket` (#1523): the tickets of a repository, the seven things the command asks of the tool, and the
 * hooks a spec needs to make something go wrong at the moment it matters. Nothing here reaches a forge, and no real ticket is read, created, edited or closed.
 *
 * It is as strict as the real tool where the specs lean on it, because a stand-in more generous than the tool lets a defect through in green:
 *
 * - a search returns only the tickets whose body holds the text, in the state asked for, updated since the time given, and a closed ticket is in the answer
 *   of an "all" or a "closed" search and in no other;
 * - the tickets of an author who cannot write to the repository are not in the answer: they are only counted and listed by number and author, as the real
 *   adapter does it, and the one exception is a ticket of the account the board runs as (`viewer`), which is kept whole;
 * - a creation gets the next number and the time of the clock the spec runs on, with the account the board runs as for its author;
 * - a `gh` that does not know `--duplicate-of` (`oldGh`) closes with a comment and "not planned", and says so;
 * - a ticket is never closed as a duplicate of itself, as the adapter refuses it;
 * - the list of the open tickets is read by cursor, which an issue closed meanwhile does not shift (a ticket named twice by a page that moved is removed where
 *   the answer is read, `parseFound`, and is specified there);
 * - every save of a body is recorded in the history of its ticket the way GitHub records it, as read on real issues: `diff` is the whole body of the save, the
 *   time is the time of the save, and the first save of a ticket also records a second entry that holds the body it replaced, with the time the ticket was
 *   created, attributed to its author. A ticket read with its history answers the time and the body of each entry, and no account (`noHistory`: a forge that
 *   gives none); the clock moves one second at each save, as a forge's does;
 * - a spec can edit a ticket between the search and the write (`afterFind`, `afterRead`), cut a creation after the ticket exists (`createCut`), or have the
 *   creation rules refuse (`createRefused`).
 */

/** An entry of the history of a body: what the command reads (the time and the whole body), and who saved it, which it never reads. */
export interface MemoryEdit extends TicketEdit {
  editor: string | null
}

export interface MemoryTicket extends FoundTicket {
  /** The numbers of the tickets this one was closed as a duplicate of, and the comment of that closing. */
  duplicateOf?: TicketId
  comments: string[]
  /** The saves of the body, newest first, the entry of the body a first save replaced last. */
  history: MemoryEdit[]
  /** The column of the board the ticket is in, `''` for none. A ticket is created in Backlog. */
  column: string
}

export interface MemoryOptions {
  capabilities?: BoardCapabilities
  /** The association the tickets created through this board get (what the account of the developer is: a maintainer). */
  creator?: string
  /** The login of the account the board runs as; every ticket it creates is its. `'dev'` by default. */
  viewer?: string
  /** The board cannot say which account it runs as. */
  viewerUnknown?: boolean
  /** An adapter that does not drop the tickets of authors who cannot write (an older one): they are in the answer, whole. The command must not believe them either. */
  keepStrangers?: boolean
  /** A search that stops before the end of the list. */
  incomplete?: boolean
  /** The first searches of the board wait until this many of them are waiting: two runs that have both found nothing before either creates. */
  holdFirstFinds?: number
  /** A ticket created through the board is not in the answers of the first `n` searches that come after it (a search index that lags). `Infinity`: never. */
  hideCreatedFor?: number
  /** The list of the closed tickets stops before the end (a repository that holds more closed issues and pull requests than the tool reads). */
  incompleteClosed?: boolean
  /** The forge gives no history of the saves of a body. */
  noHistory?: boolean
  fail?: Partial<Record<'find' | 'findClosed' | 'read' | 'create' | 'edit' | 'close' | 'status', true>>
  /** Called after every creation, with the new ticket: a concurrent run, a person closing it. */
  afterCreate?: (ticket: MemoryTicket, board: MemoryBoard) => void
  /** Called after every edit, with the number edited and how many edits there were: another writer landing over this one. */
  afterEdit?: (ticket: MemoryTicket, edits: number, board: MemoryBoard) => void
  /** Called after every search has answered, with how many searches there were: what happens to the tickets while the run walks. */
  afterFind?: (board: MemoryBoard, finds: number) => void
  /** Called after every read of a ticket has answered, with the number read and how many reads there were: a person typing while the run walks. */
  afterRead?: (number: TicketId, reads: number, board: MemoryBoard) => void
  /** The next ticket number. */
  next?: number
  /** `create` answers that a step after the creation failed. */
  incompleteCreation?: boolean
  /** The `gh` has no `--duplicate-of`: a duplicate is closed with a comment, as not planned. */
  oldGh?: boolean
  /** The creation is cut (its time limit) after the ticket exists: it says nothing. */
  createCut?: boolean
  /** The creation ends with a failure that printed no number, after the ticket exists (the script could not read its number back). */
  createLostNumber?: boolean
  /** The creation rules of the project refuse the ticket (rule 8): nothing is created. */
  createRefused?: boolean
  /**
   * A tool whose tickets are keys (Jira): a ticket is `PROJ-1`, no history, no permission and no login are given, a body is kept in another form than it was
   * sent (`heldForm`), a body is written only while the ticket still holds the one that was read, and a ticket the search does not name yet is in the answer
   * all the same, marked `unindexed`, instead of missing from it (`hideCreatedFor`).
   */
  projectKey?: string
  /** The longest text the tool holds. */
  maxHeld?: number
  /** A ticket whose body holds what the tool cannot write again. */
  locked?: TicketId
  /** The answer to an edit is lost: after the body was saved, or with nothing saved. */
  editCut?: 'saved' | 'unsaved'
}

/** What a tool that keeps another format gives back, as Jira does: empty lines beside a marker, no space left at the end of a line, one empty line between two parts, none at the ends. */
export const heldForm = (text: string): string =>
  text
    .replace(/^(<!-- sf-security-(?:blocker|unblock):.*-->)$/gm, '\n$1\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

export interface MemoryBoard extends TicketBoard {
  tickets: Map<TicketId, MemoryTicket>
  /** What was asked of it, in order: `capabilities`, `find open`, `find all`, `find all since`, `read 12`, `read 12 with edits`, `create`, `edit 12`, `close 13 of 12`. */
  calls: string[]
  creations: Array<{ title: string; body: string; milestone: string | null }>
  clock: { time: number }
  /** Put a ticket in the repository. */
  seed(ticket: Partial<MemoryTicket> & { body: string }): MemoryTicket
  /** Someone saves the body of a ticket: the history records it as GitHub does, and the clock moves. */
  save(number: TicketId, body: string, editor: string | null): void
}

export function memoryBoard(options: MemoryOptions = {}): MemoryBoard {
  const tickets = new Map<TicketId, MemoryTicket>()
  const calls: string[] = []
  const creations: MemoryBoard['creations'] = []
  const clock = { time: Date.parse('2026-12-23T12:00:00Z') }
  const keyed = options.projectKey !== undefined
  const kept = (text: string): string => (keyed ? heldForm(text) : text)
  const viewer = options.viewerUnknown === true ? null : (options.viewer ?? (keyed ? 'self' : 'dev'))
  let next = options.next ?? 1
  let edits = 0
  let finds = 0
  let reads = 0
  const hidden = new Map<TicketId, number>()
  const waiting: Array<() => void> = []
  let held = 0

  const seed: MemoryBoard['seed'] = (partial) => {
    const number = partial.number ?? (keyed ? `${options.projectKey}-${next++}` : next++)
    const ticket: MemoryTicket = {
      number,
      open: true,
      stateReason: null,
      title: 'A ticket',
      association: keyed ? 'MEMBER' : 'OWNER',
      author: keyed ? null : 'maintainer',
      permission: null,
      createdAt: clock.time,
      updatedAt: clock.time,
      comments: [],
      edits: null,
      history: [],
      column: 'Backlog',
      ...partial,
      body: kept(partial.body)
    }
    const rank = Number(String(number).replace(/^.*-/, ''))
    if (rank >= next) next = rank + 1
    tickets.set(number, ticket)
    return ticket
  }

  /**
   * A save of a body: the forge moves its clock and the ticket is updated. The history gets an entry with the time of the save and the whole body it wrote; the
   * first save of a ticket gets a second one, holding the body it replaced, with the time the ticket was created and the author of the ticket.
   */
  const save = (number: TicketId, body: string, editor: string | null): void => {
    const ticket = tickets.get(number)
    if (ticket === undefined) throw new Error(`no ticket #${number}`)
    const replaced = ticket.body
    clock.time += 1000
    ticket.body = kept(body)
    ticket.updatedAt = clock.time
    const first = ticket.history.length === 0
    ticket.history.unshift({ at: clock.time, editor, diff: body })
    if (first) ticket.history.push({ at: ticket.createdAt, editor: ticket.author, diff: replaced })
  }

  const board: MemoryBoard = {
    ...(keyed ? { late: true } : {}),
    tickets,
    calls,
    creations,
    clock,
    seed,
    save,

    async capabilities() {
      calls.push('capabilities')
      return options.capabilities ?? { ok: true }
    },

    async find({ contains, since, state }) {
      const every = state === undefined || state === 'all'
      calls.push(`find ${every ? 'all' : state}${since === undefined ? '' : ' since'}`)
      finds += 1
      if (options.fail?.find) throw new BoardError('search')
      if (options.fail?.findClosed && state === 'closed') throw new BoardError('search')
      if (options.holdFirstFinds !== undefined && since === undefined && held < options.holdFirstFinds) {
        held += 1
        if (held < options.holdFirstFinds) await new Promise<void>((resolve) => waiting.push(resolve))
        else for (const release of waiting.splice(0)) release()
      }
      const unindexed = new Set<TicketId>()
      const visible = [...tickets.values()].filter((ticket) => {
        if (!ticket.body.includes(contains)) return false
        if (since !== undefined && ticket.updatedAt < Date.parse(since)) return false
        if (state === 'open' && !ticket.open) return false
        if (state === 'closed' && ticket.open) return false
        const left = hidden.get(ticket.number)
        if (left === undefined) return true
        if (left === 0) return true
        hidden.set(ticket.number, left - 1)
        if (keyed) unindexed.add(ticket.number)
        return keyed
      })
      const believed = (ticket: MemoryTicket): boolean => options.keepStrangers === true || WRITE_ASSOCIATIONS.has(ticket.association) || (viewer !== null && ticket.author === viewer)
      const result: FindResult = {
        complete: options.incomplete !== true && !(options.incompleteClosed === true && state === 'closed'),
        viewer,
        tickets: visible.filter(believed).map((ticket) => ({ ...ticket, edits: null, ...(unindexed.has(ticket.number) ? { unindexed: true as const } : {}) })),
        ignored: visible.filter((ticket) => !believed(ticket)).map((ticket) => ({ number: ticket.number, author: ticket.author })),
        ignoredTotal: visible.filter((ticket) => !believed(ticket)).length
      }
      options.afterFind?.(board, finds)
      return result
    },

    async read(number, readOptions = {}) {
      calls.push(`read ${number}${readOptions.edits === true ? ' with edits' : ''}`)
      if (options.fail?.read) throw new BoardError('search')
      reads += 1
      const ticket = tickets.get(number)
      const withHistory = readOptions.edits === true && options.noHistory !== true && !keyed
      // the account that saved is not in what the command reads
      const answer: FoundTicket | null = ticket === undefined ? null : { ...ticket, edits: withHistory ? ticket.history.map(({ at, diff }) => ({ at, diff })) : null }
      options.afterRead?.(number, reads, board)
      return answer
    },

    async status(number) {
      calls.push(`status ${number}`)
      const ticket = tickets.get(number)
      if (options.fail?.status || ticket === undefined) throw new BoardError('search')
      return ticket.column
    },

    async create(input) {
      calls.push('create')
      creations.push(input)
      if (options.fail?.create) throw new BoardError('create')
      if (options.createRefused) throw new BoardError('create', { rules: true })
      const ticket = seed({ title: input.title, body: input.body, association: options.creator ?? (keyed ? 'MEMBER' : 'OWNER'), author: viewer, createdAt: clock.time })
      if (options.hideCreatedFor !== undefined) hidden.set(ticket.number, options.hideCreatedFor)
      options.afterCreate?.(ticket, board)
      if (options.createCut || options.createLostNumber) throw new BoardError('create')
      return { ticket: ticket.number, complete: options.incompleteCreation !== true }
    },

    // local on the real tool too, and no call on GitHub: it is not in `calls`
    async held(text) {
      return options.maxHeld !== undefined && text.length > options.maxHeld ? null : kept(text)
    },

    async edit(number, body, read) {
      calls.push(`edit ${number}`)
      if (options.fail?.edit) throw new BoardError('write')
      if (!tickets.has(number)) throw new BoardError('write')
      if (options.locked === number) throw new BoardError('write', { locked: ['media', 'card'] })
      if (keyed && tickets.get(number)?.body !== read) throw new BoardError('write', { changed: true })
      if (options.editCut !== 'unsaved') save(number, body, viewer)
      if (options.editCut) throw new BoardError('write', { uncertain: true })
      const ticket = tickets.get(number)
      edits += 1
      if (ticket !== undefined) options.afterEdit?.(ticket, edits, board)
    },

    async closeDuplicate(number, of, comment): Promise<CloseMode> {
      calls.push(`close ${number} of ${of}`)
      // the adapter refuses a ticket as the duplicate of itself
      if (number === of) throw new BoardError('write')
      if (options.fail?.close) throw new BoardError('write')
      const ticket = tickets.get(number)
      if (ticket === undefined) throw new BoardError('write')
      ticket.open = false
      ticket.updatedAt = clock.time
      ticket.comments.push(comment)
      if (options.oldGh === true) {
        ticket.stateReason = 'not_planned'
        return 'not-planned'
      }
      ticket.stateReason = 'duplicate'
      ticket.duplicateOf = of
      return 'duplicate'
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
