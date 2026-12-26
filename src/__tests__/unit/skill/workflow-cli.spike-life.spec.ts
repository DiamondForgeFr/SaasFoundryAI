import { execFile } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { type BoardContract, declaredContract, githubContract, stubDeclares } from '../../helpers/board-contract'
import { installCreationScripts } from '../../helpers/creation-scripts'
import { CHANGES_TEXTS, installKeyStyleAdapter, SPIKE_GH } from '../../helpers/spike-board'

// #1579: a spike never enters a state its board offers no way out of. One list says what its whole life asks of an adapter; one that lacks any of it
// takes no spike at all. And on a board that gives texts back written another way, each command still knows its own text again.
interface Run {
  code: number
  stdout: string
  stderr: string
}

/** The commands the life of a spike sends, from its creation to each of its ends. */
const LIFE = ['get-ticket', 'comment', 'get-issue-type', 'update-status', 'create-ticket', 'close-ticket', 'find-tickets', 'list-incomplete-children']
const DECISIONS = [
  ['go', '--drafting', 'new'],
  ['answered', '--answer', 'Yes', '--evidence', 'Measured'],
  ['park', '--reason', 'Later'],
  ['drop', '--reason', 'No']
]

let dir: string
let workflow: string
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'sf-spike-life-'))
  workflow = installCreationScripts(dir).workflow
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const saved = (name: string): string => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), 'utf8') : '')
const put = (name: string, text: string): void => writeFileSync(path.join(dir, name), text)

function manifest(tool: string, workflowRest: Record<string, unknown> = {}): void {
  put(
    '.saasfoundry.json',
    JSON.stringify({
      workflow: {
        tool,
        projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
        workingBranch: 'develop',
        issueTypes: [{ name: 'sf-spike' }, { name: 'sf-task' }],
        ...workflowRest
      },
      tools: { srs: { enabled: true, backend: 'notion' } }
    })
  )
}

function run(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(
      '/bin/bash',
      [workflow, ...args],
      { cwd: dir, env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SF_CACHE_DIR: path.join(dir, 'cache'), GH_REPO: 'FakeOrg/FakeRepo', PWD: dir, ...env } },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
    )
    child.stdin?.on('error', () => undefined)
    child.stdin?.end('')
  })
}

function installAdapter(tool: string, script: string): string {
  const skill = path.join(dir, `.claude/skills/sf-tool-${tool}`)
  mkdirSync(skill, { recursive: true })
  const file = path.join(skill, `${tool}-cli.sh`)
  writeFileSync(file, script)
  chmodSync(file, 0o755)
  return file
}

/** Puts a script between the workflow and the adapter that is there (`$real`). */
function wrapBoard(tool: string, script: string): void {
  const board = path.join(dir, `.claude/skills/sf-tool-${tool}/${tool}-cli.sh`)
  const real = path.join(path.dirname(board), 'real.sh')
  writeFileSync(real, readFileSync(board, 'utf8'))
  chmodSync(real, 0o755)
  installAdapter(tool, `#!/bin/bash\nreal=$(dirname "$0")/real.sh\n${script}\nexec "$real" "$@"\n`)
}

/** The board of the other spike specs, with spike 12 In progress. */
function spikeOnGithub(): void {
  mkdirSync(path.join(dir, 'bin'))
  put('bin/gh', SPIKE_GH)
  chmodSync(path.join(dir, 'bin/gh'), 0o755)
  put('issue-12.json', JSON.stringify({ number: 12, title: 'Offline mode', body: 'An idea', state: 'OPEN', stateReason: '', url: 'u', labels: [], comments: [] }))
  put('status-12', 'In progress')
}

