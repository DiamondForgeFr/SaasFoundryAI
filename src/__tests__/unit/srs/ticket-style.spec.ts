import { ticketRefsOf, withTicketRef } from '../../../builders/srs/templates/pages/epic.tpl'
import { changeOfLine, frChangeLine, parseFrChangeLines, renderFrPage } from '../../../builders/srs/templates/pages/fr.tpl'
import { amendmentMarker, amendmentStoryTitle, renderAmendmentStoryBody } from '../../../builders/srs/templates/tickets/story.tpl'
import { isOwnTicket, ownTickets, ticketWriter } from '../../../builders/srs/ticket-refs'
import { parsePatchTicket, patchTicketRefusal } from '../../../srs/change-lines'
import { parseFrPage } from '../../../srs/spawn/page-content'
import { ExistingSrsTicket, matchExistingTickets } from '../../../srs/spawn/reconciliation'
import { TicketKeyStyle } from '../../../workflow/ticket-key'
import { asRead } from '../../helpers/srs-pages'

// #1575 — what the SRS pages hold and what the SRS says of a ticket, in number style (`#12`, today) and in key style (`PROJ-12`).
// A page is a record: a project in key style still reads what it wrote before the switch, and never a key of another project.

const KEY: TicketKeyStyle = { style: 'key', projectKey: 'PROJ' }
const NUMBER: TicketKeyStyle = { style: 'number' }

describe('what a page and a Story write', () => {
  it('writes a number as it always did', () => {
    expect(frChangeLine('2964', 'Amends FR-1')).toBe('Changed for #2964 — Amends FR-1')
    expect(withTicketRef(' Routes by cost ', '2964')).toBe('Routes by cost (#2964)')
    expect(withTicketRef('Routes by cost (#2964)', '2964')).toBe('Routes by cost (#2964)')
    expect(withTicketRef('Routes by cost (#2964)', '64')).toBe('Routes by cost (#2964) (#64)')
    expect(amendmentMarker('2964')).toBe('<!-- sf-srs-amendment: #2964 -->')
    expect(amendmentStoryTitle('2964', ['FR-1', 'FR-2', 'FR-3'])).toBe('SRS amendment #2964 — FR-1, FR-2 (+1)')
  })

  it('writes a key with no #', () => {
    expect(frChangeLine('PROJ-12', 'Amends FR-1')).toBe('Changed for PROJ-12 — Amends FR-1')
    expect(withTicketRef('Routes by cost', 'PROJ-12')).toBe('Routes by cost (PROJ-12)')
    expect(withTicketRef('Routes by cost (PROJ-12)', 'PROJ-12')).toBe('Routes by cost (PROJ-12)')
    expect(withTicketRef('Routes by cost (PROJ-12)', 'PROJ-1')).toBe('Routes by cost (PROJ-12) (PROJ-1)')
    expect(amendmentMarker('PROJ-12')).toBe('<!-- sf-srs-amendment: PROJ-12 -->')
    expect(amendmentStoryTitle('PROJ-12', ['FR-1'])).toBe('SRS amendment PROJ-12 — FR-1')
    const body = renderAmendmentStoryBody({ ticket: 'PROJ-12', frs: [{ fr: { id: 'FR-1', title: 'T' }, frPageUrl: 'https://srs.test/1', changes: ['c'], acceptanceCriteria: [], acChanges: [] }] })
    expect(body.split('\n')[0]).toBe('<!-- sf-srs-amendment: PROJ-12 -->')
    expect(body).toContain('made for PROJ-12: one FR was')
  })
})

describe('what a page is read for', () => {
  const LINES = [
    'Changed for #12 — before the switch',
    'Changed for PROJ-12 — after it',
    'Changed for OTHER-12 — another project',
    'Changed for #PROJ-13 — a key takes no #',
    'Changed for proj-14 — nor another case',
    'Changed for PROJ-015 — nor a leading zero',
    'Changed for PROJ-16x — nor anything glued to it',
    'Changed for 18 — a number takes its #',
    'As said: Changed for PROJ-17 — in the middle'
  ]
  const ticketsIn = (key?: TicketKeyStyle): string[] => parseFrChangeLines(LINES, key).map((record) => record.ticket)

  it('reads the numbers only in number style, which is the default', () => {
    expect(ticketsIn()).toEqual(['12'])
    expect(ticketsIn(NUMBER)).toEqual(['12'])
  })

  it('reads the keys of the project, and the numbers from before the switch, in key style', () => {
    expect(ticketsIn(KEY)).toEqual(['12', 'PROJ-12'])
  })

  it('takes the prefix off the line it was read from, whatever the ticket, and keeps the bracket', () => {
    expect(changeOfLine('Changed for #12 — Amends FR-1 [acceptance criteria: AC-2 replaced]')).toBe('Amends FR-1 [acceptance criteria: AC-2 replaced]')
    expect(changeOfLine('Changed for PROJ-12 – Amends FR-1', KEY)).toBe('Amends FR-1')
    expect(changeOfLine('Changed for PROJ-12 — Amends FR-1')).toBe('Changed for PROJ-12 — Amends FR-1')
  })

  it('reads the references a version line ends with', () => {
    expect(ticketRefsOf('Routes (#1) by cost (#12) (#13)')).toEqual(['12', '13'])
    expect(ticketRefsOf('Routes by cost (PROJ-12)')).toEqual([])
    expect(ticketRefsOf('Routes by cost (2026)')).toEqual([])
    expect(ticketRefsOf('Routes by cost (2026)', KEY)).toEqual([])
    expect(ticketRefsOf('Routes (PROJ-1) by cost (#12) (PROJ-12)', KEY)).toEqual(['12', 'PROJ-12'])
    expect(ticketRefsOf('Routes by cost (OTHER-12)', KEY)).toEqual([])
  })

  it('reads them from a whole FR page', () => {
    const page = asRead(renderFrPage({ parentEpicPageId: 'v', fr: { id: 'FR-4', title: 'Amended' } }))
    page.blocks.push({ kind: 'heading', text: 'Changes' }, ...LINES.map((text) => ({ kind: 'list' as const, text })))

    expect(parseFrPage(page).changes.map((record) => record.ticket)).toEqual(['12'])
    expect(parseFrPage(page, KEY).changes.map((record) => record.ticket)).toEqual(['12', 'PROJ-12'])
  })
})

