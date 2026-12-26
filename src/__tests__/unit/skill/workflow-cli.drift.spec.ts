import { type BoardContract, declaredContract, githubContract, stubDeclares } from '../../helpers/board-contract'
import { syncBuilders } from '../../helpers/number-style-scenarios'
import { NumberStyleWorld, type Scenario, SCENARIO_LIMIT_MS } from '../../helpers/number-style-world'
import { KEY_ADAPTER, keyed } from '../../helpers/ticket-styles'

// FR-BRD-004 (#1578): a ticket moved outside the workflow. The adapter compares the status the board holds with the last guarded move and says so in
// `status --json` (`drift`); workflow-cli.sh tells a person and refuses a sync. The adapter here is a double that answers what the scenario gives it:
// the shape of the answers is the one of the Jira adapter. Run in both ticket styles: `#42` and `PROJ-42`.

/** Logs each call with the markers it received, answers `status` with STATUS_JSON (or STATUS_JSON_<ticket>), and fails the command FAIL names with FAIL_CODE. */
const adapter = (contract: BoardContract): string => `#!/bin/bash
${stubDeclares(contract)}printf 'tool %s%s%s\\n' "$*" "\${SF_WORKFLOW_ROUTED:+ routed=$SF_WORKFLOW_ROUTED}" "\${SF_WORKFLOW_SYNC_MOVE:+ sync=$SF_WORKFLOW_SYNC_MOVE}" >> "$SF_CALLS"
own="STATUS_JSON_$(printf '%s' "\${2:-}" | tr -c 'A-Za-z0-9_' '_')"
if [ "$1" = "\${FAIL:-}" ]; then
  echo "Error: the mapping of the project does not hold" >&2
  [ "$1" != status ] || printf '%s\\n' "$STATUS_JSON"
  exit "\${FAIL_CODE:-2}"
fi
case "$1" in
  status) printf '%s\\n' "\${!own:-$STATUS_JSON}" ;;
  get-labels) printf '%s\\n' "$LABELS" ;;
  get-issue-type) type="TYPE_$(printf '%s' "$2" | tr -c 'A-Za-z0-9_' '_')"; printf '{"name":"%s"}\\n' "\${!type:-sf-story}" ;;
  get-parent) [ -n "\${PARENT:-}" ] || exit 1; printf '%s\\n' "$PARENT" ;;
  list-incomplete-children) echo '[]' ;;
  update-status) echo "✓ Ticket $2 → $3" ;;
  *) echo "ok: $*" ;;
esac
`

/** What a tool that is not GitHub declares: the core and the text commands, no creation and no ui record. */
const PLAIN: BoardContract = { ...declaredContract(), optional: { ticket: ['get-ticket', 'comment'] } }

const AT = '2026-12-26T10:00:00Z'
interface Answer {
  status: string
  drift?: string | null
  record?: string | null
  rest?: Record<string, unknown>
}
/** What `status --json` prints. No \`drift\` key when none is given. */
const answer = ({ status, drift, record, rest }: Answer): string =>
  JSON.stringify({
    ticket: '42',
    title: 'Delivery',
    state: 'OPEN',
    status,
    labels: [],
    ...(drift === undefined ? {} : { record: record ? { status: record, at: AT, by: 'workflow-cli' } : null, drift }),
    ...rest
  })
const guarded = (status: string): string => answer({ status, drift: null, record: status })
const dragged = (status: string, record = 'In progress'): string => answer({ status, drift: 'moved', record })
const UNREAD = answer({ status: '', drift: 'unread', rest: { title: '', state: '', error: 'unreadable' } })
const UNMAPPED = answer({ status: '', drift: 'moved', record: 'In progress', rest: { statusId: '10042' } })

const world = new NumberStyleWorld()
afterAll(() => world.cleanup())
const { review, mergeSync } = syncBuilders(world)

interface Run {
  code: string
  text: string
  /** The calls of the adapter, in order. */
  tool: string[]
}

