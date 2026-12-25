import { parseTicket, showTicket, TicketKeyStyle, ticketSource } from '../../workflow/ticket-key'

// How the SRS pages, and what the SRS commands say, name a ticket (#1575). The grammar is `src/workflow/ticket-key.ts`; what is
// here is what only the SRS needs: a page is a record, so a project in key style still reads the `#12` it wrote before the switch.
// A project in number style reads numbers only, and a key of another project is the text of whoever wrote it, never a ticket.

export const NUMBER_STYLE: TicketKeyStyle = { style: 'number' }

/** The regular expression source of a ticket as a page holds it, `#` included: `#12`, and `PROJ-12` in key style. */
export function recordedTicketSource(key: TicketKeyStyle): string {
  return key.style === 'number' ? '#\\d+' : `(?:#\\d+|${ticketSource(key, '\\d+')})`
}

/** The ticket a reference matched by `recordedTicketSource` names: `12`, or `PROJ-12`. */
export function ticketOfReference(reference: string): string {
  return reference.replace(/^#/, '')
}

/**
 * How a run writes the tickets it was given. In number style an option is not checked, as it never was, so whatever it holds is
 * written after a `#`; in key style it was checked, and a number is one from before the switch.
 */
export function ticketWriter(key: TicketKeyStyle): (ticket: string) => string {
  return key.style === 'number' ? (ticket) => `#${ticket}` : showTicket
}

/** Whether an option names a ticket of the project. Number style checks nothing here: the workflow CLI does, as it always did. */
export function isOwnTicket(ticket: string, key: TicketKeyStyle): boolean {
  return key.style === 'number' || parseTicket(ticket, key) !== undefined
}

/**
 * The tickets the board answered, which name what is written next. In key style one that is no ticket of the project stops the run:
 * left out in silence, it could be created a second time.
 */
export function ownTickets<T extends { number: string }>(tickets: T[], key: TicketKeyStyle): T[] {
  const foreign = tickets.find((ticket) => !isOwnTicket(ticket.number, key))
  if (foreign) throw new Error(`the board answered with ${JSON.stringify(foreign.number)}, which is no ticket of this project`)
  return tickets
}