describe('the ticket of a patch', () => {
  it.each([
    [2964, '2964'],
    ['2964', '2964'],
    [' #2964 ', '2964'],
    ['PROJ-12', undefined],
    ['', undefined],
    [null, undefined],
    [{ ticket: 1 }, undefined]
  ])('reads %j as %s in number style', (value, ticket) => {
    expect(parsePatchTicket(value)).toBe(ticket)
    expect(parsePatchTicket(value, NUMBER)).toBe(ticket)
  })

  it.each([
    ['PROJ-12', 'PROJ-12'],
    [' PROJ-12 ', 'PROJ-12'],
    ['#PROJ-12', undefined],
    ['OTHER-12', undefined],
    ['proj-12', undefined],
    ['PROJ-0', undefined],
    ['PROJ-12\nPROJ-13', undefined],
    [12, undefined],
    ['#12', undefined]
  ])('reads %j as %s in key style', (value, ticket) => {
    expect(parsePatchTicket(value, KEY)).toBe(ticket)
  })

  it('says what it expects, in the words it always had for a number', () => {
    expect(patchTicketRefusal('abc')).toBe('`ticket` must be a ticket number such as "2964" (got "abc")')
    expect(patchTicketRefusal(12, KEY)).toBe('`ticket` must be a ticket key such as PROJ-12 (got 12)')
  })
})

describe('the tickets of a run', () => {
  it('writes after a # whatever number style was given, and a key as it is', () => {
    expect(ticketWriter(NUMBER)('12')).toBe('#12')
    expect(ticketWriter(NUMBER)('<epic>')).toBe('#<epic>')
    expect(ticketWriter(KEY)('PROJ-12')).toBe('PROJ-12')
  })

  it('checks a ticket in key style only', () => {
    expect(isOwnTicket('anything', NUMBER)).toBe(true)
    expect(['PROJ-12', '12', '#PROJ-12', 'OTHER-12'].map((ticket) => isOwnTicket(ticket, KEY))).toEqual([true, false, false, false])
  })

  it('refuses the whole answer of a board that holds a ticket of another project', () => {
    expect(ownTickets([{ number: 'PROJ-1' }], KEY)).toEqual([{ number: 'PROJ-1' }])
    expect(() => ownTickets([{ number: 'PROJ-1' }, { number: 'OTHER-2' }], KEY)).toThrow('the board answered with "OTHER-2", which is no ticket of this project')
    expect(ownTickets([{ number: '7' }], NUMBER)).toEqual([{ number: '7' }])
  })

  it.each([
    ['number', '7', '8', '9', '#7', '#8', '#9'],
    ['key', 'PROJ-7', 'PROJ-8', 'PROJ-9', 'PROJ-7', 'PROJ-8', 'PROJ-9']
  ])('names the tickets that block, in %s style', (_style, a, b, parent, shownA, shownB, shownParent) => {
    const requirement = { frId: 'FR-A-1', title: 'FR-A-1: T', frPageUrl: 'https://srs.test/fr-1' }
    const ticket = (number: string, over: Partial<ExistingSrsTicket> = {}): ExistingSrsTicket => ({
      number,
      title: 'FR-A-1: T',
      state: 'OPEN',
      boardStatus: null,
      parentNumber: null,
      issueType: 'sf-story',
      url: '',
      srsLinks: [requirement.frPageUrl],
      frIds: ['FR-A-1'],
      ...over
    })
    const reason = (tickets: ExistingSrsTicket[]): string | undefined => matchExistingTickets([requirement], tickets, null)[0].blocked

    expect(reason([ticket(a), ticket(b)])).toContain(`matches tickets ${shownA}, ${shownB}`)
    expect(reason([ticket(a, { srsLinks: [] })])).toContain(`ticket ${shownA} matches the id`)
    expect(reason([ticket(a, { parentNumber: parent })])).toContain(`belongs to parent ${shownParent} through ticket ${shownA};`)
  })
})
