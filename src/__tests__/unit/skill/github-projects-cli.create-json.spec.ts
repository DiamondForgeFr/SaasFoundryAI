import { spawnSync } from '../../helpers/bounded-child'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { installCreationScripts } from '../../helpers/creation-scripts'

/**
 * #1575 — the three creation commands answer `--json` with one object, `{"ticket":"12","url":"…"}`, and nothing else on stdout. The object is written as
 * soon as the ticket exists: a later step that fails still exits non-zero, so the object says that the ticket exists and the exit code whether its
 * creation is complete. A caller never creates a second ticket because a late step failed.
 *
 * The real scripts run against a `gh` that logs its calls: no ticket is ever created.
 */

const BASH = '/bin/bash'
const REPO_ROOT = path.resolve(__dirname, '../../../..')
const URL = 'https://github.com/FakeOrg/FakeRepo/issues/12'
const OBJECT = `{"ticket":"12","url":"${URL}"}\n`

/**
 * Knows a board, parent 42 (on milestone v1.0.1) and creates issue 12. FAIL_ON is an expression of the calls that fail; CREATE_URL replaces the address
 * `issue create` prints; LINK_REFUSED answers the link with an error and exit 0, as GitHub does; ANSWER is the file stdout goes to: a call made once it
 * holds something is logged with `after:` in front. FD_LOG gets, for each call, whether descriptor 3 is open.
 */
const GH = `#!/bin/bash
prefix=""
[ -z "$ANSWER" ] || [ ! -s "$ANSWER" ] || prefix="after:"
printf '%s%s\\n' "$prefix" "$(printf '%s' "$*" | tr '\\n' ' ')" >> "$GH_LOG"
if [ -n "$FD_LOG" ]; then
  state=closed
  if { true >&3; } 2>/dev/null; then state=open; fi
  echo "$state $1 $2" >> "$FD_LOG"
fi
if [ -n "$FAIL_ON" ] && [[ "$*" =~ $FAIL_ON ]]; then echo "gh: refused" >&2; exit 1; fi
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "project view") echo '{"id":"PVT_FAKE"}' ;;
  "project field-list") echo '{"fields":[{"id":"PVTSSF_FAKE","name":"Status","options":[{"id":"opt_backlog","name":"Backlog"}]}]}' ;;
  "project item-add") echo "PVTI_NEW" ;;
  "project item-edit") echo '{"id":"PVTI_NEW"}' ;;
  "issue create") printf '%s\\n' "\${CREATE_URL-${URL}}" ;;
  "issue view")
    case "$*" in
      *"--json id"*) echo "I_FAKE" ;;
      *labels*) echo "" ;;
      *) echo "${URL}" ;;
    esac ;;
  "api graphql")
    case "$*" in
      *addSubIssue*)
        if [ -n "$LINK_REFUSED" ]; then echo '{"errors":[{"message":"no"}]}'; else echo '{"data":{"addSubIssue":{"issue":{"number":42},"subIssue":{"number":12}}}}'; fi ;;
      *) echo '{"data":{"repository":{"issue":{"title":"T","state":"OPEN","projectItems":{"nodes":[]}}}}}' ;;
    esac ;;
  "api repos/FakeOrg/FakeRepo/milestones?state=all&per_page=100") echo '[{"number":3,"title":"v1.0.1"}]' ;;
  "api repos/FakeOrg/FakeRepo/issues/42") echo "v1.0.1" ;;
  "api repos/FakeOrg/FakeRepo/issues/12") echo "12 3" ;;
  *) echo '{}' ;;
esac
`

/** The real jq, except for the object of the answer: the write fails, as on a closed pipe or a full disk. */
const JQ_THAT_CANNOT_ANSWER = `#!/bin/bash
case "$*" in *'{ticket: $ticket, url: $url}'*) echo "jq: write error" >&2; exit 2 ;; esac
PATH=\${PATH#*:}
exec jq "$@"
`

const dirs: string[] = []