describe('a board that lacks a part of the life of a spike takes none', () => {
  /** An adapter that logs each call, and answers for a spike at STATUS. */
  function useBoard(contract: BoardContract): void {
    manifest('jira')
    installAdapter(
      'jira',
      `#!/bin/bash
${stubDeclares(contract)}printf '%s\\n' "$*" >> '${path.join(dir, 'calls.log')}'
case "$1" in
  status) printf '{"status":"%s"}\\n' "$STATUS" ;;
  get-issue-type) echo '{"name":"sf-spike"}' ;;
  get-parent) exit 1 ;;
  list-incomplete-children) echo '[]' ;;
esac
`
    )
  }
  const moves = (): string[] =>
    saved('calls.log')
      .split('\n')
      .filter((call) => call.startsWith('update-status'))

  const everything = declaredContract({ keep: Object.keys(githubContract().optional) })
  const lacking = (command: string): BoardContract => ({
    ...everything,
    commands: everything.commands.filter((name) => name !== command),
    optional: Object.fromEntries(Object.entries(everything.optional).map(([capability, names]) => [capability, names.filter((name) => name !== command)]))
  })
  /** What Jira will declare between its creations and its searches: tickets are created, read and commented, and none is closed nor found. */
  const createsOnly: BoardContract = { ...declaredContract(), optional: { ticket: ['create-ticket', 'get-ticket', 'comment'] } }

  const COMMANDS = [
    ['create-ticket', 'spike', 'An idea'],
    ['spike', 'show', '12'],
    ['spike', 'record', '12', '--empty'],
    ['spike', 'record', '12', '--from', '1-abc', '--body-file', 'update.md'],
    ['spike', 'revive', '12', '--reason', 'It changed', '--from', '1-abc'],
    ['spike', 'convert', '12', '--reason', 'A question'],
    ...DECISIONS.map((words) => ['decide', '12', ...words, '--from', '1-abc']),
    ['decide', '12', 'drop', '--finish']
  ]

  it('has the GitHub adapter declare the whole of it', () => {
    const declared = [...githubContract().commands, ...Object.values(githubContract().optional).flat()]
    expect(LIFE.filter((command) => !declared.includes(command))).toEqual([])
  })

  it.each([...COMMANDS, ['spike', 'search', 'offline']].map((args) => [args]))(
    'that creates tickets and does nothing else for a spike is sent nothing by %j, which names what is missing',
    async (args) => {
      useBoard(createsOnly)
      const res = await run(args)
      expect([res.code, res.stdout, saved('calls.log')]).toEqual([2, '', ''])
      expect(res.stderr).toContain("The 'jira' adapter does not implement ")
      expect(res.stderr).toContain(args[1] === 'search' ? "do not declare 'find-tickets'." : "do not declare 'close-ticket', 'find-tickets'")
      // An update of the project brings Jira nothing of it
      expect(res.stderr).not.toContain('sf update')
    }
  )

  it.each(LIFE)('that lacks %s alone is sent nothing by any command that writes, and it is named', async (command) => {
    useBoard(lacking(command))
    for (const args of COMMANDS) {
      const res = await run(args)
      expect([args, res.code, res.stderr.includes(`do not declare '${command}'`)]).toEqual([args, 2, true])
    }
    expect(saved('calls.log')).toBe('')
  })

  it.each(LIFE)('that lacks %s keeps a spike out of In progress', async (command) => {
    useBoard(lacking(command))
    const res = await run(['update-status', '12', 'In progress'], { STATUS: 'Backlog' })
    expect([res.code, moves()]).toEqual([2, []])
    expect(res.stderr).toContain(`'${command}'`)
  })

  it('lets a spike that is In progress go back to Backlog, and says so', async () => {
    useBoard(createsOnly)
    const refused = await run(['update-status', '12', 'Done'], { STATUS: 'In progress' })
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain("(its capabilities do not declare 'close-ticket', 'find-tickets')")
    expect(refused.stderr).toContain('update-status 12 "Backlog"')
    expect(refused.stderr).not.toContain('workflow-cli.sh decide')

    const next = await run(['next', '12'], { STATUS: 'In progress' })
    expect([next.code, next.stdout]).toEqual([0, expect.stringContaining('Next: nothing through this workflow for a spike')])

    const back = await run(['update-status', '12', 'Backlog'], { STATUS: 'In progress' })
    expect([back.code, moves()]).toEqual([0, ['update-status 12 Backlog']])
  })

  it('takes a spike in once it declares all of it', async () => {
    useBoard(everything)
    expect((await run(['update-status', '12', 'In progress'], { STATUS: 'Backlog' })).code).toBe(2)
    // The record is read, and this stub has none to give: the refusal is no longer one of the contract
    expect(saved('calls.log')).toContain('get-ticket 12 --json')
  })
})

