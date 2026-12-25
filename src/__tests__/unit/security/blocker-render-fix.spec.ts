import type { ClassifyAnswer } from '../../../security/blocker/contract'
import { describeAnswer } from '../../../security/blocker/render'
import type { TicketAnswer } from '../../../security/blocker/ticket/contract'
import { describeTicketAnswer } from '../../../security/blocker/ticket/render'

// #1526: the report names no fixed version for some advisories npm can fix, so neither command may say that no fix exists
const advisory = {
  id: 'GHSA-aaaa-bbbb-cccc',
  ecosystem: 'npm' as const,
  package: 'left-pad',
  version: '1.0.0',
  fixedVersion: null,
  severity: 'high' as const,
  surface: 'shipped-runtime' as const,
  location: '.',
  reason: 'not-in-diff',
  files: []
}

const classified = { check: 'scan', pullRequest: 1, verdict: 'shared', reason: null, message: '', head: null, report: null, own: [], shared: [advisory] } as unknown as ClassifyAnswer

const ticketed = {
  check: 'scan',
  pullRequest: 1,
  outcome: 'reused',
  reason: null,
  message: '',
  ticket: null,
  milestone: null,
  ticketStatus: null,
  fixUnderWay: null,
  added: { advisories: [], pullRequest: false },
  linked: [],
  duplicate: null,
  others: [],
  ignored: [],
  missing: [],
  advisories: [advisory],
  warnings: []
} as unknown as TicketAnswer

describe('an advisory with no fixed version in the report', () => {
  it.each([
    ['classify', describeAnswer(classified)],
    ['ticket', describeTicketAnswer(ticketed)]
  ])('is said so by %s, never that no fix is known', (_command, lines) => {
    const text = lines.join('\n')
    expect(text).toContain('no fixed version in the report')
    expect(text).not.toContain('no fixed version known')
  })
})
