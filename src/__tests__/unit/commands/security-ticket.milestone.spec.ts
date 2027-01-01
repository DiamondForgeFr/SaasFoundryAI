import { readLines } from '../../../lines/resolve'
import { workingMilestone } from '../../../commands/security-ticket'

// #1523, L2 — a milestone that could not be read is not a project that has none: the first throws (and the command creates no ticket, `milestone-unreadable`), the
// second answers `null` (and the ticket is created without one, with a warning). The lines of the project are the stand-in of `readLines`: nothing reads a forge.

jest.mock('../../../lines/resolve', () => ({ readLines: jest.fn() }))

const read = readLines as unknown as jest.Mock

const report = (milestones: string, lines: unknown[]) => ({ ok: true, report: { sources: { branches: { remote: true }, milestones }, lines } })
const working = (title: string | undefined) => ({ kind: 'working', milestone: title === undefined ? undefined : { title } })

describe('the milestone being prepared, as sf security ticket reads it (#1523, L2)', () => {
  beforeEach(() => read.mockReset())

  it('is the title of the milestone of the working line', async () => {
    read.mockResolvedValue(report('read', [working('v1.6.0')]))
    expect(await workingMilestone({})).toBe('v1.6.0')
  })

  it.each([
    ['a working line with no active milestone', report('read', [working(undefined)])],
    ['no working line', report('read', [])],
    ['a title that is empty', report('read', [working('')])],
    ['a ticket tool that has no milestones', report('unsupported', [working(undefined)])]
  ])('is null for %s: the project has none, and the ticket is created without one', async (_what, answer) => {
    read.mockResolvedValue(answer)
    expect(await workingMilestone({})).toBeNull()
  })

  it.each([
    ['the ticket tool did not answer', report('failed', [working(undefined)])],
    ['the command ran offline', report('offline', [working(undefined)])],
    ['the lines of the project could not be read', { ok: false, error: 'no workflow' }]
  ])('throws when %s: it is not a project that has no milestone', async (_what, answer) => {
    read.mockResolvedValue(answer)
    await expect(workingMilestone({})).rejects.toThrow()
  })
})