describe.each([
  ['a ticket is a number', '#42', '42', (scenario: Scenario) => scenario],
  ['a ticket is a key', 'PROJ-42', 'PROJ-42', keyed]
] as const)('a ticket moved outside the workflow, where %s', (_style, ref, id, inStyle) => {
  jest.setTimeout(SCENARIO_LIMIT_MS)

  async function run(scenario: Partial<Scenario>, statusJson: string, env: Record<string, string> = {}, contract: BoardContract = PLAIN): Promise<Run> {
    const text = await world.run(
      inStyle({
        name: 'drift',
        argv: [],
        ...scenario,
        workflow: { tool: 'jira', ...scenario.workflow },
        files: { [KEY_ADAPTER]: adapter(contract) },
        env: { STATUS_JSON: statusJson, ...env }
      })
    )
    return { code: /\nexit (\S+)\n/.exec(text)?.[1] ?? '', text, tool: text.split('\n').filter((line) => line.startsWith('tool ')) }
  }
  const moves = (result: Run): string[] => result.tool.filter((line) => line.startsWith('tool update-status'))

  describe('status and next', () => {
    it.each([['status'], ['next']])('%s warns with both statuses, the date and the way to keep it, and goes on', async (command) => {
      const result = await run({ argv: [command, '42'] }, dragged('In review'))

      expect(result.code).toBe('0')
      expect(result.text).toContain(`⚠ ${ref} was moved outside the workflow: Jira holds 'In review', the last guarded move was to 'In progress' (${AT}). No guard saw it.`)
      expect(result.text).toContain(`workflow-cli.sh update-status ${id} "In review", whose guards then run`)
      expect(result.text).toContain(command === 'status' ? `Ticket ${ref} is currently in status: In review` : 'Current status: In review\nNext: Done')
      expect(result.tool).toEqual([`tool status ${id} --json`])
    })

    it('warns on a ticket with no guarded move on record', async () => {
      const result = await run({ argv: ['status', '42'] }, answer({ status: 'Backlog', drift: 'unrecorded' }))

      expect(result.code).toBe('0')
      expect(result.text).toContain(`⚠ ${ref} has no guarded move on record: Jira holds 'Backlog'`)
      expect(result.text).toContain(`update-status ${id} "Backlog"`)
    })

    it.each([['status'], ['next']])('%s names the id of a status that is not mapped, with exit 0', async (command) => {
      const result = await run({ argv: [command, '42'] }, UNMAPPED)

      expect(result.code).toBe('0')
      expect(result.text).toContain('Jira holds a status the workflow does not map (10042)')
      expect(result.text).toContain(`update-status ${id} <status>`)
      expect(result.text).toContain('(not mapped: 10042)')
      expect(result.text).not.toContain('Unknown status')
    })

    it.each([
      ['1', '1', 'Run this again once Jira answers'],
      ['2', '2', 'The adapter refuses to answer until that is fixed']
    ])('fails with the reason when the adapter could not read, exit %s', async (failure, code, wayOut) => {
      for (const command of ['status', 'next']) {
        const result = await run({ argv: [command, '42'] }, UNREAD, { FAIL: 'status', FAIL_CODE: failure })

        expect(result.code).toBe(code)
        expect(result.text).toContain(`Error: the status of ${ref} could not be read from Jira`)
        expect(result.text).toContain('  Error: the mapping of the project does not hold')
        expect(result.text).toContain(wayOut)
        expect(result.tool).toHaveLength(1)
      }
    })

    it.each([
      ['a guarded move', guarded('In review')],
      ['an adapter without the key', answer({ status: 'In review' })]
    ])('says nothing for %s', async (_name, json) => {
      const result = await run({ argv: ['next', '42'] }, json)

      expect(result.code).toBe('0')
      expect(result.text).not.toContain('[stderr]')
    })

    it.each([
      ['a drift it does not know', answer({ status: 'In review', drift: 'later', record: 'In review' })],
      ['an error beside no drift', answer({ status: 'In review', drift: null, record: 'In review', rest: { error: 'unreadable' } })],
      ['no drift beside no status', answer({ status: '', drift: null })]
    ])('takes %s for a failed read, never for a guarded move', async (_name, json) => {
      const result = await run({ argv: ['status', '42'] }, json)

      expect(result.code).toBe('1')
      expect(result.text).toContain('could not be read from Jira')
    })
  })

  describe('the syncs of a pull request', () => {
    const ready = (): Scenario => review('drift', { closes: [], body: 'Resolves #42' }, {}, { defaultBranch: 'master' })
    const mergedOne = (): Scenario => mergeSync('drift', { body: 'Resolves #42' })

    it('moves a ticket whose last move was guarded, and says to the adapter that a sync does it', async () => {
      const reviewed = await run(ready(), guarded('AI testing'), { LABELS: 'complexity: low' })
      expect(reviewed.code).toBe('0')
      expect(moves(reviewed)).toEqual([`tool update-status ${id} In review routed=update-status sync=1`])

      const done = await run(mergedOne(), guarded('In review'), { LABELS: 'complexity: low' })
      expect(done.code).toBe('0')
      expect(moves(done)).toEqual([`tool update-status ${id} Done routed=update-status sync=1`])
    })

    it.each([
      ['dragged to where the sync acts', dragged('AI testing'), dragged('In review'), 'was moved outside the workflow'],
      ['dragged to Done, which is not "already Done"', dragged('Done'), dragged('Done'), 'was moved outside the workflow'],
      ['dragged back, which is not "not In Review"', dragged('Backlog', 'AI testing'), dragged('In progress', 'In review'), 'was moved outside the workflow'],
      ['with no guarded move on record', answer({ status: 'AI testing', drift: 'unrecorded' }), answer({ status: 'In review', drift: 'unrecorded' }), 'has no guarded move on record'],
      ['at a status that is not mapped', UNMAPPED, UNMAPPED, 'holds a status the workflow does not map (10042)']
    ])('refuses a ticket %s, with the way out, and moves nothing', async (_name, before, after, said) => {
      for (const [scenario, json, target] of [
        [ready(), before, 'In review'],
        [mergedOne(), after, 'Done']
      ] as const) {
        const result = await run(scenario, json, { LABELS: 'complexity: low' })

        expect(result.code).toBe('2')
        expect(result.text).toMatch(new RegExp(`^Error: ${ref}.*No ticket changed\\.$`, 'm'))
        expect(result.text).toContain(said)
        expect(result.text).toContain(`make the move yourself, and its guards run: .claude/skills/sf-workflow/workflow-cli.sh update-status ${id} "${target}"`)
        expect(result.text).not.toMatch(/already|not In Review/)
        expect(moves(result)).toEqual([])
      }
    })

    it.each([
      ['a tool that gives the drift', UNREAD],
      ['a tool without it that answers an error', answer({ status: '', rest: { error: 'unreadable' } })],
      ['a tool that answers nothing readable', 'Internal error']
    ])('refuses a status that could not be read, for %s', async (_name, json) => {
      for (const scenario of [ready(), mergedOne()]) {
        const result = await run(scenario, json, { LABELS: 'complexity: low', FAIL: 'status', FAIL_CODE: '1' })

        expect(result.code).toBe('2')
        expect(result.text).toContain(`Error: the status of ${ref} could not be read from Jira`)
        expect(result.text).not.toContain('without a status')
        expect(moves(result)).toEqual([])
      }
    })

    it('acts as before for a tool that knows nothing of a drift', async () => {
      const done = await run(mergedOne(), answer({ status: 'In review' }), { LABELS: 'complexity: low' })
      expect(done.code).toBe('0')
      expect(moves(done)).toHaveLength(1)

      const already = await run(mergedOne(), answer({ status: 'Done' }), { LABELS: 'complexity: low' })
      expect(already.code).toBe('0')
      expect(already.text).toContain('is already Done; nothing to synchronize')
    })

    it.each(['srs:drafting', 'nature:bundled-pr'])('still leaves a merged ticket labelled %s alone', async (label) => {
      const result = await run(mergedOne(), dragged('Done'), { LABELS: label })

      expect(result.code).toBe('0')
      expect(result.text).toContain('does not follow the code delivery lifecycle')
    })

    it('names the drift in the summary of a pull request of several tickets, and moves the others', async () => {
      const scenario = mergeSync('several', { body: 'Resolves #42\nResolves #43' })

      const result = await run(scenario, dragged('Done'), { LABELS: 'complexity: low', STATUS_JSON_43: guarded('In review') })

      expect(result.code).toBe('2')
      expect(result.text).toContain(`${ref}: not synchronized — Error: ${ref} was moved outside the workflow`)
      expect(moves(result)).toHaveLength(1)
    })
  })

  describe('the markers', () => {
    it('gives the routing marker to update-status alone, and no sync marker by hand', async () => {
      const result = await run({ argv: ['update-status', '42', 'In progress'] }, dragged('Backlog'), { LABELS: 'complexity: low' })

      expect(result.code).toBe('0')
      expect(moves(result)).toEqual([`tool update-status ${id} In progress routed=update-status`])
      expect(result.tool.filter((line) => line.includes('routed='))).toHaveLength(1)
    })

    it('does not have the rollup of the parent refused as a sync', async () => {
      const result = await run(mergeSync('parent', { body: 'Resolves #42' }), guarded('In review'), { LABELS: 'complexity: low', PARENT: '{"number":7}', TYPE_7: 'sf-epic' })

      expect(result.code).toBe('0')
      expect(moves(result)).toEqual([`tool update-status ${id} Done routed=update-status sync=1`, `tool update-status ${id.replace('42', '7')} Done routed=update-status`])
    })

    it('gives the routing marker to the move of transition-drafting too, which warns on the other phases', async () => {
      const closed = await run({ argv: ['transition-drafting', '42', 'done'] }, guarded('In progress'), { LABELS: 'srs:drafting' })
      expect(moves(closed)).toEqual([`tool update-status ${id} Done routed=update-status`])

      const reviewed = await run({ argv: ['transition-drafting', '42', 'human-review'] }, dragged('In progress', 'Backlog'), { LABELS: 'srs:drafting' })
      expect(reviewed.code).toBe('0')
      expect(reviewed.text).toContain(`⚠ ${ref} was moved outside the workflow`)
    })
  })

  describe('a read the adapter refuses', () => {
    const spikes = { workflow: { issueTypes: [{ name: 'sf-spike' }] } }

    it.each([
      ['the type, for the Epic guard', 'In review', 'get-issue-type', {}],
      ['the type, for the spike guard', 'Backlog', 'get-issue-type', spikes],
      ['the labels, for the SRS guard', 'In review', 'get-labels', {}],
      ['the labels, for the complexity guard', 'In progress', 'get-labels', {}]
    ])('stops the move: %s', async (_name, target, command, rest) => {
      const result = await run({ argv: ['update-status', '42', target], ...rest }, guarded('In review'), { LABELS: 'complexity: low', FAIL: command })

      expect(result.code).toBe('2')
      expect(result.text).toContain(`✗ The 'jira' adapter refused to answer '${command}' for ${ref}, which a guard reads through. Nothing was done.`)
      expect(result.text).toContain('  Error: the mapping of the project does not hold')
      expect(moves(result)).toEqual([])
    })

    it('names the refusal and not a missing label, when the type of an unlabelled ticket is refused', async () => {
      const result = await run({ argv: ['update-status', '42', 'In progress'] }, guarded('Backlog'), { LABELS: '', FAIL: 'get-issue-type' })

      expect(result.code).toBe('2')
      expect(result.text).toContain("refused to answer 'get-issue-type'")
      expect(result.text).not.toContain('has no complexity label')
    })

    it.each([
      ['refused', '2', UNREAD],
      ['failed', '1', UNREAD],
      ['refused, without the key', '2', answer({ status: '' })]
    ])('stops the move when the status the nature guard reads is %s', async (_name, code, json) => {
      const result = await run({ argv: ['update-status', '42', 'In progress'] }, json, { LABELS: 'complexity: low', FAIL: 'status', FAIL_CODE: code })

      expect(result.code).toBe('2')
      expect(result.text).toContain('Error: the mapping of the project does not hold')
      expect(moves(result)).toEqual([])
    })

    it('lets a failed read through, as before', async () => {
      const type = await run({ argv: ['update-status', '42', 'Backlog'], ...spikes }, guarded('In progress'), { LABELS: 'complexity: low', FAIL: 'get-issue-type', FAIL_CODE: '1' })
      expect(type.code).toBe('0')

      const status = await run({ argv: ['update-status', '42', 'In progress'] }, answer({ status: '', rest: { error: 'unreadable' } }), { LABELS: 'complexity: low', FAIL: 'status', FAIL_CODE: '1' })
      expect(status.code).toBe('0')
    })

    it('does not take a command the adapter does not declare for a refusal', async () => {
      const contract = { ...PLAIN, commands: PLAIN.commands.filter((command) => command !== 'get-issue-type') }
      const result = await run({ argv: ['update-status', '42', 'In progress'] }, guarded('Backlog'), { LABELS: '' }, contract)

      expect(result.text).toContain('has no complexity label')
    })

    it.each([[['create-pr', '42', '--draft']], [['ready-pr', '42']]])('stops %j, whose Epic check reads the type', async (argv) => {
      const result = await run({ argv }, guarded('In progress'), { LABELS: 'complexity: low', FAIL: 'get-issue-type' })

      expect(result.code).toBe('2')
      expect(result.text).toContain("refused to answer 'get-issue-type'")
      expect(result.text).not.toContain('gh pr')
    })

    it('stops the creation of a child whose parent may be a spike', async () => {
      const result = await run({ argv: ['link-subtask', '42', '43'], ...spikes }, guarded('In progress'), { FAIL: 'get-issue-type' }, githubContract())

      expect(result.code).toBe('2')
      expect(result.tool.some((line) => line.startsWith('tool link-subtask'))).toBe(false)
    })
  })

  describe('spike record', () => {
    it('posts nothing for a tool that cannot create a spike, naming what it lacks', async () => {
      const result = await run({ argv: ['spike', 'record', '42', '--empty'] }, guarded('In progress'))

      expect(result.code).toBe('2')
      expect(result.text).toContain("do not declare 'create-ticket'")
      expect(result.tool).toEqual([])
    })
  })
})

describe('the GitHub adapter, which gives no drift', () => {
  jest.setTimeout(SCENARIO_LIMIT_MS)

  it('is read as it was: an empty status of a merge is "without a status", with exit 0', async () => {
    const text = await world.run({ ...mergeSync('no status'), env: { STATUS: '' } })

    expect(text).toContain('\nexit 0\n')
    expect(text).toContain('is without a status, not In Review')
  })
})
