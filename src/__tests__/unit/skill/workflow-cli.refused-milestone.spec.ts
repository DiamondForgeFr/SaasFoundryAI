import { githubContract, stubDeclares } from '../../helpers/board-contract'
import { syncBuilders } from '../../helpers/number-style-scenarios'
import { type FakePr, NumberStyleWorld, type Scenario, SCENARIO_LIMIT_MS } from '../../helpers/number-style-world'
import { KEY_ADAPTER, keyed } from '../../helpers/ticket-styles'

// #1580: `milestone of` answers with exit 0, fails with exit 1 (offline) or is refused with exit 2 (a ticket in two releases), and a refusal is not a
// failed read: it stands until somebody fixes the ticket. The four places that read the milestone of a ticket, each with the three exits. The adapter
// is a double that declares `milestone`: no adapter but the GitHub one does yet, and that one refuses no read.

/** Answers `milestone of` with OF_TITLE, or fails with OF_CODE and OF_WHY; OF_CODE_<ticket> is for one ticket alone. */
const ADAPTER = `#!/bin/bash
${stubDeclares(githubContract())}printf 'tool %s%s\\n' "$*" "\${SF_TICKET_MILESTONE:+ inherits=$SF_TICKET_MILESTONE}" >> "$SF_CALLS"
case "$1" in
  milestone)
    [ "$2" = of ] || exit 0
    own="OF_CODE_$(printf '%s' "$3" | tr -c 'A-Za-z0-9_' '_')"
    code=\${!own:-\${OF_CODE:-0}}
    if [ "$code" != 0 ]; then printf '%s\\n' "\${OF_WHY:-}" >&2; exit "$code"; fi
    printf '%s\\n' "\${OF_TITLE:-}" ;;
  status) printf '{"status":"%s","title":"Delivery","state":"OPEN"}\\n' "$STATUS" ;;
  get-labels) printf '%s\\n' "$LABELS" ;;
  get-issue-type) echo '{"name":"sf-story"}' ;;
  get-parent) exit 1 ;;
  list-incomplete-children) printf '%s\\n' "\${CHILDREN:-[]}" ;;
  get-ticket) printf '{"number":"%s","title":"Delivery","state":"OPEN","boardStatus":"In progress","labels":[]}\\n' "$2" ;;
  *) echo "ok: $*" ;;
esac
`

const REASON = 'PROJ-42 is in two releases: v1.7.0, v1.8.0'
const REFUSED = { OF_CODE: '2', OF_WHY: `${REASON}\nKeep one Fix version.` }
const FAILED = { OF_CODE: '1', OF_WHY: 'the site did not answer' }

const world = new NumberStyleWorld()
afterAll(() => world.cleanup())

interface Run {
  code: string
  text: string
  stdout: string
  calls: string[]
}

const blockOf = (text: string, label: string): string => new RegExp(`^\\[${label}\\]\\n([\\s\\S]*?)(?=^\\[(?:stdout|stderr|calls)\\]\\n|(?![\\s\\S]))`, 'm').exec(text)?.[1] ?? ''

async function run(scenario: Partial<Scenario>, env: Record<string, string>): Promise<Run> {
  const text = await world.run(keyed({ name: 'refused milestone', argv: [], ...scenario, files: { [KEY_ADAPTER]: ADAPTER }, env: { ...scenario.env, ...env } }))
  return { code: /\nexit (\S+)\n/.exec(text)?.[1] ?? '', text, stdout: blockOf(text, 'stdout'), calls: blockOf(text, 'calls').split('\n').filter(Boolean) }
}

const refusal = (ticket: string): string => `✗ The 'jira' adapter refused to say which milestone ${ticket} is in: ${REASON}\n  Keep one Fix version.\n`
/** The line of v1.7.0, as `sf workflow line list --json` reports it. */
const CLI = `echo '${JSON.stringify({ schemaVersion: 1, sources: { milestones: 'read' }, lines: [{ kind: 'milestone', branch: 'milestone/1.7.0', where: ['origin'], milestone: { title: 'v1.7.0' } }] })}'`

