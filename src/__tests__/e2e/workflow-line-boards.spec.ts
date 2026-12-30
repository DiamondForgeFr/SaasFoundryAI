import { type Board, githubBoard, jiraBoard, plain, type Run, type World } from '../helpers/line-boards'

/**
 * FR-BRD-006, AC-1 (#1580): the lines, the gate and the base of a ticket are the same on GitHub Projects and on Jira. The same releases, tickets, parents and
 * streams are put on both tools, the real scripts and the built CLI answer, and what they answer is compared, with the numbers and the keys written alike.
 */
jest.setTimeout(300_000)

const LINES = { streams: [{ name: 'pay', label: 'stream:pay', milestones: ['v2.0.0'] }] }
const world = (change: Partial<World> = {}): World => ({
  releases: [
    { name: 'v1.5.0', due: '2026-11-30', closed: true },
    { name: 'v1.6.0', due: '2026-12-31' },
    { name: 'v1.7.0', due: '2027-01-31' },
    { name: 'v1.8.0', due: '2027-02-28' },
    { name: 'v1.9.0', due: '2027-03-31' },
    { name: 'v2.0.0' }
  ],
  tickets: {
    10: { title: 'The release epic', status: 'In Progress', release: 'v1.6.0', epic: true },
    11: { title: 'Ship the release', status: 'In Progress', release: 'v1.6.0', parent: 10 },
    12: { title: 'Fix the "login" page', status: 'In Review', release: 'v1.6.0' },
    13: { title: 'A finished one', status: 'Done', release: 'v1.6.0' },
    20: { title: 'Finished for the next', status: 'Done', release: 'v1.7.0' },
    21: { title: 'Not planned', status: 'Backlog' },
    22: { title: 'A line not cut', status: 'Backlog', release: 'v1.9.0' },
    23: { title: 'For the line after', status: 'Backlog', release: 'v1.8.0' },
    30: { title: 'Pay by card', status: 'Backlog', labels: ['stream:pay'] },
    31: { title: 'Pay by transfer', status: 'Backlog', release: 'v2.0.0' }
  },
  ...change
})

let boards: Board[]
beforeAll(async () => {
  boards = [githubBoard(), await jiraBoard()]
  for (const { repo } of boards) {
    for (const branch of ['rc-1.6.0', 'milestone/1.8.0', 'stream/pay']) {
      repo.git(['checkout', '-q', '-b', branch, 'develop'])
      repo.commit(`${branch.replace('/', '-')}.txt`)
      repo.git(['push', '-q', 'origin', branch])
    }
    repo.git(['checkout', '-q', 'develop'])
  }
})
afterAll(async () => {
  for (const board of boards) await board.cleanup()
})

/** The answers of the two boards, GitHub first. */
const both = async (asked: World, run: (board: Board) => Promise<Run>): Promise<[Run, Run]> => {
  const answers: Run[] = []
  for (const board of boards) {
    board.put(asked, { lines: LINES })
    answers.push(await run(board))
  }
  return answers as [Run, Run]
}
/** The identifier of a release belongs to its tool: its name says which one it is. */
const report = ({ stdout }: Run): Record<string, unknown> =>
  JSON.parse(plain(stdout), (_key, value: unknown) =>
    typeof value === 'object' && value !== null && 'id' in value && 'title' in value ? { ...value, id: `id of ${String((value as { title: unknown }).title)}` } : value
  ) as Record<string, unknown>

/** The verdict both boards give. The words of a failure are those of the tool, so they are only looked at for being there. */
const gate = async (asked: World, args: string[], ticket?: number): Promise<{ code: number; verdict: Record<string, unknown> }> => {
  const [github, jira] = await both(asked, (board) => board.sf('gate', ...args, ...(ticket === undefined ? [] : ['--ticket', board.id(ticket)]), '--json'))
  const [onGithub, onJira] = [report(github), report(jira)]
  if (onGithub.verdict === 'unknown') {
    for (const answer of [onGithub, onJira]) {
      expect(answer.detail).toEqual(expect.stringMatching(/\S/))
      delete answer.detail
      delete answer.remediation
    }
  }
  expect(onJira).toEqual(onGithub)
  expect([jira.code, jira.stderr]).toEqual([github.code, github.stderr])
  return { code: jira.code, verdict: onJira }
}
const openIn = ({ verdict }: { verdict: Record<string, unknown> }): string[] => (verdict.openTickets as { ticket: string }[]).map(({ ticket }) => ticket).sort()

