import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { installWorkflowWithPrStub, setOrigin } from '../../helpers/pr-script-stub'

const execFileP = promisify(execFile)

// FR-SPIKE-001 (#1528): a spike is an idea to explore. It has no branch and no pull request, needs no complexity label, never
// enters testing or review, and leaves In progress only through its decision.
const REPO_ROOT = path.resolve(__dirname, '../../../..')
const CLI = path.resolve(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'

interface Sandbox {
  dir: string
  toolLogPath: string
  prLogPath: string
  cli: string
  cleanup: () => Promise<void>
}

async function buildSandbox({ issueTypes = ['sf-epic', 'sf-spike'] }: { issueTypes?: string[] } = {}): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-spike-'))
  const toolDir = path.join(dir, '.claude/skills/sf-tool-github-projects')
  const toolLogPath = path.join(dir, 'tool-calls.log')
  const prLogPath = path.join(dir, 'pr-calls.log')
  await mkdir(toolDir, { recursive: true })
  await writeFile(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop', issueTypes: issueTypes.map((name) => ({ name })) }
    })
  )
  const toolPath = path.join(toolDir, 'github-projects-cli.sh')
  writeFileSync(
    toolPath,
    `#!/bin/bash
printf '%s\\n' "$*" >> '${toolLogPath}'
case "$1" in
  capabilities) echo '{"contract":1,"commands":["status","update-status","get-labels","get-issue-type","get-parent","list-incomplete-children"],"optional":{"ticket":["get-ticket","comment","create-ticket","create-subtask"],"close":["close-ticket"],"find-or-create":["find-tickets"],"hierarchy":["link-subtask"],"pull-request":["create-pr","ready-pr","draft-pr","local-ci-gate"]}}' ;;
  get-labels) [ -n "\${FAKE_LABELS:-}" ] && printf '%s\\n' "\${FAKE_LABELS}"; exit 0 ;;
  get-issue-type) type="\${FAKE_ISSUE_TYPE:-}"; [ "$2" = 7 ] && type="\${FAKE_PARENT_TYPE:-$type}"; [ -n "$type" ] || exit 1; printf '{"name":"%s"}\\n' "$type" ;;
  get-parent) echo '{"number":7}' ;;
  status) [ -n "\${FAKE_STATUS_ERROR:-}" ] && exit 1; printf '{"status":"%s"}\\n' "\${FAKE_STATUS:-Backlog}" ;;
  list-incomplete-children) echo '[]' ;;
  get-ticket) echo '{"title":"Idea","state":"OPEN","comments":[]}' ;; # no decision on it (#1531)
  update-status) echo "✓ Ticket #$2 → $3" ;;
  *) exit 0 ;;
esac
`
  )
  chmodSync(toolPath, 0o755)
  const { cli } = installWorkflowWithPrStub(dir, { logPath: prLogPath })
  setOrigin(dir)
  return { dir, toolLogPath, prLogPath, cli, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function runCli(args: string[], sandbox: Sandbox, env: NodeJS.ProcessEnv = {}, cli = CLI): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileP(BASH, [cli, ...args], { cwd: sandbox.dir, env: { ...process.env, PWD: sandbox.dir, ...env } })
    return { stdout, stderr, code: 0 }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number }
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: typeof e.code === 'number' ? e.code : 1 }
  }
}

