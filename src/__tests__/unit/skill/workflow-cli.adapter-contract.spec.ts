import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { judgeDeclaration, readContractReader } from '../../../utils/board-adapter-contract'
import { type BoardContract, declaredContract, GITHUB_ADAPTER } from '../../helpers/board-contract'
import { execFileSync } from '../../helpers/bounded-child'
import { installWorkflowWithPrStub, setOrigin } from '../../helpers/pr-script-stub'

const execFileP = promisify(execFile)

const CLI = path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'

/**
 * The core of contract 1, as the workflow layer reads it: what the guards and the rules read through. Written out here, not read from the
 * adapter, so that the spec states the contract and does not follow whatever the adapter declares.
 */
const CORE = ['status', 'update-status', 'get-labels', 'get-issue-type', 'get-parent', 'list-incomplete-children']

/** A contract that declares the core less `without`, and the capabilities of `keep` (a name, with the commands it adds). */
function coreContract({ without = [], keep = {} }: { without?: string[]; keep?: Record<string, string[]> } = {}): BoardContract {
  return { contract: 1, commands: CORE.filter((command) => !without.includes(command)), optional: keep }
}

/** What the stub answers to `capabilities`: nothing (an adapter without the command), text that is not JSON, or a declared contract. */
type Capabilities = 'absent' | 'silent' | 'not-json' | 'real-adapter' | BoardContract

interface Sandbox {
  dir: string
  /** The workflow script of the sandbox: a copy of the real one, next to a stub of the pull request script (#1513). */
  cli: string
  toolLogPath: string
  /** What the stub of the pull request script was asked, one line per call. */
  prLogPath: string
  cleanup: () => Promise<void>
}

