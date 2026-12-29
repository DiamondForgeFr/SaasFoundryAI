/**
 * The ticket key grammar (#1575): how a ticket is written, in number style (`#12`, a GitHub issue) or in key style (`PROJ-12`, one project key per
 * repository). `workflow.ticketKey` of the manifest says which; absent means number style.
 *
 * The workflow scripts hold the same grammar in `sf-workflow/lib/ticket-key.sh`; `ticket-key.conformance.spec.ts` runs one table of cases through both.
 * Guards read the current style only; records (ledger, routing) read a number or a key of any project.
 */
export type TicketKeyStyle = { style: 'number' } | { style: 'key'; projectKey: string }

/** A ticket as a record holds it: an issue number, or a key such as `PROJ-12`. */
export type TicketRef = number | string

export type TicketKeyRead = { ok: true; key: TicketKeyStyle } | { ok: false; issue: string; remediation: string }

/** A project key: letters first, then letters, digits or `_`. None of them means anything in an expression, a path or a shell word. */
export const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]+$/

const TICKET_NUMBER = '[1-9][0-9]*'
const EXPECTED_FIELD = 'Write {"style":"number"} or {"style":"key","projectKey":"PROJ"}, or remove the field.'

const refusals = {
  unreadable: ['.saasfoundry.json could not be read as a manifest', 'Fix the manifest, or run `sf status` to see what is wrong with it.'],
  shape: ['workflow.ticketKey is not an object', EXPECTED_FIELD],
  style: ['workflow.ticketKey.style is neither "number" nor "key"', EXPECTED_FIELD],
  projectKey: ['workflow.ticketKey.projectKey is not a project key', 'With style "key", it matches ^[A-Z][A-Z0-9_]+$, for example PROJ.'],
  tool: [
    'workflow.ticketKey.style is "key" and workflow.tool is "github-projects", whose tickets are GitHub issue numbers',
    'Remove workflow.ticketKey, or set workflow.tool to the tool that holds the keys.'
  ]
} as const

function refuse(reason: keyof typeof refusals): TicketKeyRead {
  const [issue, remediation] = refusals[reason]
  return { ok: false, issue, remediation }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The style of a parsed manifest. A field that does not hold is refused, never read as number style. */
export function readTicketKey(manifest: unknown): TicketKeyRead {
  if (!isRecord(manifest)) return refuse('unreadable')
  const workflow = manifest.workflow ?? {}
  if (!isRecord(workflow)) return refuse('unreadable')
  const field = workflow.ticketKey
  if (field === undefined || field === null) return { ok: true, key: { style: 'number' } }
  if (!isRecord(field)) return refuse('shape')
  if (field.style === 'number') return { ok: true, key: { style: 'number' } }
  if (field.style !== 'key') return refuse('style')
  const projectKey = field.projectKey
  if (typeof projectKey !== 'string' || !PROJECT_KEY_PATTERN.test(projectKey)) return refuse('projectKey')
  if (workflow.tool === 'github-projects') return refuse('tool')
  return { ok: true, key: { style: 'key', projectKey } }
}

/**
 * The regular expression source of a ticket identifier. Number style returns `numberSource` unchanged, so a caller keeps the exact expression it has today.
 */
export function ticketSource(key: TicketKeyStyle, numberSource: string): string {
  return key.style === 'number' ? numberSource : `${key.projectKey}-${TICKET_NUMBER}`
}

/** `readTicketKey`, for a command that cannot go on without it: a field that does not hold is an error, never numbers on a guess. */
export function ticketKeyOf(manifest: unknown): TicketKeyStyle {
  const read = readTicketKey(manifest)
  if (!read.ok) throw new Error(`${read.issue}. ${read.remediation}`)
  return read.key
}

/** A ticket argument in the style of the project, as a record holds it (a number, or the key), or undefined: a key takes its own project, its case, no `#` and no leading zero. */
export function parseTicket(value: string, key: TicketKeyStyle): TicketRef | undefined {
  if (!new RegExp(`^(?:${ticketSource(key, TICKET_NUMBER)})$`).test(value)) return undefined
  const ticket = key.style === 'number' ? Number(value) : value
  return isTicketRef(ticket) ? ticket : undefined
}

/** A ticket as messages write it: `#12`, or the key as it is. */
export function showTicket(ticket: TicketRef): string {
  return typeof ticket === 'number' || /^[0-9]+$/.test(ticket) ? `#${ticket}` : ticket
}

/** Whether a record holds a ticket: a positive number, or a well-formed key of any project. */
export function isTicketRef(value: unknown): value is TicketRef {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]+-[1-9][0-9]*$/.test(value)
}

export function expectedForm(key: TicketKeyStyle): string {
  return key.style === 'number' ? 'a ticket number such as 12' : `a ticket key such as ${key.projectKey}-12`
}