function calls(logPath: string): string[] {
  try {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

const moves = (sandbox: Sandbox): string[] => calls(sandbox.toolLogPath).filter((call) => call.startsWith('update-status'))
const SPIKE = { FAKE_ISSUE_TYPE: 'sf-spike' }

describe('sf-workflow CLI: a spike ends on a decision', () => {
  let sandbox: Sandbox

  afterEach(async () => {
    await sandbox.cleanup()
  })

  it('moves a spike to In progress without a complexity label', async () => {
    sandbox = await buildSandbox()

    const res = await runCli(['update-status', '42', 'In progress'], sandbox, SPIKE)

    expect(res.code).toBe(0)
    expect(moves(sandbox)).toEqual(['update-status 42 In progress'])
  })

  it.each(['AI testing', 'Human testing', 'In review', 'Done'])('refuses a spike moving to "%s", from any status, and names the decision command', async (target) => {
    sandbox = await buildSandbox()

    const res = await runCli(['update-status', '42', target], sandbox, { ...SPIKE, FAKE_STATUS: 'Backlog' })

    expect(res.code).toBe(2)
    expect(res.stderr).toContain(`spike #42 cannot enter '${target}'`)
    expect(res.stderr).toContain('workflow-cli.sh decide 42 <go|answered|park|drop>')
    // The command ships with this script (#1530)
    expect(moves(sandbox)).toEqual([])
  })

  it.each(['Backlog', 'Ready'])('refuses a spike leaving In progress for "%s"', async (target) => {
    sandbox = await buildSandbox()

    const res = await runCli(['update-status', '42', target], sandbox, { ...SPIKE, FAKE_STATUS: 'In progress', FAKE_LABELS: 'complexity: low' })

    expect(res.code).toBe(2)
    expect(res.stderr).toContain('decide 42 <go|answered|park|drop>')
    expect(moves(sandbox)).toEqual([])
  })

  it('moves a spike that is not In progress back to Backlog', async () => {
    sandbox = await buildSandbox()

    const res = await runCli(['update-status', '42', 'Backlog'], sandbox, { ...SPIKE, FAKE_STATUS: 'Ready' })

    expect(res.code).toBe(0)
    expect(moves(sandbox)).toEqual(['update-status 42 Backlog'])
  })

  it('refuses to move a known spike whose status cannot be read', async () => {
    sandbox = await buildSandbox()

    const res = await runCli(['update-status', '42', 'Backlog'], sandbox, { ...SPIKE, FAKE_STATUS_ERROR: '1' })

    expect(res.code).toBe(2)
    expect(moves(sandbox)).toEqual([])
  })

  it('leaves every other ticket as before', async () => {
    sandbox = await buildSandbox()

    const res = await runCli(['update-status', '42', 'Backlog'], sandbox, { FAKE_ISSUE_TYPE: 'sf-task', FAKE_STATUS: 'In progress' })

    expect(res.code).toBe(0)
  })

  it('asks nothing more of a project whose issue types have no sf-spike', async () => {
    sandbox = await buildSandbox({ issueTypes: ['sf-epic', 'sf-story', 'sf-task', 'sf-issue'] })

    const res = await runCli(['update-status', '42', 'Backlog'], sandbox, { FAKE_STATUS: 'In progress' })

    expect(res.code).toBe(0)
    expect(calls(sandbox.toolLogPath).filter((call) => call.startsWith('get-issue-type'))).toEqual([])
  })

  it('refuses a spike as the delivery parent of a bundled ticket', async () => {
    sandbox = await buildSandbox()

    const res = await runCli(['update-status', '42', 'Done'], sandbox, {
      FAKE_ISSUE_TYPE: 'sf-task',
      FAKE_PARENT_TYPE: 'sf-spike',
      FAKE_STATUS: 'AI testing',
      FAKE_LABELS: 'complexity: low\nnature:bundled-pr'
    })

    expect(res.code).toBe(2)
    expect(res.stderr).toContain('cannot use an aggregate sf-epic or an sf-spike as its delivery parent')
    expect(moves(sandbox)).toEqual([])
  })

  const WITHOUT_SPIKES = ['sf-epic', 'sf-story', 'sf-task', 'sf-issue']

  // A project that does not declare the type has no spike lifecycle to exempt such a ticket for
  it('asks a complexity label of a sf-spike on a project that does not declare the type', async () => {
    sandbox = await buildSandbox({ issueTypes: WITHOUT_SPIKES })

    const res = await runCli(['update-status', '42', 'In progress'], sandbox, SPIKE)

    expect(res.code).toBe(2)
    expect(res.stderr).toContain('has no complexity label')
    expect(moves(sandbox)).toEqual([])
  })

  it.each(['AI testing', 'Human testing', 'In review'])('keeps a sf-spike out of "%s" on a project that does not declare the type', async (target) => {
    sandbox = await buildSandbox({ issueTypes: WITHOUT_SPIKES })

    const res = await runCli(['update-status', '42', target], sandbox, { ...SPIKE, FAKE_LABELS: 'complexity: low' })

    expect(res.code).toBe(2)
    expect(res.stderr).toContain(`spike #42 cannot enter '${target}'`)
    expect(moves(sandbox)).toEqual([])
  })

  it('knows a spike whatever the case of its type name, as the manifest is read', async () => {
    sandbox = await buildSandbox()

    const res = await runCli(['update-status', '42', 'AI testing'], sandbox, { FAKE_ISSUE_TYPE: 'SF-Spike', FAKE_LABELS: 'complexity: low' })

    expect(res.code).toBe(2)
    expect(res.stderr).toContain('spike #42 cannot enter')
  })

  it.each([
    ['create-subtask', ['create-subtask', '7', 'A child']],
    ['link-subtask', ['link-subtask', '7', '42']]
  ])('refuses %s under a spike: nothing is delivered below it', async (command, args) => {
    sandbox = await buildSandbox()

    const res = await runCli(args, sandbox, { FAKE_ISSUE_TYPE: 'sf-task', FAKE_PARENT_TYPE: 'sf-spike' })

    expect(res.code).toBe(2)
    expect(res.stderr).toContain('spike #7 takes no child ticket')
    expect(calls(sandbox.toolLogPath).filter((call) => call.startsWith(command))).toEqual([])
  })

  // `#7` names the same parent as `7`: the adapter links a child either way
  it.each([
    ['create-subtask', ['create-subtask', '#7', 'A child']],
    ['link-subtask', ['link-subtask', '#7', '42']]
  ])('refuses %s under a spike written with a #', async (command, args) => {
    sandbox = await buildSandbox()

    const res = await runCli(args, sandbox, { FAKE_ISSUE_TYPE: 'sf-task', FAKE_PARENT_TYPE: 'sf-spike' })

    expect(res.code).toBe(2)
    expect(res.stderr).toContain('spike #7 takes no child ticket')
    expect(calls(sandbox.toolLogPath).filter((call) => call.startsWith(command))).toEqual([])
  })

  // On a project without spikes the type is more likely a mistake than a spike: each refusal says how to get out
  it.each([
    ['update-status', ['update-status', '42', 'AI testing']],
    ['create-pr', ['create-pr', '42']]
  ])('tells a project that does not declare sf-spike to correct a mistaken type (%s)', async (_command, args) => {
    sandbox = await buildSandbox({ issueTypes: WITHOUT_SPIKES })

    const res = await runCli(args, sandbox, { ...SPIKE, FAKE_LABELS: 'complexity: low' }, sandbox.cli)

    expect(res.code).toBe(2)
    expect(res.stderr).toContain('typed sf-spike by mistake')
  })

  it('says nothing of a mistake where the project declares spikes', async () => {
    sandbox = await buildSandbox()

    const res = await runCli(['update-status', '42', 'AI testing'], sandbox, { ...SPIKE, FAKE_LABELS: 'complexity: low' })

    expect(res.stderr).not.toContain('by mistake')
  })

  it('names the decision as what follows a spike In progress', async () => {
    sandbox = await buildSandbox()

    const res = await runCli(['next', '42'], sandbox, { ...SPIKE, FAKE_STATUS: 'In progress' })

    expect(res.code).toBe(0)
    expect(res.stdout).toContain('decide 42 <go|answered|park|drop>')
    expect(res.stdout).not.toContain('sf update')
    expect(res.stdout).not.toMatch(/Next: AI testing/i)
  })

  it.each(['create-pr', 'ready-pr', 'draft-pr', 'local-ci-gate'])('refuses %s for a spike: it owns no branch and no pull request', async (command) => {
    sandbox = await buildSandbox()

    const res = await runCli([command, '42'], sandbox, SPIKE, sandbox.cli)

    expect(res.code).toBe(2)
    expect(res.stderr).toContain('spike #42 owns no branch or pull request')
    expect(calls(sandbox.prLogPath)).toEqual([])
  })
})