function project(tools: object = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-create-json-'))
  dirs.push(dir)
  installCreationScripts(dir)
  mkdirSync(path.join(dir, 'bin'))
  writeFileSync(path.join(dir, 'bin/gh'), GH)
  chmodSync(path.join(dir, 'bin/gh'), 0o755)
  writeFileSync(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({ workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop' }, tools })
  )
  return dir
}

function run(dir: string, args: string[], env: NodeJS.ProcessEnv = {}): { stdout: string; stderr: string; code: number | null; calls: string[] } {
  const answer = path.join(dir, 'answer')
  const log = path.join(dir, 'gh.log')
  rmSync(log, { force: true })
  const out = openSync(answer, 'w')
  const { stderr, status } = spawnSync(BASH, ['.claude/skills/sf-workflow/workflow-cli.sh', ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', out, 'pipe'],
    env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SF_CACHE_DIR: path.join(dir, 'cache'), PWD: dir, NO_COLOR: '1', GH_LOG: log, ANSWER: answer, ...env }
  })
  closeSync(out)
  return { stdout: readFileSync(answer, 'utf8'), stderr, code: status, calls: existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [] }
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const TICKET = ['create-ticket', 'task', 'A title', '--complexity', 'low', '--nature', 'internal', '--milestone', 'v1.0.1', '--ui']
const SUBTASK = ['create-subtask', '42', 'A child', 'its body', '--ui']
const EPIC = ['create-epic', 'An epic', 'its body', '--bypass-srs', 'why']

describe('creation with --json (#1575)', () => {
  it.each([
    ['create-ticket', TICKET],
    ['create-subtask', SUBTASK],
    ['create-epic', EPIC]
  ])('%s prints the object alone on stdout, and says on stderr what it says without --json', (_, args) => {
    // One folder each: the script keeps what it read of the board
    const plain = run(project(), args)
    const json = run(project(), [...args, '--json'])

    expect(plain.code).toBe(0)
    expect(plain.stdout).toContain('#12')
    expect(json.code).toBe(0)
    expect(json.stdout).toBe(OBJECT)
    for (const line of plain.stdout.split('\n')) expect(json.stderr).toContain(line)
    // the same ticket is created the same way
    const strip = (calls: string[]): string[] => calls.map((call) => call.replace(/^after:/, ''))
    expect(strip(json.calls)).toEqual(strip(plain.calls))
  })

  it.each([
    ['create-ticket', ['create-ticket', '--json', 'task', 'A title']],
    ['create-subtask', ['create-subtask', '--json', '42', 'A child']],
    ['create-epic', ['create-epic', '--json', 'An epic']]
  ])('%s takes --json before its other arguments', (_, args) => {
    const { stdout, code, calls } = run(project(), args)
    expect({ stdout, code }).toEqual({ stdout: OBJECT, code: 0 })
    expect(calls.find((call) => call.startsWith('issue create'))).toMatch(/--title A(n epic| title| child) --body/)
  })

  // A creation whose exit code is still zero after a best-effort step failed says the same with --json
  it('keeps what a failed best-effort step answers without --json', () => {
    const dir = project()
    for (const args of [SUBTASK, EPIC]) {
      const { stdout, code } = run(dir, [...args, '--json'], { FAIL_ON: '^issue comment|-X PATCH' })
      expect({ stdout, code }).toEqual({ stdout: OBJECT, code: run(dir, args, { FAIL_ON: '^issue comment|-X PATCH' }).code })
    }
  })

  // The address is data: it is written by jq, never pasted in the text of the object
  it('writes an address that holds quotes and a command as it is', () => {
    const dir = project()
    const url = 'https://github.test/"$(touch pwned)`touch pwned`\\/issues/12'
    for (const args of [TICKET, SUBTASK, EPIC]) expect(JSON.parse(run(dir, [...args, '--json'], { CREATE_URL: url }).stdout)).toEqual({ ticket: '12', url })
    expect(existsSync(path.join(dir, 'pwned'))).toBe(false)
  })

  describe('written as soon as the ticket exists', () => {
    it.each([
      ['create-ticket', TICKET, 'issue comment 12'],
      ['create-subtask', SUBTASK, 'issue comment 12'],
      ['create-epic', EPIC, 'issue comment 12']
    ])('%s answers before its first later step', (_, args, firstStep) => {
      const { calls } = run(project(), [...args, ...(args.includes('--bypass-srs') ? [] : ['--bypass-srs', 'why']), '--json'])
      const at = calls.findIndex((call) => call.replace(/^after:/, '').startsWith('issue create'))
      expect(calls[at]).not.toMatch(/^after:/)
      expect(calls[at + 1]).toContain(`after:${firstStep}`)
    })

    // Descriptor 3 is the stdout of the caller: a later command that kept it open could write in the answer
    it.each([
      ['create-ticket', TICKET],
      ['create-subtask', SUBTASK],
      ['create-epic', EPIC]
    ])('%s leaves the stdout of the caller to no later step', (_, args) => {
      const dir = project()
      const log = path.join(dir, 'fd.log')
      run(dir, [...args, '--json'], { FD_LOG: log })
      const lines = readFileSync(log, 'utf8').trim().split('\n')
      const at = lines.indexOf('open issue create')
      expect(at).not.toBe(-1)
      expect(lines.length).toBeGreaterThan(at + 1)
      expect(lines.slice(at + 1).filter((line) => line.startsWith('open'))).toEqual([])
    })

    it.each([
      ['create-ticket', TICKET],
      ['create-subtask', SUBTASK],
      ['create-epic', EPIC]
    ])('%s stops, says that the ticket exists and exits 1 when the object cannot be written', (_, args) => {
      const dir = project()
      writeFileSync(path.join(dir, 'bin/jq'), JQ_THAT_CANNOT_ANSWER)
      chmodSync(path.join(dir, 'bin/jq'), 0o755)
      const { stdout, stderr, code, calls } = run(dir, [...args, '--json'])
      expect({ stdout, code }).toEqual({ stdout: '', code: 1 })
      expect(stderr).toContain(`Ticket #12 exists (${URL}), but the answer of --json could not be written.`)
      expect(calls[calls.length - 1]).toMatch(/^issue create/)
    })

    it.each<[string, string[], NodeJS.ProcessEnv, string]>([
      ['the board of a ticket', TICKET, { FAIL_ON: '^project item-add' }, 'add-to-project 12'],
      ['the complexity of a ticket', TICKET, { FAIL_ON: 'complexity: low' }, 'set-complexity 12 low'],
      ['the nature of a ticket', TICKET, { FAIL_ON: 'nature:internal' }, 'nature:internal could not be applied to #12'],
      ['the milestone of a ticket', TICKET, { FAIL_ON: '-X PATCH' }, 'milestone assign 12 "v1.0.1"'],
      ['the ui label of a ticket', TICKET, { FAIL_ON: '--add-label ui' }, 'set-ui 12'],
      ['reading a subtask back', SUBTASK, { FAIL_ON: '^issue view 12 --json id' }, ''],
      ['the link of a subtask', SUBTASK, { FAIL_ON: 'addSubIssue' }, ''],
      ['the link of a subtask, refused in the answer', SUBTASK, { LINK_REFUSED: '1' }, 'Failed to link subtask'],
      ['the ui label of a subtask', SUBTASK, { FAIL_ON: '--add-label ui' }, 'set-ui 12']
    ])('prints the object and exits non-zero when %s fails', (_, args, env, message) => {
      const dir = project()
      const plain = run(dir, args, env)
      const { stdout, stderr, code, calls } = run(dir, [...args, '--json'], env)
      expect(stdout).toBe(OBJECT)
      expect(code).not.toBe(0)
      expect(code).toBe(plain.code)
      expect(stderr).toContain(message)
      expect(calls.filter((call) => call.startsWith('issue create'))).toHaveLength(1)
    })
  })

  describe('no ticket, no object', () => {
    it.each<[string, string[], NodeJS.ProcessEnv]>([
      ['a ticket the board refuses', TICKET, { FAIL_ON: '^issue create' }],
      ['a subtask the board refuses', SUBTASK, { FAIL_ON: '^issue create' }],
      ['an epic the board refuses', EPIC, { FAIL_ON: '^issue create' }],
      ['a ticket whose number cannot be read', TICKET, { CREATE_URL: 'https://github.test/issues/' }],
      ['a subtask whose number cannot be read', SUBTASK, { CREATE_URL: 'https://github.test/issues/' }],
      ['an epic whose number cannot be read', EPIC, { CREATE_URL: 'https://github.test/issues/' }]
    ])('prints nothing on stdout for %s', (_, args, env) => {
      const { stdout, code } = run(project(), [...args, '--json'], env)
      expect(stdout).toBe('')
      expect(code).not.toBe(0)
    })

    it.each([
      ['a subtask with no title', ['create-subtask', '42', '--json'], 'Missing arguments'],
      ['a subtask with nothing', ['create-subtask', '--json'], 'Missing arguments'],
      ['a subtask of an unknown type', ['create-subtask', '42', 'T', '--type', 'saga', '--json'], '--type must be one of'],
      ['an epic with no title', ['create-epic', '--json'], 'Usage:'],
      ['an epic whose hatch has no reason', ['create-epic', 'T', '--bypass-srs', '--json'], '--bypass-srs requires a reason'],
      ['a ticket with no title', ['create-ticket', 'task', '--json'], 'Usage:'],
      ['a ticket of an unknown type', ['create-ticket', 'saga', 'T', '--json'], 'the ticket type must be']
    ])('refuses %s on stderr, before any call', (_, args, message) => {
      const { stdout, stderr, code, calls } = run(project(), args)
      expect({ stdout, code }).toEqual({ stdout: '', code: 1 })
      expect(stderr).toContain(message)
      expect(calls).toEqual([])
    })

    it.each([
      ['create-ticket', ['create-ticket', 'story', 'T']],
      ['create-subtask', ['create-subtask', '42', 'T']],
      ['create-epic', ['create-epic', 'T']]
    ])('keeps rule 8 on %s: exit 2 and nothing on stdout', (_, args) => {
      const { stdout, stderr, code, calls } = run(project({ srs: { backend: 'notion' } }), [...args, '--json'])
      expect({ stdout, code }).toEqual({ stdout: '', code: 2 })
      expect(stderr).toContain('Rule 8')
      expect(calls.some((call) => call.startsWith('issue create'))).toBe(false)
    })
  })
})

describe('the parent a child takes its milestone from (#1575)', () => {
  const WORKFLOW_SKILL = path.join(REPO_ROOT, '.claude/skills/sf-workflow')
  /** The reader the rules call, taken from workflow-cli.sh as it is (#1580): that script runs a command when it is sourced. */
  const reader = (): string => {
    const text = /^read_ticket_milestone\(\) \{\n[\s\S]*?^\}$/m.exec(readFileSync(path.join(WORKFLOW_SKILL, 'workflow-cli.sh'), 'utf8'))?.[0]
    if (text === undefined) throw new Error('workflow-cli.sh has no read_ticket_milestone')
    return text
  }

  /** What the rules ask of the adapter, `inherit_parent_milestone` run alone: the entry point belongs to another script. */
  const asked = (parent: string, style: string): string =>
    spawnSync(
      BASH,
      [
        '-c',
        'WORKFLOW_TOOL=stub; adapter_declares() { return 0; }; route_to_tool() { printf "%s|" "$@"; }; eval "$4"; source "$1"; TICKET_KEY_STYLE=$3; inherit_parent_milestone "$2"; printf "%s" "$TICKET_INHERITED_MILESTONE"',
        'rules',
        path.join(WORKFLOW_SKILL, 'ticket-rules.sh'),
        parent,
        style,
        reader()
      ],
      { encoding: 'utf8', cwd: REPO_ROOT }
    ).stdout

  it.each([
    ['42', '', 'stub|milestone|of|42|'],
    ['#42', '', 'stub|milestone|of|42|'],
    ['#42', 'number', 'stub|milestone|of|42|'],
    ['PROJ-42', 'key', 'stub|milestone|of|PROJ-42|'],
    // A key is written without `#`: what is no ticket is not made one
    ['#PROJ-42', 'key', 'stub|milestone|of|#PROJ-42|']
  ])('reads %s in style "%s" as %s', (parent, style, call) => {
    expect(asked(parent, style)).toBe(call)
  })
})
