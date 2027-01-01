import { execFile } from 'child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { sandboxGitEnv } from '../../helpers/pushed-git-sandbox'

const execFileP = promisify(execFile)

const REPO_ROOT = path.resolve(__dirname, '../../../..')
// SF_WORKFLOW_CLI_UNDER_TEST runs the spec against another copy of the script (an older one, to see it fail)
const CLI = process.env.SF_WORKFLOW_CLI_UNDER_TEST ?? path.resolve(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'
const releaseMergeOid = 'c'.repeat(40)
const releaseHeadOid = 'd'.repeat(40)
const releaseTreeOid = 'e'.repeat(40)
const syncMergeOid = 'f'.repeat(40)
const releasePrTitle = 'chore(#42): release SaaSFoundryAI v1.0.0'
const fixtureRepository = 'FakeOrg/FakeRepo'

function releasePrFixture(overrides: Record<string, unknown> = {}) {
  return {
    number: 807,
    title: releasePrTitle,
    headRefName: 'rc-1.0.0',
    headRefOid: releaseHeadOid,
    headRepository: { name: 'FakeRepo' },
    headRepositoryOwner: { login: 'FakeOrg' },
    isCrossRepository: false,
    baseRefName: 'master',
    body: 'Release candidate\n\nCloses #42',
    mergedAt: '2026-09-27T20:00:00Z',
    mergeCommit: { oid: releaseMergeOid },
    ...overrides
  }
}

function releasePrList(...pullRequests: Array<Record<string, unknown>>): string {
  return JSON.stringify(pullRequests)
}

function canonicalReleaseMergeMessage(overrides: { number?: number; owner?: string; headRefName?: string; title?: string } = {}): string {
  const { number = 807, owner = 'FakeOrg', headRefName = 'rc-1.0.0', title = releasePrTitle } = overrides
  return `Merge pull request #${number} from ${owner}/${headRefName}\n\n${title}`
}

// The PR-merged guard blocks `update-status N Done` while an open PR exists for
// the ticket — the rule is "Done means merged to develop, not reviewer
// approval". We codified this in the workflow itself (not just in memory)
// because the agent kept skipping `In review` and going straight to Done after
// a human said "I approve" — see feedback_done_only_after_merge.md.

async function buildSandbox(
  prListPayload: string,
  options: {
    ghExitCode?: number
    mergedPrListPayload?: string
    mergeCommitMessage?: string
    mergeCommitApiPayload?: string
    rcCommitApiPayload?: string
    syncPrListPayload?: string
    syncCommitApiPayload?: string
    syncStatus?: string
    commits?: Record<string, string>
    branchNaming?: { feature: string; fix: string; release: string; milestone?: string; stream?: string }
    prTargetBranch?: string
    /** The streams of the project (`workflow.lines.streams`), for the tickets that belong to a line (#1435). */
    streams?: Array<{ name: string; label: string; milestones?: string[] }>
    /** The labels the board answers for the ticket, besides `complexity: low`. */
    labels?: string[]
    /** The title of the milestone the board answers for the ticket; none when absent. */
    milestone?: string
    /** The board cannot say which milestone: `milestone of` fails, as an adapter older than this workflow CLI does. */
    milestoneFails?: boolean
  } = {}
): Promise<{
  dir: string
  env: NodeJS.ProcessEnv
  toolLogPath: string
  ghLogPath: string
  cleanup: () => Promise<void>
}> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-prmerged-'))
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
        },
        ...(options.streams === undefined ? {} : { lines: { streams: options.streams } })
      }
    })
  )

  // Tool CLI shim: returns a `complexity: low` label so the complexity guard
  // never trips during these tests (we want to isolate the PR-merged guard).
  const toolShim = `#!/bin/bash
printf '%s\\n' "$*" >> '${toolLogPath}'
case "$1" in
  get-labels)
    printf '%s\\n' "complexity: low"${(options.labels ?? []).map((label) => ` '${label}'`).join('')}
    ;;
  milestone)
    if [ "$2" = "of" ]; then
${options.milestoneFails ? `      echo "Unknown milestone subcommand: of" >&2; exit 1` : `      printf '%s\\n' '${options.milestone ?? ''}'`}
    fi
    ;;
  list-incomplete-children)
    printf '%s' '[]'
    ;;
  get-issue-type)
    printf '%s' '{"name":"sf-story"}'
    ;;
  update-status)
    echo "✓ Ticket #$2 → $3"
    ;;
  *)
    echo "fake-tool-cli: unhandled $*" >&2
    exit 0
    ;;
esac
`
  const toolPath = path.join(toolDir, 'github-projects-cli.sh')
  writeFileSync(toolPath, toolShim)
  chmodSync(toolPath, 0o755)

  // gh shim: only the `pr list --state open --json …` invocation matters here.
  // We log every call so tests can assert on it, and emit the payload supplied
  // by the test (or simulate a fetch failure when ghExitCode > 0).
  const exitCode = options.ghExitCode ?? 0
  const escaped = prListPayload.replace(/'/g, "'\\''")
  const mergedEscaped = (options.mergedPrListPayload ?? '[]').replace(/'/g, "'\\''")
  const mergeCommitApiPayload = (
    options.mergeCommitApiPayload ??
    JSON.stringify({
      message: options.mergeCommitMessage ?? canonicalReleaseMergeMessage(),
      tree: { sha: releaseTreeOid },
      parents: [{ sha: 'a'.repeat(40) }, { sha: releaseHeadOid }]
    })
  ).replace(/'/g, "'\\''")
  const rcCommitApiPayload = (options.rcCommitApiPayload ?? JSON.stringify({ message: 'RC head', tree: { sha: releaseTreeOid }, parents: [] })).replace(/'/g, "'\\''")
  const syncPrListPayload = (
    options.syncPrListPayload ??
    JSON.stringify([
      {
        number: 808,
        headRefName: 'master',
        headRefOid: releaseMergeOid,
        baseRefName: 'develop',
        mergedAt: '2026-09-27T21:00:00Z',
        mergeCommit: { oid: syncMergeOid },
        body: 'Technical release synchronization',
        closingIssuesReferences: [],
        isCrossRepository: false
      }
    ])
  ).replace(/'/g, "'\\''")
  const syncCommitApiPayload = (
    options.syncCommitApiPayload ?? JSON.stringify({ message: 'chore: synchronize release', tree: { sha: releaseTreeOid }, parents: [{ sha: 'b'.repeat(40) }, { sha: releaseMergeOid }] })
  ).replace(/'/g, "'\\''")
  const syncStatus = options.syncStatus ?? 'ahead'
  const extraCommits = Object.entries(options.commits ?? {})
    .map(([oid, payload]) => `    */git/commits/${oid}) printf '%s' '${payload}';;`)
    .join('\n')
  const ghShim = `#!/bin/bash
printf '%s\\n' "$*" >> '${ghLogPath}'
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  if [ "${exitCode}" -ne 0 ]; then
    echo "gh: simulated failure" >&2
    exit ${exitCode}
  fi
  if [[ " $* " == *" --base develop "* && " $* " == *" --head master "* ]]; then
    printf '%s' '${syncPrListPayload}'
  elif [ "$4" = "merged" ]; then
    printf '%s' '${mergedEscaped}'
  else
    printf '%s' '${escaped}'
  fi
  exit 0
fi
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then
  printf '%s' '${fixtureRepository}'
  exit 0
fi
if [ "$1" = "issue" ] && [ "$2" = "view" ]; then
  printf '%s' "\${RELEASE_ISSUE_STATE:-CLOSED}"
  exit 0
fi
if [ "$1" = "api" ]; then
  case "$2" in
    */git/commits/${releaseMergeOid}) printf '%s' '${mergeCommitApiPayload}';;
    */git/commits/${releaseHeadOid}) printf '%s' '${rcCommitApiPayload}';;
    */git/commits/${syncMergeOid}) printf '%s' '${syncCommitApiPayload}';;
${extraCommits}
    */compare/*) printf '%s' '${syncStatus}';;
    *) exit 1;;
  esac
  exit 0
fi
exit 0
`
  const ghPath = path.join(binDir, 'gh')
  writeFileSync(ghPath, ghShim)
  chmodSync(ghPath, 0o755)

  // No GIT_* from a commit or push hook that runs this suite: the guard reads git for the content of a release (#1441),
  // and must never reach the repository the hook runs in
  const env: NodeJS.ProcessEnv = {
    ...sandboxGitEnv(),
    GITHUB_REPOSITORY: fixtureRepository,
    PWD: dir,
    PATH: `${binDir}:${process.env.PATH ?? ''}`
  }
  return { dir, env, toolLogPath, ghLogPath, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

type SandboxOptions = NonNullable<Parameters<typeof buildSandbox>[1]>

async function runCli(args: string[], sandbox: { dir: string; env: NodeJS.ProcessEnv }, envOverrides: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileP(BASH, [CLI, ...args], {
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

describe('sf-workflow CLI — PR-merged guard', () => {
  let sandbox: Awaited<ReturnType<typeof buildSandbox>>

  afterEach(async () => {
    if (sandbox) await sandbox.cleanup()
  })

  it('blocks "Done" when an open PR exists for the ticket (feature/<N>-…)', async () => {
    sandbox = await buildSandbox('[{"number":333,"headRefName":"feature/42-do-the-thing","baseRefName":"develop","body":"","mergedAt":null}]')
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('open PR (#333)')
    expect(res.stderr).toContain("cannot transition to 'Done'")
    expect(res.stderr).not.toContain('SF_WORKFLOW_BYPASS_')
    expect(res.stderr).toContain('ask the developer')
    expect(res.stderr).toContain('update-status 42 Done')
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls).toEqual([])
  })

  it('blocks "Done" when an open PR exists on a fix/<N>-… branch', async () => {
    sandbox = await buildSandbox('[{"number":410,"headRefName":"fix/42-broken-link","baseRefName":"develop","body":"","mergedAt":null}]')
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('open PR (#410)')
  })

  // #1280 — a pull request stacked on another ticket's branch is the ticket's open PR; it is merged into the
  // delivery branch only once it reached that branch (a merge into the branch it was stacked on is not delivery)
  it('blocks "Done" while the ticket has an open pull request stacked on another branch', async () => {
    sandbox = await buildSandbox('[{"number":334,"headRefName":"feature/42-do-the-thing","baseRefName":"feature/41-parent","isCrossRepository":false,"body":"","mergedAt":null}]')
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('open PR (#334)')
    expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))).toEqual([])
  })

  it('does not count a pull request merged into the branch it was stacked on as delivered', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: '[{"number":334,"headRefName":"feature/42-do-the-thing","baseRefName":"feature/41-parent","isCrossRepository":false,"body":"","mergedAt":"2026-09-09T10:00:00Z"}]'
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('no verified merged PR')
  })

  it('blocks "Done" when the ticket has no open or verified merged PR', async () => {
    sandbox = await buildSandbox('[{"number":999,"headRefName":"feature/77-other-ticket","baseRefName":"develop","body":"","mergedAt":null}]')
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('no verified merged PR')
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls).toEqual([])
  })

  it('allows "Done" only for a matching PR verified merged into develop', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: '[{"number":333,"headRefName":"feature/42-do-the-thing","baseRefName":"develop","body":"","mergedAt":"2026-09-09T10:00:00Z"}]'
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(0)
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls).toHaveLength(1)
  })

  // #1093 — DiamondForge PR 178 merged five stories of one Epic: each of them is Done through it.
  it('allows "Done" for a ticket that a merged PR of another ticket branch resolves', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: JSON.stringify([
        {
          number: 178,
          headRefName: 'feature/170-five-stories',
          baseRefName: 'develop',
          isCrossRepository: false,
          body: 'Stories\n\nResolves #170\nResolves #42',
          closingIssuesReferences: [],
          mergedAt: '2026-09-09T10:00:00Z'
        }
      ])
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(0)
    expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))).toHaveLength(1)
  })

  it.each([
    ['only mentions the ticket', { body: 'Resolves #170\nSee #42' }],
    ['comes from a fork', { isCrossRepository: true }],
    ['was merged into another branch', { baseRefName: 'master' }]
  ])('still blocks "Done" when the merged PR %s', async (_label, changes) => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: JSON.stringify([
        {
          number: 178,
          headRefName: 'feature/170-five-stories',
          baseRefName: 'develop',
          isCrossRepository: false,
          body: 'Resolves #170\nResolves #42',
          closingIssuesReferences: [],
          mergedAt: '2026-09-09T10:00:00Z',
          ...changes
        }
      ])
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('no verified merged PR')
  })

  it('resolves delivery branches from a non-default manifest convention', async () => {
    sandbox = await buildSandbox('[{"number":333,"headRefName":"work/item-42-do-the-thing","baseRefName":"develop","body":"","mergedAt":null}]', {
      branchNaming: {
        feature: 'work/item-{ticket}-{name}',
        fix: 'repair/{description}-ticket-{number}',
        release: 'candidate/{version}'
      }
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('open PR (#333)')
  })

  it('accepts a ticket-only branch convention and the configured PR target', async () => {
    sandbox = await buildSandbox('[]', {
      prTargetBranch: 'integration',
      branchNaming: {
        feature: 'feature/{ticket}',
        fix: 'fix/{ticket}',
        release: 'rc-{version}'
      },
      mergedPrListPayload: '[{"number":333,"headRefName":"feature/42","baseRefName":"integration","body":"","mergedAt":"2026-09-09T10:00:00Z"}]'
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(0)
  })

  it('resolves release branches from a non-default manifest convention', async () => {
    sandbox = await buildSandbox('[]', {
      branchNaming: {
        feature: 'work/item-{ticket}-{name}',
        fix: 'repair/{description}-ticket-{number}',
        release: 'candidate/{version}'
      },
      mergedPrListPayload: releasePrList(releasePrFixture({ headRefName: 'candidate/1.0.0' })),
      mergeCommitMessage: canonicalReleaseMergeMessage({ headRefName: 'candidate/1.0.0' })
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(0)
  })

  it('blocks "Done" while the configured release PR is still open', async () => {
    sandbox = await buildSandbox(releasePrList(releasePrFixture({ mergedAt: null })))
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('open PR (#807)')
  })

  it('allows "Done" for a verified RC merged into the configured release branch', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture())
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(0)
    expect(readLog(sandbox.toolLogPath).filter((line) => line.startsWith('update-status'))).toHaveLength(1)
  })

  it('rejects a release PR when the explicit GitHub repository context differs', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture())
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox, { GITHUB_REPOSITORY: 'OtherOrg/OtherRepo' })
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('not verified as a same-repository PR')
    expect(readLog(sandbox.toolLogPath).filter((line) => line.startsWith('update-status'))).toEqual([])
  })

  it('falls back to gh repo view when GitHub repository context is absent', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture())
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox, { GITHUB_REPOSITORY: '' })
    expect(res.code).toBe(0)
    expect(readLog(sandbox.ghLogPath)).toContain('repo view --json nameWithOwner --jq .nameWithOwner')
  })

  it.each(['[#42] Custom release title', 'chore(#42)!: custom release title'])('keeps accepting a legacy ticket-aware custom merge title: %s', async (mergeCommitMessage) => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture({ title: 'Release title intentionally differs from the commit title' })),
      mergeCommitMessage
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(0)
  })

  it('compares canonical GitHub metadata literally even when the branch and title contain regex characters', async () => {
    const title = 'chore(#42): release v1.0.0 [ready] $exact?'
    const headRefName = 'rc-1.0.0+build.1'
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture({ title, headRefName })),
      mergeCommitMessage: canonicalReleaseMergeMessage({ title, headRefName })
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(0)
  })

  it.each([{ baseRefName: 'develop' }, { body: '' }, { body: 'Closes #43' }, { body: 'Closes #42\nCloses #43' }, { body: 'Closes #42\nCloses #42' }, { body: 'Resolves #42' }])(
    'rejects an unverified merged release PR: %j',
    async (changes) => {
      sandbox = await buildSandbox('[]', { mergedPrListPayload: releasePrList(releasePrFixture(changes)) })
      const res = await runCli(['update-status', '42', 'Done'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('no verified merged PR')
    }
  )

  it.each([{ mergedAt: null }, { mergedAt: 'not-a-date' }])('fails closed when a matching merged release PR has an invalid merge date: %j', async (changes) => {
    sandbox = await buildSandbox('[]', { mergedPrListPayload: releasePrList(releasePrFixture(changes)) })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('unable to verify merged PR state')
    expect(readLog(sandbox.toolLogPath).filter((line) => line.startsWith('update-status'))).toEqual([])
  })

  it.each([
    ['pull request number', canonicalReleaseMergeMessage({ number: 806 })],
    ['repository owner', canonicalReleaseMergeMessage({ owner: 'OtherOrg' })],
    ['release branch', canonicalReleaseMergeMessage({ headRefName: 'rc-2.0.0' })],
    ['pull request title', canonicalReleaseMergeMessage({ title: 'chore(#42): different release title' })],
    ['canonical blank line', `Merge pull request #807 from FakeOrg/rc-1.0.0\n${releasePrTitle}`],
    ['ticket marker only on a later line', `Merge pull request #807 from FakeOrg/rc-1.0.0\n\nRelease\n\n${releasePrTitle}`]
  ])('rejects a canonical-looking merge message with mismatched %s', async (_caseName, mergeCommitMessage) => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture()),
      mergeCommitMessage
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('immutable merge title')
  })

  it.each(['[#43] Wrong ticket', '[#420] Prefix collision', 'chore(#43): wrong ticket', 'chore(#420): prefix collision'])(
    'rejects a legacy custom merge title for a different ticket: %s',
    async (mergeCommitMessage) => {
      sandbox = await buildSandbox('[]', {
        mergedPrListPayload: releasePrList(releasePrFixture()),
        mergeCommitMessage
      })
      const res = await runCli(['update-status', '42', 'Done'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('immutable merge title')
    }
  )

  it('rejects the exact canonical GitHub form when the verified PR title is not ticket-aware', async () => {
    const title = 'Release SaaSFoundryAI v1.0.0'
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture({ title })),
      mergeCommitMessage: canonicalReleaseMergeMessage({ title })
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('does not have a ticket-aware title')
  })

  it.each([{ isCrossRepository: true }, { headRepositoryOwner: { login: 'OtherOrg' } }, { headRepository: { name: 'OtherRepo' } }])(
    'rejects release PR metadata that does not prove the same repository: %j',
    async (changes) => {
      sandbox = await buildSandbox('[]', { mergedPrListPayload: releasePrList(releasePrFixture(changes)) })
      const res = await runCli(['update-status', '42', 'Done'], sandbox)
      expect(res.code).toBe(2)
      expect(readLog(sandbox.toolLogPath).filter((line) => line.startsWith('update-status'))).toEqual([])
    }
  )

  it('selects the newest matching release PR by mergedAt regardless of API order', async () => {
    const older = releasePrFixture({
      number: 806,
      headRefName: 'rc-0.9.0',
      mergedAt: '2026-09-26T20:00:00Z'
    })
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(older, releasePrFixture())
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(0)
  })

  it('fails closed instead of falling back when the newest matching release PR is invalid', async () => {
    const older = releasePrFixture({
      number: 806,
      headRefName: 'rc-0.9.0',
      mergedAt: '2026-09-26T20:00:00Z'
    })
    const newestInvalid = releasePrFixture({ isCrossRepository: true })
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(older, newestInvalid)
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('unable to verify merged PR state')
  })

  it('uses the release verification path when both delivery and release PRs match the ticket', async () => {
    const deliveryPr = {
      number: 333,
      headRefName: 'feature/42-legacy-delivery',
      baseRefName: 'develop',
      body: '',
      mergedAt: '2026-09-25T20:00:00Z'
    }
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(deliveryPr, releasePrFixture({ isCrossRepository: true }))
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('unable to verify merged PR state')
    expect(readLog(sandbox.toolLogPath).filter((line) => line.startsWith('update-status'))).toEqual([])
  })

  it('fails closed when two matching release PRs share the latest mergedAt', async () => {
    const sameTimestamp = '2026-09-27T20:00:00Z'
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture({ number: 806, headRefName: 'rc-0.9.0', mergedAt: sameTimestamp }), releasePrFixture({ mergedAt: sameTimestamp }))
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('Latest release PR is ambiguous')
  })

  it('rejects a release body redirected to a ticket absent from the immutable merge title', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture()),
      mergeCommitMessage: '[#43] Different ticket'
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('immutable merge title')
    expect(readLog(sandbox.toolLogPath).filter((line) => line.startsWith('update-status'))).toEqual([])
  })

  it.each([`${releasePrTitle}\n\nCloses #42`, `${releasePrTitle}\n\nRelease notes fix: #42`, `${releasePrTitle}\n\nResolves #42, resolves #43`, `${releasePrTitle}\n\nFixes FakeOrg/FakeRepo#42`])(
    'rejects every GitHub closing-directive form in the release merge commit',
    async (mergeCommitMessage) => {
      sandbox = await buildSandbox('[]', {
        mergedPrListPayload: releasePrList(releasePrFixture()),
        mergeCommitMessage
      })
      const res = await runCli(['update-status', '42', 'Done'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('embeds a closing directive')
    }
  )

  it('rejects squash/rebase release integration without the two-parent RC merge', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture()),
      mergeCommitApiPayload: JSON.stringify({ message: canonicalReleaseMergeMessage(), tree: { sha: releaseTreeOid }, parents: [{ sha: 'a'.repeat(40) }] })
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('two-parent merge commit')
  })

  it('keeps a merged release In review until its commit is merged back into the working branch', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture()),
      syncStatus: 'diverged'
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('not an ancestor')
    expect(res.stderr).toContain('merge the release branch back')
  })

  it('rejects a fast-forward or direct-push release synchronization without a two-parent PR merge', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture()),
      syncCommitApiPayload: JSON.stringify({ message: 'Fast-forward sync', tree: { sha: releaseTreeOid }, parents: [{ sha: releaseMergeOid }] })
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('two-parent merge commit')
  })

  // #1321 — a sync PR merged by rebase or squash when the trees are the same adds nothing: GitHub records the previous
  // head of develop as its merge commit. It is not a second candidate; anything that merges the release commit is.
  describe('several merged synchronization PRs of one release (#1321)', () => {
    const previousHeadOid = '1'.repeat(40)
    const secondMergeOid = '2'.repeat(40)
    const syncPr = (number: number, oid: unknown = syncMergeOid, changes: Record<string, unknown> = {}) => ({
      number,
      headRefName: 'master',
      headRefOid: releaseMergeOid,
      baseRefName: 'develop',
      mergedAt: '2026-09-27T21:00:00Z',
      mergeCommit: { oid },
      body: 'Technical release synchronization\n\nPart of #42',
      closingIssuesReferences: [],
      isCrossRepository: false,
      ...changes
    })
    const commit = (...parents: string[]) => JSON.stringify({ message: 'chore: something', tree: { sha: releaseTreeOid }, parents: parents.map((sha) => ({ sha })) })
    const realMerge = commit('b'.repeat(40), releaseMergeOid)

    const run = async (syncPrs: unknown[], commits: Record<string, string>) => {
      sandbox = await buildSandbox('[]', { mergedPrListPayload: releasePrList(releasePrFixture()), syncPrListPayload: JSON.stringify(syncPrs), commits })
      return runCli(['update-status', '42', 'Done'], sandbox)
    }
    const moves = () => readLog(sandbox.toolLogPath).filter((line) => line.startsWith('update-status'))

    it.each([
      ['an ordinary commit', commit('a'.repeat(40))],
      ['a merge of another branch', commit('a'.repeat(40), '9'.repeat(40))]
    ])('ignores the no-op ones, whose merge commit is the previous head of develop: %s', async (_label, previousHead) => {
      const res = await run([syncPr(820), syncPr(819, previousHeadOid), syncPr(818, previousHeadOid)], { [previousHeadOid]: previousHead })
      expect(res.stderr).toContain('Ignored synchronization PR #819, #818')
      expect(res.code).toBe(0)
      expect(moves()).toHaveLength(1)
    })

    it('refuses when only no-op ones were merged, and names the merge command', async () => {
      const res = await run([syncPr(819, previousHeadOid), syncPr(818, previousHeadOid)], { [previousHeadOid]: commit('a'.repeat(40)) })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('two-parent merge commit')
      expect(res.stderr).toContain('#819, #818')
      expect(res.stderr).toContain('gh pr merge <N> --merge')
      expect(moves()).toEqual([])
    })

    it.each([
      ['two merge commits', secondMergeOid],
      ['the same merge commit', syncMergeOid]
    ])('refuses as ambiguous two that merged the release commit: %s', async (_label, oid) => {
      const res = await run([syncPr(821, oid), syncPr(820)], { [secondMergeOid]: realMerge })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('No unique clean master')
      expect(res.stderr).toContain('2 of them merged it')
      expect(moves()).toEqual([])
    })

    // One run of the CLI per test (see the custom patterns of #1435 below): two runs in one test spend twice the time budget
    describe('a two-parent merge that carries the release commit as its first parent', () => {
      const reversed = commit(releaseMergeOid, 'b'.repeat(40))

      it('is not ignored when it is the only one: the refusal says the release commit must be the second parent', async () => {
        const res = await run([syncPr(821, secondMergeOid)], { [secondMergeOid]: reversed })
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('whose second parent is the release commit')
        expect(moves()).toEqual([])
      })

      it('is not ignored beside another that merged the release commit: the two are ambiguous', async () => {
        const res = await run([syncPr(821, secondMergeOid), syncPr(820)], { [secondMergeOid]: reversed })
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('2 of them merged it')
        expect(moves()).toEqual([])
      })
    })

    it('fails closed when the merge commit of any of them cannot be read', async () => {
      const res = await run([syncPr(820), syncPr(819, previousHeadOid)], {})
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('unable to verify the immutable release synchronization merge commit')
      expect(moves()).toEqual([])
    })

    it.each(['{}', '[]', 'not json', '{"message":"x","parents":[{}]}', '{"message":"x"}'])('fails closed when the merge commit of one of them is malformed: %s', async (payload) => {
      const res = await run([syncPr(820), syncPr(819, previousHeadOid)], { [previousHeadOid]: payload })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('synchronization PR #819 is malformed')
      expect(moves()).toEqual([])
    })

    it('still requires the merge to be on develop when a no-op one is ignored', async () => {
      sandbox = await buildSandbox('[]', {
        mergedPrListPayload: releasePrList(releasePrFixture()),
        syncPrListPayload: JSON.stringify([syncPr(820), syncPr(819, previousHeadOid)]),
        commits: { [previousHeadOid]: commit('a'.repeat(40)) },
        syncStatus: 'diverged'
      })
      const res = await runCli(['update-status', '42', 'Done'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('not an ancestor')
    })

    it('does not read a malformed list of synchronization PRs as an empty one', async () => {
      sandbox = await buildSandbox('[]', { mergedPrListPayload: releasePrList(releasePrFixture()), syncPrListPayload: '{"message":"error"}' })
      const res = await runCli(['update-status', '42', 'Done'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('No unique clean master')
    })
  })

  it.each(['Closes #42', 'Release sync fixes: #42', 'Resolves #42, resolves #43', 'Fixes FakeOrg/FakeRepo#42'])(
    'rejects a release synchronization PR carrying a ticket-closing directive: %s',
    async (body) => {
      sandbox = await buildSandbox('[]', {
        mergedPrListPayload: releasePrList(releasePrFixture()),
        syncPrListPayload: JSON.stringify([
          {
            number: 808,
            headRefName: 'master',
            headRefOid: releaseMergeOid,
            baseRefName: 'develop',
            mergedAt: '2026-09-27T21:00:00Z',
            mergeCommit: { oid: syncMergeOid },
            body,
            closingIssuesReferences: [],
            isCrossRepository: false
          }
        ])
      })
      const res = await runCli(['update-status', '42', 'Done'], sandbox)
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('No unique clean master')
    }
  )

  it('rejects a synchronization PR whose native closing references are non-empty', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture()),
      syncPrListPayload: JSON.stringify([
        {
          number: 808,
          headRefName: 'master',
          headRefOid: releaseMergeOid,
          baseRefName: 'develop',
          mergedAt: '2026-09-27T21:00:00Z',
          mergeCommit: { oid: syncMergeOid },
          body: 'Technical release synchronization',
          closingIssuesReferences: [{ number: 42 }],
          isCrossRepository: false
        }
      ])
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('No unique clean master')
  })

  it('rejects a closing directive embedded in the immutable synchronization merge commit', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture()),
      syncCommitApiPayload: JSON.stringify({
        message: 'chore: synchronize release\n\nResolves: #42, resolves #43',
        tree: { sha: releaseTreeOid },
        parents: [{ sha: 'b'.repeat(40) }, { sha: releaseMergeOid }]
      })
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('synchronization merge commit embeds a closing directive')
  })

  it('rejects a release merge whose tree differs from the immutable RC head', async () => {
    sandbox = await buildSandbox('[]', {
      mergedPrListPayload: releasePrList(releasePrFixture()),
      rcCommitApiPayload: JSON.stringify({ message: 'RC head', tree: { sha: 'f'.repeat(40) }, parents: [] })
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('differs from the verified RC tree')
  })

  it('does not query gh for non-Done / non-In-Review targets (guard short-circuits)', async () => {
    sandbox = await buildSandbox('[{"number":333,"headRefName":"feature/42-do-the-thing","baseRefName":"develop","body":"","mergedAt":null}]')
    const res = await runCli(['update-status', '42', 'Ready'], sandbox)
    expect(res.code).toBe(0)
    const ghCalls = readLog(sandbox.ghLogPath)
    expect(ghCalls.find((l) => l.startsWith('pr list'))).toBeUndefined()
  })

  it('matches case-insensitively: "done" is treated as Done', async () => {
    sandbox = await buildSandbox('[{"number":333,"headRefName":"feature/42-do-the-thing","baseRefName":"develop","body":"","mergedAt":null}]')
    const res = await runCli(['update-status', '42', 'done'], sandbox)
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('open PR (#333)')
  })

  it('bypasses the guard when SF_WORKFLOW_BYPASS_PR_MERGED_GUARD=1', async () => {
    sandbox = await buildSandbox('[{"number":333,"headRefName":"feature/42-do-the-thing","baseRefName":"develop","body":"","mergedAt":null}]')
    const res = await runCli(['update-status', '42', 'Done'], sandbox, { SF_WORKFLOW_BYPASS_PR_MERGED_GUARD: '1' })
    expect(res.code).toBe(0)
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls).toHaveLength(1)
  })

  it('fails closed when PR verification errors', async () => {
    sandbox = await buildSandbox('', { ghExitCode: 1 })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(2)
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls).toEqual([])
  })

  it('does not match a different ticket number that happens to be a prefix (ticket 4 vs 42)', async () => {
    // headRefName "feature/420-foo" must not count as ticket 42 because the
    // anchored matcher is rendered from the complete manifest pattern.
    sandbox = await buildSandbox('[{"number":888,"headRefName":"feature/420-other","baseRefName":"develop","body":"","mergedAt":null}]', {
      mergedPrListPayload: '[{"number":333,"headRefName":"feature/42-done","baseRefName":"develop","body":"","mergedAt":"2026-09-09T10:00:00Z"}]'
    })
    const res = await runCli(['update-status', '42', 'Done'], sandbox)
    expect(res.code).toBe(0)
    const toolCalls = readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    expect(toolCalls).toHaveLength(1)
  })

  // #1435 (FR-LINES-004) — a ticket of a milestone, or of a stream, is delivered when its pull request merges into the line
  // of that milestone or stream, not only into the working branch. The line is the ticket's own, never another one's.
  describe('a pull request merged into a line (#1435)', () => {
    const mergedInto = (base: string, changes: Record<string, unknown> = {}) =>
      JSON.stringify([{ number: 333, headRefName: 'feature/42-do-the-thing', baseRefName: base, isCrossRepository: false, body: '', mergedAt: '2026-09-09T10:00:00Z', ...changes }])
    const doneMoves = () => readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
    const SKYLODE = { name: 'skylode', label: 'stream: skylode', milestones: ['v2.0.0'] }

    describe('is the ticket own line', () => {
      it.each([
        ['a milestone line', 'milestone/1.7.0', 'v1.7.0'],
        ['a release line, to fix a milestone that was frozen', 'rc-1.6.0', 'v1.6.0'],
        ['a release line named with a v', 'rc-v1.6.0', '1.6.0'],
        ['a milestone line, whatever the build metadata of the title', 'milestone/1.7.0', 'v1.7.0+build.5']
      ])('passes for %s (%s, milestone %s)', async (_label, base, milestone) => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto(base), milestone })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(0)
        expect(res.stderr).toContain(`pull request #333 merged into ${base}`)
        expect(doneMoves()).toHaveLength(1)
      })

      it('passes for the line of a stream the ticket carries the label of', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('stream/skylode'), streams: [SKYLODE], labels: ['stream: skylode'] })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(0)
        expect(res.stderr).toContain('the line of the stream skylode')
      })

      it('passes for the line of a stream the milestone of the ticket belongs to', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('stream/skylode'), streams: [SKYLODE], milestone: 'v2.0.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(0)
        expect(doneMoves()).toHaveLength(1)
      })

      // One run of the CLI per test, as in every test of this file: a test that bundled the three runs spent three times the time
      // budget of its siblings, and was the one that crossed it on a runner loaded by other pipelines (#1331: a red unit job)
      const customNaming = { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'candidate/{version}', milestone: 'train/{version}', stream: 'work/{name}' }
      const customLines: Array<[string, SandboxOptions]> = [
        ['a milestone line', { mergedPrListPayload: mergedInto('train/1.7.0'), milestone: 'v1.7.0' }],
        ['a release line', { mergedPrListPayload: mergedInto('candidate/1.7.0'), milestone: 'v1.7.0' }],
        ['the line of a stream', { streams: [SKYLODE], labels: ['stream: skylode'], mergedPrListPayload: mergedInto('work/skylode') }]
      ]
      it.each(customLines)('reads the custom pattern of %s', async (_label, options) => {
        sandbox = await buildSandbox('[]', { branchNaming: customNaming, ...options })
        expect((await runCli(['update-status', '42', 'Done'], sandbox)).code).toBe(0)
        expect(doneMoves()).toHaveLength(1)
      })

      it('reads the branch of a milestone line by the pattern of the manifest, not by the default one', async () => {
        const branchNaming = { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}', milestone: 'train/{version}' }
        sandbox = await buildSandbox('[]', { branchNaming, mergedPrListPayload: mergedInto('milestone/1.7.0'), milestone: 'v1.7.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('no verified merged PR')
        expect(doneMoves()).toEqual([])
      })

      it('falls back to the default pattern when the manifest pattern has no {version}', async () => {
        const branchNaming = { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}', milestone: 'train/{name}' }
        sandbox = await buildSandbox('[]', { branchNaming, mergedPrListPayload: mergedInto('milestone/1.7.0'), milestone: 'v1.7.0' })
        expect((await runCli(['update-status', '42', 'Done'], sandbox)).code).toBe(0)
      })

      it('counts the line when the same ticket has a pull request into the delivery branch as well, without asking the board', async () => {
        const merged = JSON.stringify([
          { number: 333, headRefName: 'feature/42-do-the-thing', baseRefName: 'milestone/1.8.0', isCrossRepository: false, body: '', mergedAt: '2026-09-09T10:00:00Z' },
          { number: 334, headRefName: 'fix/42-carry', baseRefName: 'develop', isCrossRepository: false, body: '', mergedAt: '2026-09-09T11:00:00Z' }
        ])
        sandbox = await buildSandbox('[]', { mergedPrListPayload: merged, milestone: 'v1.7.0' })
        expect((await runCli(['update-status', '42', 'Done'], sandbox)).code).toBe(0)
        expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('milestone of'))).toEqual([])
      })
    })

    describe('is another ticket line', () => {
      it('refuses a pull request merged into the line of another milestone, and names both', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('milestone/1.8.0'), milestone: 'v1.7.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('no verified merged PR')
        expect(res.stderr).toContain('#333 merged into milestone/1.8.0')
        expect(res.stderr).toContain('version 1.8.0')
        expect(res.stderr).toContain('the milestone v1.7.0')
        expect(res.stderr).toContain('ask the developer')
        expect(doneMoves()).toEqual([])
      })

      it('refuses the release line of another version', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('rc-1.5.1'), milestone: 'v1.6.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('rc-1.5.1 is the line of version 1.5.1')
      })

      it('refuses a milestone line for a ticket of a stream, whose line is the stream branch', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('milestone/1.7.0'), streams: [SKYLODE], labels: ['stream: skylode'], milestone: 'v1.7.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('the ticket belongs to the stream skylode')
      })

      it('refuses the line of another stream', async () => {
        const other = { name: 'other', label: 'stream: other' }
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('stream/other'), streams: [SKYLODE, other], labels: ['stream: skylode'] })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('stream/other is the line of the stream other')
      })

      it('refuses a stream line for a ticket that belongs to no stream', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('stream/skylode'), streams: [SKYLODE], milestone: 'v1.7.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('the ticket belongs to the milestone v1.7.0')
      })

      it('refuses a ticket that belongs to several streams, whichever line it merged into', async () => {
        const other = { name: 'other', label: 'stream: other' }
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('stream/skylode'), streams: [SKYLODE, other], labels: ['stream: skylode', 'stream: other'] })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('several streams (other, skylode)')
      })

      it('refuses a line for a ticket that is in no milestone', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('milestone/1.7.0') })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('the ticket is in no milestone')
      })

      it('refuses a milestone that names no version', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('milestone/1.7.0'), milestone: 'next' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('the milestone next of the ticket names no version')
      })

      it.each([
        ['a branch whose capture is no version', 'milestone/next'],
        ['a stream that the manifest does not declare', 'stream/ghost'],
        ['a branch that no pattern names', 'integration'],
        ['the branch another ticket was stacked on', 'feature/41-parent']
      ])('does not take %s (%s) for a line', async (_label, base) => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto(base), milestone: 'v1.7.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('no verified merged PR')
        expect(res.stderr).toContain('or into its line')
        expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('milestone of'))).toEqual([])
      })

      it('takes a branch that matches two patterns for no line', async () => {
        const branchNaming = { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'v-{version}', milestone: 'v-{version}' }
        sandbox = await buildSandbox('[]', { branchNaming, mergedPrListPayload: mergedInto('v-1.7.0'), milestone: 'v1.7.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('or into its line')
      })

      it.each([
        ['one from another repository', { isCrossRepository: true }],
        ['one from a branch that is not the ticket one', { headRefName: 'feature/43-other' }],
        ['one that was never merged', { mergedAt: null }],
        ['one that only resolves the ticket from another branch', { headRefName: 'feature/43-other', body: 'Resolves #42' }]
      ])('does not count a pull request into a line: %s', async (_label, changes) => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('milestone/1.7.0', changes), milestone: 'v1.7.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('no verified merged PR')
        expect(doneMoves()).toEqual([])
      })

      it('names every pull request that reached another line', async () => {
        const merged = JSON.stringify([
          { number: 333, headRefName: 'feature/42-do-the-thing', baseRefName: 'milestone/1.8.0', isCrossRepository: false, body: '', mergedAt: '2026-09-09T10:00:00Z' },
          { number: 334, headRefName: 'fix/42-again', baseRefName: 'rc-1.9.0', isCrossRepository: false, body: '', mergedAt: '2026-09-09T11:00:00Z' }
        ])
        sandbox = await buildSandbox('[]', { mergedPrListPayload: merged, milestone: 'v1.7.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('#333 merged into milestone/1.8.0')
        expect(res.stderr).toContain('#334 merged into rc-1.9.0')
      })

      it('passes when one of several pull requests reached the own line', async () => {
        const merged = JSON.stringify([
          { number: 333, headRefName: 'feature/42-do-the-thing', baseRefName: 'milestone/1.8.0', isCrossRepository: false, body: '', mergedAt: '2026-09-09T10:00:00Z' },
          { number: 334, headRefName: 'fix/42-again', baseRefName: 'milestone/1.7.0', isCrossRepository: false, body: '', mergedAt: '2026-09-09T11:00:00Z' }
        ])
        sandbox = await buildSandbox('[]', { mergedPrListPayload: merged, milestone: 'v1.7.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(0)
        expect(res.stderr).toContain('pull request #334 merged into milestone/1.7.0')
      })
    })

    describe('what the board cannot say', () => {
      it('refuses with the cause when the milestone cannot be read, and moves nothing', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('milestone/1.7.0'), milestoneFails: true })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('its milestone could not be read')
        expect(res.stderr).toContain('milestone of')
        expect(res.stderr).toContain('ask the developer')
        expect(doneMoves()).toEqual([])
      })

      it('does not ask the board anything for a pull request merged into the delivery branch', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('develop'), milestoneFails: true })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(0)
        expect(readLog(sandbox.toolLogPath).filter((l) => l.startsWith('milestone of'))).toEqual([])
      })
    })

    describe('a pull request that is still open', () => {
      it('still blocks Done, whatever line it targets', async () => {
        sandbox = await buildSandbox('[{"number":334,"headRefName":"feature/42-do-the-thing","baseRefName":"milestone/1.7.0","isCrossRepository":false,"body":"","mergedAt":null}]', {
          mergedPrListPayload: mergedInto('milestone/1.7.0', { number: 333 }),
          milestone: 'v1.7.0'
        })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('open PR (#334)')
        expect(doneMoves()).toEqual([])
      })
    })

    describe('the escape hatch', () => {
      it('is left to the developer: the refusal names the guard and no variable', async () => {
        sandbox = await buildSandbox('[]', { mergedPrListPayload: mergedInto('milestone/1.8.0'), milestone: 'v1.7.0' })
        const res = await runCli(['update-status', '42', 'Done'], sandbox)
        expect(res.stderr).not.toContain('SF_WORKFLOW_BYPASS_')
        expect(res.stderr).toContain('PR merged guard')
      })
    })
  })
})
