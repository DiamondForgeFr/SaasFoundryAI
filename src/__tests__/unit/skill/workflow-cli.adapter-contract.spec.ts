import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { type BoardContract, declaredContract, GITHUB_ADAPTER } from '../../helpers/board-contract'

const execFileP = promisify(execFile)

const CLI = path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'

/** What the stub answers to `capabilities`: nothing (an adapter without the command), text that is not JSON, or a declared contract. */
type Capabilities = 'absent' | 'not-json' | 'real-adapter' | BoardContract

interface Sandbox {
  dir: string
  toolLogPath: string
  cleanup: () => Promise<void>
}

async function buildSandbox(options: { tool?: string; capabilities: Capabilities }): Promise<Sandbox> {
  const tool = options.tool ?? 'jira'
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-contract-'))
  const toolDir = path.join(dir, `.claude/skills/sf-tool-${tool}`)
  const toolLogPath = path.join(dir, 'tool-calls.log')
  await mkdir(toolDir, { recursive: true })
  await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { tool, projectUrl: 'https://example.test/board/42', workingBranch: 'develop' } }))

  let capabilitiesCase = ''
  if (options.capabilities === 'not-json') capabilitiesCase = `capabilities) echo "see the documentation for what this adapter implements" ;;`
  else if (options.capabilities === 'real-adapter') capabilitiesCase = `capabilities) exec /bin/bash '${GITHUB_ADAPTER}' capabilities --json ;;`
  else if (options.capabilities !== 'absent') {
    const declaration = path.join(dir, 'capabilities.json')
    writeFileSync(declaration, JSON.stringify(options.capabilities))
    capabilitiesCase = `capabilities) cat '${declaration}' ;;`
  }

  const toolPath = path.join(toolDir, `${tool}-cli.sh`)
  writeFileSync(
    toolPath,
    `#!/bin/bash
printf '%s\\n' "$*" >> '${toolLogPath}'
case "$1" in
  ${capabilitiesCase}
  get-labels)
    if [ "\${FAKE_LABELS_ERROR:-}" = "1" ]; then
      echo "stub-adapter: simulated get-labels failure (offline)" >&2
      exit 1
    fi
    [ -n "\${FAKE_LABELS:-}" ] && printf '%s\\n' "\${FAKE_LABELS}"
    exit 0
    ;;
  get-issue-type) exit 1 ;;
  update-status) echo "✓ Ticket #$2 → $3" ;;
  comment) cat > /dev/null ;;
  milestone) echo "milestone-answer" ;;
  *)
    echo "Error: Unknown command '$1'"
    exit 1
    ;;
esac
`
  )
  chmodSync(toolPath, 0o755)
  return { dir, toolLogPath, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function runCli(args: string[], sandbox: Sandbox, env: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileP(BASH, [CLI, ...args], { cwd: sandbox.dir, env: { ...process.env, PWD: sandbox.dir, ...env } })
    return { stdout, stderr, code: 0 }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number }
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: typeof e.code === 'number' ? e.code : 1 }
  }
}

