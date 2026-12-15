import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { WORKFLOW_SKILL_DIR } from '../../../installers/workflow-skill.installer'
import { DEFAULT_MILESTONE_TIMEOUT_MS, MILESTONE_STATES, offlineMilestoneSource, parseMilestones, workflowCliMilestoneSource } from '../../../lines/milestones'

// #1433 (FR-LINES-002) — the resolver reads the milestones through the adapter contract of the ticket tool
// (`workflow-cli.sh milestone list --state <open|closed|all> --json`), never from GitHub. Every way that call can answer has a name.

const MILESTONES = [
  { id: '15', title: 'v1.6.0', state: 'open', dueOn: '2026-12-31' },
  { id: '12', title: 'v1.3.0', state: 'closed', dueOn: null }
]

describe('parseMilestones', () => {
  it('reads the contract: an array of { id, title, state, dueOn }', () => {
    expect(parseMilestones(JSON.stringify(MILESTONES))).toEqual({ ok: true, milestones: MILESTONES })
    expect(parseMilestones('[]')).toEqual({ ok: true, milestones: [] })
  })

  it('drops the fields the contract does not name', () => {
    const result = parseMilestones(JSON.stringify([{ ...MILESTONES[0], description: 'free text', openIssues: 3 }]))
    expect(result).toEqual({ ok: true, milestones: [MILESTONES[0]] })
  })

  it.each([
    ['not JSON', 'v1.6.0 open', 'is not JSON'],
    ['an empty output', '', 'is not JSON'],
    ['an object', '{"id":"1"}', 'is not a JSON array'],
    ['an entry that is not an object', '["v1.6.0"]', 'milestone 1 is not an object'],
    ['an id that is a number', '[{"id":15,"title":"v1.6.0","state":"open","dueOn":null}]', 'milestone 1 has no id'],
    ['an empty id', '[{"id":"","title":"v1.6.0","state":"open","dueOn":null}]', 'milestone 1 has no id'],
    ['no title', '[{"id":"1","state":"open","dueOn":null}]', 'milestone 1 has no title'],
    ['a state of the forge that is not the contract', '[{"id":"1","title":"v1.6.0","state":"released","dueOn":null}]', 'has state "released"'],
    ['a timestamp where the date should be', '[{"id":"1","title":"v1.6.0","state":"open","dueOn":"2026-12-31T08:00:00Z"}]', 'has dueOn "2026-12-31T08:00:00Z"'],
    ['no dueOn', '[{"id":"1","title":"v1.6.0","state":"open"}]', 'has dueOn undefined']
  ])('refuses %s, and says what is wrong', (_name, output, detail) => {
    const result = parseMilestones(output)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.detail).toContain(detail)
  })

  it('names the entry that is wrong', () => {
    const result = parseMilestones(JSON.stringify([MILESTONES[0], { id: '9', title: 'v9', state: 'weird', dueOn: null }]))
    expect(result).toEqual({ ok: false, detail: expect.stringContaining('milestone 2 (v9)') })
  })
})

describe('offlineMilestoneSource', () => {
  it('answers offline without asking anything', async () => {
    for (const state of MILESTONE_STATES) {
      expect(await offlineMilestoneSource.list(state)).toEqual({ ok: false, reason: 'offline', detail: expect.stringContaining('--no-network') })
    }
  })
})