describe('line list', () => {
  it('gives the same lines, with their releases and their dates', async () => {
    const [github, jira] = await both(world(), (board) => board.sf('list', '--json'))

    expect([github.code, github.stderr]).toEqual([0, ''])
    expect([jira.code, jira.stderr]).toEqual([0, ''])
    const lines = report(jira)
    expect(lines).toEqual(report(github))
    expect(lines.sources).toMatchObject({ milestones: 'read' })
    expect(
      (lines.lines as { kind: string; branch: string; milestone: { title: string; dueOn: string } | null }[]).map(({ kind, branch, milestone }) => [kind, branch, milestone?.title, milestone?.dueOn])
    ).toEqual([
      ['release', 'rc-1.6.0', 'v1.6.0', '2026-12-31'],
      ['working', 'develop', 'v1.7.0', '2027-01-31'],
      ['milestone', 'milestone/1.8.0', 'v1.8.0', '2027-02-28'],
      ['stream', 'stream/pay', undefined, undefined]
    ])
  })

  it('confirms no line when the releases cannot be read', async () => {
    const [github, jira] = await both(world({ unreadable: 'releases' }), (board) => board.sf('list', '--json'))

    const lines = report(jira)
    expect([jira.code, (lines.lines as unknown[]).length]).toEqual([github.code, 4])
    expect([lines.lines, lines.sources]).toEqual([report(github).lines, report(github).sources])
    expect(lines.sources).toMatchObject({ milestones: 'failed' })
  })
})

describe('line gate', () => {
  it('refuses a release with open tickets, and names them with their parent', async () => {
    const refused = await gate(world(), ['release', 'rc-1.6.0'])

    expect([refused.code, refused.verdict.reason, openIn(refused)]).toEqual([2, 'open-tickets', ['10', '11', '12']])
    expect(refused.verdict.openTickets).toContainEqual({ ticket: '11', title: 'Ship the release', url: null, parent: '10' })
  })

  it('leaves out the release ticket and what holds it', async () => {
    const refused = await gate(world(), ['release', 'rc-1.6.0'], 11)

    expect([refused.code, openIn(refused), refused.verdict.excluded]).toEqual([2, ['12'], ['10', '11']])
  })

  it('passes a release whose tickets are all finished, then refuses it when one is reopened', async () => {
    const asked = world()
    expect(await gate(asked, ['freeze', '1.7.0'])).toMatchObject({ code: 0, verdict: { verdict: 'pass', reason: 'milestone-clear' } })

    // The search of Jira still holds it as finished
    asked.tickets[20] = { ...asked.tickets[20], status: 'In Progress', indexed: 'Done' }
    const refused = await gate(asked, ['freeze', '1.7.0'])
    expect([refused.code, openIn(refused)]).toEqual([2, ['20']])
  })

  it.each(['releases', 'tickets'] as const)('does not pass when the %s cannot be read', async (unreadable) => {
    expect(await gate(world({ unreadable }), ['freeze', '1.7.0'])).toMatchObject({
      code: 1,
      verdict: { verdict: 'unknown', reason: unreadable === 'releases' ? 'milestones-unreadable' : 'open-tickets-unreadable' }
    })
  })
})

describe('base-branch', () => {
  it.each([
    ['of the release line', 12, 'rc-1.6.0'],
    ['of a milestone line', 23, 'milestone/1.8.0'],
    ['of the active milestone', 20, 'develop'],
    ['of a release with no line', 22, 'develop'],
    ['in no release', 21, 'develop'],
    ['of a stream by its label', 30, 'stream/pay'],
    ['of a stream by its release', 31, 'stream/pay']
  ])('a ticket %s', async (_name, ticket, base) => {
    const [github, jira] = await both(world(), (board) => board.workflow('base-branch', board.id(ticket)))

    expect([jira.code, jira.stdout]).toEqual([0, `${base}\n`])
    expect({ ...jira, stderr: plain(jira.stderr) }).toEqual({ ...github, stderr: plain(github.stderr) })
  })

  it('takes the working branch, and says it, when the releases cannot be read', async () => {
    const [github, jira] = await both(world({ unreadable: 'releases' }), (board) => board.workflow('base-branch', board.id(20)))

    expect([jira.code, jira.stdout]).toEqual([0, 'develop\n'])
    expect(jira.stderr).toContain('its line is unknown (the milestones were not read (failed), so no line is confirmed)')
    expect({ ...jira, stderr: plain(jira.stderr) }).toEqual({ ...github, stderr: plain(github.stderr) })
  })
})