const readLog = (logPath: string): string[] => {
  try {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/** What the workflow layer asked of the adapter, `capabilities` apart. */
const adapterCalls = (sandbox: Sandbox): string[] => readLog(sandbox.toolLogPath).filter((line) => !line.startsWith('capabilities'))

// #1503 — an adapter that lacks a command answered "Unknown command" with exit 1, the exit code of a failed read, and the guards of
// workflow-cli.sh let a failed read through: on a tool without `get-labels` the SRS and complexity guards were simply absent.
describe('workflow-cli.sh — the board adapter contract (#1503)', () => {
  let sandbox: Sandbox
  afterEach(async () => {
    await sandbox.cleanup()
  })

  describe('an adapter that declares no contract (no `capabilities` command)', () => {
    beforeEach(async () => {
      sandbox = await buildSandbox({ capabilities: 'absent' })
    })

    it('refuses update-status with exit 2, names the tool and the missing contract, and never reaches the adapter', async () => {
      // The ticket has no complexity label and carries srs:drafting: with the guards in place neither move would pass
      const res = await runCli(['update-status', '42', 'In progress'], sandbox, { FAKE_LABELS: '' })

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'jira' adapter declares no contract")
      expect(res.stderr).toContain('capabilities')
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it.each(['Ready', 'In progress', 'AI testing', 'In review', 'Done', 'Backlog'])('does not let the move to %s through when the labels cannot be read', async (target) => {
      const res = await runCli(['update-status', '42', target], sandbox, { FAKE_LABELS_ERROR: '1' })

      expect(res.code).toBe(2)
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('asks the adapter for its contract once, and for nothing else', async () => {
      await runCli(['update-status', '42', 'In progress'], sandbox)

      expect(readLog(sandbox.toolLogPath)).toEqual(['capabilities --json'])
    })

    it.each([
      ['get-labels', ['get-labels', '42']],
      ['create-ticket', ['create-ticket', 'task', 'A title']],
      ['comment', ['comment', '42', '-']],
      ['label ensure', ['label', 'ensure', 'stream:x']],
      ['milestone', ['milestone', 'list']],
      ['set-ui', ['set-ui', '42']],
      ['edit-ticket', ['edit-ticket', '42', '--title', 'x']],
      ['create-pr', ['create-pr', '42', '--draft']]
    ])('refuses %s with exit 2 before it reaches the adapter', async (_label, args) => {
      const res = await runCli(args, sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'jira' adapter declares no contract")
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('refuses the transitions of the drafting lifecycle, which read the labels to know which one applies', async () => {
      const res = await runCli(['transition-drafting', '42', 'done'], sandbox, { FAKE_LABELS: 'srs:drafting' })

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'jira' adapter declares no contract")
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('keeps its usage error for an update-status that names no target', async () => {
      const res = await runCli(['update-status', '42'], sandbox)

      expect(res.code).toBe(1)
      expect(res.stderr).toContain('Usage: workflow-cli.sh update-status')
    })

    it('says what to do: a tool whose adapter ships capabilities, or the command to add', async () => {
      const res = await runCli(['update-status', '42', 'In progress'], sandbox)

      expect(res.stderr).toContain('github-projects')
      expect(res.stderr).toContain('exit-codes.md')
    })
  })

  describe('an adapter whose `capabilities` prints something that is not a contract', () => {
    it('is refused like one without the command', async () => {
      sandbox = await buildSandbox({ capabilities: 'not-json' })

      const res = await runCli(['update-status', '42', 'In progress'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'jira' adapter declares no contract")
      expect(adapterCalls(sandbox)).toEqual([])
    })
  })

  describe('an adapter that declares its contract but leaves a required command out', () => {
    it('refuses everything, naming each missing command: a guard cannot read through a command the adapter lacks', async () => {
      sandbox = await buildSandbox({ capabilities: declaredContract({ without: ['get-labels', 'get-parent'] }) })

      const res = await runCli(['update-status', '42', 'In progress'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'jira' adapter does not declare get-labels, get-parent")
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('refuses a contract of another version, naming both', async () => {
      sandbox = await buildSandbox({ capabilities: declaredContract({ contract: 2 }) })

      const res = await runCli(['update-status', '42', 'In progress'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain('contract 2')
      expect(res.stderr).toContain('reads contract 1')
      expect(adapterCalls(sandbox)).toEqual([])
    })
  })

  describe('an adapter that declares a complete contract', () => {
    beforeEach(async () => {
      sandbox = await buildSandbox({ capabilities: declaredContract() })
    })

    it('runs the guards and reaches the adapter: a missing complexity label still blocks the move', async () => {
      const res = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: '' })

      expect(res.code).toBe(2)
      expect(res.stderr).toContain('no complexity label')
      expect(adapterCalls(sandbox).filter((call) => call.startsWith('update-status'))).toEqual([])
    })

    it('moves the ticket when the guards agree', async () => {
      const res = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.code).toBe(0)
      expect(adapterCalls(sandbox).filter((call) => call.startsWith('update-status'))).toEqual(['update-status 42 Ready'])
    })

    // A command the adapter implements and that fails is a failed read, which is what offline looks like: the interactive guards let
    // it through, as they always did. Only "the adapter has no such command" is refused.
    it('lets the move through when an implemented get-labels fails (offline), as before', async () => {
      const res = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS_ERROR: '1' })

      expect(res.code).toBe(0)
      expect(adapterCalls(sandbox).filter((call) => call.startsWith('update-status'))).toEqual(['update-status 42 Ready'])
    })

    it('asks for the contract once per invocation, however many reads the guards make', async () => {
      await runCli(['update-status', '42', 'In progress'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(readLog(sandbox.toolLogPath).filter((line) => line.startsWith('capabilities'))).toEqual(['capabilities --json'])
      expect(adapterCalls(sandbox).length).toBeGreaterThan(1)
    })

    it('refuses an optional capability it does not declare, naming the tool and the capability, and asks it nothing', async () => {
      const res = await runCli(['milestone', 'list'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'jira' adapter does not implement milestones yet")
      expect(res.stderr).toContain('capabilities')
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it.each([
      ['the ui marker', ['set-ui', '42']],
      ['labels', ['label', 'ensure', 'stream:x']],
      ['the pull request commands', ['ready-pr', '42']]
    ])('refuses %s it does not declare', async (_label, args) => {
      const res = await runCli(args, sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'jira' adapter does not implement")
      expect(adapterCalls(sandbox)).toEqual([])
    })
  })

  describe('an adapter that declares an optional capability', () => {
    it('routes the commands of that capability', async () => {
      sandbox = await buildSandbox({ capabilities: declaredContract({ keep: ['milestone'] }) })

      const res = await runCli(['milestone', 'list'], sandbox)

      expect(res.code).toBe(0)
      expect(res.stdout).toContain('milestone-answer')
      expect(adapterCalls(sandbox)).toEqual(['milestone list'])
    })
  })

  // The adapter that predates `capabilities` is the GitHub one, in a project whose harness was refreshed in part (a hand-edited adapter kept
  // beside its `.saasfoundry.new` sidecar, a global install of an older one): it implements what the workflow layer called before the contract
  // existed, so it keeps working, loudly, instead of wedging a project whose remediation is one `sf update` away.
  describe('the GitHub adapter of a project refreshed in part (no `capabilities` command)', () => {
    beforeEach(async () => {
      sandbox = await buildSandbox({ tool: 'github-projects', capabilities: 'absent' })
    })

    it('keeps working as before: the guards run and the move reaches the adapter', async () => {
      const blocked = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: '' })
      const moved = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(blocked.code).toBe(2)
      expect(blocked.stderr).toContain('no complexity label')
      expect(moved.code).toBe(0)
      expect(adapterCalls(sandbox).filter((call) => call.startsWith('update-status'))).toEqual(['update-status 42 Ready'])
    })

    it('says that it is older than the workflow CLI and how to refresh it, on stderr only', async () => {
      const res = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.stderr).toContain("The 'github-projects' adapter predates the adapter contract")
      expect(res.stderr).toContain('sf update')
      expect(res.stderr).toContain('.saasfoundry.new')
      expect(res.stdout).not.toContain('predates')
    })

    it('says it once per invocation', async () => {
      const res = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.stderr.match(/predates the adapter contract/g)).toHaveLength(1)
    })
  })

  describe('the real GitHub adapter', () => {
    it('is accepted: its declaration holds every command the workflow layer requires', async () => {
      sandbox = await buildSandbox({ tool: 'jira', capabilities: 'real-adapter' })

      const res = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.code).toBe(0)
      expect(res.stderr).not.toContain('declares no contract')
      expect(res.stderr).not.toContain('does not declare')
    })
  })

  describe('workflow.tool: none', () => {
    beforeEach(async () => {
      sandbox = await buildSandbox({ capabilities: 'absent' })
      await writeFile(path.join(sandbox.dir, '.saasfoundry.json'), JSON.stringify({ workflow: { tool: 'none', workingBranch: 'develop' } }))
    })

    it('is no board adapter and asks for no contract: the git-only commands answer as they did', async () => {
      const res = await runCli(['base-branch', '42'], sandbox)

      expect(res.stdout.trim()).toBe('develop')
      expect(res.stderr).not.toContain('contract')
      expect(readLog(sandbox.toolLogPath)).toEqual([])
    })

    it('fails a board command as before, with exit 1 and no adapter to run, not as a refused contract', async () => {
      const res = await runCli(['update-status', '42', 'Ready'], sandbox)

      expect(res.code).toBe(1)
      expect(res.stderr).toContain("Tool skill for 'none' not found")
      expect(res.stderr).not.toContain('contract')
    })
  })

  describe('validate (removed: a stub that only said it was not implemented)', () => {
    beforeEach(async () => {
      sandbox = await buildSandbox({ tool: 'github-projects', capabilities: declaredContract() })
    })

    it('is no command any more', async () => {
      const res = await runCli(['validate', '42'], sandbox)

      expect(res.code).toBe(1)
      expect(res.stdout).toContain("Unknown command 'validate'")
      expect(res.stdout).not.toContain('Validation feature not yet implemented')
    })

    it('is not in the usage, nor in the list of commands of an unknown one', async () => {
      const usage = await runCli([], sandbox)
      const unknown = await runCli(['nope'], sandbox)

      expect(usage.stdout).not.toMatch(/^\s+validate\b/m)
      expect(unknown.stdout).not.toContain('validate')
    })
  })
})
