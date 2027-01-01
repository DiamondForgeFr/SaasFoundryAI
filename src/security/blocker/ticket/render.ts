import { showTicket } from '../../../workflow/ticket-key'
import type { TicketAdvisory, TicketAnswer, TicketOutcome } from './contract'
import type { TicketId } from './found'

/**
 * The answer of `sf security ticket` for a person. Every word that came from a report, a ticket or a check is already clean in the answer (`clean`: a
 * character a terminal acts on is `?`), and the rest is written here, so nothing printed can move a cursor, change a colour or hide a line.
 */

const HEADLINES: Readonly<Record<TicketOutcome, string>> = {
  created: 'created the ticket of the shared blocker',
  reused: 'the shared blocker has its ticket',
  'would-create': 'would create the ticket of the shared blocker',
  'would-reuse': 'would reuse the ticket of the shared blocker',
  'not-shared': 'not a shared blocker: no ticket',
  unsupported: 'the ticket tool cannot file it: nothing was created',
  refused: 'refused: no ticket was created (the message says when one was written)',
  failed: 'failed'
}

function advisoryLine(advisory: TicketAdvisory): string {
  const installed = advisory.version === null ? advisory.package : `${advisory.package}@${advisory.version}`
  const fix = advisory.fixedVersion === null ? 'no fixed version in the report' : `fixed in ${advisory.fixedVersion}`
  return `${advisory.id}  ${installed} (${advisory.location}; ${fix}; ${advisory.surface})`
}

const tickets = (list: TicketId[]): string => list.map(showTicket).join(', ')

const fixLine = (underWay: boolean | null): string =>
  underWay === null ? 'so whether its fix is under way cannot be told' : underWay ? 'a fix is under way: start no other one' : 'no fix under way yet'

/** The lines of the answer, in the order a person reads them. */
export function describeTicketAnswer(answer: TicketAnswer): string[] {
  const lines = [`Check "${answer.check}" of pull request #${answer.pullRequest}: ${HEADLINES[answer.outcome]}${answer.reason === null ? '' : ` (${answer.reason})`}`]
  lines.push(`  ${answer.message}`)
  if (answer.ticket !== null) lines.push(`  ticket: ${showTicket(answer.ticket)}${answer.milestone === null ? '' : `, milestone ${answer.milestone}`}`)
  else if (answer.milestone !== null) lines.push(`  milestone: ${answer.milestone}`)
  if (answer.ticketStatus !== null || answer.fixUnderWay !== null) lines.push(`  board: ${answer.ticketStatus ?? 'no column'}, ${fixLine(answer.fixUnderWay)}`)
  if (answer.added.advisories.length > 0 || answer.added.pullRequest) {
    const what = [answer.added.advisories.length > 0 ? `advisories ${answer.added.advisories.join(', ')}` : '', answer.added.pullRequest ? `pull request #${answer.pullRequest}` : ''].filter(
      (part) => part !== ''
    )
    lines.push(`  ${answer.dryRun ? 'would add' : 'added'}: ${what.join('; ')}`)
  }
  if (answer.linked.length > 0) lines.push(`  linked (closed, not reopened): ${tickets(answer.linked)}`)
  if (answer.duplicate !== null) lines.push(`  duplicate: ${showTicket(answer.duplicate.closed)} closed as a duplicate of ${showTicket(answer.duplicate.of)}`)
  if (answer.others.length > 0) lines.push(`  other open tickets that list them, not touched: ${tickets(answer.others)}`)
  if (answer.ignored.length > 0) lines.push(`  ignored, their author cannot write to the repository: ${tickets(answer.ignored.map((entry) => entry.ticket))}`)
  if (answer.missing.length > 0) lines.push(`  the ticket tool lacks: ${answer.missing.join(', ')}`)
  if (answer.advisories.length > 0) {
    lines.push(`  Advisories (${answer.advisories.length}):`)
    for (const advisory of answer.advisories) lines.push(`    ${advisoryLine(advisory)}`)
  }
  for (const warning of answer.warnings) lines.push(`  warning: ${warning}`)
  return lines
}
