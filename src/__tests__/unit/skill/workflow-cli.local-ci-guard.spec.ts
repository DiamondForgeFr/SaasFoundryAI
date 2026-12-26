import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { declaredContract, githubContract, stubDeclares } from '../../helpers/board-contract'
import { installWorkflowWithPrStub, setOrigin } from '../../helpers/pr-script-stub'

const execFileP = promisify(execFile)

const BASH = '/bin/bash'

// The local CI guard (#1104): `update-status <ticket> "Human testing"` refuses a ticket whose draft pull request
// head lacks the project's required local CI statuses. The guard owns no knowledge of which statuses those are: it
// calls the `local-ci-gate` of the pull request script (#1513: the code host's, not the ticket tool's) on the one pull
// request the PR-existence guard matched. These tests pin what the workflow script does around that call, with a stub
// of that script that records its calls and answers the gate.

const DRAFT_PR = '[{"number":555,"isDraft":true,"headRefName":"feature/42-add-stuff","baseRefName":"develop"}]'
const READY_PR = '[{"number":555,"isDraft":false,"headRefName":"feature/42-add-stuff","baseRefName":"develop"}]'

interface SandboxOptions {
  tool?: 'github-projects' | 'jira'
  natureLabel?: 'internal' | 'user-facing' | null
  /** Where the code is: on GitHub (the default, an `origin` on github.com), or `elsewhere` (no `origin` at all, as a project whose code is not on GitHub). */
  codeHost?: 'github' | 'elsewhere'
}

async function buildSandbox(prListPayload: string, options: SandboxOptions = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-localci-'))
  const tool = options.tool ?? 'github-projects'
  const toolDir = path.join(dir, `.claude/skills/sf-tool-${tool}`)
  const binDir = path.join(dir, 'bin')
  const toolLogPath = path.join(dir, 'tool-calls.log')
  await mkdir(toolDir, { recursive: true })
  await mkdir(binDir, { recursive: true })

  await writeFile(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: {
        tool,
        projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
        workingBranch: 'develop',
        prTargetBranch: 'develop',
        releaseBranch: 'master',
        branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' }
      }
    })
  )

  const labels = ['complexity: low', ...(options.natureLabel ? [`nature:${options.natureLabel}`] : [])]
  const labelsBlock = labels.map((l) => `printf '%s\\n' '${l}'`).join('\n    ')
  // The adapter declares the contract of the real GitHub one; a jira one declares the required core and no pull request command (#1503)
  const contract = tool === 'jira' ? declaredContract() : githubContract()
  const toolShim = `#!/bin/bash
${stubDeclares(contract)}printf '%s\\n' "$*" >> '${toolLogPath}'
case "$1" in
  get-labels)
    ${labelsBlock}
    ;;
  list-incomplete-children) printf '%s' '[]' ;;
  get-parent) printf '%s' '{"number":7}' ;;
  get-issue-type) printf '%s' '{"name":"sf-task"}' ;;
  status) echo '{"status":"AI testing"}' ;;
  update-status) echo "✓ Ticket #$2 → $3" ;;
  *) exit 0 ;;
esac
`
  const toolPath = path.join(toolDir, `${tool}-cli.sh`)
  writeFileSync(toolPath, toolShim)
  chmodSync(toolPath, 0o755)

  // The gate is a command of the pull request script (#1513), which the workflow script routes to, whatever tool holds the tickets: a stub
  // that logs its call next to the tool's and answers as the tool's gate did
  const { cli } = installWorkflowWithPrStub(dir, {
    logPath: toolLogPath,
    body: `case "$1" in
  local-ci-gate)
    if [ -n "$RED_PR" ] && [ "$4" != "$RED_PR" ]; then echo "tool: local CI green"; exit 0; fi
    if [ "$GATE_EXIT" != 0 ] && [ -n "$GATE_EXIT" ]; then echo "tool: local CI is not green on abc" >&2; exit "$GATE_EXIT"; fi
    echo "tool: local CI green"
    ;;
esac`
  })
  // The code of the project is on GitHub, whoever holds its tickets, unless the spec says it is not
  if (options.codeHost !== 'elsewhere') setOrigin(dir)

  const escaped = prListPayload.replace(/'/g, "'\\''")
  const ghShim = `#!/bin/bash
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then printf '%s' '${escaped}'; exit 0; fi
exit 0
`
  const ghPath = path.join(binDir, 'gh')
  writeFileSync(ghPath, ghShim)
  chmodSync(ghPath, 0o755)

  const env: NodeJS.ProcessEnv = { ...process.env, PWD: dir, PATH: `${binDir}:${process.env.PATH ?? ''}` }
  return { dir, cli, env, toolLogPath, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function runCli(args: string[], sandbox: { dir: string; cli: string; env: NodeJS.ProcessEnv }, envOverrides: NodeJS.ProcessEnv = {}) {
  try {
    const { stdout, stderr } = await execFileP(BASH, [sandbox.cli, ...args], { cwd: sandbox.dir, env: { ...sandbox.env, ...envOverrides } })
    return { stdout, stderr, code: 0 }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number }
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: typeof e.code === 'number' ? e.code : 1 }
  }
}

