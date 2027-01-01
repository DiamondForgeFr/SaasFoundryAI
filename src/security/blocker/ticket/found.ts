/**
 * What the ticket tool answers to `find-tickets` (#1523): the tickets whose body holds the marker of an advisory, read strictly. The answer comes from a
 * tool the project installed, but the tickets in it were written by anyone who can open an issue on a public repository, so the shape is checked field by
 * field and an answer that is not exactly this shape is a failed search, never a list that happens to be shorter.
 *
 * ```
 * { "complete": true, "viewer": "a-login", "ignoredTotal": 3, "ignored": [ { "number": 9, "author": "someone" } ],
 *   "tickets": [ { "number": 12, "state": "open", "stateReason": null, "title": "…", "body": "…", "authorAssociation": "OWNER",
 *                  "author": "a-login", "authorPermission": "admin", "createdAt": "2026-12-23T05:17:00Z", "updatedAt": "…" } ] }
 * ```
 *
 * `complete` is `false` when the tool stopped reading before the end of its list (its bound): the tickets it did read are real, and the ones it did not read
 * could be the ticket this run is looking for.
 *
 * The tool drops, before any bound, the tickets of an author who cannot write to the repository: their bodies are never carried (a stranger can open a
 * large issue as easily as a small one), and they are only counted (`ignoredTotal`) and listed by number and author (`ignored`, a bounded list). The one
 * exception is a ticket of the account that runs the command (`viewer`): it is kept whole, so that a run can tell that its own tickets are not believed.
 * `authorPermission` is the permission the repository gives the author (`admin`, `maintain`, `write`, `triage`, `read`, `none`), `null` when the tool could
 * not read it, or did not look (the author is an `OWNER`, who needs no proof).
 *
 * A ticket asked for alone (`--ticket`) with its edit history (`--with-edits`) carries `edits`: what the forge recorded of the saves of its body (`at`, `diff`), or
 * `null` when the forge gives none. A list carries none.
 *
 * A list can name the same ticket twice (an issue opened while its pages are read moves the next page by one): the first is kept.
 *
 * In a project whose tickets are keys (`workflow.ticketKey`), `number` is a key of that project, as text, and never a number: a number there is an issue or a
 * pull request of GitHub. `indexed: false` marks a ticket the tool knows of by other means than its search (it created it), which the search does not name yet.
 */

import { parseTicket, type TicketKeyStyle, type TicketRef } from '../../../workflow/ticket-key'

/** A ticket, as this project writes them: the number of an issue, or a key such as `PROJ-12`. A pull request is always a number. */
export type TicketId = TicketRef

/**
 * One save of the body of a ticket, as the forge records it: the time of the save (`editedAt`) and the whole body that save wrote (`diff`), untrusted text.
 * The first save of a ticket is recorded twice, the second entry holding the body it replaced, with the time the ticket was created. The account that saved is
 * not carried: this command names no account.
 */
export interface TicketEdit {
  at: number
  diff: string
}

export interface FoundTicket {
  number: TicketId
  open: boolean
  stateReason: string | null
  title: string
  body: string
  /** GitHub's `author_association` of whoever wrote the ticket, upper case; `''` when the tool says none. */
  association: string
  /** The login of whoever wrote the ticket, `null` when the tool does not say. */
  author: string | null
  /** What the repository lets the author do (`admin`, `maintain`, `write`, `triage`, `read`, `none`), `null` when the tool could not read it. */
  permission: string | null
  createdAt: number
  updatedAt: number
  /** The saves of the body, when the ticket was read with its history and the forge gave it; `null` otherwise. */
  edits: TicketEdit[] | null
  /** Set when the search of the tool did not name the ticket: it proves nothing about the other tickets the search would name. */
  unindexed?: true
}

/** A ticket the tool dropped because its author cannot write to the repository: its number and its author, never its body. */
export interface IgnoredTicket {
  number: TicketId
  author: string | null
}

export interface FindResult {
  complete: boolean
  /** The login of the account the tool runs as, `null` when it cannot tell. */
  viewer: string | null
  tickets: FoundTicket[]
  /** The tickets the tool dropped, a bounded list: `ignoredTotal` counts them all. */
  ignored: IgnoredTicket[]
  ignoredTotal: number
}

/** The most tickets and the most characters of a body one answer holds: a body is at most 65536 characters on GitHub. */
export const FOUND_MAX_TICKETS = 500
export const FOUND_BODY_MAX = 262_144
export const FOUND_MAX_IGNORED = 200

/** `author_association` values of someone who may write to the repository: the only ones whose tickets count, unless the permission of the author says otherwise. */
export const WRITE_ASSOCIATIONS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
/** The permissions that can write to the repository. */
export const WRITE_PERMISSIONS: ReadonlySet<string> = new Set(['admin', 'maintain', 'write'])

export const FOUND_MAX_EDITS = 50

/** Does the author of a ticket write to the repository? `yes`, `no`, or `unknown` when it cannot be said. */
export type Trust = 'yes' | 'no' | 'unknown'

/**
 * Can the author of this ticket write to the repository? The marker is plain text anyone can type, so a ticket of anyone else proves nothing.
 *
 * An association is not proof of write access: a member of an organization, or a collaborator, may be allowed to read and nothing else. So when the tool read
 * the permission of the author, the permission decides (it can only take trust away, never give it to an association that is not one of the three). When it
 * could not, the owner stands (an owner can write, whatever else is unknown), and a member or a collaborator is `unknown`: such a ticket may be read and
 * linked, but never written to or closed on the strength of an association alone.
 *
 * A ticket named by a key is on no repository, and its tool reads no permission. Its association is the tool's own word: on Jira, `MEMBER` is a person of the
 * site with an Atlassian account, whom the project let create the ticket, and nobody else is. That is who is believed there (#1579).
 */