describe('a GitHub adapter older than the workflow script', () => {
  const without = (command: string): string => `if [ "$1" = capabilities ]; then "$real" "$@" | jq -c '(.commands, .optional[]) |= map(select(. != "${command}"))'; exit; fi`
  const status = (): string => saved('status-12')
  const token = async (): Promise<string> => /--from (\S+)/.exec((await run(['spike', 'show', '12'])).stderr)?.[1] ?? ''
  beforeEach(async () => {
    manifest('github-projects')
    spikeOnGithub()
    const recorded = await run(['spike', 'record', '12', '--empty'])
    if (recorded.code !== 0) throw new Error(recorded.stderr)
  })

  it('takes no spike in, and the way out is sf update', async () => {
    wrapBoard('github-projects', without('close-ticket'))
    put('status-12', 'Backlog')
    for (const args of [
      ['update-status', '12', 'In progress'],
      ['create-ticket', 'spike', 'An idea'],
      ['decide', '12', 'park', '--reason', 'Later', '--from', await token()]
    ]) {
      const res = await run(args)
      expect([args, res.code]).toEqual([args, 2])
      expect(res.stderr).toContain("'close-ticket'")
      expect(res.stderr).toContain('refresh it with `sf update`')
      expect(res.stderr).not.toContain('Meanwhile')
    }
    expect([status(), saved('issue-45.json')]).toEqual(['Backlog', ''])
  })

  it('still shows a record, and lets a spike that is In progress go back', async () => {
    wrapBoard('github-projects', without('close-ticket'))
    const shown = await run(['spike', 'show', '12'])
    expect([shown.code, shown.stdout]).toEqual([0, expect.stringContaining('## Brainstorm')])
    expect((await run(['next', '12'])).stdout).toContain('sf update')
    expect((await run(['update-status', '12', 'Backlog'])).code).toBe(0)
    expect(status()).toBe('Backlog')
  })

  it('does not take back a decision that stands', async () => {
    expect((await run(['decide', '12', 'drop', '--reason', 'No', '--from', await token()])).code).toBe(0)
    wrapBoard('github-projects', without('close-ticket'))
    const res = await run(['update-status', '12', 'Backlog'])
    expect([res.code, res.stderr]).toEqual([2, expect.stringContaining('the developer decided on spike #12 (drop)')])
    expect(status()).toBe('Done')
  })

  it('is asked for no normal form when it declares nothing at all', async () => {
    wrapBoard('github-projects', '[ "$1" != capabilities ] || { echo "Unknown command" >&2; exit 1; }\n[ "$1" != normal-text ] || touch asked')
    const from = await token()
    put('update.md', '### Options\n\n* one\n')
    const res = await run(['spike', 'record', '12', '--from', from, '--body-file', 'update.md'])
    expect([res.code, existsSync(path.join(dir, 'asked'))]).toEqual([0, false])
  })
})

