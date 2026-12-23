import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { installWorkflowWithPrStub } from '../../helpers/pr-script-stub'

const execFileP = promisify(execFile)

const BASH = '/bin/bash'

// The PR-existence guard blocks `update-status N "In review"` when no open PR
// is found for the ticket. `In Review` without a PR is a board lie: the entry
// condition for that status (per statuses/6-in-review.md) is "Create the PR".
// We codified the rule in the CLI itself because the agent kept moving bundled
// children to In Review even though their PR lives at the delivery-parent level — surfaced
// by the user as "j'ai l'impression du demande souvent de review des ticket
// sans PR associé".

interface SandboxOptions {
  branchNaming?: Record<string, string>
  ghExitCode?: number
  natureLabel?: 'internal' | 'user-facing' | 'bundled-pr' | null
  currentStatus?: string
  issueType?: string
  prTargetBranch?: string
}

async function buildSandbox(
  prListPayload: string,
  options: SandboxOptions = {}
): Promise<{
  dir: string
  cli: string
  env: NodeJS.ProcessEnv
  toolLogPath: string
  ghLogPath: string
  cleanup: () => Promise<void>
}> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-prexist-'))
  const toolDir = path.join(dir, '.claude/skills/sf-tool-github-projects')
  const binDir = path.join(dir, 'bin')
  const toolLogPath = path.join(dir, 'tool-calls.log')
  const ghLogPath = path.join(dir, 'gh-calls.log')
  await mkdir(toolDir, { recursive: true })
  await mkdir(binDir, { recursive: true })

  await writeFile(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: {
        tool: 'github-projects',
        projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
        workingBranch: 'develop',
        prTargetBranch: options.prTargetBranch ?? 'develop',
        releaseBranch: 'master',
        branchNaming: options.branchNaming ?? {
          feature: 'feature/{N}-{description}',
          fix: 'fix/{N}-{description}',
          release: 'rc-{version}'
        }
      }
    })
  )

  // Tool CLI shim — emits a complexity label (so complexity guard never trips)
  // plus an optional nature label (so we can probe the nature × pr-existence
  // interaction). `status` returns the simulated current board status.
  const labels = ['complexity: low']
  if (options.natureLabel) labels.push(`nature:${options.natureLabel}`)
  const labelsBlock = labels.map((l) => `printf '%s\\n' '${l}'`).join('\n    ')
  const currentStatus = options.currentStatus ?? 'AI Testing'

  const toolShim = `#!/bin/bash
printf '%s\\n' "$*" >> '${toolLogPath}'
case "$1" in
  get-labels)
    ${labelsBlock}
    ;;
  list-incomplete-children)
    printf '%s' '[]'
    ;;
  get-parent)
    printf '%s' '{"number":7}'
    ;;
  get-issue-type)
    printf '%s' '{"name":"${options.issueType ?? 'sf-task'}"}'
    ;;
  status)
    printf 'Status: %s\\n' "${currentStatus}"
    ;;
  update-status)
    echo "✓ Ticket #$2 → $3"
    ;;
  *)
    exit 0
    ;;
esac
`
  const toolPath = path.join(toolDir, 'github-projects-cli.sh')
  writeFileSync(toolPath, toolShim)
  chmodSync(toolPath, 0o755)

  const exitCode = options.ghExitCode ?? 0
  const escaped = prListPayload.replace(/'/g, "'\\''")
  const ghShim = `#!/bin/bash
printf '%s\\n' "$*" >> '${ghLogPath}'
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  if [ "${exitCode}" -ne 0 ]; then
    echo "gh: simulated failure" >&2
    exit ${exitCode}
  fi
  printf '%s' '${escaped}'
  exit 0
fi
if [ \"$1\" = api ]; then
  printf '%s' '{\"data\":{\"repository\":{\"issue\":{\"issueType\":{\"name\":\"${options.issueType ?? 'sf-story'}\"}}}}}'
fi
exit 0
`
  const ghPath = path.join(binDir, 'gh')
  writeFileSync(ghPath, ghShim)
  chmodSync(ghPath, 0o755)

  // The local CI gate of the move to Human testing is a command of the pull request script (#1513), which the workflow script routes to: a
  // stub that answers green and logs its call next to the tool's
  const { cli } = installWorkflowWithPrStub(dir, { logPath: toolLogPath })

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PWD: dir,
    PATH: `${binDir}:${process.env.PATH ?? ''}`
  }
  return { dir, cli, env, toolLogPath, ghLogPath, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

async function runCli(args: string[], sandbox: { dir: string; cli: string; env: NodeJS.ProcessEnv }, envOverrides: NodeJS.ProcessEnv = {}) {
  try {
    const { stdout, stderr } = await execFileP(BASH, [sandbox.cli, ...args], {
      cwd: sandbox.dir,
      env: { ...sandbox.env, ...envOverrides }
    })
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

describe('sf-workflow CLI — PR-existence guard (→ In Review)', () => {
  let sandbox: Awaited<ReturnType<typeof buildSandbox>>

  afterEach(async () => {
    if (sandbox) await sandbox.cleanup()
  })

  it('blocks "In review" when no open PR matches the ticket branch', async () => {
    sandbox = await buildSandbox('[{"number":999,"isDraft":false,"headRefName":"feature/77-other-ticket"}]', { natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('has no open PR')
    expect(res.stderr).toContain("cannot transition to 'In Review'")
    expect(res.stderr).not.toContain('SF_WORKFLOW_BYPASS_')
    expect(res.stderr).toContain('ask the developer')
    expect(res.stderr).toContain('create-pr 42 --draft')
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls).toEqual([])
  })

  // #864 — manifests from before #480 kept feature/{name}: the guard must name the cause.
  it('names the branch patterns when none of them can identify the ticket', async () => {
    sandbox = await buildSandbox('[{"number":555,"isDraft":false,"headRefName":"feature/42-add-stuff","baseRefName":"develop"}]', {
      natureLabel: 'internal',
      branchNaming: { feature: 'feature/{name}', fix: 'fix/{name}', release: 'rc-{version}' }
    })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('has no open PR')
    expect(res.stderr).toContain('workflow.branchNaming.feature and .fix in .saasfoundry.json carry no ticket placeholder')
    expect(res.stderr).toContain('manifest migration 004')
  })

  it('does not blame the branch patterns when they can identify the ticket', async () => {
    sandbox = await buildSandbox('[]', { natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.stderr).not.toContain('workflow.branchNaming')
  })

  it('blocks "In review" when the open-PR list is empty', async () => {
    sandbox = await buildSandbox('[]', { natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('has no open PR')
  })

  it('allows "In review" when a matching open PR exists (feature/<N>-…)', async () => {
    sandbox = await buildSandbox('[{"number":555,"isDraft":false,"headRefName":"feature/42-add-stuff","baseRefName":"develop"}]', { natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(0)
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls).toHaveLength(1)
  })

  it('allows "In review" when a matching open PR exists (fix/<N>-…)', async () => {
    sandbox = await buildSandbox('[{"number":556,"isDraft":false,"headRefName":"fix/42-broken","baseRefName":"develop"}]', { natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(0)
  })

  // #1093 — one PR delivers several tickets: each ticket it resolves finds it.
  describe('a pull request that resolves several tickets (#1093)', () => {
    const bundle = (changes: Record<string, unknown> = {}) =>
      JSON.stringify([
        {
          number: 178,
          isDraft: true,
          isCrossRepository: false,
          headRefName: 'feature/170-five-stories',
          baseRefName: 'develop',
          body: 'Stories\n\nResolves #170\nResolves #42\n',
          closingIssuesReferences: [],
          ...changes
        }
      ])

    it('finds it for a ticket named on one of its Resolves lines', async () => {
      sandbox = await buildSandbox(bundle())
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
      expect(res.code).toBe(0)
      expect(readLog(sandbox.toolLogPath)).toContain('update-status 42 Human testing')
    })

    it('finds it for a ticket GitHub links in its closing references', async () => {
      sandbox = await buildSandbox(bundle({ body: 'Stories', closingIssuesReferences: [{ number: 170 }, { number: 42 }] }))
      expect((await runCli(['update-status', '42', 'Human testing'], sandbox)).code).toBe(0)
    })

    it('prefers the ticket branch own pull request over a pull request that also resolves it', async () => {
      const prs = JSON.parse(bundle()) as object[]
      sandbox = await buildSandbox(
        JSON.stringify([...prs, { number: 555, isDraft: true, isCrossRepository: false, headRefName: 'feature/42-own', baseRefName: 'develop', body: '', closingIssuesReferences: [] }])
      )
      expect((await runCli(['update-status', '42', 'Human testing'], sandbox)).code).toBe(0)
    })

    it.each([
      ['comes from a fork', { isCrossRepository: true }],
      ['targets another branch', { baseRefName: 'master' }],
      ['only mentions the ticket', { body: 'Resolves #170\nSee #42' }],
      ['is a release branch', { headRefName: 'rc-1.1.1' }]
    ])('ignores a pull request that %s', async (_label, changes) => {
      sandbox = await buildSandbox(bundle(changes))
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('has no open PR')
      expect(res.stderr).toContain("reads exactly 'Resolves #42'")
    })

    // #1403 — several open pull requests are a legitimate shape: each one is checked
    it('accepts two pull requests that both resolve it when both are in the state the move asks for', async () => {
      const prs = JSON.parse(bundle()) as object[]
      sandbox = await buildSandbox(JSON.stringify([...prs, { ...(prs[0] as object), number: 179, headRefName: 'feature/171-more' }]))
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
      expect(res.code).toBe(0)
      expect(readLog(sandbox.toolLogPath)).toContain('update-status 42 Human testing')
    })

    it('refuses two pull requests that both resolve it when one is not in that state, naming it', async () => {
      const prs = JSON.parse(bundle()) as object[]
      sandbox = await buildSandbox(JSON.stringify([...prs, { ...(prs[0] as object), number: 179, isDraft: false, headRefName: 'feature/171-more' }]))
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('Not a draft: #179 (feature/171-more)')
      expect(res.stderr).not.toContain('#178')
    })
  })

  // #1280 — a pull request stacked on another ticket's branch (or into a work stream) targets that branch, not the
  // delivery branch. The ticket is found by its head branch, whatever the base is.
  describe('a pull request stacked on another branch (#1280)', () => {
    const stacked = (changes: Record<string, unknown> = {}) =>
      JSON.stringify([{ number: 555, isDraft: false, isCrossRepository: false, headRefName: 'feature/42-add-stuff', baseRefName: 'feature/41-parent', body: '', ...changes }])

    it.each([
      ['another ticket branch', 'feature/41-parent'],
      ['a fix branch of another ticket', 'fix/41-parent'],
      ['a work stream', 'stream/billing']
    ])('allows "In review" for a ready pull request that targets %s (%s)', async (_label, baseRefName) => {
      sandbox = await buildSandbox(stacked({ baseRefName }), { natureLabel: 'internal' })
      const res = await runCli(['update-status', '42', 'In review'], sandbox)
      expect(res.code).toBe(0)
      expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))).toHaveLength(1)
    })

    it.each([
      ['Human testing', true, 0],
      ['Human testing', false, 2],
      ['In review', true, 2],
      ['In review', false, 0]
    ])('requires the correct state of a stacked pull request for %s (draft=%s), as for any pull request', async (target, isDraft, code) => {
      sandbox = await buildSandbox(stacked({ isDraft }), { currentStatus: 'Human testing' })
      const res = await runCli(['update-status', '42', String(target)], sandbox)
      expect(res.code).toBe(code)
    })

    it('does not hardcode a base: it accepts a stacked pull request whatever the configured PR target is', async () => {
      sandbox = await buildSandbox(stacked({ baseRefName: 'stream/billing' }), { natureLabel: 'internal', prTargetBranch: 'integration' })
      expect((await runCli(['update-status', '42', 'In review'], sandbox)).code).toBe(0)
    })

    it.each([
      ['comes from a fork', { isCrossRepository: true }],
      ['has no repository information', { isCrossRepository: undefined }],
      ['targets the release branch', { baseRefName: 'master' }],
      ['is the branch of another ticket', { headRefName: 'feature/43-other' }],
      ['is the branch of a ticket whose number starts with this one', { headRefName: 'feature/420-other' }]
    ])('refuses a stacked pull request that %s', async (_label, changes) => {
      sandbox = await buildSandbox(stacked(changes), { natureLabel: 'internal' })
      const res = await runCli(['update-status', '42', 'In review'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('has no open PR')
      expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))).toEqual([])
    })

    // #1403 — the stacked pull requests of one ticket: both are its own, and both are checked
    it('accepts a stacked pull request and a pull request into the delivery branch for the same ticket when both are ready', async () => {
      const prs = JSON.parse(stacked()) as object[]
      sandbox = await buildSandbox(JSON.stringify([...prs, { number: 556, isDraft: false, isCrossRepository: false, headRefName: 'fix/42-other-try', baseRefName: 'develop' }]), {
        natureLabel: 'internal'
      })
      const res = await runCli(['update-status', '42', 'In review'], sandbox)
      expect(res.code).toBe(0)
      expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))).toEqual(['update-status 42 In review'])
    })

    it('refuses the stacked pair for In review while the stacked one is still a draft, naming it', async () => {
      const prs = JSON.parse(stacked({ isDraft: true })) as object[]
      sandbox = await buildSandbox(JSON.stringify([...prs, { number: 556, isDraft: false, isCrossRepository: false, headRefName: 'fix/42-other-try', baseRefName: 'develop' }]), {
        natureLabel: 'internal'
      })
      const res = await runCli(['update-status', '42', 'In review'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('Still a draft: #555 (feature/42-add-stuff)')
      expect(res.stderr).not.toContain('#556')
      expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))).toEqual([])
    })

    it('prefers the ticket own stacked pull request over a pull request that only resolves it', async () => {
      const prs = JSON.parse(stacked()) as object[]
      sandbox = await buildSandbox(
        JSON.stringify([...prs, { number: 178, isDraft: false, isCrossRepository: false, headRefName: 'feature/170-five-stories', baseRefName: 'develop', body: 'Resolves #170\nResolves #42' }]),
        { natureLabel: 'internal' }
      )
      expect((await runCli(['update-status', '42', 'In review'], sandbox)).code).toBe(0)
    })
  })

  it('rejects a delivery PR that targets the release branch', async () => {
    sandbox = await buildSandbox('[{"number":555,"isDraft":false,"headRefName":"feature/42-add-stuff","baseRefName":"master"}]', { natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('has no open PR')
  })

  it('accepts the configured PR target when it differs from the working branch', async () => {
    sandbox = await buildSandbox('[{"number":555,"isDraft":false,"headRefName":"feature/42-add-stuff","baseRefName":"integration"}]', {
      natureLabel: 'internal',
      prTargetBranch: 'integration'
    })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(0)
  })

  it('rejects a release PR that only has a native closing reference', async () => {
    sandbox = await buildSandbox('[{"number":807,"isDraft":true,"headRefName":"rc-1.0.0","baseRefName":"master","closingIssuesReferences":[{"number":42}]}]')
    const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('has no open PR')
  })

  it('allows an explicit closing directive when GitHub omits release PR closing references', async () => {
    sandbox = await buildSandbox('[{"number":807,"isDraft":true,"headRefName":"rc-1.0.0","baseRefName":"master","body":"Summary\\n\\nCloses #42\\n","closingIssuesReferences":[]}]')
    const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
    expect(res.code).toBe(0)
  })

  it('does not mistake an incidental release PR issue mention for a closing directive', async () => {
    sandbox = await buildSandbox('[{"number":807,"isDraft":true,"headRefName":"rc-1.0.0","baseRefName":"master","body":"Evidence: #42","closingIssuesReferences":[]}]')
    const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('has no open PR')
  })

  it.each([
    { baseRefName: 'develop', body: 'Closes #42' },
    { baseRefName: 'master', body: 'Closes #488' },
    { baseRefName: 'master', body: '' },
    { baseRefName: 'master', body: 'Resolves #42' },
    { baseRefName: 'master', body: 'Closes #42 and ships v1' },
    { baseRefName: 'master', body: 'Closes #42\nCloses #43' },
    { baseRefName: 'master', body: 'Closes #42\nCloses #42' }
  ])('rejects an ambiguously linked release PR: %j', async ({ baseRefName, body }) => {
    sandbox = await buildSandbox(JSON.stringify([{ number: 807, isDraft: true, headRefName: 'rc-1.0.0', baseRefName, body, closingIssuesReferences: [{ number: 42 }] }]))
    const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('has no open PR')
  })

  it('does not query gh for non-In-Review targets (guard short-circuits)', async () => {
    sandbox = await buildSandbox('[]', { natureLabel: 'internal', currentStatus: 'Backlog' })
    const res = await runCli(['update-status', '42', 'Ready'], sandbox)
    expect(res.code).toBe(0)
    const ghCalls = readLog(sandbox.ghLogPath)
    expect(ghCalls.find((l) => l.startsWith('pr list'))).toBeUndefined()
  })

  it('matches case-insensitively: "in review" is treated as In Review', async () => {
    sandbox = await buildSandbox('[]', { natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'in review'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('has no open PR')
  })

  it('bypasses the guard when SF_WORKFLOW_BYPASS_PR_EXISTENCE_GUARD=1', async () => {
    sandbox = await buildSandbox('[]', { natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox, { SF_WORKFLOW_BYPASS_PR_EXISTENCE_GUARD: '1' })
    expect(res.code).toBe(0)
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls).toHaveLength(1)
  })

  it('fails closed when gh errors (offline / auth issue)', async () => {
    sandbox = await buildSandbox('', { ghExitCode: 1, natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(2)
  })

  it.each([
    ['Human testing', true, 0],
    ['Human testing', false, 2],
    ['In review', true, 2],
    ['In review', false, 0]
  ])('requires the correct PR state for %s (draft=%s)', async (target, draft, code) => {
    sandbox = await buildSandbox(JSON.stringify([{ number: 555, headRefName: 'feature/42-work', baseRefName: 'develop', isDraft: draft }]), { currentStatus: 'Human testing' })
    const res = await runCli(['update-status', '42', String(target)], sandbox)
    expect(res.code).toBe(code)
  })

  it.each([
    '[{"number":555,"headRefName":"feature/42-work","baseRefName":"develop"}]',
    '[{"number":555,"headRefName":"feature/42-work","baseRefName":"develop","isDraft":false},{"number":556,"headRefName":"fix/42-work","baseRefName":"develop"}]',
    '{}'
  ])('rejects unknown PR state: %s', async (payload) => {
    sandbox = await buildSandbox(payload, { currentStatus: 'Human testing' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(2)
    expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))).toEqual([])
  })

  it('names the pull request whose draft state is unknown among several', async () => {
    sandbox = await buildSandbox('[{"number":555,"headRefName":"feature/42-work","baseRefName":"develop","isDraft":false},{"number":556,"headRefName":"fix/42-work","baseRefName":"develop"}]', {
      currentStatus: 'Human testing'
    })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.stderr).toContain('unknown PR draft state for #556 (fix/42-work)')
  })

  // #1403 — a ticket whose work is split into several open pull requests (stacked, a follow-up)
  describe('a ticket with several open pull requests (#1403)', () => {
    const pr = (number: number, headRefName: string, isDraft: boolean, baseRefName = 'develop') => ({ number, headRefName, baseRefName, isDraft, isCrossRepository: false })
    const moves = () => readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))

    it('moves to In review when every open pull request is ready', async () => {
      sandbox = await buildSandbox(JSON.stringify([pr(555, 'feature/42-part-one', false), pr(556, 'feature/42-part-two', false, 'feature/42-part-one')]), {
        natureLabel: 'internal'
      })
      const res = await runCli(['update-status', '42', 'In review'], sandbox)
      expect(res.code).toBe(0)
      expect(res.stderr).not.toContain('ambiguous')
      expect(moves()).toEqual(['update-status 42 In review'])
    })

    it('refuses In review while one of them is a draft, and names that one only', async () => {
      sandbox = await buildSandbox(JSON.stringify([pr(555, 'feature/42-part-one', false), pr(556, 'feature/42-part-two', true, 'feature/42-part-one')]), {
        natureLabel: 'internal'
      })
      const res = await runCli(['update-status', '42', 'In review'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('every open PR of ticket #42')
      expect(res.stderr).toContain('Still a draft: #556 (feature/42-part-two)')
      expect(res.stderr).not.toContain('#555')
      expect(res.stderr).toContain('ready-pr 42 --pr <number>')
      expect(moves()).toEqual([])
    })

    it('names every draft when several are drafts', async () => {
      sandbox = await buildSandbox(JSON.stringify([pr(555, 'feature/42-part-one', true), pr(556, 'fix/42-part-two', true), pr(557, 'feature/42-part-three', false)]), {
        natureLabel: 'internal'
      })
      const res = await runCli(['update-status', '42', 'In review'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('Still a draft: #555 (feature/42-part-one), #556 (fix/42-part-two)')
      expect(res.stderr).not.toContain('#557')
    })

    it('moves to Human testing when every open pull request is a draft, and refuses naming the ready one otherwise', async () => {
      sandbox = await buildSandbox(JSON.stringify([pr(555, 'feature/42-part-one', true), pr(556, 'feature/42-part-two', true)]), { currentStatus: 'AI testing' })
      expect((await runCli(['update-status', '42', 'Human testing'], sandbox)).code).toBe(0)
      await sandbox.cleanup()
      sandbox = await buildSandbox(JSON.stringify([pr(555, 'feature/42-part-one', true), pr(556, 'feature/42-part-two', false)]), { currentStatus: 'AI testing' })
      const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('Not a draft: #556 (feature/42-part-two)')
      expect(res.stderr).toContain('draft-pr 42 --pr <number>')
    })

    it('keeps the single pull request message unchanged: no list of every PR, no --pr hint', async () => {
      sandbox = await buildSandbox(JSON.stringify([pr(555, 'feature/42-part-one', true)]), { natureLabel: 'internal' })
      const res = await runCli(['update-status', '42', 'In review'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('In Review requires a non-draft PR. Still a draft: #555 (feature/42-part-one)')
      expect(res.stderr).not.toContain('every open PR')
      expect(res.stderr).toContain('ready-pr 42.')
    })

    it('still refuses with no open pull request at all', async () => {
      sandbox = await buildSandbox('[]', { natureLabel: 'internal' })
      const res = await runCli(['update-status', '42', 'In review'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('has no open PR')
      expect(moves()).toEqual([])
    })

    it('ignores the open pull requests of other tickets', async () => {
      sandbox = await buildSandbox(JSON.stringify([pr(555, 'feature/42-part-one', false), pr(600, 'feature/43-other', true), pr(601, 'feature/420-other', true)]), {
        natureLabel: 'internal'
      })
      const res = await runCli(['update-status', '42', 'In review'], sandbox)
      expect(res.code).toBe(0)
      expect(moves()).toEqual(['update-status 42 In review'])
    })
  })

  it('keeps PR-less native Epic groupers in their derived lifecycle', async () => {
    sandbox = await buildSandbox('[]', { currentStatus: 'AI testing', issueType: 'sf-epic' })
    const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('aggregate Epic #42')
  })

  it('rejects Human Testing even when an Epic has an accidental delivery PR', async () => {
    sandbox = await buildSandbox('[{"number":555,"headRefName":"feature/42-work","isDraft":false}]', { currentStatus: 'AI testing', issueType: 'sf-epic' })
    const res = await runCli(['update-status', '42', 'Human testing'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('aggregate Epic #42')
  })

  it('does not match a different ticket whose number is a prefix (4 vs 42)', async () => {
    sandbox = await buildSandbox('[{"number":888,"isDraft":false,"headRefName":"feature/420-other"}]', { natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('has no open PR')
  })
})

describe('sf-workflow CLI — bundled-PR path (AI Testing → Done)', () => {
  let sandbox: Awaited<ReturnType<typeof buildSandbox>>

  afterEach(async () => {
    if (sandbox) await sandbox.cleanup()
  })

  it('allows AI Testing → Done when ticket carries nature:bundled-pr', async () => {
    sandbox = await buildSandbox('[]', { natureLabel: 'bundled-pr' })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(0)
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls[0]).toBe('update-status 42 Done')
  })

  it('blocks AI Testing → Done when ticket lacks nature:bundled-pr', async () => {
    sandbox = await buildSandbox('[]', { natureLabel: 'internal' })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("lacks 'nature:bundled-pr'")
    expect(res.stderr).toContain("cannot skip 'In Review'")
  })

  it('blocks AI Testing → Done when ticket has no nature label', async () => {
    sandbox = await buildSandbox('[]', { natureLabel: null })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("lacks 'nature:bundled-pr'")
  })

  it('blocks bundled-pr ticket from entering In Review (must go to Done directly)', async () => {
    sandbox = await buildSandbox('[{"number":555,"isDraft":false,"headRefName":"feature/42-stuff"}]', { natureLabel: 'bundled-pr' })
    const res = await runCli(['update-status', '42', 'In review'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain("'nature:bundled-pr'")
    expect(res.stderr).toContain("cannot enter 'In Review'")
  })

  it('requires a verified merged PR for In Review → Done', async () => {
    sandbox = await buildSandbox('[]', { natureLabel: 'internal', currentStatus: 'In Review' })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('no verified merged PR')
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls).toEqual([])
  })
})