export function trustOf(ticket: FoundTicket): Trust {
  if (!WRITE_ASSOCIATIONS.has(ticket.association)) return 'no'
  if (ticket.permission !== null) return WRITE_PERMISSIONS.has(ticket.permission) ? 'yes' : 'no'
  return ticket.association === 'OWNER' || typeof ticket.number === 'string' ? 'yes' : 'unknown'
}

/** Is the ticket one of someone who is, or may be, allowed to write? What is read, linked and reused is: what is written to is `canWriteTicket`. */
export const isMaintainerTicket = (ticket: FoundTicket): boolean => trustOf(ticket) !== 'no'

/** Is the author of the ticket known to write to the repository? A write or a close needs it. */
export const canWriteTicket = (ticket: FoundTicket): boolean => trustOf(ticket) === 'yes'

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function timeOf(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 40) return undefined
  const time = Date.parse(value)
  return Number.isNaN(time) ? undefined : time
}

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/

/** A login, `null` for none, `undefined` for a value that is neither. */
function loginOf(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null
  return typeof value === 'string' && LOGIN.test(value) ? value : undefined
}

function permissionOf(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null
  return typeof value === 'string' && /^[a-z]{1,20}$/.test(value) ? value : undefined
}

/** The saves of a body, `null` for none given, `undefined` for a value that is not that. */
function editsOf(value: unknown): TicketEdit[] | null | undefined {
  if (value === null || value === undefined) return null
  if (!Array.isArray(value) || value.length > FOUND_MAX_EDITS) return undefined
  const edits: TicketEdit[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return undefined
    const at = timeOf(entry.at)
    const diff = entry.diff === null || entry.diff === undefined ? '' : entry.diff
    if (at === undefined || typeof diff !== 'string' || diff.length > FOUND_BODY_MAX) return undefined
    edits.push({ at, diff })
  }
  return edits
}

/** The ticket an answer names, in the style of the project and in no other: a number for an issue, a key of the project, as text, for a key. */
function idOf(value: unknown, key: TicketKeyStyle): TicketId | undefined {
  if (key.style === 'key') return typeof value === 'string' ? parseTicket(value, key) : undefined
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function ticketOf(value: unknown, key: TicketKeyStyle): FoundTicket | undefined {
  if (!isRecord(value)) return undefined
  const { state, stateReason, title, body, authorAssociation, indexed } = value
  const number = idOf(value.number, key)
  if (number === undefined) return undefined
  if (indexed !== undefined && typeof indexed !== 'boolean') return undefined
  if (state !== 'open' && state !== 'closed') return undefined
  if (stateReason !== null && stateReason !== undefined && (typeof stateReason !== 'string' || stateReason.length > 40)) return undefined
  if (typeof title !== 'string' || title.length > 1000) return undefined
  if (typeof body !== 'string' || body.length > FOUND_BODY_MAX) return undefined
  if (authorAssociation !== null && authorAssociation !== undefined && (typeof authorAssociation !== 'string' || authorAssociation.length > 40)) return undefined
  const author = loginOf(value.author)
  const permission = permissionOf(value.authorPermission)
  const createdAt = timeOf(value.createdAt)
  const updatedAt = timeOf(value.updatedAt)
  const edits = editsOf(value.edits)
  if (author === undefined || permission === undefined || createdAt === undefined || updatedAt === undefined || edits === undefined) return undefined
  return {
    number,
    open: state === 'open',
    stateReason: stateReason ?? null,
    title,
    body,
    association: (authorAssociation ?? '').toUpperCase(),
    author,
    permission,
    createdAt,
    updatedAt,
    edits,
    ...(indexed === false ? { unindexed: true as const } : {})
  }
}

function ignoredOf(value: unknown, key: TicketKeyStyle): IgnoredTicket | undefined {
  if (!isRecord(value)) return undefined
  const number = idOf(value.number, key)
  if (number === undefined) return undefined
  const author = loginOf(value.author)
  return author === undefined ? undefined : { number, author }
}

/** The answer of `find-tickets`, or `undefined` when it is not exactly the shape above. */
export function parseFound(output: string, key: TicketKeyStyle = { style: 'number' }): FindResult | undefined {
  let value: unknown
  try {
    value = JSON.parse(output)
  } catch {
    return undefined
  }
  if (!isRecord(value) || typeof value.complete !== 'boolean' || !Array.isArray(value.tickets) || value.tickets.length > FOUND_MAX_TICKETS) return undefined
  const viewer = loginOf(value.viewer)
  if (viewer === undefined) return undefined
  const tickets: FoundTicket[] = []
  for (const entry of value.tickets) {
    const ticket = ticketOf(entry, key)
    if (ticket === undefined) return undefined
    // the same ticket twice (a page moved while it was read): the first is the one, so that a ticket is never its own rival
    if (!tickets.some((known) => known.number === ticket.number)) tickets.push(ticket)
  }
  const rawIgnored = value.ignored === undefined ? [] : value.ignored
  if (!Array.isArray(rawIgnored) || rawIgnored.length > FOUND_MAX_IGNORED) return undefined
  const ignored: IgnoredTicket[] = []
  for (const entry of rawIgnored) {
    const one = ignoredOf(entry, key)
    if (one === undefined) return undefined
    if (!ignored.some((known) => known.number === one.number)) ignored.push(one)
  }
  const total = value.ignoredTotal === undefined ? ignored.length : value.ignoredTotal
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < ignored.length) return undefined
  return { complete: value.complete, viewer, tickets, ignored, ignoredTotal: total }
}
