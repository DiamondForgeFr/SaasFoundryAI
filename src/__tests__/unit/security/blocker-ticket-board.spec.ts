import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BoardError, declaredCommands, missingCommands, scriptBoard, withoutEscapeHatches, type TicketBoard } from '../../../security/blocker/ticket/board'
import { REQUIRED_COMMANDS } from '../../../security/blocker/ticket/contract'
import { execFileSync } from '../../helpers/bounded-child'
import { BOARD_SCRIPT, installCreationScripts } from '../../helpers/creation-scripts'
import { declaredContract, githubContract, stubDeclares } from '../../helpers/board-contract'
import { hermeticPath } from '../../helpers/hermetic-path'

// #1523 — the ticket tool of a project, through its scripts: what `sf security ticket` asks of `workflow-cli.sh` and of the adapter of the ticket tool, and what each does
// with it. The `gh` on the PATH is a stand-in: no real issue is ever read, created, edited or closed.

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const MARKER = '<!-- sf-security-advisory: GHSA-aaaa-bbbb-cccc -->'

interface Sandbox {
  dir: string
  board: (tool?: unknown, env?: NodeJS.ProcessEnv) => TicketBoard
  /** Every `gh` call, one line each. */
  calls: () => string[]
  read: (name: string) => string | undefined
  /** Replace the adapter of the project by a script. */
  installAdapter: (tool: string, source: string) => void
  setEnv: (extra: NodeJS.ProcessEnv) => void
  cleanup: () => void
}