describe('a milestone read the adapter refuses (#1580)', () => {
  jest.setTimeout(SCENARIO_LIMIT_MS)

  describe('base-branch', () => {
    const base = { argv: ['base-branch', '42'], cli: CLI }

    it('exit 0: prints the line of the milestone', async () => {
      expect(await run(base, { OF_TITLE: 'v1.7.0' })).toMatchObject({ code: '0', stdout: 'milestone/1.7.0\n' })
    })

    it('exit 1: warns, and prints the working branch', async () => {
      const result = await run(base, FAILED)

      expect(result).toMatchObject({ code: '0', stdout: 'develop\n' })
      expect(result.text).toContain('⚠ Ticket PROJ-42: its milestone could not be read')
      expect(result.text).not.toContain('refused')
    })

    it('exit 2: refuses with the reason, and prints no branch', async () => {
      const result = await run(base, REFUSED)

      expect(result).toMatchObject({ code: '2', stdout: '' })
      expect(result.text).toContain(refusal('PROJ-42'))
      expect(result.text).toContain('no base was chosen')
      expect(result.calls.filter((call) => call.startsWith('tool milestone of'))).toHaveLength(1)
    })

    it('says so when the adapter gives no reason', async () => {
      const result = await run(base, { OF_CODE: '2' })

      expect(result.code).toBe('2')
      expect(result.text).toContain('which milestone PROJ-42 is in: it gave no reason\n')
    })

    it('prints the reason as text: no control character, no text direction, no backslash read', async () => {
      const result = await run(base, { OF_CODE: '2', OF_WHY: 'in \u001b[31mv1\u202e and \\033[2K\\n%s\r\n\n\u0007second' })

      expect(result.text).toContain('is in: in [31mv1 and \\033[2K\\n%s\n  second\n')
      expect(result.text).not.toMatch(/[\u001b\u0007\r\u202e]/)
    })

    it('keeps a title that holds the separator the reader uses, and never takes a code from it', async () => {
      const result = await run(base, { OF_TITLE: 'v1\u001e2\u001ex' })

      expect(result).toMatchObject({ code: '0', stdout: 'develop\n' })
      expect(result.text).toContain('in the milestone v1\u001e2\u001ex, which has no line')
    })

    // A 2 is there the code of a `gh` that was cancelled. `board: 'real'` keeps the adapter this scenario writes
    it('takes exit 2 of the GitHub adapter for a failed read: it refuses none', async () => {
      const files = { '.claude/skills/sf-tool-github-projects/github-projects-cli.sh': ADAPTER }
      const text = await world.run({ name: 'github', argv: ['base-branch', '42'], files, env: REFUSED, board: 'real' })

      expect(text).toContain('\nexit 0\n[stdout]\ndevelop\n')
      expect(text).toContain('could not be read')
    })
  })

  describe('create-pr', () => {
    const create = { argv: ['create-pr', '42', '--draft'], cli: CLI }
    const created = (result: Run): string[] => result.calls.filter((call) => call.startsWith('gh pr create'))

    it('exit 0: opens the pull request into the line', async () => {
      const result = await run({ ...create, git: [['push', '-q', 'origin', 'develop:milestone/1.7.0']] }, { OF_TITLE: 'v1.7.0' })

      expect(result.code).toBe('0')
      expect(created(result)).toHaveLength(1)
      expect(created(result)[0]).toContain('--base milestone/1.7.0')
    })

    it('exit 1: opens it into the working branch, with the warning', async () => {
      const result = await run(create, FAILED)

      expect(result.code).toBe('0')
      expect(created(result)).toHaveLength(1)
      expect(created(result)[0]).toContain('--base develop')
      expect(result.text).toContain('its milestone could not be read')
    })

    it('exit 2: creates nothing, and gives the reason', async () => {
      const result = await run(create, REFUSED)

      expect(result.code).toBe('2')
      expect(result.text).toContain(refusal('PROJ-42'))
      expect(result.text).toContain('No pull request was created.')
      expect(created(result)).toEqual([])
    })

    it('exit 2: asks nothing when the caller names the base', async () => {
      const result = await run({ ...create, argv: [...create.argv, '--base', 'develop'] }, REFUSED)

      expect(result.code).toBe('0')
      expect(created(result)).toHaveLength(1)
    })
  })

  describe('the merge sync of a pull request into a line', () => {
    const { mergeSync } = syncBuilders(world)
    const live: Partial<FakePr> = { baseRefName: 'milestone/1.7.0', body: 'Resolves #42' }
    const sync = mergeSync('into a line', live)
    const moves = (result: Run): string[] => result.calls.filter((call) => call.startsWith('tool update-status'))

    it('exit 0: moves the ticket to Done', async () => {
      const result = await run(sync, { OF_TITLE: 'v1.7.0' })

      expect(result.code).toBe('0')
      expect(moves(result)).toEqual(['tool update-status PROJ-42 Done'])
    })

    it('exit 1: leaves the ticket, and says to retry', async () => {
      const result = await run(sync, FAILED)

      expect(result.code).toBe('2')
      expect(result.text).toContain('its milestone could not be read')
      expect(result.text).toContain('Retry once the ticket tool answers.')
      expect(moves(result)).toEqual([])
    })

    it('exit 2: leaves the ticket where it is, with the reason and no word of a retry', async () => {
      const result = await run(sync, REFUSED)

      expect(result.code).toBe('2')
      expect(result.text).toContain(refusal('PROJ-42'))
      expect(result.text).toContain("it does not move to 'Done'")
      expect(result.text).not.toContain('Retry once')
      expect(moves(result)).toEqual([])
    })
  })

  describe('ticket-facts', () => {
    const facts = { argv: ['ticket-facts', '42'] }
    const child = { CHILDREN: '[{"number":43,"title":"child","status":"Backlog"}]' }

    it('exit 0: gives the milestone of the ticket and of its child', async () => {
      const result = await run({ ...facts, env: child }, { OF_TITLE: 'v1.7.0' })

      expect(result.code).toBe('0')
      expect(JSON.parse(result.stdout)).toMatchObject({ ticket: { milestone: 'v1.7.0' }, children: [{ number: 'PROJ-43', milestone: 'v1.7.0' }] })
    })

    it.each([
      ['the ticket', 'OF_CODE_42', 'the milestone of PROJ-42 could not be read (an adapter older'],
      ['a child', 'OF_CODE_43', 'the milestone of child PROJ-43 could not be read.']
    ])('exit 1 for %s: a failed read, exit 1', async (_name, code, words) => {
      const result = await run({ ...facts, env: { ...child, [code]: '1' } }, {})

      expect(result).toMatchObject({ code: '1', stdout: '' })
      expect(result.text).toContain(words)
    })

    it.each([
      ['the ticket', 'OF_CODE_42', 'PROJ-42'],
      ['a child', 'OF_CODE_43', 'PROJ-43']
    ])('exit 2 for %s: refused with the reason, exit 2', async (_name, code, ticket) => {
      const result = await run({ ...facts, env: { ...child, [code]: '2' } }, { OF_WHY: REFUSED.OF_WHY })

      expect(result).toMatchObject({ code: '2', stdout: '' })
      expect(result.text).toContain(refusal(ticket))
      expect(result.text).not.toContain('older')
    })
  })

  describe('create-subtask, which inherits the milestone of its parent', () => {
    const subtask = { argv: ['create-subtask', '42', 'Child'] }
    const creations = (result: Run): string[] => result.calls.filter((call) => call.startsWith('tool create-subtask'))

    it('exit 0: hands the milestone to the adapter', async () => {
      const result = await run(subtask, { OF_TITLE: 'v1.7.0' })

      expect(result.code).toBe('0')
      expect(creations(result)).toEqual(['tool create-subtask PROJ-42 Child inherits=v1.7.0'])
    })

    it('exit 1: creates the child without it, and says nothing', async () => {
      const result = await run(subtask, FAILED)

      expect(result.code).toBe('0')
      expect(creations(result)).toEqual(['tool create-subtask PROJ-42 Child'])
      expect(result.text).not.toContain('[stderr]')
    })

    it('exit 2: creates the child without it, with a notice on stderr', async () => {
      const result = await run(subtask, REFUSED)

      expect(result.code).toBe('0')
      expect(creations(result)).toEqual(['tool create-subtask PROJ-42 Child'])
      expect(blockOf(result.text, 'stderr')).toBe(
        `⚠ The child takes no milestone from its parent PROJ-42: the adapter refused to say which one it is in.\n  ${REASON}\n  Keep one Fix version.\n` +
          '  Once it is created, put it in a milestone yourself: workflow-cli.sh milestone assign <child> <name>\n'
      )
    })

    it('exit 2: asks nothing when the child names its milestone', async () => {
      const result = await run({ argv: [...subtask.argv, '--milestone', 'v1.8.0'] }, REFUSED)

      expect(result.code).toBe('0')
      expect(result.text).not.toContain('⚠')
    })
  })
})
