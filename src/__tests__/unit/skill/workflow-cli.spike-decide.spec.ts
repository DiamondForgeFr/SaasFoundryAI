import { execFile } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { installCreationScripts } from '../../helpers/creation-scripts'

// FR-SPIKE-003 (#1530): the developer's decision on a spike. The real workflow script, its rules and the real GitHub adapter run on a `gh` that
// keeps the tickets, their comments and their board status in files. A variable FAKE_FAIL names the one call that fails, so that every
// interruption can be made, then finished without it.
interface Run {
  code: number
  stdout: string
  stderr: string
}

interface Issue {
  number: number
  title: string
  body: string
  state: string
  stateReason: string
  labels: { name: string }[]
  comments: { body: string; authorAssociation: string }[]
}

const GH = `#!/bin/bash
here=$(cd "$(dirname "$0")/.." && pwd)
all="$*"
printf '%s\\n' "$all" >> "$here/gh-calls.log"
[ -z "$FAKE_FAIL" ] || case "$all" in $FAKE_FAIL) echo "HTTP 502" >&2; exit 1 ;; esac
edit() { jq -c "$2" "\${@:3}" "$here/issue-$1.json" > "$here/tmp" && mv "$here/tmp" "$here/issue-$1.json"; }
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "project view") echo '{"id":"PVT_FAKE"}' ;;
  "project field-list") echo '{"fields":[{"id":"F","name":"Status","options":[{"id":"Backlog","name":"Backlog"},{"id":"In progress","name":"In progress"},{"id":"Done","name":"Done"}]}]}' ;;
  "project item-add") echo "PVTI_\${all##*/}" | cut -d' ' -f1 ;;
  "project item-edit") item=\${4#PVTI_}; printf '%s' "\${10}" > "$here/status-$item"; echo '{}' ;;
  "issue create")
    n=45; while [ -f "$here/issue-$n.json" ]; do n=$((n + 1)); done
    shift 2; title="" body="" labels='[]'
    while [ $# -gt 0 ]; do
      case "$1" in --title) title=$2 ;; --body) body=$2 ;; --body-file) body=$(cat "$2") ;; --label) labels=$(jq -c --arg l "$2" '. + [{name: $l}]' <<<"$labels") ;; esac
      shift 2
    done
    jq -nc --argjson n $n --arg t "$title" --arg b "$body" --argjson l "$labels" '{number: $n, title: $t, body: $b, state: "OPEN", stateReason: "", url: "u", labels: $l, comments: []}' > "$here/issue-$n.json"
    [ -z "$FAKE_TWIN" ] || jq -c '.number += 1' "$here/issue-$n.json" > "$here/issue-$((n + 1)).json"
    [ -z "$FAKE_DIES_AFTER_CREATE" ] || exit 1
    echo "https://github.com/FakeOrg/FakeRepo/issues/$n" ;;
  "issue view")
    [ -f "$here/issue-$3.json" ] || exit 1
    case "$all" in *"--jq .id"*) echo "I_$3" ;; *"--jq .state"*) jq -r .state "$here/issue-$3.json" ;; *"--jq .url"*) echo "https://github.com/FakeOrg/FakeRepo/issues/$3" ;; *) cat "$here/issue-$3.json" ;; esac ;;
  "issue comment")
    if [ "$4" = --body-file ]; then cat "$5" > "$here/note"; else printf '%s' "$5" > "$here/note"; fi
    edit "$3" '.comments += [{body: $b, authorAssociation: "OWNER"}]' --rawfile b "$here/note" ;;
  "issue close")
    # As GitHub: a closed issue keeps the reason it was closed with
    [ "$(jq -r .state "$here/issue-$3.json")" = CLOSED ] || edit "$3" '.state = "CLOSED" | .stateReason = ($r | ascii_upcase | gsub(" "; "_"))' --arg r "$5" ;;
  "issue reopen") edit "$3" '.state = "OPEN" | .stateReason = "REOPENED"' ;;
  "issue edit") [ "$4" != --add-label ] || edit "$3" '.labels += [{name: $l}]' --arg l "$5" ;;
  "pr list") case "$all" in *"--state \${FAKE_PR_STATE:-none}"*) echo '[{"number":7,"title":"t","headRefName":"feature/12-offline","headRefOid":"0","headRepository":{"name":"FakeRepo"},"headRepositoryOwner":{"login":"FakeOrg"},"isCrossRepository":false,"baseRefName":"develop","body":"Resolves #12","mergedAt":"2026-01-01T00:00:00Z","mergeCommit":{"oid":"0"},"closingIssuesReferences":[]}]' ;; *) echo '[]' ;; esac ;;
  "api graphql")
    n=$(grep -oE '(n|number)=[0-9]+' <<<"$all" | head -n 1 | cut -d= -f2)
    case "$all" in
      *"issueTypes(first"*) echo '{"data":{"organization":{"issueTypes":{"nodes":[{"id":"IT_sf-spike","name":"sf-spike"},{"id":"IT_sf-task","name":"sf-task"},{"id":"IT_sf-issue","name":"sf-issue"}]}}}}' ;;
      *updateIssueIssueType*)
        n=$(grep -oE 'iid=I_[0-9]+' <<<"$all" | cut -d_ -f2); type=$(grep -oE 'tid=IT_[a-z-]+' <<<"$all" | cut -d_ -f2)
        printf '%s' "$type" > "$here/type-$n"
        printf '{"data":{"updateIssueIssueType":{"issue":{"number":%s,"issueType":{"name":"%s"}}}}}' "$n" "$type" ;;
      *"issueType{name}"*)
        type=$(cat "$here/type-$n" 2>/dev/null)
        [ "$n" != 12 ] || type=\${FAKE_TYPE:-sf-spike}
        jq -nc --arg t "$type" '{data: {repository: {issue: {issueType: (if $t == "" then null else {name: $t} end)}}}}' ;;
      *) status=$(cat "$here/status-$n" 2>/dev/null)
         jq -c --arg n "$n" --arg s "$status" '{data: {repository: {issue: {title, state, projectItems: {nodes: (if $s == "" then [] else [{id: "PVTI_\\($n)", project: {number: 42}, fieldValueByName: {name: $s}}] end)}}}}}' "$here/issue-$n.json" ;;
    esac ;;
  *)
    case "$all" in
      *"/issues/12/sub_issues"*) echo "\${FAKE_CHILDREN:-[[]]}" ;;
      *"/issues/50/sub_issues"*) echo '[[{"number":12}]]' ;;
      *"/issues/12/parent"*) [ -f "$here/issue-50.json" ] || exit 1; echo '{"number":50}' ;;
      *"/milestones"*) printf '{"title":"v2.0","state":"open","id":"1","dueOn":null}\\n{"title":"v1.0","state":"closed","id":"2","dueOn":null}\\n' ;;
      *"/issues?state=all"*) [ -z "$FAKE_LIST_EMPTY" ] || exit 0; jq -cs 'map({number, title, body, state, author_association: "OWNER", user: {login: "dev"}})' "$here"/issue-*.json ;;
      *) echo '{}' ;;
    esac ;;
esac
`