/** `origin`: where the code is. `github` (the default) gives the project an origin on github.com; `none`, a repository with no origin. */
async function buildSandbox(options: { tool?: string; capabilities: Capabilities; origin?: 'github' | 'none'; issueTypes?: string[] }): Promise<Sandbox> {
  const tool = options.tool ?? 'linear'
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-contract-'))
  const toolDir = path.join(dir, `.claude/skills/sf-tool-${tool}`)
  const toolLogPath = path.join(dir, 'tool-calls.log')
  const prLogPath = path.join(dir, 'pr-calls.log')
  await mkdir(toolDir, { recursive: true })
  const issueTypes = options.issueTypes?.map((name) => ({ name }))
  await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { tool, projectUrl: 'https://example.test/board/42', workingBranch: 'develop', issueTypes } }))

  let capabilitiesCase = ''
  if (options.capabilities === 'silent') capabilitiesCase = `capabilities) exit 0 ;;`
  else if (options.capabilities === 'not-json') capabilitiesCase = `capabilities) echo "see the documentation for what this adapter implements" ;;`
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
  get-ticket)
    if [ "\${FAKE_TICKET_UNTITLED:-}" = "1" ]; then
      printf 'Number: 42\\n'
      exit 0
    fi
    printf 'Title: Fix a typo\\nDescription:\\nA small bug in a label.\\n'
    ;;
  status) printf '{"status":"%s"}\\n' "\${FAKE_STATUS:-Backlog}" ;;
  list-incomplete-children) echo '[]' ;;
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
  // The pull request commands are the code host's (#1513): the workflow script routes them to a stub that only writes down what it was asked
  const { cli } = installWorkflowWithPrStub(dir, { logPath: prLogPath })
  if (options.origin !== 'none') setOrigin(dir)
  return { dir, cli, toolLogPath, prLogPath, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function runCli(args: string[], sandbox: Sandbox, env: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileP(BASH, [sandbox.cli, ...args], { cwd: sandbox.dir, env: { ...process.env, PWD: sandbox.dir, ...env } })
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
      expect(res.stderr).toContain("The 'linear' adapter declares no contract")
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
      ['edit-ticket', ['edit-ticket', '42', '--title', 'x']]
    ])('refuses %s with exit 2 before it reaches the adapter', async (_label, args) => {
      const res = await runCli(args, sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'linear' adapter declares no contract")
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('refuses the transitions of the drafting lifecycle, which read the labels to know which one applies', async () => {
      const res = await runCli(['transition-drafting', '42', 'done'], sandbox, { FAKE_LABELS: 'srs:drafting' })

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'linear' adapter declares no contract")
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
    it('is refused, as a contract it cannot read: it answered, so the command is not absent', async () => {
      sandbox = await buildSandbox({ capabilities: 'not-json' })

      const res = await runCli(['update-status', '42', 'In progress'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'linear' adapter declares a contract this workflow-cli.sh cannot read")
      expect(res.stderr).toContain('printed no JSON object')
      expect(adapterCalls(sandbox)).toEqual([])
    })
  })

  // The core is what the guards read through; an adapter that lacks one is not refused whole (a project refreshed in part, a hand-edited
  // adapter kept beside its sidecar, would wedge on the first slice that grows the list): each command asks, before its guards run, for the
  // core commands its guards read, and the ones that read the missing command are refused, alone, naming it. A guard is never skipped.
  describe('an adapter that declares its contract but lacks a core command', () => {
    const lacking = (...commands: string[]) => buildSandbox({ capabilities: coreContract({ without: commands }) })
    const moves = (sb: Sandbox) => adapterCalls(sb).filter((call) => call.startsWith('update-status'))

    it('still answers a plain read of a command it declares: `status` does not need get-parent', async () => {
      sandbox = await lacking('get-parent')

      const res = await runCli(['status', '42'], sandbox)

      expect(res.code).toBe(0)
      expect(res.stdout).toContain('Ticket #42 is currently in status: Backlog')
      expect(adapterCalls(sandbox)).toEqual(['status 42 --json'])
    })

    it('refuses `status` when `status` is the command it lacks, naming it and sending it nothing', async () => {
      sandbox = await lacking('status')

      const res = await runCli(['status', '42'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'linear' adapter does not declare 'status'")
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('still moves a ticket that needs no guard to read a command the adapter lacks: get-parent', async () => {
      sandbox = await lacking('get-parent')

      const res = await runCli(['update-status', '42', 'In progress'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.code).toBe(0)
      expect(moves(sandbox)).toEqual(['update-status 42 In progress'])
      // the rollup of a parent is a rule, not a guard: it is left undone, and says so instead of looking silent
      expect(res.stderr).toContain("the 'linear' adapter does not declare 'get-parent', so no parent was looked for to roll up")
      expect(adapterCalls(sandbox).filter((call) => call.startsWith('get-parent'))).toEqual([])
    })

    // The guard of a bundled ticket fails closed: it refuses when it cannot read the parent, and says that the adapter was never asked
    it('says why the guard of a bundled-PR ticket could not read its parent when the adapter does not declare get-parent', async () => {
      sandbox = await lacking('get-parent')

      const res = await runCli(['update-status', '42', 'Done'], sandbox, { FAKE_STATUS: 'AI Testing', FAKE_LABELS: 'complexity: low\nnature:bundled-pr' })

      expect(res.code).not.toBe(0)
      expect(res.stderr).toContain('unable to verify that bundled-PR ticket #42 is a native child issue')
      expect(res.stderr).toContain("The 'linear' adapter does not declare 'get-parent', so it was not asked")
      expect(moves(sandbox)).toEqual([])
      expect(adapterCalls(sandbox).filter((call) => call.startsWith('get-parent'))).toEqual([])
    })

    it.each([
      ['get-labels', 'In progress', 'the SRS, complexity and nature guards read the labels'],
      ['status', 'In progress', 'the nature guard reads the status the ticket is in'],
      ['get-issue-type', 'AI testing', 'the guard that keeps an Epic out of testing reads the type'],
      ['get-issue-type', 'In review', 'the guard that keeps an Epic out of review reads the type'],
      ['list-incomplete-children', 'Done', 'the children guard reads the children']
    ])('refuses the move when %s is missing and the guard of %s would be skipped (%s)', async (missing, target) => {
      sandbox = await lacking(missing)

      const res = await runCli(['update-status', '42', target], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.code).toBe(2)
      expect(res.stderr).toContain(`The 'linear' adapter does not declare '${missing}'`)
      expect(res.stderr).toContain('update-status')
      expect(adapterCalls(sandbox)).toEqual([])
    })

    // On a project with spikes, the spike guard reads the type for every move (#1528), the one to In progress included: a spike nobody knows for one
    // would enter it, and every way back is refused (#1579)
    it.each(['Backlog', 'Ready', 'In progress', 'Done'])('refuses the move to %s on a project with spikes when get-issue-type is missing', async (target) => {
      sandbox = await buildSandbox({ capabilities: coreContract({ without: ['get-issue-type'] }), issueTypes: ['sf-task', 'sf-spike'] })

      const res = await runCli(['update-status', '42', target], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'linear' adapter does not declare 'get-issue-type'")
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('does not refuse a move for a command that only the guards of another target read: get-issue-type, to In progress', async () => {
      sandbox = await lacking('get-issue-type')

      const res = await runCli(['update-status', '42', 'In progress'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.code).toBe(0)
      expect(moves(sandbox)).toEqual(['update-status 42 In progress'])
    })

    it('refuses a pull request command whose Epic check would be skipped without get-issue-type', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract({ without: ['get-issue-type'], keep: { 'pull-request': ['create-pr'] } }) })

      const res = await runCli(['create-pr', '42', '--draft'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'linear' adapter does not declare 'get-issue-type'")
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('refuses the transitions of the drafting lifecycle when get-labels is missing, since they read the labels to know which one applies', async () => {
      sandbox = await lacking('get-labels')

      const res = await runCli(['transition-drafting', '42', 'done'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'linear' adapter does not declare 'get-labels'")
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('is refused per command, not as a missing contract, when it declares a contract with no command at all', async () => {
      sandbox = await buildSandbox({ capabilities: { contract: 1, commands: [], optional: {} } })

      const res = await runCli(['status', '42'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("does not declare 'status'")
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

  // Every command that is not core is a capability the adapter declares, and the one place that sends it asks first: the command is refused
  // alone, with exit 2, and the adapter that declares the core keeps answering the rest.
  describe('an adapter that declares the core and nothing else', () => {
    beforeEach(async () => {
      sandbox = await buildSandbox({ capabilities: coreContract() })
    })

    it.each([
      ['create-ticket', ['create-ticket', 'task', 'A title']],
      ['create-subtask', ['create-subtask', '7', 'A child']],
      ['create-epic', ['create-epic', 'A feature']],
      ['add-to-project', ['add-to-project', '42']],
      ['list', ['list']],
      ['inspect-srs-tickets', ['inspect-srs-tickets']],
      ['link-subtask', ['link-subtask', '7', '42']],
      ['unlink-subtask', ['unlink-subtask', '7', '42']],
      ['get-ticket', ['get-ticket', '42']],
      ['edit-ticket', ['edit-ticket', '42', '--title', 'x']],
      ['comment', ['comment', '42', '-']],
      ['set-complexity', ['retag', '42', 'low']]
    ])('refuses %s alone, with exit 2, naming it, and sends it nothing', async (command, args) => {
      const res = await runCli(args, sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain(`'${command}'`)
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('keeps answering what it declares: the same adapter answers `status` and moves a ticket', async () => {
      const read = await runCli(['status', '42'], sandbox)
      const moved = await runCli(['update-status', '42', 'In progress'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(read.code).toBe(0)
      expect(moved.code).toBe(0)
    })

    it('routes the command once the adapter declares the capability that holds it', async () => {
      await rm(sandbox.dir, { recursive: true, force: true })
      sandbox = await buildSandbox({ capabilities: coreContract({ keep: { ticket: ['create-ticket'] } }) })

      await runCli(['create-ticket', 'task', 'A title'], sandbox)

      expect(adapterCalls(sandbox)).toEqual(['create-ticket task A title'])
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
      expect(res.stderr).toContain("The 'linear' adapter does not implement milestones yet")
      expect(res.stderr).toContain('capabilities')
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it.each([
      ['the ui marker', ['set-ui', '42']],
      ['labels', ['label', 'ensure', 'stream:x']]
    ])('refuses %s it does not declare', async (_label, args) => {
      const res = await runCli(args, sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("The 'linear' adapter does not implement")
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

  // Legacy means the command is absent: the adapter answers "Unknown command" and exits non-zero. A GitHub adapter that answers `capabilities` with
  // exit 0 claims a contract; if what it prints is no contract it is refused, as `sf status` reports it, and not let through as if it predated it.
  describe('the GitHub adapter whose `capabilities` answers with something that is not a contract', () => {
    it.each([
      ['text that is not JSON', 'not-json' as const],
      ['an empty declaration', {} as unknown as BoardContract],
      ['a contract of another version', { contract: 2, commands: CORE, optional: {} }]
    ])('refuses %s with exit 2 and asks it nothing else, instead of taking it for a legacy adapter', async (_label, capabilities) => {
      sandbox = await buildSandbox({ tool: 'github-projects', capabilities })

      const res = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.code).toBe(2)
      expect(res.stderr).toMatch(/The 'github-projects' adapter (declares a contract this workflow-cli\.sh cannot read|declares (no contract version|contract 2))/)
      expect(res.stderr).not.toContain('predates the adapter contract')
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('refuses an answer that is JSON but not an object, the same way', async () => {
      sandbox = await buildSandbox({ tool: 'github-projects', capabilities: ['status'] as unknown as BoardContract })

      const res = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.code).toBe(2)
      expect(res.stderr).toContain('cannot read')
    })

    it('still takes a GitHub adapter whose `capabilities` fails for the one that predates the contract', async () => {
      sandbox = await buildSandbox({ tool: 'github-projects', capabilities: 'absent' })

      const res = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(res.code).toBe(0)
      expect(res.stderr).toContain('predates the adapter contract')
    })

    // A catch-all that exits 0 and prints nothing has not answered `capabilities`: that is an absent command, not a contract it claims
    it('takes a `capabilities` that exits 0 and prints nothing for an absent command: legacy for the GitHub adapter, no contract for another', async () => {
      sandbox = await buildSandbox({ tool: 'github-projects', capabilities: 'silent' })
      const legacy = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })
      await sandbox.cleanup()

      expect(legacy.code).toBe(0)
      expect(legacy.stderr).toContain('predates the adapter contract')

      sandbox = await buildSandbox({ tool: 'linear', capabilities: 'silent' })
      const other = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })

      expect(other.code).toBe(2)
      expect(other.stderr).toContain("The 'linear' adapter declares no contract")
      expect(adapterCalls(sandbox)).toEqual([])
    })
  })

  // `sf status` reads the declaration of an adapter as text, and this script reads it by running the adapter: one verdict per declaration, or the
  // report says a project works that the script refuses (or the other way round). The table runs both on the same declarations.
  describe('what `sf status` says of a declaration is what this script does with it', () => {
    const script = readFileSync(CLI, 'utf8')
    const reader = readContractReader(script)!
    const cases: Array<[string, unknown]> = [
      ['another contract version', { contract: 2, commands: CORE }],
      ['no contract version', { commands: CORE }],
      ['commands that are no list', { contract: 1, commands: 'status' }],
      ['optional groups that are no lists', { contract: 1, commands: CORE, optional: { ui: 'set-ui' } }],
      ['an empty object', {}],
      ['a list', ['status']],
      ['a core command that only some moves read missing', { contract: 1, commands: CORE.filter((command) => command !== 'get-parent') }],
      ['a core command that every move reads missing', { contract: 1, commands: CORE.filter((command) => command !== 'get-labels') }],
      ['the update of a status missing', { contract: 1, commands: CORE.filter((command) => command !== 'update-status') }],
      ['every core command', { contract: 1, commands: CORE }]
    ]

    it.each(cases)('agrees on %s, for a GitHub adapter and for any other', async (_label, declaration) => {
      const verdict = judgeDeclaration(declaration, reader)
      for (const tool of ['github-projects', 'linear']) {
        sandbox = await buildSandbox({ tool, capabilities: declaration as BoardContract })
        const moved = await runCli(['update-status', '42', 'Ready'], sandbox, { FAKE_LABELS: 'complexity: low' })
        const backlog = await runCli(['update-status', '42', 'Backlog'], sandbox, { FAKE_LABELS: 'complexity: low' })
        await sandbox.cleanup()

        if ('invalid' in verdict) {
          expect([tool, moved.code, backlog.code]).toEqual([tool, 2, 2])
          expect(moved.stderr).toContain(`adapter declares`)
          expect(moved.stderr).not.toContain('predates the adapter contract')
        } else if (verdict.blocking.length > 0) {
          // sf status fails it because no move succeeds: the script must refuse each of them, naming a command that is missing
          expect([tool, moved.code, backlog.code]).toEqual([tool, 2, 2])
          expect(moved.stderr).toContain(`does not declare '${verdict.blocking[0]}'`)
        } else {
          // an incomplete adapter that sf status only warns for moves a ticket, and the guards that read what it lacks are not reached by this move
          expect([tool, moved.code, backlog.code]).toEqual([tool, 0, 0])
        }
      }
    })
  })

  describe('the real GitHub adapter', () => {
    it('is accepted: its declaration holds every command the workflow layer requires', async () => {
      sandbox = await buildSandbox({ tool: 'linear', capabilities: 'real-adapter' })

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

  // detect-complexity.sh used to call the adapter itself, whatever it declared: an adapter that could not answer `get-ticket` scored as an empty title
  describe('detect-complexity.sh', () => {
    // SF_DETECT_COMPLEXITY_UNDER_TEST runs the spec against another copy of the script (an older one, to see it fail)
    const DETECT = process.env.SF_DETECT_COMPLEXITY_UNDER_TEST ?? path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/scripts/detect-complexity.sh')
    const detect = async (env: NodeJS.ProcessEnv = {}) => {
      try {
        const { stdout, stderr } = await execFileP(BASH, [DETECT, '42'], { cwd: sandbox.dir, env: { ...process.env, PWD: sandbox.dir, ...env } })
        return { stdout, stderr, code: 0 }
      } catch (err) {
        const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number }
        return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: typeof e.code === 'number' ? e.code : 1 }
      }
    }

    it('fails visibly, with exit 2 and the missing command named, when the adapter does not declare get-ticket', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract() })

      const res = await detect()

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("'get-ticket'")
      expect(res.stdout).not.toContain('Suggested Complexity')
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('fails visibly, naming the tool and the command, when the adapter answers with no title', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract({ keep: { ticket: ['get-ticket'] } }) })

      const res = await detect({ FAKE_TICKET_UNTITLED: '1' })

      expect(res.code).toBe(2)
      expect(res.stderr).toContain("the 'linear' adapter answered `get-ticket 42` with no `Title:` line")
      expect(res.stdout).not.toContain('Suggested Complexity')
    })

    it('scores the ticket of an adapter that declares get-ticket', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract({ keep: { ticket: ['get-ticket'] } }) })

      const res = await detect()

      expect(res.code).toBe(0)
      expect(res.stdout).toContain('Suggested Complexity')
      expect(adapterCalls(sandbox)).toEqual(['get-ticket 42'])
    })
  })

  // #1513 — the pull request commands read git, gh and the manifest, and work whatever tool holds the tickets. What they need is the code on GitHub.
  // Their three steps that read the board (the Epic check, the line a pull request targets, the release milestone gate) are left out, with a
  // notice naming each, only where there is nothing to ask: no ticket tool, or an adapter of another tool than github-projects that declares no
  // contract. A guard that cannot read is never skipped: an adapter whose contract cannot be read, one that is not installed, and any state of
  // the GitHub Projects adapter are refused as they were before the commands moved, with the same exit codes.
  describe('the pull request commands, which need the code on GitHub and no ticket tool (#1513)', () => {
    const prCalls = (s: Sandbox): string[] => readLog(s.prLogPath)
    const PR_COMMANDS: Array<[string, string[]]> = [
      ['create-pr', ['create-pr', '42', '--draft']],
      ['ready-pr', ['ready-pr', '42']],
      ['draft-pr', ['draft-pr', '42', '--pr', '7']],
      ['local-ci-gate', ['local-ci-gate', '42']]
    ]

    describe('with an adapter of another tool than github-projects that declares no contract', () => {
      beforeEach(async () => {
        sandbox = await buildSandbox({ capabilities: 'absent' })
      })

      it.each([
        ['create-pr', ['create-pr', '42', '--draft'], 'the aggregate Epic check and the line the pull request targets'],
        ['ready-pr', ['ready-pr', '42'], 'the aggregate Epic check and the release milestone gate'],
        ['draft-pr', ['draft-pr', '42', '--pr', '7'], 'the aggregate Epic check.'],
        ['local-ci-gate', ['local-ci-gate', '42'], 'the aggregate Epic check.']
      ])('runs %s, asks the adapter nothing but its contract, and names every step it skipped', async (command, args, skipped) => {
        const res = await runCli(args, sandbox)

        expect(res.code).toBe(0)
        expect(prCalls(sandbox)).toEqual([args.join(' ')])
        expect(readLog(sandbox.toolLogPath)).toEqual(['capabilities --json'])
        expect(res.stderr).toContain('so the board was not asked')
        expect(res.stderr).toContain("The 'linear' adapter declares no contract")
        expect(res.stderr).toContain(`${command} skips what reads it: ${skipped}`)
      })

      it('still refuses a move of a ticket, which a guard that reads the board would have to let through', async () => {
        const res = await runCli(['update-status', '42', 'In progress'], sandbox, { FAKE_LABELS: 'complexity: low' })

        expect(res.code).toBe(2)
        expect(prCalls(sandbox)).toEqual([])
        expect(adapterCalls(sandbox)).toEqual([])
      })
    })

    // A guard that cannot read is never skipped: these ran no pull request command before, and run none now
    describe.each([
      ['linear', 'an adapter whose `capabilities` prints text that is no contract', 'not-json' as Capabilities, 'declares a contract this workflow-cli.sh cannot read'],
      ['linear', 'an adapter of another contract version', { contract: 2, commands: CORE, optional: {} } as BoardContract, 'declares contract 2'],
      ['linear', 'an adapter of contract 999', { contract: 999, commands: [] } as unknown as BoardContract, 'declares contract 999'],
      ['github-projects', 'the GitHub Projects adapter of contract 999', { contract: 999, commands: [] } as unknown as BoardContract, 'declares contract 999'],
      ['github-projects', 'the GitHub Projects adapter whose `capabilities` prints text that is no contract', 'not-json' as Capabilities, 'declares a contract this workflow-cli.sh cannot read']
    ])('with %s: %s', (tool, _label, capabilities, why) => {
      beforeEach(async () => {
        sandbox = await buildSandbox({ tool, capabilities })
      })

      it.each(PR_COMMANDS)('refuses %s with exit 2, reaches neither the pull request script nor the adapter, and skips nothing', async (_command, args) => {
        const res = await runCli(args, sandbox)

        expect(res.code).toBe(2)
        expect(res.stderr).toContain(why)
        expect(res.stderr).not.toContain('skips what reads it')
        expect(prCalls(sandbox)).toEqual([])
        expect(adapterCalls(sandbox)).toEqual([])
      })
    })

    describe.each(['linear', 'github-projects'])('with %s, whose adapter is not installed', (tool) => {
      beforeEach(async () => {
        sandbox = await buildSandbox({ tool, capabilities: 'absent' })
        await rm(path.join(sandbox.dir, `.claude/skills/sf-tool-${tool}`), { recursive: true })
      })

      it.each(PR_COMMANDS)('refuses %s with exit 1, naming the tool, and reaches nothing', async (_command, args) => {
        const res = await runCli(args, sandbox)

        expect(res.code).toBe(1)
        expect(res.stderr).toContain(`Tool skill for '${tool}' not found`)
        expect(res.stderr).not.toContain('skips what reads it')
        expect(prCalls(sandbox)).toEqual([])
      })
    })

    describe('with the GitHub Projects adapter of a project refreshed in part (no `capabilities` command)', () => {
      beforeEach(async () => {
        sandbox = await buildSandbox({ tool: 'github-projects', capabilities: 'absent' })
      })

      // create-pr and ready-pr go on to read the milestone of the ticket through gh (the line, the release gate): their specs, which stub gh,
      // are workflow-cli.base-branch.spec.ts and workflow-cli.release-gate.spec.ts. Nothing here may reach the real GitHub.
      it.each(PR_COMMANDS.filter(([command]) => command === 'draft-pr' || command === 'local-ci-gate'))(
        'runs %s as it did, with the notice that the adapter is older, and asks the board',
        async (_command, args) => {
          const res = await runCli(args, sandbox)

          expect(res.code).toBe(0)
          expect(prCalls(sandbox)).toEqual([args.join(' ')])
          expect(res.stderr).toContain('predates the adapter contract')
          expect(res.stderr).not.toContain('skips what reads it')
          expect(readLog(sandbox.toolLogPath)).toContain('get-issue-type 42')
        }
      )
    })

    it('runs them with no ticket tool at all (workflow.tool: none), without a word about a board', async () => {
      sandbox = await buildSandbox({ tool: 'none', capabilities: 'absent' })

      const res = await runCli(['create-pr', '42', '--draft'], sandbox)

      expect(res.code).toBe(0)
      expect(prCalls(sandbox)).toEqual(['create-pr 42 --draft'])
      expect(res.stderr).not.toContain('board')
      expect(readLog(sandbox.toolLogPath)).toEqual([])
    })

    it('runs them for an adapter that declares its contract and no pull request capability, and asks it only for what the guards read', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract() })

      for (const args of [
        ['create-pr', '42', '--draft'],
        ['ready-pr', '42'],
        ['draft-pr', '42'],
        ['local-ci-gate', '42']
      ]) {
        const res = await runCli(args, sandbox)
        expect({ args, code: res.code }).toEqual({ args, code: 0 })
        expect(res.stderr).not.toContain('does not implement')
      }

      expect(prCalls(sandbox)).toEqual(['create-pr 42 --draft', 'ready-pr 42', 'draft-pr 42', 'local-ci-gate 42'])
      // the Epic check reads the type of the ticket, and the line of a pull request its labels: the board is asked, once its contract says it can answer
      expect(adapterCalls(sandbox).filter((call) => !call.startsWith('get-issue-type') && !call.startsWith('get-labels'))).toEqual([])
    })

    it('does not open a pull request for an aggregate Epic, for a board that can say what the ticket is', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract() })
      const adapter = path.join(sandbox.dir, '.claude/skills/sf-tool-linear/linear-cli.sh')
      writeFileSync(adapter, readFileSync(adapter, 'utf8').replace('get-issue-type) exit 1 ;;', `get-issue-type) printf '%s' '{"name":"sf-epic"}' ;;`))

      const res = await runCli(['create-pr', '42', '--draft'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain('aggregate Epic #42 owns no branch or pull request')
      expect(prCalls(sandbox)).toEqual([])
    })

    it.each([
      ['create-pr', ['create-pr', '42', '--draft']],
      ['ready-pr', ['ready-pr', '42']],
      ['draft-pr', ['draft-pr', '42']],
      ['local-ci-gate', ['local-ci-gate', '42']]
    ])('refuses %s, with exit 2 and nothing sent, when the code of the project is not on GitHub', async (_command, args) => {
      sandbox = await buildSandbox({ capabilities: coreContract(), origin: 'none' })

      const res = await runCli(args, sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain('needs the code on GitHub')
      expect(res.stderr).toContain('Nothing was sent to GitHub')
      expect(prCalls(sandbox)).toEqual([])
      expect(adapterCalls(sandbox)).toEqual([])
    })

    it('names the host of an origin that is not GitHub, and nothing else of it', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract(), origin: 'none' })
      setOrigin(sandbox.dir, 'https://token@gitlab.example.test/team/secret-project.git')

      const res = await runCli(['create-pr', '42', '--draft'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain('it is on gitlab.example.test')
      expect(res.stderr).not.toContain('token')
      expect(res.stderr).not.toContain('secret-project')
    })

    it('accepts the forms of a GitHub origin: scp-like, ssh with a port, and a host GH_HOST names', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract(), origin: 'none' })
      const origins: Array<[string, NodeJS.ProcessEnv]> = [
        ['git@github.com:team/project.git', {}],
        ['ssh://git@github.com:22/team/project', {}],
        ['https://GitHub.com/team/project', {}],
        ['git@ghe.example.test:team/project.git', { GH_HOST: 'ghe.example.test' }]
      ]
      execFileSync('git', ['init', '-q'], { cwd: sandbox.dir })
      for (const [url, env] of origins) {
        execFileSync('git', ['config', 'remote.origin.url', url], { cwd: sandbox.dir })

        const res = await runCli(['draft-pr', '42'], sandbox, env)

        expect({ url, code: res.code }).toEqual({ url, code: 0 })
      }
    })

    it('does not take a GitHub Enterprise Server host for GitHub unless GH_HOST names it', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract(), origin: 'none' })
      setOrigin(sandbox.dir, 'git@ghe.example.test:team/project.git')

      const res = await runCli(['draft-pr', '42'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain('it is on ghe.example.test')
    })

    it('reads the URL git uses, not the one that was configured: a GitHub URL that git rewrites to another host is no GitHub', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract(), origin: 'none' })
      setOrigin(sandbox.dir, 'https://github.com/team/project.git')
      execFileSync('git', ['config', 'url.https://mirror.example.test/.insteadOf', 'https://github.com/'], { cwd: sandbox.dir })

      const res = await runCli(['draft-pr', '42'], sandbox)

      expect(res.code).toBe(2)
      expect(res.stderr).toContain('it is on mirror.example.test')
      expect(prCalls(sandbox)).toEqual([])
    })

    it('takes an alias that git rewrites to a GitHub URL for GitHub: the URL git uses decides, whatever was configured', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract(), origin: 'none' })
      setOrigin(sandbox.dir, 'work:team/project')
      execFileSync('git', ['config', 'url.git@github.com:.insteadOf', 'work:'], { cwd: sandbox.dir })

      const res = await runCli(['draft-pr', '42'], sandbox)

      expect(res.code).toBe(0)
      expect(prCalls(sandbox)).toEqual(['draft-pr 42'])
    })

    it('keeps a project whose tickets are GitHub issues working, whatever its clone says of its origin', async () => {
      sandbox = await buildSandbox({ tool: 'github-projects', capabilities: declaredContract(), origin: 'none' })

      const res = await runCli(['ready-pr', '42'], sandbox)

      expect(res.code).toBe(0)
      expect(prCalls(sandbox)).toEqual(['ready-pr 42'])
    })

    it('gives the pull request script the arguments it was called with, untouched', async () => {
      sandbox = await buildSandbox({ capabilities: coreContract() })

      await runCli(['ready-pr', '42', '--head', 'feature/42-work'], sandbox)
      await runCli(['draft-pr', '42', '--pr', '123'], sandbox)

      expect(prCalls(sandbox)).toEqual(['ready-pr 42 --head feature/42-work', 'draft-pr 42 --pr 123'])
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