function sandbox(manifest: object = {}): Sandbox {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-security-ticket-board-'))
  const bin = path.join(dir, 'bin')
  const log = path.join(dir, 'gh-calls.log')
  mkdirSync(bin)
  mkdirSync(path.join(dir, 'fixtures'))
  writeFileSync(log, '')
  installCreationScripts(dir)
  writeFileSync(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop' },
      tools: { srs: { enabled: true, backend: 'notion' } },
      ...manifest
    })
  )
  const shim = `#!/bin/bash
printf '%s\\n' "$*" >> '${log}'
env | grep -c '^SF_WORKFLOW_BYPASS_' > '${dir}/hatches.txt'
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "project view") echo '{"id":"PVT_FAKE"}' ;;
  "project field-list") echo '{"fields":[{"id":"PVTSSF_FAKE","name":"Status","options":[{"id":"opt_backlog","name":"Backlog"}]}]}' ;;
  "project item-add") echo "PVTI_NEW" ;;
  "project item-edit") echo '{"id":"PVTI_NEW"}' ;;
  "issue create")
    [ -n "$CREATE_FAILS" ] && exit 1
    prev=""
    for arg in "$@"; do
      [ "$prev" = "--body-file" ] && cp "$arg" '${dir}/created-body.md' && printf '%s' "$arg" > '${dir}/created-body-path.txt'
      prev=$arg
    done
    echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
  "issue view")
    case "$*" in
      *"--json id"*) echo "I_FAKE" ;;
      *labels*) echo "" ;;
      *) echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
    esac ;;
  "issue edit")
    case "$*" in *"--body-file -"*) cat > '${dir}/edit-stdin.md' ;; esac
    [ -n "$EDIT_FAILS" ] && exit 1
    exit 0 ;;
  "issue close")
    case "$*" in *--duplicate-of*) [ -n "$OLD_GH" ] && { echo "unknown flag: --duplicate-of" >&2; exit 1; } ;; esac
    [ -n "$CLOSE_FAILS" ] && exit 1
    exit 0 ;;
  "api graphql")
    case "$*" in
      *"states: OPEN"*)
        # the open issues, by cursor: the issues of the list fixture that are open, as GraphQL answers them, on one page
        if [ -f '${dir}/fixtures/page-1.json' ]; then
          jq -c '{ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [ .[] | select(.state == "open") | { number: .number, state: "OPEN", stateReason: .state_reason, title: .title, body: .body, authorAssociation: .author_association, author: { login: .user.login, __typename: "User" }, createdAt: .created_at, updatedAt: .updated_at } ] } } } }' '${dir}/fixtures/page-1.json'
        else echo '{"data":{"repository":{"issues":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}'; fi ;;
      *)
        # the history of the saves of a body when a spec gives one, else the answer of the other graphql calls of the workflow script (no history in it)
        if [ -f '${dir}/fixtures/edits.json' ]; then cat '${dir}/fixtures/edits.json'; else echo '{"data":{"repository":{"issue":{"title":"T","state":"OPEN","projectItems":{"nodes":[]}}}}}'; fi ;;
    esac ;;
  "api repos/FakeOrg/FakeRepo/milestones?state=all&per_page=100") if [ -n "$NO_MILESTONE" ]; then echo '[]'; else echo '[{"number":3,"title":"v1.6.0"}]'; fi ;;
  "api repos/FakeOrg/FakeRepo/issues/12")
    case "$*" in
      *PATCH*) echo "12 3" ;;
      *) cat '${dir}/fixtures/issue-12.json' 2>/dev/null || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; } ;;
    esac ;;
  "api repos/FakeOrg/FakeRepo/issues?"*)
    # filtered by the state asked for, as the forge does it
    state=all
    [[ "$2" =~ state=([a-z]+) ]] && state=\${BASH_REMATCH[1]}
    if [ -f '${dir}/fixtures/page-1.json' ]; then jq -c --arg state "$state" '[ .[] | select($state == "all" or .state == $state) ]' '${dir}/fixtures/page-1.json'; else echo '[]'; fi ;;
  "api user") if [ -f '${dir}/fixtures/user.json' ]; then cat '${dir}/fixtures/user.json'; else echo '{"login":"dev-account"}'; fi ;;
  *)
    case "$2" in
      "repos/FakeOrg/FakeRepo/issues/"*) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
      "repos/FakeOrg/FakeRepo/issues?"*) if [ -f '${dir}/fixtures/all-pages.json' ]; then cat '${dir}/fixtures/all-pages.json'; else echo '[]'; fi ;;
      *) echo '{}' ;;
    esac ;;
esac
`
  writeFileSync(path.join(bin, 'gh'), shim)
  chmodSync(path.join(bin, 'gh'), 0o755)
  let env: NodeJS.ProcessEnv = { PATH: `${bin}:${hermeticPath('/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin')}`, HOME: dir, SF_CACHE_DIR: path.join(dir, 'cache'), PWD: dir, SF_SKILL_NO_WARN: '1' }
  return {
    dir,
    board: (tool = 'github-projects', extra = {}) => scriptBoard({ projectRoot: dir, tool, env: { ...env, ...extra } }),
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    read: (name) => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), 'utf8') : undefined),
    installAdapter: (tool, source) => {
      const file = path.join(dir, '.claude', 'skills', `sf-tool-${tool}`, `${tool}-cli.sh`)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, source)
      chmodSync(file, 0o755)
    },
    setEnv: (extra) => {
      env = { ...env, ...extra }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}

const restIssue = (number: number, body: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  number,
  state: 'open',
  state_reason: null,
  title: `Issue ${number}`,
  body,
  author_association: 'MEMBER',
  created_at: '2026-12-23T05:17:00Z',
  updated_at: '2026-12-23T06:00:00Z',
  ...extra
})