function readLog(logPath: string): string[] {
  try {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

describe('sf-workflow CLI — local CI guard (→ Human testing)', () => {
  let sandbox: Awaited<ReturnType<typeof buildSandbox>>

  afterEach(async () => {
    if (sandbox) await sandbox.cleanup()
  })

  const gateCalls = () => readLog(sandbox.toolLogPath).filter((l) => l.startsWith('local-ci-gate'))
  const statusCalls = () => readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))

  it('checks the local CI on the one pull request the existence guard matched, then routes the transition', async () => {
    sandbox = await buildSandbox(DRAFT_PR)
    const res = await runCli(['update-status', '42', 'Human testing'], sandbox, { GATE_EXIT: '0' })
    expect(res.code).toBe(0)
    expect(gateCalls()).toEqual(['local-ci-gate 42 --pr 555'])
    expect(statusCalls()).toEqual(['update-status 42 Human testing'])
    expect(readLog(sandbox.toolLogPath).findIndex((l) => l.startsWith('local-ci-gate'))).toBeLessThan(readLog(sandbox.toolLogPath).findIndex((l) => l.startsWith('update-status')))
  })

  // #1280 — the pull request is found by its head branch, whatever it targets: a stacked one is gated too
  it('checks the local CI on a pull request stacked on another ticket branch', async () => {
    sandbox = await buildSandbox('[{"number":556,"isDraft":true,"isCrossRepository":false,"headRefName":"feature/42-add-stuff","baseRefName":"feature/41-parent"}]')
    const res = await runCli(['update-status', '42', 'Human testing'], sandbox, { GATE_EXIT: '0' })
    expect(res.code).toBe(0)
    expect(gateCalls()).toEqual(['local-ci-gate 42 --pr 556'])
    expect(statusCalls()).toEqual(['update-status 42 Human testing'])
  })

  // #1403 — a ticket with several open pull requests: each head is gated, and the refusal names the red ones
  describe('a ticket with several open pull requests (#1403)', () => {
    const TWO_DRAFTS = JSON.stringify([
      { number: 555, isDraft: true, isCrossRepository: false, headRefName: 'feature/42-part-one', baseRefName: 'develop' },
      { number: 556, isDraft: true, isCrossRepository: false, headRefName: 'feature/42-part-two', baseRefName: 'feature/42-part-one' }
    ])

    it('checks the local CI on the head of every one of them, then routes the transition', async () => {
      sandbox = await buildSandbox(TWO_DRAFTS)
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox, { GATE_EXIT: '0' })
      expect(res.code).toBe(0)
      expect(gateCalls()).toEqual(['local-ci-gate 42 --pr 555', 'local-ci-gate 42 --pr 556'])
      expect(statusCalls()).toEqual(['update-status 42 Human testing'])
    })

    it('refuses when the gate of one of them is red, and names it', async () => {
      sandbox = await buildSandbox(TWO_DRAFTS)
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox, { GATE_EXIT: '1', RED_PR: '556' })
      expect(res.code).toBe(2)
      expect(gateCalls()).toEqual(['local-ci-gate 42 --pr 555', 'local-ci-gate 42 --pr 556'])
      expect(res.stderr).toContain('not green on the head of pull request #556.')
      expect(statusCalls()).toEqual([])
    })

    it('passes the skip to the gate of every one of them', async () => {
      sandbox = await buildSandbox(TWO_DRAFTS)
      const res = await runCli(['update-status', '42', 'Human testing', '--skip-local-ci', 'runner offline'], sandbox, { GATE_EXIT: '0' })
      expect(res.code).toBe(0)
      expect(gateCalls()).toEqual(['local-ci-gate 42 --pr 555 --skip-local-ci runner offline', 'local-ci-gate 42 --pr 556 --skip-local-ci runner offline'])
    })
  })

  it('refuses with exit 2 when the gate is not green, moves nothing and sends the agent to the developer', async () => {
    sandbox = await buildSandbox(DRAFT_PR)
    const res = await runCli(['update-status', '42', 'Human testing'], sandbox, { GATE_EXIT: '1' })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("cannot enter 'Human testing'")
    expect(res.stderr).toContain('local CI is not green')
    expect(res.stderr).not.toContain('--skip-local-ci')
    expect(res.stderr).toContain('ask the developer')
    expect(statusCalls()).toEqual([])
  })

  describe('--skip-local-ci', () => {
    it.each([
      [['update-status', '42', 'Human testing', '--skip-local-ci', 'runner offline, suite green by hand']],
      [['update-status', '42', '--skip-local-ci', 'runner offline, suite green by hand', 'Human testing']]
    ])('is passed to the gate, never to the tool update-status: %j', async (args) => {
      sandbox = await buildSandbox(DRAFT_PR)
      const res = await runCli(args, sandbox, { GATE_EXIT: '0' })
      expect(res.code).toBe(0)
      expect(gateCalls()).toEqual(['local-ci-gate 42 --pr 555 --skip-local-ci runner offline, suite green by hand'])
      expect(statusCalls()).toEqual(['update-status 42 Human testing'])
    })

    it('needs a reason', async () => {
      sandbox = await buildSandbox(DRAFT_PR)
      const res = await runCli(['update-status', '42', 'Human testing', '--skip-local-ci'], sandbox)
      expect(res.code).toBe(1)
      expect(res.stderr).toContain('--skip-local-ci requires a reason')
      expect(statusCalls()).toEqual([])
    })

    it('is ignored, with a warning, for a move that is not Human testing', async () => {
      sandbox = await buildSandbox(READY_PR, { natureLabel: 'internal' })
      const res = await runCli(['update-status', '42', 'In review', '--skip-local-ci', 'not applicable'], sandbox)
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('--skip-local-ci only applies to a move to Human testing')
      expect(gateCalls()).toEqual([])
      expect(statusCalls()).toEqual(['update-status 42 In review'])
    })

    it('records the skip on the ticket when the PR existence guard was bypassed and no pull request can carry it', async () => {
      sandbox = await buildSandbox('[]')
      const res = await runCli(['update-status', '42', 'Human testing', '--skip-local-ci', 'PR opened from a renamed branch'], sandbox, {
        SF_WORKFLOW_BYPASS_PR_EXISTENCE_GUARD: '1',
        GATE_EXIT: '1'
      })
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('the skip is recorded on the ticket')
      // one comment announces the bypassed existence guard, the second records the skip
      expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('comment 42'))).toHaveLength(2)
      expect(statusCalls()).toEqual(['update-status 42 Human testing'])
    })

    it('does not skip silently when the PR existence guard was bypassed and the gate cannot find a pull request', async () => {
      sandbox = await buildSandbox('[]')
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox, { SF_WORKFLOW_BYPASS_PR_EXISTENCE_GUARD: '1', GATE_EXIT: '1' })
      expect(res.code).toBe(2)
      expect(gateCalls()).toEqual(['local-ci-gate 42'])
      expect(statusCalls()).toEqual([])
    })
  })

  describe('where the guard does not apply', () => {
    it.each(['In review', 'In progress'])('does not call the gate for a move to %s', async (target) => {
      sandbox = await buildSandbox(READY_PR, { natureLabel: 'internal' })
      const res = await runCli(['update-status', '42', target], sandbox, { GATE_EXIT: '1' })
      expect(res.code).toBe(0)
      expect(gateCalls()).toEqual([])
    })

    it('comes after the PR existence guard: a ticket with no pull request is refused for that reason first', async () => {
      sandbox = await buildSandbox('[]')
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox, { GATE_EXIT: '1' })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('has no open PR')
      expect(gateCalls()).toEqual([])
    })

    // #1513 — what the gate needs is the code on GitHub, never a ticket tool: it is not available where the code is not there
    it('says the gate is not available when the code of the project is not on GitHub, and routes the transition', async () => {
      sandbox = await buildSandbox(DRAFT_PR, { tool: 'jira', codeHost: 'elsewhere' })
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('local CI gate is not available: the code of this project is not on GitHub')
      expect(gateCalls()).toEqual([])
      expect(statusCalls()).toEqual(['update-status 42 Human testing'])
    })

    it('runs the gate for a project whose tickets are in Jira and whose code is on GitHub, as it does for one whose tickets are on GitHub', async () => {
      sandbox = await buildSandbox(DRAFT_PR, { tool: 'jira' })
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox, { GATE_EXIT: '2' })
      expect(res.code).toBe(2)
      expect(res.stderr).not.toContain('local CI gate is not available')
      expect(gateCalls()).toEqual(['local-ci-gate 42 --pr 555'])
      expect(statusCalls()).toEqual([])
    })
  })

  it('lists the command and the hatch in the help', async () => {
    sandbox = await buildSandbox(DRAFT_PR)
    const res = await runCli([], sandbox)
    expect(res.stdout + res.stderr).toContain('--skip-local-ci')
    expect(res.stdout + res.stderr).toContain('local-ci-gate')
  })

  it('exposes local-ci-gate through the workflow script', async () => {
    sandbox = await buildSandbox(DRAFT_PR)
    const res = await runCli(['local-ci-gate', '42', '--pr', '555'], sandbox, { GATE_EXIT: '0' })
    expect(res.code).toBe(0)
    expect(gateCalls()).toEqual(['local-ci-gate 42 --pr 555'])
  })
})
