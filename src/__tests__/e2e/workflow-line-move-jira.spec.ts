import { allowComments, allowMoves, allowReleases, type Kind, manifestOf, wordsOf } from '../helpers/jira-site-stub'
import { jiraBoard, type JiraBoard, type Run } from '../helpers/line-boards'

/**
 * `sf workflow line move` on a Jira project, to its end (#1580, left by #1575): the real scripts, the real adapter and the built CLI. The other specs of the
 * move answer for the ticket tool with a script, which says neither what Jira offers from Done nor where a call goes.
 */
jest.setTimeout(300_000)

const STATUS = manifestOf('solo').workflow.jira!.statuses
const [SEVEN, EIGHT] = ['102', '103']
const BRANCH = 'feature/PROJ-12-thing'
const MOVED = `${BRANCH}-1.7.0`

let board: JiraBoard
afterEach(() => board.cleanup())

/** PROJ-12 is Done: its work was squashed on milestone/1.8.0, with the commit of its child PROJ-13. */
async function finishedOnEight(kind: Kind): Promise<void> {
  board = await jiraBoard(kind)
  const { git, commit } = board.repo
  board.put({
    releases: [
      { name: 'v1.6.0', due: '2026-12-31' },
      { name: 'v1.7.0', due: '2027-01-31' },
      { name: 'v1.8.0', due: '2027-02-28' }
    ],
    tickets: {
      12: { title: 'Add the thing', status: 'Done', release: 'v1.8.0', labels: ['complexity:low'] },
      13: { title: 'A part of the thing', status: 'In Progress', release: 'v1.8.0', parent: 12, labels: ['nature:bundled-pr'] }
    }
  })
  // The move works in checkouts of its own: they have the manifest and the scripts because the project commits them
  git(['add', '-f', '.saasfoundry.json', '.claude'])
  git(['commit', '-q', '-m', 'chore: the harness'])
  const lineFrom = (branch: string, from: string, file: string): void => {
    git(['checkout', '-q', '-b', branch, from])
    commit(file)
  }
  lineFrom('milestone/1.7.0', 'develop', 'seven.txt')
  lineFrom('milestone/1.8.0', 'milestone/1.7.0', 'eight.txt')
  const squash = commit('ticket.txt')
  git(['push', '-q', 'origin', 'develop', 'milestone/1.7.0', 'milestone/1.8.0'])
  git(['checkout', '-q', 'develop'])
  allowReleases(allowComments(allowMoves(board.site())), ['PROJ-12', 'PROJ-13'])
  board.setPulls(
    [
      {
        number: 50,
        state: 'MERGED',
        title: 'feat(PROJ-12): add the thing',
        headRefName: BRANCH,
        baseRefName: 'milestone/1.8.0',
        body: 'Resolves PROJ-12',
        isCrossRepository: false,
        headRefOid: squash,
        mergedAt: '2026-12-20T10:00:00Z',
        mergeCommit: { oid: squash }
      }
    ],
    { 50: git(['show', '--format=', squash]) + '\n' }
  )
}
const move = (...options: string[]): Promise<Run> => board.sf('move', 'PROJ-12', '1.7.0', ...options)
/** The status Jira holds, the one on record, and the release. */
const held = (): unknown[] => {
  const { status, properties, fixVersions } = board.site().issues['PROJ-12']
  return [status, (properties['sf.workflow'] as { status: string }).status, fixVersions]
}
const onOrigin = (branch: string): boolean => board.repo.git(['for-each-ref', `refs/heads/${branch}`], board.repo.originDir) !== ''
/** What gh was asked about an issue: the ticket is not one, whatever becomes of the move. */
const issueCalls = (): string[] => board.gh().filter((call) => /^gh (?:issue|project)\b|\/issues\b/.test(call))

// A company-managed project offers no move from Done to AI Testing
describe.each<Kind>(['team-managed', 'company-managed'])('a finished ticket of a %s project', (kind) => {
  it('takes its work, its child, its release and its status to the earlier line, and GitHub is asked about no issue', async () => {
    await finishedOnEight(kind)

    const run = await move()

    expect({ code: run.code, stderr: run.stderr, failed: run.stdout.split('\n').filter((line) => /failed|skipped/.test(line)) }).toEqual({ code: 0, stderr: '', failed: [] })
    expect(onOrigin(MOVED)).toBe(true)
    expect(board.gh().filter((call) => call.startsWith('gh pr create'))).toEqual([expect.stringContaining(`--base milestone/1.7.0`)])
    expect(held()).toEqual([STATUS['AI Testing'].id, 'AI Testing', [SEVEN]])
    expect(board.site().issues['PROJ-13'].fixVersions).toEqual([SEVEN])
    expect(run.stdout).toMatch(/ticket\s+done\s+PROJ-12 reopened and moved to AI Testing/)
    const [comment] = board.site().issues['PROJ-12'].comments ?? []
    expect(wordsOf(comment.body)).toContain('Moved from v1.8.0 to v1.7.0')
    expect(issueCalls()).toEqual([])
  })
})

it('changes nothing with --dry-run', async () => {
  await finishedOnEight('company-managed')

  const run = await move('--dry-run')

  expect([run.code, run.stderr, held(), onOrigin(MOVED)]).toEqual([0, '', [STATUS['Done'].id, 'Done', [EIGHT]], false])
  expect(run.stdout).toContain('reopen PROJ-12 and move it to AI Testing')
})

it('says at which status a ticket is when Jira stops it on the way', async () => {
  await finishedOnEight('company-managed')
  const { writes } = board.site()
  const transitions = 'POST /rest/api/3/issue/PROJ-12/transitions'
  const reopening = writes[transitions]
  let sent = 0
  writes[transitions] = (body, site) => (++sent === 1 ? reopening(body, site) : 403)

  const stopped = await move()

  expect([stopped.code, held()]).toEqual([1, [STATUS['Backlog'].id, 'Backlog', [SEVEN]]])
  expect(stopped.stdout).toMatch(/ticket\s+failed\s+Error: .*it is at 'Backlog' now/)
})

it('says why a ticket Jira does not reopen stays closed, without a command of gh, and the same command finishes the move', async () => {
  await finishedOnEight('company-managed')
  const { writes } = board.site()
  const transitions = 'POST /rest/api/3/issue/PROJ-12/transitions'
  const reopening = writes[transitions]
  writes[transitions] = () => 403

  const refused = await move()

  expect([refused.code, held()]).toEqual([1, [STATUS['Done'].id, 'Done', [SEVEN]]])
  // The reason, and not the notice that says which way the ticket goes
  expect(refused.stdout).toMatch(/ticket\s+failed\s+Error: PROJ-12 was not moved to 'Backlog'/)
  expect(refused.stdout).toContain("workflow-cli.sh update-status PROJ-12 'AI Testing'")
  expect(refused.stdout + refused.stderr).not.toContain('gh issue')

  writes[transitions] = reopening
  const again = await move()
  expect([again.code, held()]).toEqual([0, [STATUS['AI Testing'].id, 'AI Testing', [SEVEN]]])
  expect(issueCalls()).toEqual([])
})