describe('a board that gives texts back written another way', () => {
  const LINK = '[https://example.com/a](https://example.com/a)'
  const TEXT = `* one\n* see ${LINK}`
  const HELD = '- one\n- see https://example.com/a'
  const id = 'PROJ-12'

  interface Issue {
    state: string
    stateReason: string
    comments: { body: string; authorAssociation: string }[]
  }
  const issue = (): Issue => JSON.parse(saved('issue-12.json')) as Issue
  const records = (): string[] =>
    issue()
      .comments.map((comment) => comment.body)
      .filter((body) => body.startsWith('## Brainstorm'))
  const created = (): string[] => readdirSync(dir).filter((name) => /^issue-(?!12\.)\d+\.json$/.test(name))
  const token = async (): Promise<string> => /--from (\S+)/.exec((await run(['spike', 'show', id])).stderr)?.[1] ?? ''
  const update = async (text: string, env: NodeJS.ProcessEnv = {}): Promise<Run> => {
    put('update.md', text)
    return run(['spike', 'record', id, '--from', await token(), '--body-file', 'update.md'], env)
  }
  const calls = (): string[] => saved('text-calls.log').split('\n').filter(Boolean)

  beforeEach(async () => {
    manifest('jira', { ticketKey: { style: 'key', projectKey: 'PROJ' } })
    spikeOnGithub()
    installKeyStyleAdapter(dir)
    wrapBoard('jira', CHANGES_TEXTS)
    const recorded = await run(['spike', 'record', id, '--empty'])
    if (recorded.code !== 0) throw new Error(recorded.stderr)
  })

  it('opens a spike with its record', async () => {
    const res = await run(['create-ticket', 'spike', 'An idea'])
    expect([res.code, res.stderr]).toEqual([0, ''])
    expect(res.stdout).toContain('Empty brainstorm record posted on PROJ-45')
  })

  it('takes an update whose text comes back changed, posts it as it was given, and knows it again', async () => {
    const first = await update(`### Options\n\n${TEXT}\n`)
    expect([first.code, first.stderr]).toEqual([0, ''])
    expect(records()[1]).toContain(`### Options\n\n${TEXT}\n`)
    expect((await run(['spike', 'show', id])).stdout).toContain(`### Options\n\n${HELD}\n`)

    const again = await update(`### Options\n\n${TEXT}\n`)
    expect([again.code, again.stdout]).toEqual([0, expect.stringContaining('nothing to record')])
    expect(records()).toHaveLength(2)
  })

  it('still sees a post that was lost, and a decision an update would change', async () => {
    const other = await update('### Decision\n\n* go\n')
    expect([other.code, other.stderr]).toEqual([2, expect.stringContaining('does not change its Decision section')])
    put('bin/gh', SPIKE_GH.replace('    edit "$3" \'.comments +=', '    [ -z "$FAKE_LOST" ] || exit 0\n    edit "$3" \'.comments +='))
    const lost = await update(`### Options\n\n${TEXT}\n`, { FAKE_LOST: '1' })
    expect([lost.code, lost.stderr]).toEqual([1, expect.stringContaining('is not read back as one')])
  })

  it.each([
    ['drop', ['drop', '--reason', TEXT], { FAKE_FAIL: 'issue close*' }, 2, []],
    ['answered', ['answered', '--answer', TEXT, '--evidence', TEXT], { FAKE_FAIL: 'issue close*' }, 2, []],
    ['park', ['park', '--reason', TEXT], { FAKE_FAIL: 'project item-edit --id PVTI_12*' }, 2, []],
    ['go', ['go', '--drafting', 'new', '--reason', TEXT], { FAKE_FAIL: 'issue create*' }, 3, ['issue-45.json']],
    ['go, once its ticket exists', ['go', '--drafting', 'new', '--reason', TEXT], { FAKE_DIES_AFTER_CREATE: '1' }, 3, ['issue-45.json']],
    ['go, at its end', ['go', '--drafting', 'new', '--reason', TEXT], { FAKE_FAIL: 'issue close*' }, 3, ['issue-45.json']]
  ])('decides %s, interrupted, and the same command does the rest without recording it twice', async (_name, words, env, revisions, tickets) => {
    const cut = await run(['decide', id, ...words, '--from', await token()], env)
    expect([cut.code, cut.stderr]).toEqual([1, expect.stringContaining('The decision is recorded.')])
    expect(records()[1]).toContain(TEXT)

    // Without its token: only a decision that is known again goes on
    const done = await run(['decide', id, ...words])
    expect(done.stderr).not.toMatch(/✗|⚠|Error/)
    expect(done.code).toBe(0)
    expect([records().length, created()]).toEqual([revisions, tickets])
    expect((await run(['decide', id, ...words])).code).toBe(0)
    expect(records()).toHaveLength(revisions)
  })

  it('takes another reason for another decision', async () => {
    expect((await run(['decide', id, 'park', '--reason', TEXT, '--from', await token()])).code).toBe(0)
    const other = await run(['decide', id, 'park', '--reason', `${TEXT}, and more`])
    expect([other.code, other.stderr]).toEqual([1, expect.stringContaining('--from is missing')])
    expect(records()).toHaveLength(2)
  })

  it('revives a spike, interrupted, and the same command records nothing twice', async () => {
    expect((await run(['decide', id, 'drop', '--reason', TEXT, '--from', await token()])).code).toBe(0)
    const revive = ['spike', 'revive', id, '--reason', TEXT, '--from', await token()]
    expect((await run(revive, { FAKE_FAIL: 'project item-edit --id PVTI_12*' })).code).toBe(1)
    expect(records()).toHaveLength(3)
    const done = await run(revive)
    expect([done.code, done.stderr]).toEqual([0, ''])
    expect([records().length, issue().state, saved('status-12')]).toEqual([3, 'OPEN', 'In progress'])
    expect((await run(revive)).stdout).toContain('nothing to do')
  })

  it('refuses a record too long for the board before it is sent, and says what to shorten', async () => {
    const before = calls().filter((call) => call.startsWith('comment')).length
    const env = { FAKE_MAX: '2000' }
    const long = 'x'.repeat(2000)
    const record = await update(`### Options\n\n${long}\n`, env)
    expect([record.code, record.stderr]).toEqual([2, expect.stringContaining('shorten a section')])
    const decided = await run(['decide', id, 'drop', '--reason', long, '--from', await token()], env)
    expect([decided.code, decided.stderr]).toEqual([2, expect.stringContaining('Shorten a section')])
    expect(calls().filter((call) => call.startsWith('comment'))).toHaveLength(before)
    expect([records().length, issue().state]).toEqual([1, 'OPEN'])
  })

  // Taken for "not the same", it would be recorded again, or refused for its token
  it('does nothing when it cannot be told what the board makes of a text', async () => {
    const words = ['drop', '--reason', TEXT]
    expect((await run(['decide', id, ...words, '--from', await token()], { FAKE_FAIL: 'issue close*' })).code).toBe(1)
    const unknown = await run(['decide', id, ...words, '--from', await token()], { FAKE_NORMAL: '1' })
    expect([unknown.code, unknown.stderr]).toEqual([1, expect.stringContaining('could not be compared')])
    const sent = await update('### Size\n\nsmall\n', { FAKE_NORMAL: '1' })
    expect([sent.code, sent.stderr]).toEqual([1, expect.stringContaining('Nothing was recorded')])
    expect([records().length, issue().state]).toEqual([2, 'OPEN'])
  })

  // On such a board a closing is a move to Done, which the adapter takes from this script alone
  it('closes a spike through the marker of the routed commands', async () => {
    expect((await run(['decide', id, 'drop', '--reason', 'No', '--from', await token()])).code).toBe(0)
    expect(calls().filter((call) => call.startsWith('close-ticket'))).toEqual(['close-ticket routed=close-ticket'])
    expect(calls().filter((call) => /^(comment|normal-text) routed=./.test(call))).toEqual([])
    expect(issue()).toMatchObject({ state: 'CLOSED', stateReason: 'NOT_PLANNED' })
  })
})
