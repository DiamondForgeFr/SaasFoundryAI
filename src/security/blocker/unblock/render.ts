import { showTicket } from '../../../workflow/ticket-key'
import { clean } from '../text'
import type { TicketId } from '../ticket/found'
import type { UnblockAnswer, UnblockEntry } from './contract'

/** The answer of `sf security unblock` for a person: the message first, then what each pull request is at, and what was written. */

const RECORDS = {
  written: (ticket: TicketId) => `The record was written into ${showTicket(ticket)}.`,
  unchanged: (ticket: TicketId) => `${showTicket(ticket)} holds this record already: nothing was written.`,
  'would-write': (ticket: TicketId) => `Dry run: the record of ${showTicket(ticket)} would be written.`
}

function lineOf(entry: UnblockEntry): string {
  const run = entry.run === null ? '' : ` run ${entry.run}`
  const why = entry.reason === null ? '' : ` (${entry.reason})`
  const needs = entry.needs === null ? '' : `: ${entry.needs}`
  return `  #${entry.pullRequest} ${entry.state}${run}${why}${needs}`
}

export function describeUnblockAnswer(answer: UnblockAnswer): string[] {
  const lines = [answer.message, ...answer.pullRequests.map(lineOf)]
  if (answer.record !== null) lines.push(RECORDS[answer.record](answer.ticket))
  lines.push(...answer.warnings.map((warning) => `Warning: ${warning}`))
  return lines.map((line) => clean(line, 600))
}
