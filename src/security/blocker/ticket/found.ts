/**
 * What the ticket tool answers to `find-tickets` (#1523): the tickets whose body holds the marker of an advisory, read strictly. The answer comes from a
 * tool the project installed, but the tickets in it were written by anyone who can open an issue on a public repository, so the shape is checked field by
 * field and an answer that is not exactly this shape is a failed search, never a list that happens to be shorter.
 *
 * ```
 * { "complete": true, "tickets": [ { "number": 12, "state": "open", "stateReason": null, "title": "…", "body": "…",
 *                                    "authorAssociation": "OWNER", "createdAt": "2026-12-23T05:17:00Z", "updatedAt": "…" } ] }
 * ```
 *
 * `complete` is `false` when the tool stopped reading before the end of its list (its bound): the tickets it did read are real, and the ones it did not read
 * could be the ticket this run is looking for.
 */

export interface FoundTicket {
  number: number
  open: boolean
  stateReason: string | null
  title: string
  body: string
  /** GitHub's `author_association` of whoever wrote the ticket, upper case; `''` when the tool says none. */
  association: string
  createdAt: number
  updatedAt: number
}

export interface FindResult {
  complete: boolean
  tickets: FoundTicket[]
}

/** The most tickets and the most characters of a body one answer holds: a body is at most 65536 characters on GitHub. */
export const FOUND_MAX_TICKETS = 500
export const FOUND_BODY_MAX = 262_144

/** `author_association` values of someone who may write to the repository: the only ones whose tickets count. */
export const WRITE_ASSOCIATIONS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

/** Can the author of this ticket write to the repository? The marker is plain text anyone can type, so a ticket of anyone else proves nothing. */
export const isMaintainerTicket = (ticket: FoundTicket): boolean => WRITE_ASSOCIATIONS.has(ticket.association)

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function timeOf(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 40) return undefined
  const time = Date.parse(value)
  return Number.isNaN(time) ? undefined : time
}

function ticketOf(value: unknown): FoundTicket | undefined {
  if (!isRecord(value)) return undefined
  const { number, state, stateReason, title, body, authorAssociation } = value
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return undefined
  if (state !== 'open' && state !== 'closed') return undefined
  if (stateReason !== null && stateReason !== undefined && (typeof stateReason !== 'string' || stateReason.length > 40)) return undefined
  if (typeof title !== 'string' || title.length > 1000) return undefined
  if (typeof body !== 'string' || body.length > FOUND_BODY_MAX) return undefined
  if (authorAssociation !== null && authorAssociation !== undefined && (typeof authorAssociation !== 'string' || authorAssociation.length > 40)) return undefined
  const createdAt = timeOf(value.createdAt)
  const updatedAt = timeOf(value.updatedAt)
  if (createdAt === undefined || updatedAt === undefined) return undefined
  return { number, open: state === 'open', stateReason: stateReason ?? null, title, body, association: (authorAssociation ?? '').toUpperCase(), createdAt, updatedAt }
}

/** The answer of `find-tickets`, or `undefined` when it is not exactly the shape above. */
export function parseFound(output: string): FindResult | undefined {
  let value: unknown
  try {
    value = JSON.parse(output)
  } catch {
    return undefined
  }
  if (!isRecord(value) || typeof value.complete !== 'boolean' || !Array.isArray(value.tickets) || value.tickets.length > FOUND_MAX_TICKETS) return undefined
  const tickets: FoundTicket[] = []
  for (const entry of value.tickets) {
    const ticket = ticketOf(entry)
    if (ticket === undefined) return undefined
    tickets.push(ticket)
  }
  return { complete: value.complete, tickets }
}
