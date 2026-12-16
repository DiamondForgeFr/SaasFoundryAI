import { execFile } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

const execFileP = promisify(execFile)

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const BOARD_CLI = path.resolve(REPO_ROOT, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
const WORKFLOW_CLI = path.resolve(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'

/**
 * #1455 — two kinds of ticket have no SRS page when they are created, and rule 8 asked the developer's `--bypass-srs`
 * for both: a ticket that drafts the SRS (`srs:new`, `srs:update`), and an internal harness task. `--drafting
 * <new|update>` and `--internal` are rule 8 cases of their own, not hatches. The sandbox lays the real board and workflow
 * CLIs out as a project carries them; its `gh` logs every call, creates issue 12 under parent 42, keeps the labels and
 * the body of the issue it created, and gives the labels back to `gh issue view --json labels`.
 */
async function buildSandbox(srs: object | undefined) {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-drafting-'))
  const binDir = path.join(dir, 'bin')
  const cacheDir = path.join(dir, 'cache')
  const logPath = path.join(dir, 'gh-calls.log')
  const labelsPath = path.join(dir, 'labels.txt')
  const bodyPath = path.join(dir, 'body.txt')
  await mkdir(binDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  await writeFile(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop' },
      ...(srs ? { tools: { srs } } : {})
    })
  )
  const shim = `#!/bin/bash
printf '%s\\n' "$*" >> '${logPath}'
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "project view") echo '{"id":"PVT_FAKE"}' ;;
  "project field-list") echo '{"fields":[{"id":"PVTSSF_FAKE","name":"Status","options":[{"id":"opt_backlog","name":"Backlog"}]}]}' ;;
  "project item-add") echo "PVTI_NEW" ;;
  "project item-edit") echo '{"id":"PVTI_NEW"}' ;;
  "label create") echo "" ;;
  "issue create")
    : > '${labelsPath}'
    while [ $# -gt 0 ]; do
      case "$1" in
        --label) printf '%s\\n' "$2" >> '${labelsPath}'; shift ;;
        --body) printf '%s' "$2" > '${bodyPath}'; shift ;;
      esac
      shift
    done
    echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
  "issue view")
    case "$*" in
      *"--json id"*) echo "I_FAKE" ;;
      *labels*) cat '${labelsPath}' 2>/dev/null ;;
      *milestone*) echo "" ;;
      *) echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
    esac ;;
  "api graphql")
    case "$*" in
      *addSubIssue*) echo '{"data":{"addSubIssue":{"issue":{"number":42,"title":"p"},"subIssue":{"number":12,"title":"c"}}}}' ;;
      *) echo '{"data":{"repository":{"issue":{"title":"T","state":"OPEN","projectItems":{"nodes":[]}}}}}' ;;
    esac ;;
  *) echo '{}' ;;
esac
`
  writeFileSync(path.join(binDir, 'gh'), shim)
  chmodSync(path.join(binDir, 'gh'), 0o755)
  // The workflow CLI routes its tool calls to the board CLI of the project
  for (const [from, to] of [
    [BOARD_CLI, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh'],
    [WORKFLOW_CLI, '.claude/skills/sf-workflow/workflow-cli.sh']
  ]) {
    await mkdir(path.dirname(path.join(dir, to)), { recursive: true })
    writeFileSync(path.join(dir, to), readFileSync(from))
    chmodSync(path.join(dir, to), 0o755)
  }
  return {
    dir,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, SF_CACHE_DIR: cacheDir, PWD: dir },
    log: (): string[] => (existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean) : []),
    labels: (): string[] => (existsSync(labelsPath) ? readFileSync(labelsPath, 'utf8').split('\n').filter(Boolean) : []),
    body: (): string => (existsSync(bodyPath) ? readFileSync(bodyPath, 'utf8') : ''),
    cleanup: () => rm(dir, { recursive: true, force: true })
  }
}

const SRS = { enabled: true, backend: 'notion' }