describe('workflowCliMilestoneSource', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sf-lines-milestones-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  /** A workflow skill whose workflow-cli.sh is `body`: what the adapter behind it would do. */
  const withCli = (body: string): void => {
    const file = path.join(root, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(file, 0o755)
  }

  it.each(MILESTONE_STATES)('asks for the milestones of the state %s, as JSON, from the project root', async (state) => {
    withCli(`[ "$*" = "milestone list --state ${state} --json" ] || { echo "unexpected arguments: $*" >&2; exit 9; }
[ "$(pwd -P)" = "$(cd '${root}' && pwd -P)" ] || { echo "wrong directory: $(pwd -P)" >&2; exit 9; }
printf '%s' '${JSON.stringify(MILESTONES)}'`)

    expect(await workflowCliMilestoneSource(root).list(state)).toEqual({ ok: true, milestones: MILESTONES })
  })

  it('is unsupported when the project has no workflow skill', async () => {
    expect(await workflowCliMilestoneSource(root).list('open')).toEqual({ ok: false, reason: 'unsupported', detail: expect.stringContaining('no workflow skill in this project') })
  })

  it('is unsupported when the ticket tool has no milestones: the CLI refuses with exit 2', async () => {
    withCli(`echo "The 'jira' adapter does not implement milestones yet." >&2
exit 2`)

    expect(await workflowCliMilestoneSource(root).list('open')).toEqual({ ok: false, reason: 'unsupported', detail: "The 'jira' adapter does not implement milestones yet." })
  })

  it('has failed when the call fails, with the first line of what it said', async () => {
    withCli(`echo "milestone list: could not read the milestones of Org/repo." >&2
echo "HTTP 403: rate limit exceeded" >&2
exit 1`)

    expect(await workflowCliMilestoneSource(root).list('open')).toEqual({ ok: false, reason: 'failed', detail: 'milestone list: could not read the milestones of Org/repo.' })
  })

  it('has failed, and does not read an empty list, when the adapter answers something that is not the contract', async () => {
    withCli(`echo "v1.6.0	open	0/0 closed"`)

    expect(await workflowCliMilestoneSource(root).list('open')).toEqual({ ok: false, reason: 'failed', detail: 'the milestone list is not JSON' })
  })

  describe('an adapter that predates `milestone list --json`', () => {
    // what github-projects-cli.sh of an older project says to a flag it does not know
    it.each([
      ['milestone list: unknown flag --json', 1],
      ['milestone list: unknown option --json', 1],
      ['Unknown flag: --json', 2]
    ])('is unsupported, with `sf update` as the way out, when it says "%s" (exit %i)', async (message, code) => {
      withCli(`echo "${message}" >&2
exit ${code}`)

      const result = await workflowCliMilestoneSource(root).list('open')

      expect(result).toEqual({ ok: false, reason: 'unsupported', detail: expect.stringContaining('does not know "milestone list --json"'), remediation: expect.stringContaining('sf update') })
      expect(result.ok ? '' : result.detail).toContain(message)
    })

    it('is told apart from a failure that merely mentions --json, or an unknown flag that is another one', async () => {
      withCli(`echo "milestone list: unknown flag --state" >&2
exit 1`)
      expect(await workflowCliMilestoneSource(root).list('open')).toEqual({ ok: false, reason: 'failed', detail: 'milestone list: unknown flag --state' })

      withCli(`echo "could not print --json: broken pipe" >&2
exit 1`)
      expect(await workflowCliMilestoneSource(root).list('open')).toEqual({ ok: false, reason: 'failed', detail: 'could not print --json: broken pipe' })
    })
  })

  describe('a call that does not answer', () => {
    it('has failed when the call outlasts its bound, and says how long it waited and how to wait longer', async () => {
      withCli('exec sleep 30')

      const result = await workflowCliMilestoneSource(root, { timeoutMs: 200 }).list('open')

      expect(result).toEqual({ ok: false, reason: 'failed', detail: 'the call did not answer within 0.2 s', remediation: expect.stringContaining('--timeout <seconds>') })
    })

    it('waits 15 seconds by default', () => {
      expect(DEFAULT_MILESTONE_TIMEOUT_MS).toBe(15_000)
    })

    it('does not leave what the adapter started behind: the whole process group is killed', async () => {
      const pidFile = path.join(root, 'child.pid')
      withCli(`sleep 30 &
echo $! > '${pidFile}'
wait`)

      const result = await workflowCliMilestoneSource(root, { timeoutMs: 300 }).list('open')
      expect(result.ok).toBe(false)

      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      expect(pid).toBeGreaterThan(1)
      const alive = (): boolean => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      }
      for (let waited = 0; alive() && waited < 2000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50))
      expect(alive()).toBe(false)
    })

    it('reads an answer that arrives within its bound', async () => {
      withCli(`printf '%s' '${JSON.stringify(MILESTONES)}'`)

      expect(await workflowCliMilestoneSource(root, { timeoutMs: 5000 }).list('all')).toEqual({ ok: true, milestones: MILESTONES })
    })
  })

  it('reads the process environment unless one is given', async () => {
    withCli(`printf '[{"id":"1","title":"%s","state":"open","dueOn":null}]' "$LINES_SPEC_TITLE"`)

    const result = await workflowCliMilestoneSource(root, { env: { ...process.env, LINES_SPEC_TITLE: 'v2.0.0' } }).list('open')

    expect(result).toEqual({ ok: true, milestones: [{ id: '1', title: 'v2.0.0', state: 'open', dueOn: null }] })
  })
})
