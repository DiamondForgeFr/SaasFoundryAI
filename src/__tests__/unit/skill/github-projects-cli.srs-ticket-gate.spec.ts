import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { installCreationScripts } from '../../helpers/creation-scripts'

const execFileP = promisify(execFile)

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const RULES = path.join(REPO_ROOT, '.claude/skills/sf-workflow/ticket-rules.sh')
const TEMPLATE_RULES = path.join(REPO_ROOT, 'scaffolds/skills-templates/workflow/ticket-rules.sh')
const BASH = '/bin/bash'

/**
 * #1380 — the SRS ticket gate (rule 8) refused every ticket of an SRS project, a bug and a harness upgrade included.
 * A ticket that maps to no SRS page now passes when the project exempts its kind (default: bug, internal-task), and
 * the kind is recorded on the ticket. The sandbox's `gh` logs every call and creates issue 12 under parent 42.
 *
 * #1543 — the gate is the workflow's: it is applied by `workflow-cli.sh` (ticket-rules.sh) before the board adapter, which records the
 * kind. The sandbox lays the three real files out as a project carries them, and every creation goes through the workflow script.
 */
async function buildSandbox(srs: object | undefined): Promise<{ dir: string; env: NodeJS.ProcessEnv; logPath: string; workflow: string; cleanup: () => Promise<void> }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-srs-gate-'))
  const { workflow } = installCreationScripts(dir)
  const binDir = path.join(dir, 'bin')
  const cacheDir = path.join(dir, 'cache')
  const logPath = path.join(dir, 'gh-calls.log')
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
  "issue create") echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
  "issue view")
    case "$*" in
      *"--json id"*) echo "I_FAKE" ;;
      *milestone* | *labels*) echo "" ;;
      *) echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
    esac ;;
  "api repos/FakeOrg/FakeRepo/issues/42") echo "" ;;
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
  return {
    dir,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, SF_CACHE_DIR: cacheDir, PWD: dir },
    logPath,
    workflow,
    cleanup: () => rm(dir, { recursive: true, force: true })
  }
}

const SRS = { enabled: true, backend: 'notion' }

it('ships the gate in the template and the dogfood copy alike', () => {
  expect(readFileSync(RULES, 'utf8')).toBe(readFileSync(TEMPLATE_RULES, 'utf8'))
})