describe('github-projects-cli.sh — drafting tickets and internal tasks pass rule 8 without a hatch (#1455)', () => {
  let sandbox: Awaited<ReturnType<typeof buildSandbox>>

  afterEach(async () => {
    await sandbox.cleanup()
  })

  const run = async (script: string, args: string[]) => {
    try {
      const { stdout, stderr } = await execFileP(BASH, [path.join(sandbox.dir, script), ...args], { cwd: sandbox.dir, env: sandbox.env })
      return { stdout, stderr, code: 0 }
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; code?: number }
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code ?? 1 }
    }
  }
  const board = (args: string[]) => run('.claude/skills/sf-tool-github-projects/github-projects-cli.sh', args)
  const workflow = (args: string[]) => run('.claude/skills/sf-workflow/workflow-cli.sh', args)
  const created = (): boolean => sandbox.log().some((call) => call.startsWith('issue create'))
  const noHatch = (): boolean => !sandbox.log().some((call) => call.includes('--bypass-srs'))

  describe('--drafting <new|update>', () => {
    // AC-1
    it.each([
      [['create-ticket', 'task', 'Amend the export FRs', '--drafting', 'update'], 'srs:update', 'amends existing SRS pages'],
      [['create-ticket', 'task', 'Draft the import feature', '--drafting', 'new', '--complexity', 'medium'], 'srs:new', 'drafts a new SRS page'],
      [['create-subtask', '42', 'Draft the import FRs', '--type', 'task', '--drafting', 'new'], 'srs:new', 'drafts a new SRS page']
    ])('creates %j with its %s label and a body that says it drafts the SRS', async (args, label, what) => {
      sandbox = await buildSandbox(SRS)

      const result = await board(args)

      expect(result.code).toBe(0)
      expect(result.stderr).not.toContain('Rule 8')
      expect(result.stdout).toContain(`(rule 8: SRS drafting ticket, ${label}: it writes the SRS, so it needs no SRS page; the drafting guards apply)`)
      expect(sandbox.labels()).toEqual([label])
      expect(sandbox.body()).toContain(`> SRS drafting ticket (\`${label}\`): it ${what} and delivers no code.`)
      expect(sandbox.body()).toContain('transition-drafting')
      expect(noHatch()).toBe(true)
      // It is not an exempt kind either: nothing records srs-exempt on it
      expect(sandbox.log().some((call) => call.includes('srs-exempt'))).toBe(false)
    })

    it('passes whatever the exemption list says: the developer narrowed it to nothing', async () => {
      sandbox = await buildSandbox({ ...SRS, ticketGate: { exempt: [] } })

      const result = await board(['create-ticket', 'task', 'Amend the export FRs', '--drafting', 'update'])

      expect(result.code).toBe(0)
      expect(sandbox.labels()).toEqual(['srs:update'])
    })

    it('keeps the body the caller wrote, after the drafting note', async () => {
      sandbox = await buildSandbox(SRS)
      const bodyFile = path.join(sandbox.dir, 'body.md')
      writeFileSync(bodyFile, '## Objective\n\nRecord the CSV delimiter rule in FR-EXP-004.\n')

      const result = await board(['create-ticket', 'task', 'Amend the export FRs', '--drafting', 'update', '--body-file', bodyFile])

      expect(result.code).toBe(0)
      expect(sandbox.body().startsWith('> SRS drafting ticket (`srs:update`)')).toBe(true)
      expect(sandbox.body()).toContain('Record the CSV delimiter rule in FR-EXP-004.')
    })

    // AC-2 — the label is on the ticket from its creation, so the drafting guard of update-status reads it
    it.each([['AI testing'], ['In review']])('leaves the ticket under the drafting guard: update-status to %s is refused', async (target) => {
      sandbox = await buildSandbox(SRS)
      expect((await board(['create-ticket', 'task', 'Amend the export FRs', '--drafting', 'update'])).code).toBe(0)

      const moved = await workflow(['update-status', '12', target])

      expect(moved.code).toBe(2)
      expect(moved.stderr).toContain(`Ticket #12 carries 'srs:update' — the code-path transition to '${target}' is blocked.`)
      expect(moved.stderr).toContain('transition-drafting 12 <phase>')
    })

    it.each([
      [['create-ticket', 'story', 'Draft the import feature', '--drafting', 'new'], 'makes a task'],
      [['create-ticket', 'issue', 'Draft the import feature', '--drafting', 'new'], 'makes a task'],
      [['create-subtask', '42', 'Draft the import FRs', '--drafting', 'new'], 'makes a task'],
      [['create-ticket', 'task', 'Draft the import feature', '--drafting', 'drafting'], 'must be new'],
      [['create-ticket', 'task', 'Draft the import feature', '--drafting', 'new', '--internal'], 'two kinds of ticket'],
      [['create-ticket', 'task', 'Draft the import feature', '--drafting', 'new', '--bypass-srs', 'meta-srs-tooling'], 'needs no --bypass-srs']
    ])('refuses %j before creating anything (%s)', async (args, message) => {
      sandbox = await buildSandbox(SRS)

      const result = await board(args)

      expect(result.code).toBe(1)
      expect(result.stderr).toContain(message)
      expect(created()).toBe(false)
    })

    it('labels the ticket on a project without an SRS backend too', async () => {
      sandbox = await buildSandbox(undefined)

      const result = await board(['create-ticket', 'task', 'Draft the import feature', '--drafting', 'new'])

      expect(result.code).toBe(0)
      expect(sandbox.labels()).toEqual(['srs:new'])
    })
  })

  describe('--internal', () => {
    const exemption = 'issue comment 12 --body Created without an SRS source: `srs-exempt: internal-task`, a kind the SRS ticket gate of this project exempts (`sf srs ticket-gate status`).'

    // AC-3, exempt
    it.each([[['create-ticket', 'task', 'Bump the harness to 1.6.0', '--internal', '--complexity', 'low']], [['create-subtask', '42', 'Bump the harness to 1.6.0', '--type', 'task', '--internal']]])(
      'creates %j as an internal-task, with the internal label, while the gate exempts it',
      async (args) => {
        sandbox = await buildSandbox(SRS)

        const result = await board(args)

        expect(result.code).toBe(0)
        expect(result.stdout).toContain('(rule 8: srs-exempt: internal-task, no SRS page needed)')
        expect(sandbox.labels()).toEqual(['internal'])
        expect(sandbox.log()).toContain(exemption)
        expect(noHatch()).toBe(true)
        // The marker is not a nature label: nothing writes nature:* on the ticket
        expect(sandbox.log().some((call) => call.includes('nature:'))).toBe(false)
      }
    )

    // AC-3, not exempt
    it('is refused as today when the developer took internal-task out of the gate, naming sf srs ticket-gate', async () => {
      sandbox = await buildSandbox({ ...SRS, ticketGate: { exempt: ['bug'] } })

      const result = await board(['create-ticket', 'task', 'Bump the harness to 1.6.0', '--internal'])

      expect(result.code).toBe(2)
      expect(result.stderr).toContain('Rule 8: this project has SRS enabled')
      expect(result.stderr).toContain('This is a internal-task. Without an SRS page this project creates: bug (sf srs ticket-gate status).')
      expect(result.stderr).toContain('stop and ask the developer')
      expect(created()).toBe(false)
    })

    it.each([
      [['create-ticket', 'story', 'Export as CSV', '--internal'], 'makes a task'],
      [['create-ticket', 'task', 'Export as CSV', '--internal', '--nature', 'user-facing'], 'contradicts --nature user-facing'],
      [['create-ticket', 'task', 'Bump the harness', '--internal', '--bypass-srs', 'meta-srs-tooling'], 'needs no --bypass-srs']
    ])('refuses %j before creating anything (%s)', async (args, message) => {
      sandbox = await buildSandbox(SRS)

      const result = await board(args)

      expect(result.code).toBe(1)
      expect(result.stderr).toContain(message)
      expect(created()).toBe(false)
    })
  })

  // AC-4
  describe('a user-facing feature without an SRS source', () => {
    it.each([[['create-ticket', 'story', 'Export the project list as CSV']], [['create-ticket', 'task', 'Add a settings page']]])(
      'is still refused: %j, and the refusal names the two cases an agent may use',
      async (args) => {
        sandbox = await buildSandbox(SRS)

        const result = await board(args)

        expect(result.code).toBe(2)
        expect(result.stderr).toContain('Rule 8: this project has SRS enabled (tools.srs.backend=notion)')
        expect(result.stderr).toContain('an internal task is a task with --internal')
        expect(result.stderr).toContain('is a task with --drafting <new|update>: it needs no SRS page')
        expect(created()).toBe(false)
      }
    )
  })
})
