import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { installCreationScripts } from '../../helpers/creation-scripts'

const execFileP = promisify(execFile)

const BASH = '/bin/bash'

/**
 * A sandbox whose `gh` logs every call and knows one board (42, Backlog / In progress),
 * one milestone (v1.0.1) and creates issue 12. FAKE_CREATE_FAILS makes `issue create` fail,
 * FAKE_NATURE_FAILS makes the nature label step fail. The workflow script and the board
 * adapter are laid out as a project carries them: a creation goes through workflow-cli.sh (#1543).
 */
async function buildSandbox(manifest: object = {}): Promise<{ dir: string; env: NodeJS.ProcessEnv; logPath: string; workflow: string; board: string; cleanup: () => Promise<void> }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-gh-create-ticket-'))
  const binDir = path.join(dir, 'bin')
  const cacheDir = path.join(dir, 'cache')
  const logPath = path.join(dir, 'gh-calls.log')
  await mkdir(binDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  const { workflow, board } = installCreationScripts(dir)
  await writeFile(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({ workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop' }, ...manifest })
  )

  const shim = `#!/bin/bash
printf '%s\\n' "$*" >> '${logPath}'
case "$1 $2" in
  "repo view") echo "FakeOrg/FakeRepo" ;;
  "project view") echo '{"id":"PVT_FAKE"}' ;;
  "project field-list") echo '{"fields":[{"id":"PVTSSF_FAKE","name":"Status","options":[{"id":"opt_backlog","name":"Backlog"},{"id":"opt_ip","name":"In progress"}]}]}' ;;
  "project item-add") echo "PVTI_NEW" ;;
  "project item-edit") echo '{"id":"PVTI_NEW"}' ;;
  "issue create")
    [ -n "$FAKE_CREATE_FAILS" ] && exit 1
    echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
  "issue view")
    case "$*" in
      # What the workflow reads back after it posted the brainstorm record of a spike (#1529)
      *comments*) jq -n --rawfile body '${dir}/comment.md' '{number: 12, title: "T", body: "", state: "OPEN", url: "u", labels: [], comments: [{body: $body, authorAssociation: "OWNER"}]}' ;;
      *labels*) echo "" ;;
      *) echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
    esac ;;
  "issue comment") [ "$4" != --body-file ] || cp "$5" '${dir}/comment.md' ;;
  "issue edit")
    [ -n "$FAKE_NATURE_FAILS" ] && case "$*" in *nature:*) exit 1 ;; esac
    echo "https://github.com/FakeOrg/FakeRepo/issues/12" ;;
  "api graphql")
    case "$*" in
      *"issueTypes(first"*)
        [ -n "$FAKE_TYPES_FAIL" ] && exit 1
        printf '{"data":{"organization":{"issueTypes":{"nodes":%s}}}}' "\${FAKE_ORG_TYPES:-[]}" ;;
      *updateIssueIssueType*)
        [ -n "$FAKE_ASSIGN_FAILS" ] && exit 1
        echo '{"data":{"updateIssueIssueType":{"issue":{"number":12,"issueType":{"name":"sf-spike"}}}}}' ;;
      *) echo '{"data":{"repository":{"issue":{"title":"T","state":"OPEN","projectItems":{"nodes":[]}}}}}' ;;
    esac ;;
  "api repos/FakeOrg/FakeRepo/milestones?state=all&per_page=100") echo '[{"number":3,"title":"v1.0.1"}]' ;;
  # The milestone PATCH, already through its --jq: the issue and milestone GitHub confirms
  "api repos/FakeOrg/FakeRepo/issues/12") echo "12 3" ;;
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
    board,
    cleanup: () => rm(dir, { recursive: true, force: true })
  }
}

const calls = (logPath: string): string[] => {
  try {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

// #832 — the first ticket of a project had no guarded path: `gh issue create`, then the
// board, the type and the labels by hand, outside the CLI every later command relies on
describe('workflow-cli.sh create-ticket', () => {
  let sandbox: Awaited<ReturnType<typeof buildSandbox>>

  afterEach(async () => {
    await sandbox.cleanup()
  })

  const run = async (args: string[], env: NodeJS.ProcessEnv = {}, cli = sandbox.workflow) => {
    try {
      const { stdout, stderr } = await execFileP(BASH, [cli, 'create-ticket', ...args], { cwd: sandbox.dir, env: { ...sandbox.env, ...env } })
      return { stdout, stderr, code: 0 }
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; code?: number }
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code ?? 1 }
    }
  }

  it('creates the ticket on the board in Backlog, with its complexity, nature and milestone', async () => {
    sandbox = await buildSandbox()
    await writeFile(path.join(sandbox.dir, 'body.md'), '## Problem\n\nThe repository is empty.\n')

    const result = await run(['task', 'Bootstrap the repository', '--body-file', 'body.md', '--complexity', 'low', '--nature', 'internal', '--milestone', 'v1.0.1'])

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('✓ Ticket #12 created')
    const log = calls(sandbox.logPath)
    expect(log).toContain('issue create --title Bootstrap the repository --body-file body.md')
    expect(log.find((call) => call.startsWith('project item-edit'))).toContain('--single-select-option-id opt_backlog')
    expect(log).toContain('issue edit 12 --add-label complexity: low')
    expect(log).toContain('issue edit 12 --add-label nature:internal')
    expect(log.some((line) => line.startsWith('api repos/FakeOrg/FakeRepo/issues/12 -X PATCH -F milestone=3'))).toBe(true)
  })

  it('renders the type skeleton without a body file, and adds no optional label', async () => {
    sandbox = await buildSandbox()

    const result = await run(['story', 'Show the version'])

    expect(result.code).toBe(0)
    const create = calls(sandbox.logPath).find((call) => call.startsWith('issue create'))
    expect(create).toContain('--title Show the version --body')
    expect(calls(sandbox.logPath).some((call) => call.includes('--add-label'))).toBe(false)
  })

  it.each([
    [['epic', 'A grouper'], 'use create-epic'],
    [['story', 'T', '--complexity', 'huge'], '--complexity must be one of'],
    [['story', 'T', '--nature', 'bundled-pr'], 'use create-subtask'],
    [['story', 'T', '--body-file', 'missing.md'], 'does not exist'],
    [['story', 'T', '--frobnicate'], "unknown create-ticket option '--frobnicate'"],
    [['story'], 'Usage:']
  ])('refuses %j before creating anything', async (args, message) => {
    sandbox = await buildSandbox()

    const result = await run(args)

    expect(result.code).not.toBe(0)
    expect(result.stdout + result.stderr).toContain(message)
    expect(calls(sandbox.logPath).some((call) => call.startsWith('issue create'))).toBe(false)
  })

  it('applies Rule 8 on an SRS-enabled project, and accepts an explicit bypass', async () => {
    sandbox = await buildSandbox({ tools: { srs: { enabled: true, backend: 'notion' } } })

    const refused = await run(['task', 'Bootstrap the repository'])
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain('Rule 8')
    expect(calls(sandbox.logPath).some((call) => call.startsWith('issue create'))).toBe(false)

    const bypassed = await run(['task', 'Bootstrap the repository', '--bypass-srs', 'first commit of an empty repository'])
    expect(bypassed.code).toBe(0)
    expect(bypassed.stdout).toContain('bypassing rule 8')
  })

  it('reports that nothing exists when the issue cannot be created', async () => {
    sandbox = await buildSandbox()

    const result = await run(['task', 'T'], { FAKE_CREATE_FAILS: '1' })

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Nothing was created')
    expect(calls(sandbox.logPath).some((call) => call.startsWith('project item-add'))).toBe(false)
  })

  it('names the step to finish when a later step fails', async () => {
    sandbox = await buildSandbox()

    const result = await run(['task', 'T', '--milestone', 'v9.9.9'])

    expect(result.code).toBe(1)
    expect(result.stdout).toContain('✓ Ticket #12 created')
    expect(result.stderr).toContain('Ticket #12 exists, but these steps failed')
    expect(result.stderr).toContain('milestone assign 12 "v9.9.9"')
  })

  // #1106 — a nature label decides whether the ticket skips Human Testing: when it cannot be applied, the
  // failure names the ticket and sends the agent to the developer, and prints no command that relabels it
  it('asks the developer for a nature label that could not be applied, without printing a relabel command', async () => {
    sandbox = await buildSandbox()

    const result = await run(['task', 'T', '--nature', 'internal'], { FAKE_NATURE_FAILS: '1' })

    expect(result.code).toBe(1)
    expect(result.stdout).toContain('✓ Ticket #12 created')
    expect(result.stderr).toContain('Ticket #12 exists, but one step failed')
    expect(result.stderr).toContain('nature:internal could not be applied to #12: ask the developer to add the label')
    expect(result.stderr).not.toContain('gh issue edit')
    expect(result.stderr).not.toContain('--add-label')
  })

  it('keeps the commands of the other failed steps next to the nature warning', async () => {
    sandbox = await buildSandbox()

    const result = await run(['task', 'T', '--nature', 'internal', '--milestone', 'v9.9.9'], { FAKE_NATURE_FAILS: '1' })

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('these steps failed')
    expect(result.stderr).toContain('milestone assign 12 "v9.9.9"')
    expect(result.stderr).toContain('nature:internal could not be applied to #12')
    expect(result.stderr).not.toContain('--add-label')
  })

  // #1543 — the board adapter writes the board and nothing else: a creation that skipped the rules is refused, and names the way in
  it('is refused by the board adapter when it did not come through workflow-cli.sh', async () => {
    sandbox = await buildSandbox()

    const result = await run(['task', 'Bootstrap the repository'], {}, sandbox.board)

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('create-ticket is not run on the board script')
    expect(result.stderr).toContain('Run: .claude/skills/sf-workflow/workflow-cli.sh create-ticket task Bootstrap\\ the\\ repository')
    expect(calls(sandbox.logPath).some((call) => call.startsWith('issue create'))).toBe(false)
  })
})

// FR-SPIKE-001 (#1528): create-ticket spike gives a ticket of type sf-spike
describe('workflow-cli.sh create-ticket spike', () => {
  let sandbox: Awaited<ReturnType<typeof buildSandbox>>

  const manifest = (names: string[], extra: object = {}) => ({
    workflow: { tool: 'github-projects', projectUrl: 'https://github.com/orgs/FakeOrg/projects/42', workingBranch: 'develop', issueTypes: names.map((name) => ({ name })) },
    ...extra
  })
  const DECLARED = ['sf-epic', 'sf-story', 'sf-task', 'sf-issue', 'sf-spike']
  const ORG_TYPES = JSON.stringify([{ id: 'IT_K', name: 'sf-spike' }])

  afterEach(async () => {
    await sandbox.cleanup()
  })

  const run = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
    try {
      const { stdout, stderr } = await execFileP(BASH, [sandbox.workflow, 'create-ticket', ...args], { cwd: sandbox.dir, env: { ...sandbox.env, FAKE_ORG_TYPES: ORG_TYPES, ...env } })
      return { stdout, stderr, code: 0 }
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; code?: number }
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code ?? 1 }
    }
  }
  const created = () => calls(sandbox.logPath).some((call) => call.startsWith('issue create'))

  // A spike is where an SRS comes from: rule 8 lets it through with no hatch
  it('creates a spike typed sf-spike on an SRS project, without --bypass-srs', async () => {
    sandbox = await buildSandbox(manifest(DECLARED, { tools: { srs: { enabled: true, backend: 'notion' } } }))

    const result = await run(['spike', 'Offline mode'])

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('✓ Ticket #12 created')
    expect(result.stdout).toContain("→ type 'sf-spike'")
    expect(result.stdout).not.toContain('bypassing')
    expect(calls(sandbox.logPath).join('\n')).toContain('## Idea')
  })

  it('creates nothing on a project whose issue types have no sf-spike, and says how to add it', async () => {
    sandbox = await buildSandbox(manifest(DECLARED.slice(0, 4)))

    const result = await run(['spike', 'Offline mode'])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('sf-spike is not in workflow.issueTypes')
    expect(created()).toBe(false)
  })

  it('creates nothing while the organisation lacks the type, and names ensure-issue-types', async () => {
    sandbox = await buildSandbox(manifest(DECLARED))

    const result = await run(['spike', 'Offline mode'], { FAKE_ORG_TYPES: '[]' })

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ensure-issue-types')
    expect(created()).toBe(false)
  })

  // An organisation that cannot be asked is not one that lacks the type: nobody is told to create it organisation-wide
  it('tells a failed read of the issue types apart from a missing type', async () => {
    sandbox = await buildSandbox(manifest(DECLARED))

    const result = await run(['spike', 'Offline mode'], { FAKE_TYPES_FAIL: '1' })

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('could not be read')
    expect(result.stderr).not.toContain('ensure-issue-types')
    expect(created()).toBe(false)
  })

  // Without its type the ticket is no spike: unlike the other types, a failed assignment is a failed step
  it('reports a spike whose type could not be assigned', async () => {
    sandbox = await buildSandbox(manifest(DECLARED))

    const result = await run(['spike', 'Offline mode'], { FAKE_ASSIGN_FAILS: '1' })

    expect(result.code).toBe(1)
    // #1588: the type command does not give this type by hand, the conversion does
    expect(result.stderr).toContain('workflow-cli.sh spike convert 12 --reason "')
  })

  // A spike retyped later has no SRS page: the ticket keeps the trace of why, as an exempt bug does
  it.each([{}, { FAKE_ASSIGN_FAILS: '1' }])('records srs-exempt: spike on the ticket of an SRS project (%j)', async (env) => {
    sandbox = await buildSandbox(manifest(DECLARED, { tools: { srs: { enabled: true, backend: 'notion' } } }))

    await run(['spike', 'Offline mode'], env)

    expect(calls(sandbox.logPath).filter((call) => call.startsWith('issue comment 12') && call.includes('`srs-exempt: spike`'))).toHaveLength(1)
  })

  // Like the other kinds, a ticket the developer let through by the hatch records the hatch alone
  it('records the bypass only, on a spike created with --bypass-srs', async () => {
    sandbox = await buildSandbox(manifest(DECLARED, { tools: { srs: { enabled: true, backend: 'notion' } } }))

    const result = await run(['spike', 'Offline mode', '--bypass-srs', 'no page yet'])

    expect(result.code).toBe(0)
    const comments = calls(sandbox.logPath).filter((call) => call.startsWith('issue comment 12'))
    // The bypass, then the brainstorm record (#1529)
    expect(comments).toHaveLength(2)
    expect(comments[0]).toContain('--bypass-srs')
    expect(comments[1]).toContain('--body-file')
    expect(comments.join('\n')).not.toContain('srs-exempt')
  })

  it('refuses a nature on a spike: it delivers nothing', async () => {
    sandbox = await buildSandbox(manifest(DECLARED))

    const result = await run(['spike', 'Offline mode', '--nature', 'internal'])

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('a spike delivers nothing')
    expect(created()).toBe(false)
  })
})