describe('the ticket tool of a project, through its scripts (#1523)', () => {
  let box: Sandbox
  beforeEach(() => {
    box = sandbox()
  })
  afterEach(() => box.cleanup())

  describe('what the adapter declares (AC-6)', () => {
    it('is ready with the GitHub adapter, which declares the capability find-or-create and the ticket commands', async () => {
      expect(await box.board().capabilities()).toEqual({ ok: true })
      const declared = declaredCommands(githubContract()) as Set<string>
      for (const command of Object.keys(REQUIRED_COMMANDS)) expect(declared.has(command)).toBe(true)
    })

    it('names the commands a tool lacks when it declares everything but the capability', async () => {
      const contract = declaredContract({ keep: ['ticket', 'milestone'] })
      box.installAdapter('github-projects', `#!/bin/bash\n${stubDeclares(contract)}exit 1\n`)
      expect(await box.board().capabilities()).toEqual({ ok: false, reason: 'missing-capability', missing: ['find-tickets', 'close-duplicate'] })
    })

    it('names one command alone when the tool lacks one', async () => {
      const contract = declaredContract({ keep: ['ticket', 'find-or-create'], without: ['close-duplicate'] })
      box.installAdapter('github-projects', `#!/bin/bash\n${stubDeclares(contract)}exit 1\n`)
      expect(await box.board().capabilities()).toEqual({ ok: false, reason: 'missing-capability', missing: ['close-duplicate'] })
    })

    describe('with the Jira adapter (#1579)', () => {
      const KEY = { style: 'key', projectKey: 'PROJ' } as const
      const contract = (): ReturnType<typeof githubContract> =>
        JSON.parse(execFileSync('/bin/bash', [path.join(REPO_ROOT, 'scaffolds/skills-templates/tools/jira/jira-cli.sh'), 'capabilities'], { encoding: 'utf8' }))
      const board = (declares: ReturnType<typeof githubContract>) => {
        box.installAdapter('jira', `#!/bin/bash\n${stubDeclares(declares)}exit 1\n`)
        return scriptBoard({ projectRoot: box.dir, tool: 'jira', key: KEY })
      }

      it('is ready: the adapter declares every command the flow needs', async () => {
        expect(await board(contract()).capabilities()).toEqual({ ok: true })
      })

      it('is not ready without the revision of a text, which its rewrite is conditioned on', async () => {
        const without = JSON.parse(JSON.stringify(contract()).replace('"get-ticket",', '')) as ReturnType<typeof githubContract>
        expect(await board(without).capabilities()).toEqual({ ok: false, reason: 'missing-capability', missing: ['get-ticket'] })
      })
    })

    it.each(['linear', 'notion'])('says %s declares no contract: it ships no capabilities command, so nothing is created', async (tool) => {
      const template = readFileSync(path.join(REPO_ROOT, `scaffolds/skills-templates/tools/${tool}/${tool}-cli.sh`), 'utf8')
      box.installAdapter(tool, template)
      expect(await box.board(tool).capabilities()).toMatchObject({ ok: false, reason: 'no-contract', missing: expect.arrayContaining(['find-tickets', 'close-duplicate']) })
    })

    it('says there is no ticket tool for none, for a missing name and for a name that is no tool name', async () => {
      for (const tool of ['none', undefined, null, 42, '', '../x', 'a b', 'GitHub']) {
        expect(await scriptBoard({ projectRoot: box.dir, tool }).capabilities()).toMatchObject({ ok: false, reason: 'no-ticket-tool' })
      }
    })

    it('says the adapter is not installed when the project has no copy of it', async () => {
      expect(await box.board('linear').capabilities()).toMatchObject({ ok: false, reason: 'adapter-not-installed' })
    })

    it.each([
      ['text that is not JSON', 'echo not json'],
      ['another version of the contract', `printf '%s' '{"contract":2,"commands":[],"optional":{}}'`],
      ['commands that are no list', `printf '%s' '{"contract":1,"commands":"status","optional":{}}'`],
      ['an optional capability that is no list', `printf '%s' '{"contract":1,"commands":[],"optional":{"ticket":"create-ticket"}}'`],
      ['an array', `printf '%s' '[]'`]
    ])('says the contract cannot be read when the adapter answers %s', async (_label, answer) => {
      box.installAdapter('github-projects', `#!/bin/bash\n[ "\${1:-}" = capabilities ] && { ${answer}; exit 0; }\nexit 1\n`)
      expect(await box.board().capabilities()).toMatchObject({ ok: false, reason: 'adapter-unreadable' })
    })

    it('says there is no contract when the adapter answers capabilities with nothing, or fails', async () => {
      box.installAdapter('github-projects', '#!/bin/bash\nexit 0\n')
      expect(await box.board().capabilities()).toMatchObject({ ok: false, reason: 'no-contract' })
    })

    it('reads the commands of the core and of every capability alike', () => {
      expect(missingCommands(new Set(['create-ticket', 'edit-ticket', 'comment', 'find-tickets', 'close-duplicate']))).toEqual([])
      expect(missingCommands(new Set(['create-ticket']))).toEqual(['edit-ticket', 'comment', 'find-tickets', 'close-duplicate'])
      expect(declaredCommands({ contract: 1, commands: ['a'], optional: { x: ['b'], y: ['c'] } })).toEqual(new Set(['a', 'b', 'c']))
      expect(declaredCommands({ contract: 1, commands: ['a'] })).toEqual(new Set(['a']))
      expect(declaredCommands({ contract: 1 })).toBeUndefined()
    })
  })

  describe('find and read, through the adapter', () => {
    it('finds the tickets that hold the marker, with the author association of each', async () => {
      writeFileSync(
        path.join(box.dir, 'fixtures', 'page-1.json'),
        JSON.stringify([restIssue(14, `A\n${MARKER}\n`, { author_association: 'NONE' }), restIssue(13, 'nothing'), restIssue(12, MARKER, { state: 'closed', state_reason: 'completed' })])
      )
      const found = await box.board().find({ contains: 'sf-security-advisory:' })
      expect(found.complete).toBe(true)
      // the adapter drops the ticket of an author the repository does not believe, and says only that it did
      expect(found.tickets.map((ticket) => [ticket.number, ticket.open, ticket.association])).toEqual([[12, false, 'MEMBER']])
      expect(found.ignored).toEqual([{ number: 14, author: null }])
      expect(found.ignoredTotal).toBe(1)
      expect(found.viewer).toBe('dev-account')
      expect(found.tickets[0].stateReason).toBe('completed')
      expect(found.tickets[0].createdAt).toBe(Date.parse('2026-12-23T05:17:00Z'))
    })

    it('asks for the open tickets alone, or the closed ones alone, when it is told to', async () => {
      writeFileSync(path.join(box.dir, 'fixtures', 'page-1.json'), JSON.stringify([restIssue(14, MARKER), restIssue(12, MARKER, { state: 'closed', state_reason: 'completed' })]))
      expect((await box.board().find({ contains: 'sf-security-advisory:', state: 'open' })).tickets.map((ticket) => ticket.number)).toEqual([14])
      expect((await box.board().find({ contains: 'sf-security-advisory:', state: 'closed' })).tickets.map((ticket) => ticket.number)).toEqual([12])
      // the open issues are read by cursor, the closed ones by page of the list
      expect(box.calls().some((call) => call.includes('states: OPEN'))).toBe(true)
      expect(box.calls().some((call) => call.includes('issues?state=open&'))).toBe(false)
      expect(box.calls().some((call) => call.includes('issues?state=closed&'))).toBe(true)
    })

    it('carries the author and the permission of each ticket it keeps', async () => {
      writeFileSync(path.join(box.dir, 'fixtures', 'page-1.json'), JSON.stringify([restIssue(14, MARKER, { user: { login: 'maintainer' } })]))
      const found = await box.board().find({ contains: 'sf-security-advisory:' })
      expect(found.tickets[0]).toMatchObject({ number: 14, author: 'maintainer', permission: null })
    })

    it('names a ticket once when the list names it twice (a page that moved while it was read), and an ignored one once (A2, P4)', async () => {
      writeFileSync(
        path.join(box.dir, 'fixtures', 'page-1.json'),
        JSON.stringify([restIssue(14, MARKER), restIssue(13, MARKER, { author_association: 'NONE' }), restIssue(14, MARKER), restIssue(13, MARKER, { author_association: 'NONE' })])
      )
      const found = await box.board().find({ contains: 'sf-security-advisory:' })
      expect(found.tickets.map((ticket) => ticket.number)).toEqual([14])
      expect(found.ignored.map((entry) => entry.number)).toEqual([13])
    })

    it('asks only for what was updated since a time when it is given one', async () => {
      await box.board().find({ contains: 'sf-security-advisory:', since: '2026-12-23T05:00:00Z' })
      expect(box.calls().some((call) => call.includes('since=2026-12-23T05:00:00Z'))).toBe(true)
    })

    it('reads one ticket fresh, and none for a number that is no issue', async () => {
      writeFileSync(path.join(box.dir, 'fixtures', 'issue-12.json'), JSON.stringify(restIssue(12, MARKER)))
      expect((await box.board().read(12))?.number).toBe(12)
      expect(await box.board().read(99)).toBeNull()
    })

    it('reads the history of the saves of a body with the ticket only when it is asked to (P3)', async () => {
      writeFileSync(path.join(box.dir, 'fixtures', 'issue-12.json'), JSON.stringify(restIssue(12, MARKER)))
      writeFileSync(
        path.join(box.dir, 'fixtures', 'edits.json'),
        // the time of a save is `editedAt`, not `createdAt`, and the body is whole
        JSON.stringify({
          data: { repository: { issue: { userContentEdits: { nodes: [{ createdAt: '2026-12-23T06:00:00Z', editedAt: '2026-12-23T06:10:00Z', editor: { login: 'zoe' }, diff: 'a plan' }] } } } }
        })
      )
      const plain = await box.board().read(12)
      expect(plain?.edits).toBeNull()
      expect(box.calls().some((call) => call.startsWith('api graphql'))).toBe(false)
      const withHistory = await box.board().read(12, { edits: true })
      expect(withHistory?.edits).toEqual([{ at: Date.parse('2026-12-23T06:10:00Z'), diff: 'a plan' }])
    })

    it('says the forge gave no history (null) when the adapter cannot read it', async () => {
      writeFileSync(path.join(box.dir, 'fixtures', 'issue-12.json'), JSON.stringify(restIssue(12, MARKER)))
      expect((await box.board().read(12, { edits: true }))?.edits).toBeNull()
    })

    it('reads the column of a ticket on the board through the status command of the adapter (#1524)', async () => {
      // on no column of the board
      expect(await box.board().status(12)).toBe('')
      const nodes = [{ id: 'PVTI_1', project: { number: 42 }, fieldValueByName: { name: 'In progress' } }]
      writeFileSync(path.join(box.dir, 'fixtures', 'edits.json'), JSON.stringify({ data: { repository: { issue: { title: 'T', state: 'OPEN', projectItems: { nodes } } } } }))
      expect(await box.board().status(12)).toBe('In progress')
    })

    it.each([
      ['fails', 'exit 1'],
      ['says nothing that is JSON', 'echo "Status: In progress"'],
      ['answers about another ticket', `printf '%s' '{"ticket":13,"status":"Backlog"}'`],
      ['answers no column', `printf '%s' '{"ticket":12}'`]
    ])('cannot read the column when the adapter %s, and never says there is none', async (_what, answer) => {
      box.installAdapter('github-projects', `#!/bin/bash\n${stubDeclares()}${answer}\n`)
      await expect(box.board().status(12)).rejects.toMatchObject({ kind: 'search' })
    })

    it('fails the search, and never answers a shorter list, when the answer is not the contract', async () => {
      box.installAdapter('github-projects', `#!/bin/bash\n${stubDeclares()}printf '%s' '{"complete":true,"tickets":[{"number":"x"}]}'\n`)
      await expect(box.board().find({ contains: 'x' })).rejects.toMatchObject({ kind: 'search' })
      box.installAdapter('github-projects', `#!/bin/bash\n${stubDeclares()}echo oops\nexit 1\n`)
      await expect(box.board().find({ contains: 'x' })).rejects.toBeInstanceOf(BoardError)
    })
  })

  describe('create, through the rules of ticket creation', () => {
    it('creates a bug that no SRS page stands behind, without a hatch, in the milestone, with the body it was given', async () => {
      const board = box.board('github-projects', { SF_WORKFLOW_BYPASS_SRS_GUARD: '1', SF_WORKFLOW_BYPASS_REASON: 'forced' })
      const body = `${MARKER}\nA body with "quotes", $dollars, \`ticks\` and é.\n`
      const made = await board.create({ title: 'Shared dependency blocker: GHSA-aaaa-bbbb-cccc', body, milestone: 'v1.6.0' })
      expect(made).toEqual({ ticket: 12, complete: true })
      const calls = box.calls()
      expect(calls.find((call) => call.startsWith('issue create'))).toMatch(/^issue create --title Shared dependency blocker: GHSA-aaaa-bbbb-cccc --body-file \S+body\.md$/)
      expect(calls).toContain('issue edit 12 --add-label complexity: bug')
      expect(calls.some((call) => call.startsWith('api repos/FakeOrg/FakeRepo/issues/12') && call.includes('milestone=3'))).toBe(true)
      expect(box.read('created-body.md')).toBe(body)
      expect(calls.join('\n')).not.toContain('bypass')
      expect(calls.join('\n')).not.toContain('srs-exempt: undefined')
      expect(calls.some((call) => call.includes('srs-exempt: bug'))).toBe(true)
    })

    it('leaves no body file behind', async () => {
      await box.board().create({ title: 'T', body: MARKER, milestone: null })
      const file = box.read('created-body-path.txt')
      expect(file).toBeDefined()
      expect(existsSync(file as string)).toBe(false)
    })

    it('hands the scripts no escape hatch of the environment of the command', async () => {
      await box.board('github-projects', { SF_WORKFLOW_BYPASS_SRS_GUARD: '1', SF_WORKFLOW_BYPASS_REASON: 'forced' }).create({ title: 'T', body: MARKER, milestone: null })
      expect(box.read('hatches.txt')?.trim()).toBe('0')
      expect(withoutEscapeHatches({ SF_WORKFLOW_BYPASS_X: '1', SF_WORKFLOW_BYPASS_REASON: 'y', PATH: '/bin', SF_OTHER: '1' })).toEqual({ PATH: '/bin', SF_OTHER: '1' })
    })

    it('puts no milestone on the command when it has none, or when the name could be taken for an option', async () => {
      await box.board().create({ title: 'T', body: MARKER, milestone: null })
      await box.board().create({ title: 'T', body: MARKER, milestone: '--bypass-srs' })
      await box.board().create({ title: 'T', body: MARKER, milestone: '' })
      expect(box.calls().filter((call) => call.includes('milestones'))).toEqual([])
      expect(box.calls().join('\n')).not.toContain('bypass')
    })

    it('says the ticket exists, but is not complete, when a step after its creation failed', async () => {
      box.setEnv({ NO_MILESTONE: '1' })
      const made = await box.board().create({ title: 'T', body: MARKER, milestone: 'v1.6.0' })
      expect(made).toEqual({ ticket: 12, complete: false })
    })

    it('fails when the issue cannot be created, and does not say that no ticket exists: only the creation rules say that', async () => {
      box.setEnv({ CREATE_FAILS: '1' })
      const error = await box
        .board()
        .create({ title: 'T', body: MARKER, milestone: null })
        .catch((caught: unknown) => caught)
      expect(error).toMatchObject({ kind: 'create' })
      expect((error as { detail: object }).detail).toEqual({})
    })

    it('fails, creating nothing, when the project does not exempt a bug from the SRS page: the rule is the project, and no hatch is used', async () => {
      box.cleanup()
      box = sandbox({ tools: { srs: { enabled: true, backend: 'notion', ticketGate: { exempt: [] } } } })
      // exit 2 of the creation rules is the project saying no: the error says so, and that running it again changes nothing
      await expect(box.board().create({ title: 'T', body: MARKER, milestone: null })).rejects.toMatchObject({ kind: 'create', detail: { rules: true } })
      expect(box.calls().some((call) => call.startsWith('issue create'))).toBe(false)
      expect(box.calls().join('\n')).not.toContain('bypass')
    })

    describe('what the error of a creation says about the ticket (M3)', () => {
      const workflowScript = (dir: string): string => path.join(dir, '.claude', 'skills', 'sf-workflow', 'workflow-cli.sh')

      it.each([
        ['a script cut by a signal, which never said whether the issue exists', 'kill -9 $$', {}],
        ['a script that exits with a failure and no number', 'echo refused >&2; exit 1', {}],
        ['a script that created the issue and could not read its number back (P8)', 'echo "The issue was created but its number could not be read from: x" >&2; exit 1', {}],
        ['a script that exits with the code of the creation rules', 'exit 2', { rules: true }]
      ])('says, for %s, what it is: only the creation rules say that no ticket exists', async (_what, script, detail) => {
        writeFileSync(workflowScript(box.dir), `#!/bin/bash\n${script}\n`)
        const error = await box
          .board()
          .create({ title: 'T', body: MARKER, milestone: null })
          .catch((caught: unknown) => caught)
        expect(error).toMatchObject({ kind: 'create' })
        expect((error as { detail: object }).detail).toEqual(detail)
      })

      it('takes a script that created the ticket and then failed for a ticket that exists', async () => {
        writeFileSync(workflowScript(box.dir), '#!/bin/bash\necho "Ticket #12 created"\nexit 1\n')
        expect(await box.board().create({ title: 'T', body: MARKER, milestone: null })).toEqual({ ticket: 12, complete: false })
      })
    })
  })

  describe('edit and close', () => {
    it('hands the body to the edit on its standard input, intact', async () => {
      const body = `${MARKER}\n| a | b |\n"quoted" $x \`y\` é\n\nlast line\n`
      await box.board().edit(12, body, 'what was read')
      expect(box.calls()).toContain('issue edit 12 --body-file -')
      expect(box.read('edit-stdin.md')).toBe(body)
    })

    it('fails when the edit is refused', async () => {
      box.setEnv({ EDIT_FAILS: '1' })
      await expect(box.board().edit(12, MARKER, MARKER)).rejects.toMatchObject({ kind: 'write' })
    })

    it('closes a ticket as a duplicate of another, with its comment, and says it did', async () => {
      expect(await box.board().closeDuplicate(13, 12, 'Closed as a duplicate of #12.')).toBe('duplicate')
      expect(box.calls()).toContain('issue close 13 --duplicate-of 12 --comment Closed as a duplicate of #12.')
    })

    it('says it closed the ticket as not planned, with a comment, when the gh has no --duplicate-of (M1)', async () => {
      box.setEnv({ OLD_GH: '1' })
      expect(await box.board().closeDuplicate(13, 12, 'Closed as a duplicate of #12.')).toBe('not-planned')
      expect(box.calls()).toContain('issue close 13 --reason not planned --comment Closed as a duplicate of #12.')
      expect(box.calls().some((call) => call.startsWith('issue comment'))).toBe(false)
    })

    it('fails when the close is refused', async () => {
      box.setEnv({ CLOSE_FAILS: '1' })
      await expect(box.board().closeDuplicate(13, 12, 'x')).rejects.toMatchObject({ kind: 'write' })
    })

    it('never closes a ticket as the duplicate of itself: it does not even ask the adapter', async () => {
      await expect(box.board().closeDuplicate(12, 12, 'x')).rejects.toMatchObject({ kind: 'write' })
      expect(box.calls().some((call) => call.startsWith('issue close'))).toBe(false)
    })
  })

  it('runs the installed adapter, the copy a project carries, and not the template', () => {
    expect(BOARD_SCRIPT).toBe('.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
  })
})