describe('workflow-cli.sh decide: the decision of a spike', () => {
  let dir: string
  let workflow: string

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'sf-spike-decide-'))
    workflow = installCreationScripts(dir).workflow
    mkdirSync(path.join(dir, 'bin'))
    writeFileSync(path.join(dir, 'bin/gh'), GH)
    chmodSync(path.join(dir, 'bin/gh'), 0o755)
    manifest({})
    writeFileSync(path.join(dir, 'issue-12.json'), JSON.stringify({ number: 12, title: 'Offline mode', body: 'An idea', state: 'OPEN', stateReason: '', url: 'u', labels: [], comments: [] }))
    writeFileSync(path.join(dir, 'status-12'), 'In progress')
    const recorded = await run(['spike', 'record', '12', '--empty'])
    if (recorded.code !== 0) throw new Error(recorded.stderr)
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function manifest(ticketGate: object, backend: string | null = 'notion'): void {
    writeFileSync(
      path.join(dir, '.saasfoundry.json'),
      JSON.stringify({
        workflow: {
          tool: 'github-projects',
          projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
          workingBranch: 'develop',
          issueTypes: [{ name: 'sf-spike' }, { name: 'sf-task' }, { name: 'sf-issue' }]
        },
        ...(backend ? { tools: { srs: { enabled: true, backend, ...ticketGate } } } : {})
      })
    )
  }

  function run(args: string[], env: NodeJS.ProcessEnv = {}, cwd = dir): Promise<Run> {
    return new Promise((resolve) => {
      const child = execFile(
        '/bin/bash',
        [workflow, ...args],
        { cwd, env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SF_CACHE_DIR: path.join(dir, 'cache'), GH_REPO: 'FakeOrg/FakeRepo', PWD: cwd, ...env } },
        (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
      )
      child.stdin?.on('error', () => undefined)
      child.stdin?.end('')
    })
  }

  const issue = (n = 12): Issue => JSON.parse(readFileSync(path.join(dir, `issue-${n}.json`), 'utf8')) as Issue
  const status = (n = 12): string => readFileSync(path.join(dir, `status-${n}`), 'utf8')
  const created = (): number[] =>
    readdirSync(dir)
      .map((name) => /^issue-(\d+)\.json$/.exec(name)?.[1])
      .filter((n): n is string => n !== undefined && n !== '12')
      .map(Number)
  const records = (): string[] =>
    issue()
      .comments.map((comment) => comment.body)
      .filter((body) => body.startsWith('## Brainstorm'))
  const decision = (): string => (records().at(-1) ?? '').split('\n### Decision\n')[1].trim()
  const today = (): string => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)

  async function token(): Promise<string> {
    const { stderr } = await run(['spike', 'show', '12'])
    return /--from (\S+)/.exec(stderr)?.[1] ?? ''
  }
  const decide = async (args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> => run(['decide', '12', ...args, '--from', await token()], env)
  const finish = (word: string, env: NodeJS.ProcessEnv = {}): Promise<Run> => run(['decide', '12', word, '--finish'], env)

  const save = (value: Issue): void => writeFileSync(path.join(dir, `issue-${value.number}.json`), JSON.stringify(value))
  const saved = (name: string): string => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), 'utf8') : '')
  const record = async (text: string): Promise<Run> => {
    writeFileSync(path.join(dir, 'update.md'), `### Options\n\n${text}\n`)
    return run(['spike', 'record', '12', '--from', await token(), '--body-file', 'update.md'])
  }

  /** Puts a script between the workflow and the real adapter (`$real`). */
  function wrapBoard(script: string, tool = 'github-projects'): void {
    const board = path.join(dir, `.claude/skills/sf-tool-${tool}/${tool}-cli.sh`)
    const real = path.join(path.dirname(board), 'real.sh')
    writeFileSync(real, readFileSync(board, 'utf8'))
    chmodSync(real, 0o755)
    writeFileSync(board, `#!/bin/bash\nreal=$(dirname "$0")/real.sh\n${script}\nexec "$real" "$@"\n`)
  }

  /** The ticket as the tests before a refusal left it: nothing recorded, created, moved or closed. */
  function expectUntouched(): void {
    expect(records()).toHaveLength(1)
    expect(created()).toEqual([])
    expect(status()).toBe('In progress')
    expect(issue().state).toBe('OPEN')
  }

  describe('go (AC-1, AC-5)', () => {
    it.each([
      ['new', 'srs:new', 'Draft the SRS: Offline mode'],
      ['update', 'srs:update', 'Update the SRS: Offline mode']
    ])('--drafting %s creates the drafting ticket, links both and closes the spike as completed', async (value, label, title) => {
      const res = await decide(['go', '--drafting', value, '--reason', 'Two customers wait for it'])

      expect(res.stderr).not.toMatch(/✗|⚠|Error/)
      expect(res.code).toBe(0)
      expect(created()).toEqual([45])
      expect(issue(45).title).toBe(title)
      expect(issue(45).labels).toEqual([{ name: label }])
      expect(issue(45).body).toContain('\nDecided in revision 2 of the brainstorm of spike #12.\n')
      expect(issue(45).body).toContain('Two customers wait for it')
      expect(status(45)).toBe('Backlog')
      expect(decision()).toBe(
        `- Decision: go\n- Date: ${today()}\n- Recorded in: revision 2\n- Creates: task --drafting ${value}\n- Title: ${title}\n- Ticket: #45\n\n#### Reason\n\nTwo customers wait for it`
      )
      expect(records()).toHaveLength(3)
      expect(issue()).toMatchObject({ state: 'CLOSED', stateReason: 'COMPLETED' })
      expect(status()).toBe('Done')
      expect(res.stdout).toContain('#12: go, which led to #45')
      expect(readFileSync(path.join(dir, 'gh-calls.log'), 'utf8')).not.toContain('bypass')
    })

    it.each([
      ['a bug by its type', ['--ticket', 'issue'], 'issue', 'bug'],
      ['a bug by its complexity', ['--ticket', 'task', '--complexity', 'bug'], 'task --complexity bug', 'bug'],
      ['an internal task', ['--ticket', 'task', '--internal'], 'task --internal', 'internal-task']
    ])('--ticket creates %s, each naming the other', async (_, options, creates, kind) => {
      const res = await decide(['go', ...options, '--title', 'Retry the sync'])

      expect(res.stderr).not.toMatch(/✗|⚠|Error/)
      expect(res.code).toBe(0)
      expect(issue(45).title).toBe('Retry the sync')
      expect(issue(45).body).toContain('spike #12.\n')
      expect(
        issue(45)
          .comments.map((comment) => comment.body)
          .join('\n')
      ).toContain(kind)
      expect(decision()).toContain(`- Creates: ${creates}\n- Title: Retry the sync\n- Ticket: #45`)
      expect(issue()).toMatchObject({ state: 'CLOSED', stateReason: 'COMPLETED' })
    })

    it.each([
      ['a story', ['--ticket', 'story'], 'story'],
      ['an ordinary task', ['--ticket', 'task', '--complexity', 'low'], 'task']
    ])('refuses %s, and names the drafting ticket and no hatch', async (_, options, kind) => {
      const res = await decide(['go', ...options])
      expect(res.code).toBe(2)
      expect(res.stderr).toContain(`kind '${kind}'`)
      expect(res.stderr).toContain('decide 12 go --drafting <new|update>')
      expect(res.stderr).toContain('bug, internal-task')
      expect(res.stderr).not.toContain('bypass')
      expectUntouched()
    })

    it('reads the exempt kinds from the manifest, not from a list of its own', async () => {
      manifest({ ticketGate: { exempt: ['task'] } })
      expect((await decide(['go', '--ticket', 'issue'])).code).toBe(2)
      expectUntouched()
      expect((await decide(['go', '--ticket', 'task'])).code).toBe(0)
    })

    it('takes any delivery ticket on a project with no SRS', async () => {
      manifest({}, null)
      expect((await decide(['go', '--ticket', 'story'])).code).toBe(0)
      expect(created()).toEqual([45])
    })

    it.each([
      [['go'], 'needs --drafting or --ticket'],
      [['go', '--drafting', 'new', '--ticket', 'issue'], 'give one'],
      [['go', '--drafting', 'later'], 'new or update'],
      [['go', '--ticket', 'spike'], 'story, task or issue'],
      [['go', '--ticket', 'issue', '--complexity', 'huge'], 'low, medium or complex'],
      [['go', '--ticket', 'issue', '--internal'], 'makes a task'],
      [['go', '--ticket', 'issue', '--title', '--x'], 'does not start with a dash'],
      [['go', '--ticket', 'issue', '--bypass-srs', 'x'], 'takes no --bypass-srs']
    ])('refuses %j', async (args, why) => {
      const res = await decide(args)
      expect(res.code).toBe(1)
      expect(res.stderr).toContain(why)
      expectUntouched()
    })
  })

  describe('park (AC-2)', () => {
    it.each([
      [['--until', '2999-01-31'], 'date 2999-01-31'],
      [['--until-milestone', 'v2.0'], 'milestone v2.0'],
      [['--until-ticket', '#30'], 'ticket #30']
    ])('returns the spike to Backlog with its reason and %j', async (condition, wake) => {
      writeFileSync(path.join(dir, 'issue-30.json'), JSON.stringify({ ...issue(), number: 30 }))
      const res = await decide(['park', '--reason', 'Nobody has time', ...condition])

      expect(res.stderr).toBe('')
      expect(res.code).toBe(0)
      expect(decision()).toBe(`- Decision: park\n- Date: ${today()}\n- Recorded in: revision 2\n- Wake up: ${wake}\n\n#### Reason\n\nNobody has time`)
      expect(status()).toBe('Backlog')
      expect(issue().state).toBe('OPEN')
    })

    it('takes no condition, and says so', async () => {
      const res = await decide(['park', '--reason', 'Later'])
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('Nothing wakes it up')
      expect(decision()).not.toContain('Wake up')
    })

    it.each([
      [['--until', '2999-02-30'], 'is not a date'],
      [['--until', '2020-01-01'], 'is not after today'],
      [['--until-milestone', 'v9'], "There is no milestone 'v9'"],
      [['--until-milestone', 'v1.0'], 'is closed'],
      [['--until-ticket', '99'], 'could not be read'],
      [['--until-ticket', '12'], 'does not wait for itself'],
      [['--until', '2999-01-31', '--until-milestone', 'v2.0'], 'one condition']
    ])('refuses a condition that cannot wake it up: %j', async (condition, why) => {
      const res = await decide(['park', '--reason', 'Later', ...condition])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain(why)
      expectUntouched()
    })

    it('does not read a failed list of milestones as "no such milestone"', async () => {
      const res = await decide(['park', '--reason', 'Later', '--until-milestone', 'v2.0'], { FAKE_FAIL: '*milestones*' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('could not be read')
      expectUntouched()
    })
  })

  describe('drop and answered (AC-3, AC-4)', () => {
    it('drop closes the spike as not planned with its reason, and deletes nothing', async () => {
      const before = issue().comments
      const res = await decide(['drop', '--reason', 'Costs more than it brings'])

      expect(res.stderr).toBe('')
      expect(res.code).toBe(0)
      expect(issue()).toMatchObject({ state: 'CLOSED', stateReason: 'NOT_PLANNED', title: 'Offline mode', body: 'An idea' })
      expect(status()).toBe('Done')
      expect(decision()).toContain('- Decision: drop\n')
      expect(decision()).toContain('#### Reason\n\nCosts more than it brings')
      expect(issue().comments.slice(0, before.length)).toEqual(before)
      expect(created()).toEqual([])
      expect(readFileSync(path.join(dir, 'gh-calls.log'), 'utf8')).not.toMatch(/delete/i)
    })

    it('answered records the answer and its evidence, creates no ticket and closes as completed', async () => {
      writeFileSync(path.join(dir, 'evidence.md'), '#### Measured\n\n```\n### 12 ms\n```\n')
      const res = await decide(['answered', '--answer', 'It already works offline', '--evidence-file', 'evidence.md'])

      expect(res.stderr).toBe('')
      expect(res.code).toBe(0)
      expect(decision()).toContain('#### Answer\n\nIt already works offline\n\n#### Evidence\n\n#### Measured\n\n```\n### 12 ms\n```')
      expect(issue()).toMatchObject({ state: 'CLOSED', stateReason: 'COMPLETED' })
      expect(status()).toBe('Done')
      expect(created()).toEqual([])
    })

    it.each([
      [['answered', '--answer', 'Yes'], 'needs --answer and --evidence'],
      [['answered', '--answer', ' ', '--evidence', 'x'], 'The answer is empty'],
      [['answered', '--answer', 'x', '--evidence', '...'], 'The evidence is empty'],
      [['answered', '--answer', '', '--evidence', 'x'], 'needs a value'],
      [['drop'], 'drop needs --reason'],
      [['park'], 'park needs --reason'],
      [['drop', '--reason', '\n \n'], 'The reason is empty'],
      [['drop', '--reason', 'No\n### Options\nnone'], 'does not fit'],
      [['drop', '--reason', '```\nopen'], 'does not fit'],
      [['drop', '--reason', 'a', '--reason', 'b'], 'Give one --reason'],
      [['maybe'], 'Usage: workflow-cli.sh decide'],
      [['drop', '--answer', 'x'], 'drop takes no --answer']
    ])('refuses %j', async (args, why) => {
      const res = await decide(args)
      expect(res.code).toBe(1)
      expect(res.stderr).toContain(why)
      expectUntouched()
    })
  })

  describe('what stops it before anything is written', () => {
    it('refuses a decision taken on another revision', async () => {
      for (const from of ['1-000000000000', 'x']) {
        const res = await run(['decide', '12', 'drop', '--reason', 'No', '--from', from])
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('is not the one that was decided on')
      }
      const missing = await run(['decide', '12', 'drop', '--reason', 'No'])
      expect(missing.code).toBe(1)
      expect(missing.stderr).toContain('--from is missing')
      expectUntouched()
    })

    it.each([
      ['another type', { FAKE_TYPE: 'sf-task' }, 2, 'is a sf-task, not a spike'],
      ['a type that cannot be read', { FAKE_FAIL: '*issueType{name}*' }, 1, 'not known to be a spike'],
      ['an open pull request', { FAKE_PR_STATE: 'open' }, 2, 'has a pull request'],
      ['a merged pull request', { FAKE_PR_STATE: 'merged' }, 2, 'has a pull request'],
      ['pull requests that cannot be read', { FAKE_FAIL: 'pr list*' }, 1, 'could not be read'],
      ['children that cannot be read', { FAKE_FAIL: '*sub_issues*' }, 1, 'cannot be closed'],
      ['a child that is not Done', { FAKE_CHILDREN: '[[{"number":12}]]' }, 2, 'not verified Done']
    ])('refuses %s', async (_, env, code, why) => {
      const res = await decide(['drop', '--reason', 'No'], env)
      expect(res.stderr).toContain(why)
      expect(res.code).toBe(code)
      expectUntouched()
    })

    it('refuses a damaged record, and a spike that is not on the board', async () => {
      rmSync(path.join(dir, 'status-12'))
      const off = await decide(['drop', '--reason', 'No'])
      expect(off.code).toBe(1)
      expect(off.stderr).toContain('add-to-project 12')

      writeFileSync(path.join(dir, 'status-12'), 'In progress')
      const from = await token()
      const spike = issue()
      spike.comments.push({ body: '# Brainstorm\nRevision 9\n### Options\nx', authorAssociation: 'OWNER' })
      writeFileSync(path.join(dir, 'issue-12.json'), JSON.stringify(spike))
      const damaged = await run(['decide', '12', 'drop', '--reason', 'No', '--from', from])
      expect(damaged.code).toBe(2)
      expect(damaged.stderr).toContain('cannot be relied on')
      expectUntouched()
    })

    it('refuses an adapter that cannot close with a reason, by the name of the command', async () => {
      const board = path.join(dir, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
      writeFileSync(board, readFileSync(board, 'utf8').replace('"close": ["close-ticket"]', '"other": ["other"]'))
      const res = await decide(['drop', '--reason', 'No'])
      expect(res.code).toBe(2)
      expect(res.stderr).toContain("do not declare 'close-ticket'")
      expectUntouched()
    })

    // AC-6, the half that holds without a hook
    it.each(['.claude/worktrees/agent-1', '.codex/worktrees/ab12/project'])('refuses a delegated worktree (%s)', async (relative) => {
      const worktree = path.join(dir, relative)
      mkdirSync(worktree, { recursive: true })
      const res = await run(['decide', '12', 'drop', '--reason', 'No', '--from', await token()], {}, worktree)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain("the developer's decision")
      expect(res.stderr).toContain('ask the developer')
      expectUntouched()
    })
  })

  describe('an interruption loses nothing, and is finished without a second ticket', () => {
    const go = ['go', '--drafting', 'new', '--reason', 'Yes']

    it.each([
      ['the creation', { FAKE_FAIL: 'issue create*' }, []],
      ['the answer of the creation', { FAKE_DIES_AFTER_CREATE: '1' }, [45]],
      ['the closing', { FAKE_FAIL: 'issue close*' }, [45]],
      ['the move to Done', { FAKE_FAIL: 'project item-edit --id PVTI_12*' }, [45]]
    ])('go, at %s', async (_, env, left) => {
      const res = await decide(go, env)
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('The decision is recorded. Finish it with: workflow-cli.sh decide 12 go --finish')
      expect(created()).toEqual(left)
      expect(decision()).toContain('- Decision: go')

      const done = await finish('go')
      expect(done.stderr).not.toMatch(/✗|⚠|Error/)
      expect(done.code).toBe(0)
      expect(created()).toEqual([45])
      expect(issue(45).body).toContain('## Reason\n\nYes')
      expect(decision()).toMatch(/- Title: [^\n]+\n- Ticket: #45\n\n#### Reason\n\nYes$/)
      expect(issue()).toMatchObject({ state: 'CLOSED', stateReason: 'COMPLETED' })
      expect(status()).toBe('Done')
    })

    it('go, when the record cannot be written after the ticket exists', async () => {
      // The second revision is the first comment that names a ticket
      const gh = path.join(dir, 'bin/gh')
      writeFileSync(gh, GH.replace('  "issue comment")\n', '  "issue comment")\n    ! grep -q "^- Ticket: #" "$5" 2>/dev/null || exit 1\n'))
      const res = await decide(go)
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('#45 exists, but the record of the spike does not name it')
      writeFileSync(gh, GH)

      const done = await finish('go')
      expect(done.code).toBe(0)
      expect(done.stdout).toContain('#45 was already created by this decision')
      expect(created()).toEqual([45])
      expect(decision()).toContain('- Ticket: #45')
    })

    it.each([
      ['fails', { FAKE_FAIL: '*issues?state=all*' }],
      ['answers nothing', { FAKE_LIST_EMPTY: '1' }]
    ])('creates nothing when the search for the ticket %s', async (_, env) => {
      await decide(go, { FAKE_DIES_AFTER_CREATE: '1' })
      const res = await finish('go', env)
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('It is not known whether the ticket was already created')
      expect(created()).toEqual([45])
    })

    it('says that a late step of the creation failed, once the spike is closed', async () => {
      const res = await decide(go, { FAKE_FAIL: 'project item-add*' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('#45 exists, but its creation is not complete: its place on the board')
      expect(issue().state).toBe('CLOSED')
    })

    it('the same command again takes up the recorded decision, without its token', async () => {
      const drop = ['decide', '12', 'drop', '--reason', 'No']
      const first = await run([...drop, '--from', await token()], { FAKE_FAIL: 'issue close*' })
      expect(first.code).toBe(1)
      expect((await run(drop)).code).toBe(0)
      expect(issue().stateReason).toBe('NOT_PLANNED')
      expect((await run(drop)).code).toBe(0)
      expect(records()).toHaveLength(2)
    })

    it('finishes only what the developer names, and only what is recorded', async () => {
      expect((await finish('drop')).stderr).toContain('no recorded decision')
      await decide(['drop', '--reason', 'No'], { FAKE_FAIL: 'issue close*' })
      const other = await finish('park')
      expect(other.code).toBe(2)
      expect(other.stderr).toContain("is 'drop', not 'park'")
      expect(issue().state).toBe('OPEN')
    })

    it('takes no option from a hand-edited record', async () => {
      await decide(go, { FAKE_FAIL: 'issue create*' })
      const spike = issue()
      const last = spike.comments.at(-1)
      if (!last) throw new Error('no comment')
      last.body = last.body.replace('task --drafting new', 'story --bypass-srs x')
      writeFileSync(path.join(dir, 'issue-12.json'), JSON.stringify(spike))
      const res = await finish('go')
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('edited by hand')
      expect(created()).toEqual([])
    })
  })

  describe('a brainstorm that changed after the decision', () => {
    const park = ['park', '--reason', 'Nobody has time']

    it('does not take up the same decision, and records it again with the current token', async () => {
      const first = await token()
      expect((await run(['decide', '12', ...park, '--from', first])).code).toBe(0)
      expect((await run(['update-status', '12', 'In progress'])).code).toBe(0)
      expect((await record('A cheaper way')).code).toBe(0)

      for (const [from, code] of [
        [['--from', first], 2],
        [[], 1]
      ] as const) {
        expect((await run(['decide', '12', ...park, ...from])).code).toBe(code)
        expect(records()).toHaveLength(3)
        expect(status()).toBe('In progress')
      }

      expect((await decide(park)).code).toBe(0)
      expect(decision()).toContain('- Recorded in: revision 4')
      expect(status()).toBe('Backlog')
    })

    it('does not finish it, and says what to run', async () => {
      await decide(['drop', '--reason', 'No'], { FAKE_FAIL: 'issue close*' })
      await record('A cheaper way')
      const res = await finish('drop')
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('changed after this decision (revision 2, now 3)')
      expect(res.stderr).toContain('spike show 12')
      expect(res.stderr).toContain('as a new decision')
      expect(issue().state).toBe('OPEN')
    })

    it.each([
      ['refuses a go that created nothing', { FAKE_FAIL: 'issue create*' }, 2, []],
      ['finishes a go whose ticket exists, which is its only end', { FAKE_DIES_AFTER_CREATE: '1' }, 0, [45]]
    ])('%s', async (_, env, code, left) => {
      await decide(['go', '--drafting', 'new', '--reason', 'Yes'], env)
      await record('A cheaper way')
      const res = await finish('go')
      expect(res.code).toBe(code)
      expect(created()).toEqual(left)
      expect(issue().state).toBe(code === 0 ? 'CLOSED' : 'OPEN')
      if (code === 0) expect(records().at(-1)).toMatch(/A cheaper way[^]*- Ticket: #45\n/)
    })
  })

  describe('the ticket of a go is one, and whole', () => {
    const go = ['go', '--ticket', 'task', '--internal', '--complexity', 'low']

    it('does the steps an interrupted creation left out', async () => {
      await decide(go, { FAKE_DIES_AFTER_CREATE: '1' })
      expect([saved('status-45'), saved('type-45')]).toEqual(['', ''])

      const res = await finish('go')
      expect(res.stderr).toBe('')
      expect(res.code).toBe(0)
      expect([saved('status-45'), saved('type-45')]).toEqual(['Backlog', 'sf-task'])
      expect(issue(45).labels).toContainEqual({ name: 'complexity: low' })
      expect(issue()).toMatchObject({ state: 'CLOSED', stateReason: 'COMPLETED' })
    })

    it('names the steps that fail, exits 1, and does them on the next run', async () => {
      await decide(go, { FAKE_DIES_AFTER_CREATE: '1' })
      const res = await finish('go', { FAKE_FAIL: '*updateIssueIssueType*' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('#45 exists, but its creation is not complete: its type sf-task.')
      expect(res.stderr).toContain('decide 12 go --finish')
      expect(status(45)).toBe('Backlog')

      expect((await finish('go')).code).toBe(0)
      expect(saved('type-45')).toBe('sf-task')
      expect(created()).toEqual([45])
    })

    it('says so when the ticket cannot be read back', async () => {
      await decide(go, { FAKE_DIES_AFTER_CREATE: '1' })
      const res = await finish('go', { FAKE_FAIL: 'issue view 45*' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('it could not be read back')
    })

    it('changes nothing somebody chose since', async () => {
      await decide(go, { FAKE_DIES_AFTER_CREATE: '1' })
      writeFileSync(path.join(dir, 'status-45'), 'In progress')
      writeFileSync(path.join(dir, 'type-45'), 'sf-issue')
      save({ ...issue(45), labels: [{ name: 'complexity: medium' }] })
      expect((await finish('go')).code).toBe(0)
      expect([status(45), saved('type-45')]).toEqual(['In progress', 'sf-issue'])
      expect(issue(45).labels).toEqual([{ name: 'complexity: medium' }])
    })

    it('reports two runs that both created one, and closes nothing', async () => {
      const res = await decide(go, { FAKE_TWIN: '1' })
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('Two runs created a ticket for this decision: #45 #46 ')
      expect(issue().state).toBe('OPEN')
      expect(decision()).toContain('- Ticket: none yet')

      const again = await finish('go')
      expect(again.code).toBe(1)
      expect(again.stderr).toContain('Several tickets say they come from this decision: 45 46.')
      expect(created()).toEqual([45, 46])

      save({ ...issue(46), body: 'Another' })
      expect((await finish('go')).code).toBe(0)
      expect(decision()).toContain('- Ticket: #45')
    })

    it('looks for a ticket before the first creation too: the revision that made one may have been deleted', async () => {
      await decide(go, { FAKE_DIES_AFTER_CREATE: '1' })
      save({ ...issue(), comments: issue().comments.slice(0, 1) })
      const res = await decide(go)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('#45 says it comes from revision 2')
      expect(created()).toEqual([45])
      expect(records()).toHaveLength(1)
    })

    it('creates nothing on a list that did not reach its end', async () => {
      const cut = 'if [ "$1" = find-tickets ]; then "$real" "$@" | jq -c ".complete = false"; exit; fi'
      await decide(go, { FAKE_FAIL: 'issue create*' })
      wrapBoard(cut)
      const res = await finish('go')
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('did not reach its end')
      expect(created()).toEqual([])
      const other = await decide(['go', '--drafting', 'new'])
      expect(other.code).toBe(1)
      expect(created()).toEqual([])
    })

    it('reads a list too long for its whole length from yesterday on', async () => {
      wrapBoard('if [ "$1" = find-tickets ] && [[ " $* " != *" --since "* ]]; then "$real" "$@" | jq -c ".complete = false"; exit; fi')
      const res = await decide(go)
      expect(res.code).toBe(0)
      expect(created()).toEqual([45])
      const since = /since=(\d{4}-\d{2}-\d{2})T00:00:00Z/.exec(saved('gh-calls.log'))?.[1] ?? '9'
      expect(since < today()).toBe(true)
    })

    it('does not take a ticket that quotes the line for the one it created', async () => {
      save({ ...issue(), number: 30, body: '> Decided in revision 2 of the brainstorm of spike #12.', comments: [] })
      expect((await decide(go)).code).toBe(0)
      expect(decision()).toContain('- Ticket: #45')
    })

    it('trusts no number when a creation names two', async () => {
      wrapBoard('if [ "$1" = create-ticket ]; then echo "✓ Ticket #45 created"; echo "✓ Ticket #46 created"; exit; fi')
      const res = await decide(go)
      expect(res.code).toBe(1)
      expect(res.stdout).toContain('✓ Ticket #46 created')
      expect(res.stderr).toContain('No ticket is known to have been created')
      expect(decision()).toContain('- Ticket: none yet')
    })

    it('reads the number from the lines of an adapter that does not know --json', async () => {
      wrapBoard('if [ "$1" = create-ticket ]; then for a in "$@"; do [ "$a" = --json ] || set -- "$@" "$a"; shift; done; fi')
      const res = await decide(go)
      expect(res.code).toBe(0)
      expect(res.stdout).toContain('✓ Ticket #45 created')
      expect(decision()).toContain('- Ticket: #45')
    })

    it('refuses a decision that would leave no room for the name of its ticket, before it is recorded', async () => {
      const withReason = (length: number): string[] => ['go', '--drafting', 'new', '--reason', 'x'.repeat(length)]
      await decide(withReason(1), { FAKE_FAIL: 'issue create*' })
      const room = 65536 - records()[1].length + 1

      const over = await decide(withReason(room + 1))
      expect(over.code).toBe(2)
      expect(records()).toHaveLength(2)
      expect(created()).toEqual([])

      await decide(withReason(room))
      expect(records()).toHaveLength(4)
      expect(decision()).toContain('- Ticket: #45')
    })
  })

  describe('the guards of a decision', () => {
    const words = {
      go: ['go', '--drafting', 'new'],
      answered: ['answered', '--answer', 'Yes', '--evidence', 'Measured'],
      drop: ['drop', '--reason', 'No']
    }

    it.each(Object.keys(words) as (keyof typeof words)[])('%s refuses a pull request and an unfinished child', async (word) => {
      const pullRequest = await decide(words[word], { FAKE_PR_STATE: 'open' })
      expect([pullRequest.code, pullRequest.stderr]).toEqual([2, expect.stringContaining('has a pull request')])
      const child = await decide(words[word], { FAKE_CHILDREN: '[[{"number":12}]]' })
      expect([child.code, child.stderr]).toEqual([2, expect.stringContaining('not verified Done')])
      expectUntouched()
    })

    it('refuses an adapter older than the contract, and one that cannot look for a ticket', async () => {
      wrapBoard('if [ "$1" = capabilities ]; then "$real" capabilities | sed "s/.find-tickets., //"; exit; fi')
      const blind = await decide(words.go)
      expect([blind.code, blind.stderr]).toEqual([2, expect.stringContaining("do not declare 'find-tickets'")])

      const board = path.join(dir, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
      writeFileSync(board, '#!/bin/bash\n[ "$1" != capabilities ] || { echo "Unknown command" >&2; exit 1; }\nexec "$(dirname "$0")/real.sh" "$@"\n')
      const old = await decide(words.drop)
      expect([old.code, old.stderr]).toEqual([2, expect.stringContaining('older than this command')])
      expectUntouched()
    })

    it.each(['--internal', '-x'])('takes no title from a hand-edited record that reads as an option (%s)', async (title) => {
      await decide(words.go, { FAKE_FAIL: 'issue create*' })
      const spike = issue()
      spike.comments[1].body = spike.comments[1].body.replace(/- Title: .*/, `- Title: ${title}`)
      save(spike)
      const res = await finish('go')
      expect([res.code, res.stderr]).toEqual([1, expect.stringContaining('edited by hand')])
      expect(created()).toEqual([])
    })

    it('refuses a number with a leading zero, which a tool may read as another ticket', async () => {
      for (const [args, why] of [
        [['decide', '012', 'drop', '--reason', 'No', '--from', await token()], "'012' is not a ticket"],
        [['decide', '12', 'park', '--reason', 'No', '--until-ticket', '#030', '--from', await token()], "'#030' is not a ticket"],
        [['spike', 'show', '012'], 'without the leading zero'],
        [['spike', 'record', '#012', '--empty'], 'without the leading zero']
      ] as const) {
        const res = await run([...args])
        expect([res.code, res.stderr]).toEqual([1, expect.stringContaining(why)])
      }
      expectUntouched()
    })

    it('refuses a title that is not UTF-8, and drops the control characters of one that is', async () => {
      writeFileSync(path.join(dir, 'title.sh'), `exec /bin/bash "${workflow}" decide 12 go --ticket issue --title "$(printf "$1")" --from "$2"\n`)
      const from = await token()
      const title = (format: string): Promise<Run> =>
        new Promise((resolve) => {
          const env = { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, GH_REPO: 'FakeOrg/FakeRepo', SF_CACHE_DIR: path.join(dir, 'cache'), PWD: dir }
          execFile('/bin/bash', ['title.sh', format, from], { cwd: dir, env }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }))
        })
      const latin = await title('caf\\351')
      expect([latin.code, latin.stderr]).toEqual([1, expect.stringContaining('not valid UTF-8')])
      expectUntouched()
      expect((await title(' Re\\007try ')).code).toBe(0)
      expect(issue(45).title).toBe('Retry')
    })

    it('does not wait for a closed ticket, nor park again a spike closed since', async () => {
      save({ ...issue(), number: 30, state: 'CLOSED' })
      const closed = await decide(['park', '--reason', 'Later', '--until-ticket', '30'])
      expect([closed.code, closed.stderr]).toEqual([1, expect.stringContaining('#30 is already closed')])
      expect(records()).toHaveLength(1)

      await decide(['park', '--reason', 'Later'])
      save({ ...issue(), state: 'CLOSED' })
      writeFileSync(path.join(dir, 'status-12'), 'Done')
      const again = await finish('park')
      expect([again.code, again.stderr]).toEqual([2, expect.stringContaining('was closed since it was parked')])
      expect(status()).toBe('Done')
    })

    it("records on the ticket a hatch the developer set, as update-status does, and rolls the spike's Epic up", async () => {
      save({ ...issue(), number: 50, comments: [] })
      writeFileSync(path.join(dir, 'type-50'), 'sf-epic')
      writeFileSync(path.join(dir, 'status-50'), 'In progress')
      const res = await decide(words.drop, { FAKE_CHILDREN: '[[{"number":30}]]', SF_WORKFLOW_BYPASS_CHILDREN_GUARD: '1', SF_WORKFLOW_BYPASS_REASON: 'the child moved' })
      expect(res.code).toBe(0)
      expect(issue().comments.some(({ body }) => body.includes('SF_WORKFLOW_BYPASS_CHILDREN_GUARD=1') && body.includes('the child moved'))).toBe(true)
      expect(status(50)).toBe('Done')
    })
  })

  describe('a decision that changes', () => {
    it('a parked spike is decided again, each decision staying readable', async () => {
      await decide(['park', '--reason', 'Later'])
      expect((await decide(['drop', '--reason', 'Never'])).code).toBe(0)
      expect(decision()).toContain('- Decision: drop')
      expect(records()[1]).toContain('- Decision: park')
    })

    it('a closed spike is reopened first, and a go that has its ticket is final', async () => {
      await decide(['drop', '--reason', 'No'])
      const closed = await decide(['park', '--reason', 'Later'])
      expect(closed.code).toBe(2)
      expect(closed.stderr).toContain('update-status 12 "In progress"')
      expect((await run(['update-status', '12', 'In progress'])).code).toBe(0)

      expect((await decide(['go', '--drafting', 'new'])).code).toBe(0)
      const second = await decide(['go', '--ticket', 'issue'])
      expect(second.code).toBe(2)
      expect(second.stderr).toContain('already led to #45')
      expect(created()).toEqual([45])
    })

    it('a go whose ticket is unknown is settled before another decision', async () => {
      await decide(['go', '--drafting', 'new'], { FAKE_DIES_AFTER_CREATE: '1' })
      const res = await decide(['drop', '--reason', 'No'])
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('already led to #45')
      expect(issue().state).toBe('OPEN')
    })
  })

  // #1575: `#12` where tickets are numbers, `PROJ-12`, never with a `#`, where they are keys
  describe.each([
    { style: 'number', tool: 'github-projects', prefix: '', ref: '#', foreign: ['PROJ-45', '045', '45 46'] },
    { style: 'key', tool: 'jira', prefix: 'PROJ-', ref: 'PROJ-', foreign: ['45', 'OTHER-45', '#PROJ-45', 'proj-45', 'PROJ-045'] }
  ])('where a ticket is written $ref 12', ({ style, tool, prefix, ref, foreign }) => {
    const id = `${prefix}12`
    const go = ['go', '--drafting', 'new', '--reason', 'Yes']
    const said: string[] = []
    const say = async (args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> => {
      const res = await run(args, env)
      said.push(res.stdout + res.stderr)
      return res
    }
    const keyToken = async (): Promise<string> => /--from (\S+)/.exec((await run(['spike', 'show', id])).stderr)?.[1] ?? ''
    const take = async (args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> => say(['decide', id, ...args, '--from', await keyToken()], env)
    const end = (word: string, env: NodeJS.ProcessEnv = {}): Promise<Run> => say(['decide', id, word, '--finish'], env)

    beforeEach(() => {
      said.length = 0
      if (style === 'number') return
      const file = path.join(dir, '.saasfoundry.json')
      const project = JSON.parse(readFileSync(file, 'utf8')) as { workflow: Record<string, unknown> }
      Object.assign(project.workflow, { tool, ticketKey: { style, projectKey: 'PROJ' } })
      writeFileSync(file, JSON.stringify(project))
      // The real adapter, behind a board that takes keys and answers with keys
      const skill = path.join(dir, '.claude/skills/sf-tool-jira')
      mkdirSync(skill, { recursive: true })
      writeFileSync(
        path.join(skill, 'jira-cli.sh'),
        `#!/bin/bash
args=()
for a in "$@"; do [[ ! "$a" =~ ^PROJ-[0-9]+$ ]] || a=\${a#PROJ-}; args+=("$a"); done
err=$(mktemp)
out=$("$(dirname "$0")/../sf-tool-github-projects/github-projects-cli.sh" "\${args[@]}" 2>"$err")
status=$?
case "$1" in
  create-ticket) sed -E 's/#([0-9]+)/PROJ-\\1/g; s/"ticket": ?"([0-9]+)"/"ticket":"PROJ-\\1"/' <<<"$out" ;;
  get-ticket | find-tickets | get-parent | list-incomplete-children) jq -c 'walk(if type == "object" and has("number") then .number |= "PROJ-\\(.)" else . end)' <<<"$out" ;;
  *) [ -z "$out" ] || sed -E 's/#([0-9]+)/PROJ-\\1/g' <<<"$out" ;;
esac
sed -E 's/#([0-9]+)/PROJ-\\1/g' "$err" >&2
rm -f "$err"
exit $status
`
      )
      chmodSync(path.join(skill, 'jira-cli.sh'), 0o755)
    })

    // A key never has a `#`, in a message or on the board
    afterEach(() => {
      if (style === 'key') expect([...said, ...records(), ...created().map((n) => issue(n).body)].join('\n')).not.toMatch(/#(?:PROJ|\d)/)
    })

    it.each([
      ['its object', ''],
      ['its line', 'if [ "$1" = create-ticket ]; then for a in "$@"; do [ "$a" = --json ] || set -- "$@" "$a"; shift; done; fi']
    ])('go reads the ticket from %s, and each names the other', async (_, script) => {
      wrapBoard(script, tool)
      const res = await take(go)
      expect(res.stderr).not.toMatch(/✗|⚠|Error/)
      expect(res.code).toBe(0)
      expect(res.stdout).toContain(`${ref}12: go, which led to ${ref}45`)
      expect(decision()).toContain(`\n- Ticket: ${ref}45\n`)
      expect(issue(45).body).toContain(`Decided in revision 2 of the brainstorm of spike ${ref}12.\n`)
      expect(issue(45).body).toContain(`spike show ${id}\``)
      expect(status(45)).toBe('Backlog')
      expect(issue()).toMatchObject({ state: 'CLOSED', stateReason: 'COMPLETED' })
      // What is recorded is read back: the same decision has nothing left to do
      expect((await end('go')).code).toBe(0)
      expect(records()).toHaveLength(3)
    })

    it('park waits for a ticket of the project that is open', async () => {
      save({ ...issue(), number: 30 })
      save({ ...issue(), number: 31, state: 'CLOSED' })
      const wait = (ticket: string): Promise<Run> => take(['park', '--reason', 'Later', '--until-ticket', ticket])
      expect((await wait(`${prefix}31`)).stderr).toContain(`${ref}31 is already closed`)
      expect((await wait(`${prefix}99`)).stderr).toContain(`${ref}99 could not be read`)
      expect((await wait(id)).stderr).toContain('does not wait for itself')
      expect(records()).toHaveLength(1)
      const res = await wait(`${prefix}30`)
      expect([res.code, res.stderr]).toEqual([0, ''])
      expect(decision()).toContain(`- Wake up: ticket ${ref}30\n`)
      expect(res.stdout).toContain(`${ref}12: park`)
    })

    it('finds the ticket of an interrupted go, and does what it lacks', async () => {
      const cut = await take(go, { FAKE_DIES_AFTER_CREATE: '1' })
      expect(cut.stderr).toContain(`decide ${id} go --finish`)
      expect((await take(['drop', '--reason', 'No'])).stderr).toContain(`${ref}12 already led to ${ref}45.`)
      const res = await end('go')
      expect(res.code).toBe(0)
      expect(res.stdout).toContain(`${ref}45 was already created by this decision`)
      expect([created(), status(45), saved('type-45')]).toEqual([[45], 'Backlog', 'sf-task'])
      expect(decision()).toContain(`- Ticket: ${ref}45\n`)
    })

    it('names both tickets of two runs', async () => {
      expect((await take(go, { FAKE_TWIN: '1' })).stderr).toContain(`Two runs created a ticket for this decision: ${ref}45 ${ref}46 `)
      expect((await end('go')).stderr).toContain(`Several tickets say they come from this decision: ${prefix}45 ${prefix}46.`)
      expect(issue().state).toBe('OPEN')
    })

    it('names the spike the same way in every refusal', async () => {
      expect((await end('drop')).stderr).toContain(`${ref}12 has no recorded decision`)
      expect((await take(['drop', '--reason', 'No'], { FAKE_TYPE: 'sf-task' })).stderr).toContain(`✗ ${ref}12 is a sf-task`)
      expect((await say(['decide', id, 'drop', '--reason', 'No', '--from', 'x'])).stderr).toContain(`The brainstorm of ${ref}12 is not the one`)
      const child = await take(['drop', '--reason', 'No'], { FAKE_CHILDREN: '[[{"number":12}]]' })
      expect(child.stderr).toContain(`Spike ${ref}12 cannot be closed`)
      expect((await take(['drop', '--reason', 'No'], { FAKE_FAIL: 'issue close*' })).stderr).toContain(`${ref}12 was not closed`)
      expect((await end('park')).stderr).toContain(`The recorded decision of ${ref}12 is 'drop'`)
      expect((await end('drop')).code).toBe(0)
      expect((await take(['park', '--reason', 'Later'])).stderr).toContain(`${ref}12 is closed, on the decision 'drop'`)
    })

    it.each(foreign)('does not take %j for the ticket that was created', async (name) => {
      for (const [answer, shown] of [
        [`✓ Ticket ${style === 'number' ? '#' : ''}${name} created`, true],
        [JSON.stringify({ ticket: name }), false]
      ] as const) {
        wrapBoard(`if [ "$1" = create-ticket ]; then printf '%s\\n' '${answer}'; exit; fi`, tool)
        const res = await run(records().length === 1 ? ['decide', id, ...go, '--from', await keyToken()] : ['decide', id, 'go', '--finish'])
        expect(res.code).toBe(1)
        expect(res.stderr).toContain('No ticket is known to have been created')
        if (shown) expect(res.stdout).toContain(answer)
        expect(decision()).toContain('- Ticket: none yet')
        expect(issue().state).toBe('OPEN')
        // The next answer is given by the board itself, not by the first wrapper
        const real = path.join(dir, `.claude/skills/sf-tool-${tool}/real.sh`)
        writeFileSync(path.join(path.dirname(real), `${tool}-cli.sh`), readFileSync(real, 'utf8'))
      }
    })

    it.each(foreign)('creates nothing when the search names %j', async (name) => {
      const body = `Decided in revision 2 of the brainstorm of spike ${ref}12.`
      wrapBoard(`if [ "$1" = find-tickets ]; then printf '%s\\n' '${JSON.stringify({ complete: true, tickets: [{ number: name, body }] })}'; exit; fi`, tool)
      const res = await run(['decide', id, ...go, '--from', await keyToken()])
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('what is no ticket of this project')
      expectUntouched()
    })

    it.each(foreign)('does not finish a go whose record names %j', async (name) => {
      await take(go, { FAKE_FAIL: 'issue close*' })
      const spike = issue()
      const last = spike.comments[spike.comments.length - 1]
      last.body = last.body.replace(`- Ticket: ${ref}45`, `- Ticket: ${name}`)
      save(spike)
      const res = await run(['decide', id, 'go', '--finish'])
      expect([res.code, res.stderr]).toEqual([1, expect.stringContaining('was edited by hand and cannot be read')])
      expect(issue().state).toBe('OPEN')
      // What the test wrote is not what the command writes
      save({ ...spike, comments: [] })
    })
  })

  it('an update of the brainstorm still writes no decision, and names the command that does', async () => {
    writeFileSync(path.join(dir, 'update.md'), '### Decision\n\n- Decision: go\n')
    const res = await run(['spike', 'record', '12', '--from', await token(), '--body-file', 'update.md'])
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('(decide)')
    expect(existsSync(path.join(dir, 'issue-45.json'))).toBe(false)
  })
})