describe('workflow-cli.sh — the SRS ticket gate exempts bugs and internal tasks (#1380, #1543)', () => {
  let sandbox: Awaited<ReturnType<typeof buildSandbox>>

  afterEach(async () => {
    await sandbox.cleanup()
  })

  const run = async (args: string[]) => {
    try {
      const { stdout, stderr } = await execFileP(BASH, [sandbox.workflow, ...args], { cwd: sandbox.dir, env: sandbox.env })
      return { stdout, stderr, code: 0 }
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; code?: number }
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code ?? 1 }
    }
  }
  const log = (): string[] => {
    try {
      return readFileSync(sandbox.logPath, 'utf8').split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  const created = (): boolean => log().some((call) => call.startsWith('issue create'))
  const exemption = (kind: string): string =>
    `issue comment 12 --body Created without an SRS source: \`srs-exempt: ${kind}\`, a kind the SRS ticket gate of this project exempts (\`sf srs ticket-gate status\`).`

  it.each([
    [['create-ticket', 'issue', 'Login fails on Safari'], 'bug'],
    [['create-ticket', 'task', 'Login fails on Safari', '--complexity', 'bug'], 'bug'],
    [['create-ticket', 'task', 'Upgrade the harness to 1.4.0', '--nature', 'internal', '--complexity', 'low'], 'internal-task'],
    [['create-subtask', '42', 'Fix the parser crash', '--type', 'issue'], 'bug']
  ])('creates %j without a hatch and records srs-exempt: %s on it', async (args, kind) => {
    sandbox = await buildSandbox(SRS)

    const result = await run(args)

    expect(result.code).toBe(0)
    expect(result.stderr).not.toContain('Rule 8')
    expect(result.stdout).toContain(`(rule 8: srs-exempt: ${kind}, no SRS page needed)`)
    expect(log()).toContain(exemption(kind))
    expect(log().some((call) => call.includes('--bypass-srs'))).toBe(false)
  })

  it.each([
    [['create-ticket', 'story', 'Export the project list as CSV'], 'story'],
    [['create-ticket', 'task', 'Add a settings page'], 'task'],
    [['create-subtask', '42', 'Export the project list as CSV'], 'story'],
    [['create-subtask', '42', 'Wire the export', '--type', 'task'], 'task'],
    [['create-epic', 'Exports - v1'], 'epic']
  ])('still refuses %j (a %s) with the rule 8 message, before creating anything', async (args, kind) => {
    sandbox = await buildSandbox(SRS)

    const result = await run(args)

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('Rule 8: this project has SRS enabled (tools.srs.backend=notion)')
    expect(result.stderr).toContain(`This is a ${kind}. Without an SRS page this project creates: bug, internal-task (sf srs ticket-gate status).`)
    // The hatch is the developer's: the refusal names it, and never prints a command that applies it
    expect(result.stderr).toContain('stop and ask the developer')
    expect(result.stderr).not.toMatch(/--bypass-srs "<reason>"/)
    expect(created()).toBe(false)
  })

  it('follows the developer narrowing the exemptions: a bug is refused once only internal tasks pass', async () => {
    sandbox = await buildSandbox({ ...SRS, ticketGate: { exempt: ['internal-task'] } })

    const bug = await run(['create-ticket', 'issue', 'Login fails on Safari'])
    expect(bug.code).toBe(2)
    expect(bug.stderr).toContain('This is a bug. Without an SRS page this project creates: internal-task')
    expect(created()).toBe(false)

    const internal = await run(['create-ticket', 'task', 'Bump the dependencies', '--nature', 'internal'])
    expect(internal.code).toBe(0)
    expect(log()).toContain(exemption('internal-task'))
  })

  it('exempts nothing when the developer narrowed the list to none', async () => {
    sandbox = await buildSandbox({ ...SRS, ticketGate: { exempt: [] } })

    const result = await run(['create-ticket', 'issue', 'Login fails on Safari'])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('Without an SRS page this project creates: nothing')
  })

  it('follows the developer widening the exemptions to any task', async () => {
    sandbox = await buildSandbox({ ...SRS, ticketGate: { exempt: ['bug', 'internal-task', 'task'] } })

    const result = await run(['create-subtask', '42', 'Wire the export', '--type', 'task'])

    expect(result.code).toBe(0)
    expect(log()).toContain(exemption('task'))
  })

  it('fails closed on an exemption list it cannot read', async () => {
    sandbox = await buildSandbox({ ...SRS, ticketGate: { exempt: 'bug' } })

    const result = await run(['create-ticket', 'issue', 'Login fails on Safari'])

    expect(result.code).toBe(2)
    expect(created()).toBe(false)
  })

  it('records the developer hatch, not an exemption, when both apply', async () => {
    sandbox = await buildSandbox(SRS)

    const result = await run(['create-ticket', 'issue', 'Login fails on Safari', '--bypass-srs', 'bug-ticket'])

    expect(result.code).toBe(0)
    expect(log()).toContain('issue comment 12 --body Created without an SRS source (`--bypass-srs`). Reason: bug-ticket')
    expect(log().some((call) => call.includes('srs-exempt'))).toBe(false)
  })

  it('records nothing on a project without an SRS backend', async () => {
    sandbox = await buildSandbox(undefined)

    const result = await run(['create-ticket', 'issue', 'Login fails on Safari'])

    expect(result.code).toBe(0)
    expect(log().some((call) => call.startsWith('issue comment'))).toBe(false)
  })
})
