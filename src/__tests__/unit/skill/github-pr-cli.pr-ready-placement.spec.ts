import { execFile } from 'node:child_process'
import { execFileSync } from '../../helpers/bounded-child'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { readCiPlacement } from '../../../ci/placement'
import { resolvePrReadyGate } from '../../../ci/pr-ready-gate'
import { localPlatformOf } from '../../../ci/repo-context'
import { hermeticPath } from '../../helpers/hermetic-path'
import { installPlacementCli, placementCliEnv, writePlacement } from '../../helpers/placement-cli'

const exec = promisify(execFile)
const CLI = path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/github-pr-cli.sh')
const TEMPLATE = path.resolve(__dirname, '../../../../scaffolds/skills-templates/workflow/github-pr-cli.sh')
const ACTIONS_APP = 15368
const GATE_CONTEXT = 'CI / Required gate'
/** What can write on a terminal or reorder text: a control character, DEL, a C1 control and the bidirectional override. */
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/

// #1417 (FR-CIP-003) — the pull-request-ready gate follows the placement. `ci.placement.prReady` says where the check that makes a pull
// request ready runs: on this computer or on a machine an executor drives, the gate reads the local statuses as it always did (and, since
// this ticket, refuses a green status that says it ran where the placement does not allow); on GitHub, or on a machine registered as a
// self-hosted runner, it reads the required checks of the base branch for the exact head. A real Git repository with a bare origin stands in
// for the project; only `gh` is a shim, and it answers GitHub's own shapes (rulesets, branch protection, check runs, workflow runs and
// the combined status of one SHA) and applies the `--jq` expression the script sends, so that the projections of the script are the ones
// under test.
describe('github-pr-cli pull-request-ready gate: it follows the placement (#1417)', () => {
  let root: string
  let work: string
  let env: NodeJS.ProcessEnv
  let log: string

  interface CheckRun {
    name?: string
    status?: string
    conclusion?: string | null
    app?: { id: number | null } | null
    check_suite?: { id: number }
    /** `null` for a run that is queued: it has not started. */
    started_at?: string | null
  }
  interface WorkflowRun {
    id?: number
    check_suite_id?: number
    event?: string
    path?: string
    created_at?: string
  }
  interface Published {
    context: string
    state: string
    description?: string | null
    creator?: { login: string }
    updated_at?: string
  }

  const git = (...args: string[]) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8' }).trim()
  const head = () => git('rev-parse', 'HEAD')
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '')
  const pr = (overrides: Record<string, unknown> = {}) => ({
    number: 123,
    url: 'https://github.com/FakeOrg/FakeRepo/pull/123',
    title: '[#42] Sample ticket',
    headRefName: 'feature/42-work',
    headRefOid: head(),
    baseRefName: 'develop',
    isCrossRepository: false,
    body: 'Resolves #42',
    closingIssuesReferences: [{ number: 42, url: 'https://github.com/FakeOrg/FakeRepo/issues/42' }],
    isDraft: true,
    ...overrides
  })
  // GitHub's own shapes, with the fields it sends besides the ones the script reads
  const rules = (...checks: Array<{ context: string; integration_id?: number | null }>) =>
    JSON.stringify([
      { type: 'deletion', ruleset_id: 1 },
      { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: checks }, ruleset_id: 1 }
    ])
  const gateRule = () => rules({ context: GATE_CONTEXT, integration_id: ACTIONS_APP })
  const classic = (protection: unknown) => JSON.stringify({ name: 'develop', protected: true, ...(protection === undefined ? {} : { protection }) })
  const checkRun = (over: CheckRun = {}) => ({
    name: GATE_CONTEXT,
    status: 'completed',
    conclusion: 'success',
    app: { id: ACTIONS_APP },
    check_suite: { id: 900 },
    started_at: '2026-12-20T10:00:00Z',
    html_url: 'https://github.com/FakeOrg/FakeRepo/actions/runs/50527428052/job/1',
    ...over
  })
  const runs = (...entries: CheckRun[]) => JSON.stringify({ total_count: entries.length, check_runs: entries })
  const workflowRun = (over: WorkflowRun = {}) => ({ id: 50527428052, check_suite_id: 900, event: 'workflow_dispatch', path: '.github/workflows/test.yml', status: 'completed', ...over })
  const workflowRuns = (...entries: WorkflowRun[]) => JSON.stringify({ total_count: entries.length, workflow_runs: entries })
  const combined = (...entries: Published[]) =>
    JSON.stringify({ state: 'success', sha: 'x', total_count: entries.length, statuses: entries.map((entry) => ({ id: 1, created_at: '2026-12-20T10:00:00Z', ...entry })) })
  const ok = (context: string, description?: string | null): Published => ({ context, state: 'success', ...(description === undefined ? {} : { description }) })
  /** A check run of a run that GitHub accepted and has not started yet. */
  const queued = (over: CheckRun = {}): CheckRun => checkRun({ status: 'queued', conclusion: null, started_at: null, ...over })
  /** What GitHub lists of the events of a pull request (issues/{n}/events): who did what, and when. */
  const events = (...entries: Array<{ event: string; created_at: string }>) => JSON.stringify(entries.map((entry, index) => ({ id: index + 1, actor: { login: 'developer' }, ...entry })))
  const readyAt = (created_at: string) => ({ event: 'ready_for_review', created_at })
  const draftAt = (created_at: string) => ({ event: 'convert_to_draft', created_at })

  /**
   * The manifest of the project: the workflow, a required list of local statuses, and the `ci` block the test names. The gate reads the
   * placement through the CLI (`sf ci placement --json`), so the stand-in CLI of the sandbox answers with what the real reader says of
   * this manifest, which `answering` may change: that is how a test makes the reader report what the manifest alone does not say.
   */
  const manifest = async (ci?: unknown, localCi: unknown = { requiredStatuses: ['local-unit', 'local-lint'] }, answering?: (placement: Record<string, unknown>) => Record<string, unknown>) => {
    const content = {
      workflow: {
        workingBranch: 'develop',
        prTargetBranch: 'develop',
        releaseBranch: 'master',
        branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
        ...(localCi === null ? {} : { localCi })
      },
      ...(ci === undefined ? {} : { ci })
    }
    await writeFile(path.join(work, '.saasfoundry.json'), JSON.stringify(content))
    writePlacement(root, content, answering)
  }
  /** What a reader that knows the constraints of #1416 says when the recorded placement no longer holds against them. */
  const stateIssue = (path: string, issue: string, remediation: string) => ({ path, issue, remediation, kind: 'state' as 'state' | 'shape' })
  const reporting =
    (...issues: Array<ReturnType<typeof stateIssue>>) =>
    (placement: Record<string, unknown>): Record<string, unknown> => ({ ...placement, issues: [...(placement.issues as unknown[]), ...issues] })
  const placed = (prReady: unknown, rest: Record<string, unknown> = {}) => ({ placement: { prReady }, ...rest })
  const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', trusted: true, ...extra })
  const onMachine = (extra: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => placed('mac-mini', { resources: { github: {}, local: {}, machines: [machine(extra)] }, ...rest })
  /** A self-hosted runner is a Linux machine (#1423): a Mac or a Windows machine recorded as one takes no work, so the runner of these tests is not one. */
  const onRunner = () => placed('build-box', { resources: { github: {}, local: {}, machines: [{ label: 'build-box', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }] } })

  async function run(args: string[], changes: NodeJS.ProcessEnv = {}) {
    try {
      const result = await exec('/bin/bash', [CLI, ...args], {
        cwd: work,
        env: { ...env, STATUS_SHA: head(), DATA_SHA: head(), PRS: JSON.stringify([pr()]), ...changes }
      })
      return { code: 0, ...result }
    } catch (error) {
      return error as { code: number; stdout: string; stderr: string }
    }
  }
  const gate = (changes: NodeJS.ProcessEnv = {}) => run(['local-ci-gate', '42'], changes)
  /** What GitHub answers for a head whose check runs, workflow runs and statuses are the given ones. */
  const forge = (checks: CheckRun[], workflows: WorkflowRun[] = [workflowRun()], statuses: Published[] = []): NodeJS.ProcessEnv => ({
    RULES: gateRule(),
    CLASSIC: classic(undefined),
    CHECK_RUNS: runs(...checks),
    WORKFLOW_RUNS: workflowRuns(...workflows),
    COMBINED: combined(...statuses)
  })

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'sf-pr-ready-placement-'))
    work = path.join(root, 'work')
    log = path.join(root, 'calls')
    await mkdir(path.join(root, 'bin'))
    await mkdir(work)
    // `gh api <path> [--paginate] [--jq <expr>]`: the body registered for the path, then the expression the script sent. FAIL names the reads
    // that fail (rules, classic, checks, workflows, status, events, user). A commit other than the head has no check run and no workflow run.
    // `gh api user` answers the account that runs the gate (ME), as gh prints a string: raw.
    const gh = `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
jqexpr=""; prev=""
for a in "$@"; do if [ "$prev" = --jq ]; then jqexpr="$a"; fi; prev="$a"; done
answer() { if [ -n "$jqexpr" ]; then printf '%s' "$1" | jq -c "$jqexpr"; else printf '%s' "$1"; fi; }
fails() { case ",$FAIL," in *",$1,"*) return 0;; esac; return 1; }
case "$1 $2" in
  'issue view') echo 'Sample ticket';;
  'pr list')
    if [ -f "$READY_MARKER" ]; then printf '%s' "$PRS" | jq --argjson draft "$(cat "$READY_MARKER")" 'map(.isDraft = $draft)'
    else printf '%s' "$PRS"; fi;;
  'pr create') echo 'https://github.com/FakeOrg/FakeRepo/pull/123';;
  'pr ready') if [ "$4" = --undo ]; then echo true; else echo false; fi > "$READY_MARKER";;
  'pr comment') ;;
  'api '*)
    case "$2" in
      repos/FakeOrg/FakeRepo/rules/branches/*) if fails rules; then exit 1; fi; answer "$RULES";;
      repos/FakeOrg/FakeRepo/branches/*) if fails classic; then exit 1; fi; answer "$CLASSIC";;
      repos/FakeOrg/FakeRepo/commits/*/check-runs*) if fails checks; then exit 1; fi
        case "$2" in *"/commits/$DATA_SHA/check-runs"*) answer "$CHECK_RUNS";; *) answer '{"check_runs":[]}';; esac;;
      repos/FakeOrg/FakeRepo/actions/runs*) if fails workflows; then exit 1; fi
        case "$2" in *"head_sha=$DATA_SHA&"*) answer "$WORKFLOW_RUNS";; *) answer '{"workflow_runs":[]}';; esac;;
      repos/FakeOrg/FakeRepo/commits/*/status*) if fails status; then exit 1; fi
        case "$2" in *"/commits/$STATUS_SHA/status"*) answer "$COMBINED";; *) answer '{"statuses":[]}';; esac;;
      repos/FakeOrg/FakeRepo/issues/*/events*) if fails events; then exit 1; fi; answer "$EVENTS";;
      user) if fails user; then exit 1; fi; printf '{"login":"%s"}' "$ME" | jq -r "\${jqexpr:-.}";;
      *) echo '[]';;
    esac;;
  *) exit 1;;
esac
`
    writeFileSync(path.join(root, 'bin', 'gh'), gh)
    chmodSync(path.join(root, 'bin', 'gh'), 0o755)
    // the CLI of the project (`saasfoundryai` on the PATH): it answers `ci placement --json` with what the test prepared (`manifest`)
    installPlacementCli(path.join(root, 'bin'))
    env = {
      ...process.env,
      PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
      ...placementCliEnv(root),
      GH_REPO: 'FakeOrg/FakeRepo',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      NO_COLOR: '1',
      CALLS: log,
      READY_MARKER: path.join(root, 'ready'),
      FAIL: '',
      RULES: '[]',
      CLASSIC: JSON.stringify({ name: 'develop', protected: false }),
      CHECK_RUNS: runs(),
      WORKFLOW_RUNS: workflowRuns(),
      COMBINED: combined(),
      EVENTS: '[]',
      ME: 'developer'
    }
    execFileSync('git', ['init', '--bare', '-b', 'develop', path.join(root, 'origin.git')], { env })
    git('init', '-b', 'develop')
    await manifest(placed('github'))
    git('add', '.saasfoundry.json')
    git('commit', '-m', 'chore: manifest')
    git('remote', 'add', 'origin', path.join(root, 'origin.git'))
    git('push', 'origin', 'develop')
    git('checkout', '-b', 'feature/42-work')
    writeFileSync(path.join(work, 'work.txt'), 'work\n')
    git('add', 'work.txt')
    git('commit', '-m', 'feat(#42): work')
    git('push', 'origin', 'feature/42-work')
  })

  afterEach(async () => rm(root, { recursive: true, force: true }))

  describe('placed on GitHub, the required checks of the base branch are the gate (AC-1)', () => {
    it('lets ready-pr mark a head ready on its green required check, with no local status, and says which run produced it', async () => {
      const result = await run(['ready-pr', '42'], forge([checkRun()]))
      expect(result.code).toBe(0)
      expect(calls()).toContain('pr ready 123')
      expect(result.stdout).toContain('✓ Pull-request-ready check green on')
      expect(result.stdout).toContain('(placed on github): 1 check(s) required by develop')
      expect(result.stdout).toContain('  where each ran, as GitHub reports it:\n')
      expect(result.stdout).toContain(`    ${GATE_CONTEXT}: GitHub Actions run 50527428052 (workflow_dispatch, .github/workflows/test.yml)`)
      expect(result.stdout).not.toContain('Local CI green')
    })

    it('does not read the local statuses at all, and ignores workflow.localCi.requiredStatuses', async () => {
      await manifest(placed('github'), { requiredStatuses: ['local-never-published'] })
      const result = await gate(forge([checkRun()]))
      expect(result.code).toBe(0)
      expect(calls()).not.toContain('/status?per_page=100 --jq [.statuses[] | {context, state, description}]')
      expect(result.stderr).not.toContain('local-never-published')
    })

    it('does not need the local list to be readable', async () => {
      await manifest(placed('github'), { requiredStatuses: 'not a list' })
      const result = await gate(forge([checkRun()]))
      expect(result.code).toBe(0)
    })

    it('reads the required checks of the base branch of the pull request, rulesets and classic protection together', async () => {
      const result = await gate({
        ...forge(
          [checkRun(), checkRun({ name: 'Dependency security / Dependency security', check_suite: { id: 901 } })],
          [workflowRun(), workflowRun({ id: 7, check_suite_id: 901, path: '.github/workflows/dependency-security.yml' })]
        ),
        CLASSIC: classic({
          required_status_checks: {
            enforcement_level: 'non_admins',
            contexts: ['Dependency security / Dependency security'],
            checks: [{ context: 'Dependency security / Dependency security', app_id: null }]
          }
        })
      })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('2 check(s) required by develop')
      expect(result.stdout).toContain('    Dependency security / Dependency security: GitHub Actions run 7 (workflow_dispatch, .github/workflows/dependency-security.yml)')
    })

    it('reads classic protection that lists contexts only', async () => {
      // a check of another app has no workflow run of GitHub Actions behind it
      const result = await gate({ ...forge([checkRun({ name: 'build', app: { id: 4 } })], []), RULES: '[]', CLASSIC: classic({ required_status_checks: { contexts: ['build'] } }) })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('    build: check run of app 4')
    })

    it('reads an app that GitHub reports as -1 as any app', async () => {
      const result = await gate({ ...forge([checkRun({ name: 'build', app: { id: 4 } })]), RULES: rules({ context: 'build', integration_id: -1 }) })
      expect(result.code).toBe(0)
    })

    it('asks GitHub for the exact head, the base branch encoded, and every check run of it, not the latest per name', async () => {
      await gate({ ...forge([checkRun()]), PRS: JSON.stringify([pr({ baseRefName: 'release/1.6' })]) })
      expect(calls()).toContain('repos/FakeOrg/FakeRepo/rules/branches/release%2F1.6')
      expect(calls()).toContain(`repos/FakeOrg/FakeRepo/commits/${head()}/check-runs?per_page=100&filter=all`)
      expect(calls()).toContain(`repos/FakeOrg/FakeRepo/actions/runs?head_sha=${head()}&per_page=100`)
    })

    it('goes through every page GitHub has', async () => {
      await gate(forge([checkRun()]))
      expect(calls()).toMatch(/commits\/[0-9a-f]+\/check-runs\?per_page=100&filter=all --paginate/)
      expect(calls()).toMatch(/actions\/runs\?head_sha=[0-9a-f]+&per_page=100 --paginate/)
    })
  })

  describe('a draft run defers the validation, so it never makes a head ready (decision D1)', () => {
    const deferred = () => forge([checkRun()], [workflowRun({ event: 'pull_request' })])

    it('refuses a head whose only green run is a pull_request run of a draft, and names the workflow to run', async () => {
      const result = await run(['ready-pr', '42'], deferred())
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`✗ The pull-request-ready check is not green on ${head().slice(0, 8)} (feature/42-work, PR #123):`)
      expect(result.stderr).toContain(`    ${GATE_CONTEXT}: only a draft run, which defers the validation`)
      expect(result.stderr).toContain('  Placed on: github (ci.placement.prReady; sf ci placement shows it).')
      expect(result.stderr).toContain('  Required checks: 1 check(s) required by develop (rulesets and branch protection).')
      expect(result.stderr).toContain('  Run: gh workflow run test.yml --ref feature/42-work   (the full validation of this exact commit), then retry.')
      expect(result.stderr).toContain('Pull request #123 stays a draft')
      expect(calls()).not.toContain('pr ready')
    })

    it('does the same for pull_request_target', async () => {
      const result = await gate(forge([checkRun()], [workflowRun({ event: 'pull_request_target' })]))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('only a draft run, which defers the validation')
    })

    it('counts a pull_request run once the pull request is no longer a draft', async () => {
      const result = await gate({ ...deferred(), PRS: JSON.stringify([pr({ isDraft: false })]) })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('GitHub Actions run 50527428052 (pull_request, .github/workflows/test.yml)')
    })

    it('counts a push run, which validates the head', async () => {
      const result = await gate(forge([checkRun()], [workflowRun({ event: 'push' })]))
      expect(result.code).toBe(0)
    })

    it('does not take a check run for a GitHub Actions run unless a workflow run is linked to its check suite: it is the check run of its app', async () => {
      const result = await gate(forge([checkRun()], []))
      expect(result.code).toBe(0)
      expect(result.stdout).toContain(`    ${GATE_CONTEXT}: check run of app ${ACTIONS_APP}`)
    })

    it('does not hold the number of the GitHub Actions app: a run is one of Actions by the workflow run linked to its suite (GitHub Enterprise Server numbers its apps differently)', async () => {
      const ghes = { ...forge([checkRun({ app: { id: 42 } })], [workflowRun({ event: 'pull_request' })]), RULES: rules({ context: GATE_CONTEXT, integration_id: 42 }) }
      const draft = await gate(ghes)
      expect(draft.code).not.toBe(0)
      expect(draft.stderr).toContain(`    ${GATE_CONTEXT}: only a draft run, which defers the validation`)
      const dispatched = await gate({ ...ghes, WORKFLOW_RUNS: workflowRuns(workflowRun()) })
      expect(dispatched.code).toBe(0)
      expect(dispatched.stdout).toContain('GitHub Actions run 50527428052 (workflow_dispatch')
    })

    it('does not read the events of a pull request that is a draft: nothing was taken out of draft', async () => {
      await run(['ready-pr', '42'], deferred())
      expect(calls()).not.toContain('/events')
    })

    it('decides on the run that validated: a green dispatch run beside a deferred draft run is green', async () => {
      const result = await gate(
        forge(
          [checkRun({ check_suite: { id: 900 }, started_at: '2026-12-20T10:00:00Z' }), checkRun({ check_suite: { id: 901 }, started_at: '2026-12-20T11:00:00Z' })],
          [workflowRun(), workflowRun({ id: 51, check_suite_id: 901, event: 'pull_request' })]
        )
      )
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('GitHub Actions run 50527428052 (workflow_dispatch')
    })

    it('shows a dispatch run that is still going as pending, and asks to wait for it, not to run it again', async () => {
      const result = await gate(
        forge(
          [checkRun({ started_at: '2026-12-20T10:00:00Z' }), checkRun({ status: 'in_progress', conclusion: null, check_suite: { id: 902 }, started_at: '2026-12-20T11:00:00Z' })],
          [workflowRun(), workflowRun({ id: 52, check_suite_id: 902 })]
        )
      )
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${GATE_CONTEXT}: pending (in_progress)`)
      expect(result.stderr).toContain('  Wait for the pending check(s) to finish, then retry.')
      expect(result.stderr).not.toContain('  Run: gh workflow run')
    })

    it('opens a pull request (create-pr without --draft) only on a run that validated: there is no pull request yet', async () => {
      const result = await run(['create-pr', '42'], { ...deferred(), PRS: '[]' })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('only a draft run, which defers the validation')
      expect(result.stderr).toContain('No pull request was created.')
      expect(calls()).not.toContain('pr create')
    })

    it('opens it on a dispatch run, from the base branch the pull request will target', async () => {
      const result = await run(['create-pr', '42'], { ...forge([checkRun()]), PRS: '[]' })
      expect(result.code).toBe(0)
      expect(calls()).toContain('pr create')
      expect(calls()).toContain('rules/branches/develop')
    })
  })

  // The deferral does not end with the draft state: the workflow run of a `pull_request` event that was created while the pull request was
  // a draft deferred the validation, and it stays the latest green run until the run that taking the pull request out of draft starts
  // has reported (the workflow listens to ready_for_review). So a pull request that is ready counts the runs created after it was.
  describe('a run from before the pull request was ready still defers the validation, once it is no longer a draft', () => {
    const wasDraft = (...entries: Array<{ event: string; created_at: string }>) => ({ PRS: JSON.stringify([pr({ isDraft: false })]), EVENTS: events(...entries) })
    // created while it was a draft, then taken out of draft at 10:00
    const draftRun = checkRun({ check_suite: { id: 900 }, started_at: '2026-12-20T09:00:10Z' })
    const draftWorkflow = workflowRun({ id: 50, check_suite_id: 900, event: 'pull_request', created_at: '2026-12-20T09:00:05Z' })
    const readyWorkflow = workflowRun({ id: 60, check_suite_id: 901, event: 'pull_request', created_at: '2026-12-20T10:00:05Z' })

    it('refuses a pull request taken out of draft whose only green run is the one of its draft', async () => {
      const result = await gate({ ...forge([draftRun], [draftWorkflow]), ...wasDraft(readyAt('2026-12-20T10:00:00Z')) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${GATE_CONTEXT}: only a run from before the pull request was ready, which defers the validation`)
      expect(result.stderr).toContain('  A run that taking the pull request out of draft started counts once it is green: wait for it if it is on its way.')
      expect(result.stderr).toContain('  Run: gh workflow run test.yml --ref feature/42-work')
      expect(calls()).toContain('repos/FakeOrg/FakeRepo/issues/123/events?per_page=100 --paginate')
    })

    it('waits for the run that taking it out of draft started, which is queued and has no start time yet, rather than counting the draft run', async () => {
      const result = await gate({ ...forge([draftRun, queued({ check_suite: { id: 901 } })], [draftWorkflow, readyWorkflow]), ...wasDraft(readyAt('2026-12-20T10:00:00Z')) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${GATE_CONTEXT}: pending (queued)`)
      expect(result.stderr).toContain('  Wait for the pending check(s) to finish, then retry.')
      expect(result.stderr).not.toContain('  Run: gh workflow run')
      expect(result.stderr).not.toContain('defers the validation')
    })

    it('counts that run once it is green, and says which one it is', async () => {
      const result = await gate({
        ...forge([draftRun, checkRun({ check_suite: { id: 901 }, started_at: '2026-12-20T10:00:10Z' })], [draftWorkflow, readyWorkflow]),
        ...wasDraft(readyAt('2026-12-20T10:00:00Z'))
      })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('GitHub Actions run 60 (pull_request, .github/workflows/test.yml)')
    })

    it('refuses on the run that taking it out of draft started when it is red, however green the one before', async () => {
      const result = await gate({
        ...forge([draftRun, checkRun({ check_suite: { id: 901 }, started_at: '2026-12-20T10:00:10Z', conclusion: 'failure' })], [draftWorkflow, readyWorkflow]),
        ...wasDraft(readyAt('2026-12-20T10:00:00Z'))
      })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${GATE_CONTEXT}: failure`)
    })

    it('keeps a run of another event from before it was ready: only the events of a pull request defer the validation', async () => {
      const result = await gate({ ...forge([checkRun()], [workflowRun({ created_at: '2026-12-20T09:00:00Z' })]), ...wasDraft(readyAt('2026-12-20T10:00:00Z')) })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('GitHub Actions run 50527428052 (workflow_dispatch')
    })

    it('counts the runs of a pull request that was never a draft: it has no event that took it out of draft', async () => {
      const result = await gate({ ...forge([draftRun], [draftWorkflow]), ...wasDraft() })
      expect(result.code).toBe(0)
    })

    it('goes by the last time it was taken out of draft, and by nothing it was before', async () => {
      const history = wasDraft(readyAt('2026-12-20T08:00:00Z'), draftAt('2026-12-20T09:00:00Z'), readyAt('2026-12-20T11:00:00Z'))
      const between = await gate({ ...forge([checkRun({ started_at: '2026-12-20T10:30:10Z' })], [workflowRun({ event: 'pull_request', created_at: '2026-12-20T10:30:00Z' })]), ...history })
      expect(between.code).not.toBe(0)
      expect(between.stderr).toContain('only a run from before the pull request was ready')
      const after = await gate({ ...forge([checkRun({ started_at: '2026-12-20T11:00:10Z' })], [workflowRun({ event: 'pull_request', created_at: '2026-12-20T11:00:05Z' })]), ...history })
      expect(after.code).toBe(0)
    })

    it('does not count a run it cannot date, once the pull request was taken out of draft', async () => {
      const result = await gate({ ...forge([checkRun()], [workflowRun({ event: 'pull_request' })]), ...wasDraft(readyAt('2026-12-20T10:00:00Z')) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('only a run from before the pull request was ready')
    })

    it('refuses when it cannot tell when the pull request was taken out of draft', async () => {
      const result = await gate({ ...forge([draftRun], [draftWorkflow]), ...wasDraft(readyAt('2026-12-20T10:00:00Z')), FAIL: 'events' })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('Could not read when pull request #123 was taken out of draft, so the pull-request-ready gate cannot be checked.')
    })

    it('puts a queued run after every run that started, whether the pull request is a draft or not: the check it reports is not known yet', async () => {
      const result = await gate(forge([checkRun({ started_at: '2026-12-20T10:00:00Z' }), queued({ check_suite: { id: 902 } })], [workflowRun(), workflowRun({ id: 61, check_suite_id: 902 })]))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${GATE_CONTEXT}: pending (queued)`)
      expect(result.stderr).toContain('  Wait for the pending check(s) to finish, then retry.')
    })
  })

  describe('what GitHub accepts, and nothing more (the trust of the gate)', () => {
    it('does not count a commit status of the name of a check that is bound to an app: anyone who can publish a status could', async () => {
      const result = await gate(forge([], [], [ok(GATE_CONTEXT)]))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${GATE_CONTEXT}: missing`)
    })

    describe('a required check bound to no app is satisfied by a commit status, as GitHub merges it, and any token can post one', () => {
      const unbound = (login: string) => ({
        ...forge([], [], [{ ...ok('legacy-ci'), creator: { login }, updated_at: '2026-12-20T10:00:00Z' }]),
        RULES: rules({ context: 'legacy-ci' })
      })

      it('counts a status posted by another account, and warns that no app is bound to the check, naming the ruleset change', async () => {
        const result = await gate(unbound('octocat'))
        expect(result.code).toBe(0)
        expect(result.stdout).toContain('    legacy-ci: commit status from octocat (no app is bound to this check, so any token could have posted it)')
        expect(result.stderr).toContain(
          '⚠ legacy-ci is satisfied by a commit status, and no app is bound to it in the ruleset of develop: any token can post such a status, so it does not show that GitHub ran the check. Bind the check to the app that runs it (the integration of its required status check) to close that.'
        )
      })

      it('refuses a status posted by the account that runs the gate: an agent with the same token could have published it, and it shows nothing of what GitHub ran', async () => {
        const result = await run(['ready-pr', '42'], unbound('developer'))
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain(
          '    legacy-ci: a commit status from developer, the account that runs the gate: no app is bound to this check, and a status anyone with a token can post does not show that GitHub ran it'
        )
        expect(result.stderr).toContain(
          '  Bind the check to the app that runs it (the integration of its required status check in the ruleset of develop): only a check run of that app then counts, and no status can stand in for it.'
        )
        expect(result.stderr).not.toContain('  Run: gh workflow run')
        expect(result.stderr).toContain('Pull request #123 stays a draft')
        expect(calls()).not.toContain('pr ready')
      })

      it('tells the account that runs the gate from its status whatever the case of the login', async () => {
        const result = await gate({ ...unbound('Developer'), ME: 'developer' })
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain('a commit status from Developer, the account that runs the gate')
      })

      it('refuses a status when the account that runs the gate cannot be read: it cannot be told from one of its own', async () => {
        const result = await gate({ ...unbound('octocat'), FAIL: 'user' })
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain(
          '    legacy-ci: a commit status from octocat, and the account that runs the gate could not be read, so it cannot be told from one of yours: no app is bound to this check'
        )
      })

      it('does not ask who runs the gate when every required check is bound to an app', async () => {
        await gate(forge([checkRun()]))
        expect(calls()).not.toContain('api user')
      })

      it('does not warn about a check run of an app, bound or not: GitHub says which app posted it', async () => {
        const result = await gate({ ...forge([checkRun({ name: 'build', app: { id: 4 } })], []), RULES: rules({ context: 'build' }) })
        expect(result.code).toBe(0)
        expect(result.stderr).not.toContain('⚠')
      })
    })

    it('does not count a check run of the name from another app', async () => {
      const result = await gate(forge([checkRun({ app: { id: 99 } })]))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${GATE_CONTEXT}: missing`)
    })

    it('does not count a green run of another commit: the head is the one that was verified', async () => {
      const result = await gate({ ...forge([checkRun()]), DATA_SHA: '0'.repeat(40) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${GATE_CONTEXT}: missing`)
    })

    it.each([
      ['failure', 'failure'],
      ['cancelled', 'cancelled'],
      ['timed_out', 'timed_out'],
      ['skipped', 'skipped'],
      ['neutral', 'neutral']
    ])('refuses a required check that concluded %s, and says so', async (_name, conclusion) => {
      const result = await gate(forge([checkRun({ conclusion })]))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${GATE_CONTEXT}: ${conclusion}`)
      expect(result.stderr).toContain('  Run: gh workflow run test.yml --ref feature/42-work')
    })

    it('takes the most recent verdict: a red rerun after a green run is red, a green rerun after a red run is green', async () => {
      const older = checkRun({ started_at: '2026-12-20T10:00:00Z', check_suite: { id: 900 } })
      const newer = (over: CheckRun) => checkRun({ started_at: '2026-12-20T12:00:00Z', check_suite: { id: 901 }, ...over })
      const workflows = [workflowRun(), workflowRun({ id: 2, check_suite_id: 901 })]
      const red = await gate(forge([older, newer({ conclusion: 'failure' })], workflows))
      expect(red.code).not.toBe(0)
      expect(red.stderr).toContain(`    ${GATE_CONTEXT}: failure`)
      const green = await gate(forge([checkRun({ conclusion: 'failure', started_at: '2026-12-20T10:00:00Z' }), newer({})], workflows))
      expect(green.code).toBe(0)
      expect(green.stdout).toContain('GitHub Actions run 2 (workflow_dispatch')
    })

    it('needs every required check, and lists only the ones that are not green', async () => {
      const result = await gate({
        ...forge([checkRun()]),
        RULES: rules({ context: GATE_CONTEXT, integration_id: ACTIONS_APP }, { context: 'Dependency security / Dependency security', integration_id: ACTIONS_APP })
      })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    Dependency security / Dependency security: missing')
      expect(result.stderr).not.toContain(`    ${GATE_CONTEXT}:`)
      expect(result.stderr).toContain('2 check(s) required by develop')
    })

    it('shows only printable ASCII of what a publisher chose: a check name, a workflow path, a login', async () => {
      const hostile = 'build\u001b[2J\u202e (x)'
      const result = await gate({
        ...forge([checkRun({ name: hostile })], [workflowRun({ path: '.github/workflows/t\u001b[31mest.yml' })]),
        RULES: rules({ context: hostile, integration_id: ACTIONS_APP })
      })
      expect(result.code).toBe(0)
      expect(result.stdout).not.toMatch(CONTROL)
      expect(result.stdout).toContain('    build[2J (x): GitHub Actions run 50527428052')
    })
  })

  describe('a base branch the gate cannot read, or that requires nothing, is a refusal', () => {
    it('refuses a base branch that requires no status check: GitHub would merge a pull request with no verdict', async () => {
      const result = await gate({ ...forge([checkRun()]), RULES: '[{"type":"deletion"}]' })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('✗ The pull-request-ready check is placed on github, but develop requires no status check: GitHub would merge a pull request with no verdict.')
      expect(result.stderr).toContain('  Placed on: github (ci.placement.prReady; sf ci placement shows it).')
      expect(result.stderr).toContain('sf ci policy set fixed local')
      expect(result.stdout).not.toContain('green')
    })

    it.each([
      ['the rulesets', 'rules', 'Could not read the required checks of develop'],
      ['the branch protection', 'classic', 'Could not read the required checks of develop'],
      ['the check runs', 'checks', 'Could not read the checks GitHub reports for'],
      ['the workflow runs', 'workflows', 'Could not read the checks GitHub reports for'],
      ['the commit statuses', 'status', 'Could not read the checks GitHub reports for']
    ])('refuses when %s cannot be read', async (_name, failing, message) => {
      const result = await run(['ready-pr', '42'], { ...forge([checkRun()]), FAIL: failing })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(message)
      expect(result.stderr).toContain('Pull request #123 stays a draft')
      expect(calls()).not.toContain('pr ready')
    })

    it('refuses an answer it cannot read as a list of check runs', async () => {
      const result = await gate({ ...forge([checkRun()]), CHECK_RUNS: '{"check_runs":"nope"}' })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('Could not read the checks GitHub reports for')
    })
  })

  describe('--skip-local-ci skips the placed gate, whatever its mode', () => {
    it('skips the forge gate, says where it was placed, and records the skip on the pull request', async () => {
      const result = await run(['ready-pr', '42', '--skip-local-ci', 'runner offline'], forge([]))
      expect(result.code).toBe(0)
      expect(result.stderr).toContain('⚠ Pull-request-ready gate skipped (placed on github): runner offline')
      expect(calls()).toContain('pr comment 123 --body Local CI gate skipped: runner offline')
      expect(calls()).toContain('pr ready 123')
      expect(calls()).not.toContain('rules/branches')
    })
  })

  describe('placed on this computer or on a machine an executor drives, the statuses are the gate (AC-2, AC-3)', () => {
    const statuses = combined(ok('local-unit'), ok('local-lint'))

    it('refuses a head without the required statuses on this computer, as it always did, and names the placement and the command', async () => {
      await manifest(placed('local'), { requiredStatuses: ['local-unit', 'local-lint'] })
      const result = await gate({ COMBINED: combined(ok('local-lint')) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`✗ The project's local CI is not green on ${head().slice(0, 8)} (feature/42-work, PR #123):`)
      expect(result.stderr).toContain('    local-unit: missing')
      expect(result.stderr).toContain('  Required statuses: 2 status(es) of workflow.localCi.requiredStatuses (.saasfoundry.json).')
      expect(result.stderr).toContain('  Placed on: this computer (ci.placement.prReady; sf ci placement shows it).')
      expect(result.stderr).toContain("  Run the project's local CI on this exact commit so that it publishes these statuses, then retry.")
      expect(result.stderr).toContain('Pull request #123 has not passed the local CI gate.')
      expect(calls()).not.toContain('rules/branches')
    })

    it('keeps the refusal of a project that records no placement exactly as it was: no placement line', async () => {
      await manifest(undefined)
      const result = await gate({ COMBINED: combined(ok('local-lint')) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).not.toContain('Placed on')
      expect(result.stderr).toContain('  Required statuses: 2 status(es) of workflow.localCi.requiredStatuses (.saasfoundry.json).\n  Run the project')
    })

    it('opens on green statuses published from this computer', async () => {
      await manifest(placed('local'))
      const result = await gate({ COMBINED: statuses })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('✓ Local CI green on')
    })

    it('refuses a machine an executor drives when its statuses are missing, naming the machine', async () => {
      await manifest(onMachine())
      const result = await gate({ COMBINED: combined() })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    local-unit: missing')
      expect(result.stderr).toContain('  Placed on: mac-mini, a machine an executor drives (ci.placement.prReady; sf ci placement shows it): only a status that ran there counts.')
      expect(calls()).not.toContain('rules/branches')
    })

    it('reads a machine that does not say how it is driven as an executor, and a machine "executor" the same', async () => {
      await manifest(onMachine({ via: 'executor' }))
      const result = await gate({ COMBINED: combined() })
      expect(result.stderr).toContain('Placed on: mac-mini, a machine an executor drives')
    })

    it('reads a machine registered as a self-hosted runner as GitHub: its verdicts are the forge checks', async () => {
      await manifest(onRunner())
      const result = await run(['ready-pr', '42'], forge([checkRun()]))
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('(placed on build-box, a self-hosted runner)')
      expect(calls()).toContain('rules/branches/develop')
    })

    it('says, for a runner, what it is placed on, in the refusal', async () => {
      await manifest(onRunner())
      const result = await gate(forge([]))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('  Placed on: build-box, a self-hosted runner (ci.placement.prReady; sf ci placement shows it).')
    })

    it('names the command that publishes the statuses (molten ci run) when a pipeline does', async () => {
      await manifest(placed('local'), null)
      await mkdir(path.join(work, '.molten'), { recursive: true })
      await writeFile(path.join(work, '.molten', 'project.json'), JSON.stringify({ ci: { statuses: 'github', jobs: [{ name: 'unit' }] } }))
      const result = await gate({ COMBINED: combined() })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('  Run: molten ci run feature/42-work')
    })
  })

  // A status can say where it ran. The description is its publisher's word, so it is read to refuse and never to accept: it can only make
  // a gate stricter, never open one (the #1456 hand-over: what it says is compared with the placement and ci.overflow).
  describe('where a green status says it ran must be where the placement allows (rule P, decision D2)', () => {
    const overflowToGithub = { overflow: { to: 'github', when: 'loaded' } }
    const both = (unit: string | undefined, lint: string | undefined = undefined) => combined(ok('local-unit', unit), ok('local-lint', lint))

    it('accepts a status published from the overflow target, and says where it ran', async () => {
      await manifest(placed('local', overflowToGithub))
      const result = await gate({ COMBINED: both('ran on github (run 42)', 'ran on github (run 42)') })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('  where each ran, as its publisher states (not verified):\n    local-unit: ran on github (run 42)\n    local-lint: ran on github (run 42)\n')
    })

    it('accepts it when the placement is the default and only the overflow is declared', async () => {
      await manifest(overflowToGithub)
      const result = await gate({ COMBINED: both('ran on github (run 42)', 'ran on github') })
      expect(result.code).toBe(0)
    })

    it('refuses a status that says it ran on GitHub when no overflow is declared, naming what it says and what the placement allows', async () => {
      await manifest(placed('local'))
      const result = await gate({ COMBINED: both('ran on github (run 42)', undefined) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    local-unit: success, ran on github (run 42), which the placement does not allow')
      expect(result.stderr).not.toContain('local-lint:')
      expect(result.stderr).toContain('  Placed on: this computer, and ci.overflow declares no usable target (ci.placement.prReady; sf ci placement shows it).')
      expect(result.stderr).toContain('  Rerun the job where the placement puts it, or ask the developer to declare that target in ci.overflow.')
      expect(result.stdout).not.toContain('Local CI green')
    })

    it('refuses it for a project that records nothing at all', async () => {
      await manifest(undefined)
      const result = await gate({ COMBINED: both('ran on github (run 42)', undefined) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('local-unit: success, ran on github (run 42), which the placement does not allow')
    })

    it('refuses a status that names a target the overflow does not name, and keeps a draft a draft', async () => {
      await manifest(placed('local', { resources: { machines: [machine()] }, overflow: { to: 'mac-mini', when: 'loaded' } }))
      const result = await run(['ready-pr', '42'], { COMBINED: both('ran on github (run 42)', 'ran on mac-mini') })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    local-unit: success, ran on github (run 42), which the placement does not allow')
      expect(result.stderr).toContain('with ci.overflow naming mac-mini')
      expect(result.stderr).toContain('Pull request #123 stays a draft')
      expect(calls()).not.toContain('pr ready')
    })

    it('accepts a status that names a declared machine the overflow names', async () => {
      await manifest(placed('local', { resources: { machines: [machine()] }, overflow: { to: 'mac-mini', when: 'loaded' } }))
      const result = await gate({ COMBINED: both('ran on mac-mini (run 7)', 'ran on mac-mini') })
      expect(result.code).toBe(0)
    })

    it('ignores an overflow that does not hold, as the reader does: nothing overflows', async () => {
      await manifest(placed('local', { overflow: { to: 'GitHub', when: 'loaded' } }))
      const result = await gate({ COMBINED: both('ran on github (run 42)', undefined) })
      expect(result.code).not.toBe(0)
    })

    it('accepts a status of a machine the placement names, in any case, and nothing else', async () => {
      await manifest(onMachine())
      const result = await gate({ COMBINED: both('ran on MAC-MINI (run 7)', 'ran on mac-mini') })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('    local-unit: ran on MAC-MINI (run 7)')
    })

    it.each([
      ['no description at all', undefined],
      ['a description that does not say where', 'npm test, abc1234, 41 suites green'],
      ['another machine', 'ran on box'],
      ['a prefix of the machine label', 'ran on mac'],
      ['the machine label and more, as another machine', 'ran on mac-mini-2'],
      ['GitHub', 'ran on github (run 42)'],
      ['this computer, said so', 'ran on local']
    ])('refuses, for a check placed on a machine, a status with %s', async (_name, description) => {
      await manifest(onMachine(undefined, { overflow: { to: 'github', when: 'loaded' } }))
      const result = await gate({ COMBINED: both(description, 'ran on mac-mini') })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('local-unit: success,')
      expect(result.stderr).toContain('which the placement does not allow')
      expect(result.stderr).toContain('  Placed on: mac-mini, a machine an executor drives')
    })

    it.each([
      ['"ran on" and then something that is no label', 'ran on (github)'],
      ['a name that starts with the target', 'ran on github-actions run 42'],
      ['the target in another word', 'ran on githubbed']
    ])('does not read %s as the overflow target', async (_name, description) => {
      await manifest(overflowToGithub)
      const result = await gate({ COMBINED: both(description, 'ran on github') })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    local-unit: success, ${description}, which the placement does not allow`)
    })

    it('does not read the target after other words as a place either: the status states none, so it ran on this computer', async () => {
      await manifest(overflowToGithub)
      const result = await gate({ COMBINED: both('passed, ran on github', 'ran on github') })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('    local-unit: this computer (not stated)')
    })

    it.each([
      ['"ran on" in another case', 'Ran on github'],
      ['"ran on" after a space', ' ran on github'],
      ['"ran on" with no space after it', 'ran onward'],
      ['nothing after "ran on "', 'ran on ']
    ])('reads %s as this computer, which a check placed on this computer allows', async (_name, description) => {
      await manifest(overflowToGithub)
      const result = await gate({ COMBINED: both(description, 'ran on github') })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('    local-unit: this computer (not stated)')
    })

    it('reads a target in another case as the same target', async () => {
      await manifest(overflowToGithub)
      const result = await gate({ COMBINED: both('ran on GitHub', 'ran on GITHUB') })
      expect(result.code).toBe(0)
    })

    it('reads "ran on local" as this computer', async () => {
      await manifest(placed('local'))
      const result = await gate({ COMBINED: both('ran on local', undefined) })
      expect(result.code).toBe(0)
    })

    it('never lets a description open a gate: a red status that says it ran where allowed stays red', async () => {
      await manifest(placed('local', overflowToGithub))
      const result = await gate({ COMBINED: combined({ context: 'local-unit', state: 'failure', description: 'ran on github (run 42)' }, ok('local-lint', 'ran on github')) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    local-unit: failure, ran on github (run 42)')
      expect(result.stderr).not.toContain('which the placement does not allow')
    })

    it('refuses a stated place the description hides behind characters that are not printable, as it is shown', async () => {
      await manifest(placed('local'))
      const result = await gate({ COMBINED: both('ran on git\u202ehub', undefined) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    local-unit: success, ran on github, which the placement does not allow')
    })
  })

  describe('a placement that cannot be used falls back to the local statuses, with a warning', () => {
    // what the reader says is wrong with the value, then what the gate does about it
    const warning = (what: string) => `⚠ ${what}`
    const gateChecksLocal = 'The gate checks the local CI (sf ci placement says why).'

    it.each([
      ['a prReady that names no declared resource', placed('mac-mini'), warning('ci.placement.prReady is "mac-mini", which is not a declared resource')],
      ['a prReady in another case than the declared resource', placed('GitHub'), warning('ci.placement.prReady is "GitHub", which is not a declared resource')],
      ['a prReady that is a number', placed(7), warning('ci.placement.prReady is 7, which is not a declared resource')],
      ['a prReady that is null', placed(null), warning('ci.placement.prReady is null, which is not a declared resource')],
      ['a prReady that is a list', placed(['github']), warning('ci.placement.prReady is ["github"], which is not a declared resource')],
      ['a machine the reader drops', onMachine({ platform: undefined }), warning('ci.placement.prReady is "mac-mini", which is not a declared resource')],
      ['a machine whose via does not hold', onMachine({ via: 'ssh' }), warning('ci.placement.prReady is "mac-mini", which is not a declared resource')],
      ['a ci block that is a string', 'github', warning('ci is "github", which is not an object')],
      ['a ci block that is null', null, warning('ci is null, which is not an object')],
      ['a placement that is a list', { placement: ['github'] }, warning('ci.placement is ["github"], which is not an object')]
    ])('checks the local statuses for %s', async (_name, ci, message) => {
      await manifest(ci)
      const result = await gate({ COMBINED: combined(ok('local-unit'), ok('local-lint')) })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('✓ Local CI green on')
      expect(result.stderr).toContain(message)
      expect(result.stderr).toContain(gateChecksLocal)
      expect(calls()).not.toContain('rules/branches')
    })

    it('never opens the forge gate for a placement it cannot use: the statuses are still required', async () => {
      await manifest(placed('mac-mini'))
      const result = await gate({ ...forge([checkRun()]), COMBINED: combined() })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    local-unit: missing')
    })

    it.each([
      ['no ci block at all', undefined],
      ['an empty ci block', {}],
      ['a ci block with no placement', { overflow: { to: 'github', when: 'loaded' } }],
      ['a placement without prReady', { placement: { nightly: 'github' } }],
      ['a prReady on this computer', placed('local')],
      ['a prReady on a machine', onMachine()]
    ])('says nothing for %s', async (_name, ci) => {
      await manifest(ci)
      const result = await gate({ COMBINED: combined(ok('local-unit'), ok('local-lint')) })
      expect(result.stderr).not.toContain('⚠')
    })

    it('leaves the reading of a manifest that cannot be parsed to the local gate, which refuses it', async () => {
      await writeFile(path.join(work, '.saasfoundry.json'), '{ "workflow": ')
      const result = await gate({ COMBINED: combined(ok('local-unit'), ok('local-lint')) })
      expect(result.code).not.toBe(0)
      expect(calls()).not.toContain('rules/branches')
    })
  })

  // The manifest is not authoritative on its own: the reader (`readCiPlacement`, which `sf ci placement --json` prints) applies the constraints
  // of the CI to what is recorded, and the manifest keeps its old value while the reader reports that it no longer holds (a machine that
  // stopped being trusted, a kind no resource can take). The gate asks the reader, and refuses while it reports such a state.
  describe('the placement is read through the CLI, and the gate refuses while the reader says it no longer holds', () => {
    const statuses = combined(ok('local-unit'), ok('local-lint'))
    const stale = stateIssue(
      'ci.placement.prReady',
      'ci.placement.prReady is "mac-mini", which a constraint refuses (secrets-trusted: this work needs secrets, and mac-mini is not trusted): the pull-request-ready check runs on github.',
      'Set ci.placement.prReady to github in .saasfoundry.json, or choose where the work runs with sf ci policy set fixed <resource>.'
    )
    /** What the reader says when it puts the pull-request-ready check on `resource`, whatever the manifest records. */
    const puttingItOn =
      (resource: string | null) =>
      (placement: Record<string, unknown>): Record<string, unknown> => ({
        ...placement,
        kinds: (placement.kinds as Array<Record<string, unknown>>).map((placed) => (placed.kind === 'prReady' ? { ...placed, resource } : placed))
      })
    const evidenceOnMachine = combined(ok('local-unit', 'ran on mac-mini'), ok('local-lint', 'ran on mac-mini'))

    it('asks sf ci placement --json when the manifest records a ci block', async () => {
      await manifest(placed('local'))
      const result = await gate({ COMBINED: statuses })
      expect(result.code).toBe(0)
      expect(calls()).toContain('saasfoundryai ci placement --json')
    })

    it('does not ask when the manifest has no ci block: nothing recorded places the check where it ran before the placement existed', async () => {
      await manifest(undefined)
      const result = await gate({ COMBINED: statuses })
      expect(result.code).toBe(0)
      expect(calls()).not.toContain('saasfoundryai')
    })

    it('follows what the reader says, not what the manifest records', async () => {
      // the manifest still says GitHub, the reader moved the check to this computer: the statuses are the gate, and no required check is read
      await manifest(placed('github'), undefined, puttingItOn('local'))
      const result = await gate({ ...forge([checkRun()]), COMBINED: statuses })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('✓ Local CI green on')
      expect(calls()).not.toContain('rules/branches')
    })

    it('reads a machine the reader says is a runner as a runner, whatever the manifest says of how it is driven', async () => {
      await manifest(onMachine(), undefined, (placement) => ({
        ...placement,
        resources: { ...(placement.resources as Record<string, unknown>), machines: [{ label: 'mac-mini', platform: 'macos', trusted: true, via: 'runner' }] }
      }))
      const result = await gate(forge([checkRun()]))
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('(placed on mac-mini, a self-hosted runner)')
    })

    it.each([
      ['GitHub', placed('github'), forge([checkRun()])],
      ['this computer', placed('local'), { COMBINED: statuses }],
      ['a machine an executor drives', onMachine(), { COMBINED: evidenceOnMachine }],
      ['a self-hosted runner', onMachine({ via: 'runner' }), forge([checkRun()])]
    ])('refuses a head of a check placed on %s, however green its evidence, while the reader reports a state issue', async (_name, ci, data) => {
      await manifest(ci, undefined, reporting(stale))
      const result = await gate(data as NodeJS.ProcessEnv)
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(
        `✗ The pull-request-ready check cannot be checked on ${head().slice(0, 8)} (feature/42-work, PR #123): the placement recorded in .saasfoundry.json no longer holds against the constraints of the CI.`
      )
      expect(result.stderr).toContain(`    ${stale.issue}\n      ${stale.remediation}\n`)
      expect(result.stderr).toContain('  Run sf ci placement to see where each kind stands: the gate does not guess where the check was meant to run.')
      expect(result.stderr).toContain('an escape hatch is theirs to apply')
      expect(result.stderr).toContain('Pull request #123 has not passed the pull-request-ready gate.')
      // nothing is read of the head, and nothing is marked
      expect(calls()).not.toContain('/status?per_page=100')
      expect(calls()).not.toContain('rules/branches')
      expect(calls()).not.toContain('check-runs')
    })

    it('keeps the pull request a draft: ready-pr stops on it', async () => {
      await manifest(placed('github'), undefined, reporting(stale))
      const result = await run(['ready-pr', '42'], forge([checkRun()]))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('Pull request #123 stays a draft')
      expect(calls()).not.toContain('pr ready')
    })

    it('does not open a pull request for review on it either', async () => {
      await manifest(placed('github'), undefined, reporting(stale))
      const result = await run(['create-pr', '42'], { ...forge([checkRun()]), PRS: '[]' })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('no longer holds against the constraints of the CI')
      expect(calls()).not.toContain('pr create')
    })

    // Only the issues about the pull-request-ready check itself (ci.placement.prReady) concern this gate: the state of another kind of work,
    // and the pull requests of a fork (the reader files that issue under ci.placement.forkPullRequests, and it depends on a visibility read
    // over the network), must not stop every pull request of the project, and the gate never serves a fork's pull request anyway.
    const nightly = stateIssue(
      'ci.placement.nightly',
      'The nightly full suites cannot be placed: no declared resource is trusted.',
      'Declare a trusted machine in ci.resources.machines, then run sf ci policy set fixed <resource> again.'
    )
    const forkIssue = stateIssue(
      'ci.placement.forkPullRequests',
      'Pull requests from a fork cannot be placed: the repository is public and its visibility cannot be read.',
      'Set ci.resources.github.trusted to true, or read the repository visibility again.'
    )

    it('names the state issue of the check, and only that one', async () => {
      await manifest(placed('local'), undefined, reporting(nightly, forkIssue, stale))
      const result = await gate({ COMBINED: statuses })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${stale.issue}\n      ${stale.remediation}\n`)
      expect(result.stderr).not.toContain(nightly.issue)
      expect(result.stderr).not.toContain(forkIssue.issue)
    })

    it.each([
      ['local', 'this computer', { COMBINED: statuses }],
      ['github', 'GitHub', forge([checkRun()])]
    ])('is not stopped by the state issues of another kind of work or of the pull requests of a fork, when the check is placed on %s (%s)', async (resource, _name, data) => {
      await manifest(placed(resource), undefined, reporting(nightly, forkIssue))
      const result = await gate(data as NodeJS.ProcessEnv)
      expect(result.code).toBe(0)
      expect(result.stderr).not.toContain('no longer holds against the constraints of the CI')
    })

    it('refuses a check that no resource can take, which the reader reports with no resource', async () => {
      await manifest(placed('github'), undefined, puttingItOn(null))
      const result = await gate(forge([checkRun()]))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('    The pull-request-ready check cannot be placed: no resource can take it.')
      expect(result.stderr).toContain('      Run sf ci placement to see which constraint leaves it none.')
      expect(calls()).not.toContain('rules/branches')
    })

    it('says it once when the reader already says why the check has no resource', async () => {
      const unplaced = stateIssue(
        'ci.placement.prReady',
        'The pull-request-ready check cannot be placed: this work needs secrets, and no declared resource is trusted.',
        'Declare a trusted machine in ci.resources.machines, then run sf ci policy set fixed <resource> again.'
      )
      await manifest(placed('github'), undefined, (placement) => reporting(unplaced)(puttingItOn(null)(placement)))
      const result = await gate(forge([checkRun()]))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(`    ${unplaced.issue}\n      ${unplaced.remediation}\n`)
      expect(result.stderr).not.toContain('no resource can take it')
    })

    it('tells a value that does not hold (the local statuses are checked, with a warning) from a state issue (nothing is checked)', async () => {
      const shape = { ...stateIssue('ci.placement.prReady', 'ci.placement.prReady is 7, which is not a declared resource.', 'Set it.'), kind: 'shape' as const }
      await manifest(placed('local'), undefined, reporting(shape))
      const result = await gate({ COMBINED: statuses })
      expect(result.code).toBe(0)
      expect(result.stderr).toContain('⚠ ci.placement.prReady is 7, which is not a declared resource. The gate checks the local CI')
    })

    it('lets the developer skip the gate, with a reason, as with any other state of it', async () => {
      await manifest(placed('local'), undefined, reporting(stale))
      const result = await run(['ready-pr', '42', '--skip-local-ci', 'machine retired'])
      expect(result.code).toBe(0)
      expect(result.stderr).toContain('⚠ Local CI gate skipped: machine retired')
      expect(calls()).toContain('pr comment 123 --body Local CI gate skipped: machine retired')
    })

    it('shows the state issue as text only: no control character or bidirectional override of a hand-edited value reaches the terminal', async () => {
      const hostile = stateIssue('ci.placement.prReady', `ci.placement.prReady is "x\u001b[31m\u202e\n", which is not what it should be.`, `Fix\u001b]0;title\u0007 it.`)
      await manifest(placed('local'), undefined, reporting(hostile))
      const result = await gate({ COMBINED: statuses })
      expect(result.code).not.toBe(0)
      expect(result.stderr).not.toMatch(CONTROL)
      expect(result.stderr).toContain('is "x[31m", which is not what it should be.')
    })

    // The local statuses are the weaker evidence: any checkout can publish them. So when the reader cannot be asked the gate falls back to
    // them only if the manifest itself puts the check on this computer, and refuses otherwise (it fails closed).
    describe('when the reader cannot be asked, the gate fails closed unless the manifest puts the check on this computer', () => {
      const cannotRead = [
        ['fails', { CLI_MODE: 'fail' }, 'sf ci placement --json failed'],
        ['answers something that is not JSON', { CLI_MODE: 'garbage' }, 'sf ci placement --json gave an answer this gate does not know']
      ] as const

      it.each(cannotRead)('refuses a check the manifest puts on GitHub when sf ci placement --json %s, however green the local statuses', async (_name, change, why) => {
        await manifest(placed('github'))
        const result = await run(['ready-pr', '42'], { ...change, ...forge([checkRun()]), COMBINED: statuses })
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain(
          `✗ The pull-request-ready check cannot be checked on ${head().slice(0, 8)} (feature/42-work, PR #123): .saasfoundry.json puts it on github (ci.placement.prReady, else ci.policy.resource), and the placement could not be read.`
        )
        expect(result.stderr).toContain(`    ${why}`)
        expect(result.stderr).toContain('  The gate does not fall back to the local statuses here: any checkout can publish them, and the manifest does not say the check runs on this computer.')
        expect(result.stderr).toContain(
          '  Make the CLI readable: run npm ci (node_modules/.bin/saasfoundryai) or put saasfoundryai on the PATH, and check that sf ci placement --json answers in this checkout.'
        )
        expect(result.stderr).toContain('  Or place the check on this computer: sf ci policy set fixed local.')
        expect(result.stderr).toContain('an escape hatch is theirs to apply')
        expect(result.stderr).toContain('Pull request #123 stays a draft')
        // nothing is read of the head, and nothing is marked
        expect(calls()).not.toContain('/status?per_page=100')
        expect(calls()).not.toContain('rules/branches')
        expect(calls()).not.toContain('pr ready')
      })

      it.each([
        ['a machine an executor drives', onMachine(), 'mac-mini'],
        ['a self-hosted runner', onMachine({ via: 'runner' }), 'mac-mini'],
        ['a policy that fixes it on GitHub, with no placement of the check', { policy: { mode: 'fixed', resource: 'github' } }, 'github'],
        ['a check put on "Local", which is not the resource local', placed('Local'), 'Local']
      ])('refuses a check the manifest puts on %s when the reader cannot be asked', async (_name, ci, raw) => {
        await manifest(ci)
        const result = await gate({ CLI_MODE: 'fail', COMBINED: combined(ok('local-unit', 'ran on mac-mini'), ok('local-lint', 'ran on mac-mini')) })
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain(`.saasfoundry.json puts it on ${raw} (ci.placement.prReady, else ci.policy.resource), and the placement could not be read.`)
        expect(result.stderr).not.toContain('✓ Local CI green')
      })

      it('prefers the placement of the check to the policy, as the reader does', async () => {
        await manifest({ policy: { mode: 'fixed', resource: 'github' }, placement: { prReady: 'local' } })
        const result = await gate({ CLI_MODE: 'fail', COMBINED: statuses })
        expect(result.code).toBe(0)
        expect(result.stderr).toContain(
          '⚠ The placement of the pull-request-ready check was not read: sf ci placement --json failed, and .saasfoundry.json puts the check on this computer, so the gate checks the local CI.'
        )
      })

      it('shows a value of the manifest that is not a name as such, and nothing a hand-edited value could write on the terminal', async () => {
        await manifest(placed({ a: 1 }))
        const object = await gate({ CLI_MODE: 'fail' })
        expect(object.stderr).toContain('puts it on a value that is not a name (ci.placement.prReady')
        await manifest(placed('x\u001b[31m‮'.repeat(60)))
        const hostile = await gate({ CLI_MODE: 'fail' })
        expect(hostile.code).not.toBe(0)
        expect(hostile.stderr).not.toMatch(CONTROL)
        expect(hostile.stderr).toContain('puts it on x[31mx[31m')
        expect(hostile.stderr).toContain('...')
      })

      it.each([
        ['placed on this computer', placed('local')],
        ['placed nowhere', { overflow: { to: 'github', when: 'loaded' } }],
        ['an empty ci block', {}]
      ])('keeps the local statuses, with a warning, for a check the manifest says nothing of or puts on this computer: %s', async (_name, ci) => {
        await manifest(ci)
        const failed = await gate({ CLI_MODE: 'fail', COMBINED: statuses })
        expect(failed.code).toBe(0)
        expect(failed.stdout).toContain('✓ Local CI green on')
        expect(failed.stderr).toContain(
          '⚠ The placement of the pull-request-ready check was not read: sf ci placement --json failed, and .saasfoundry.json puts the check on this computer, so the gate checks the local CI.'
        )
        const garbled = await gate({ CLI_MODE: 'garbage', COMBINED: statuses })
        expect(garbled.code).toBe(0)
        expect(garbled.stderr).toContain('sf ci placement --json gave an answer this gate does not know, and .saasfoundry.json puts the check on this computer')
        expect(calls()).not.toContain('rules/branches')
      })

      it('keeps requiring the local statuses it falls back to', async () => {
        await manifest(placed('local'))
        const result = await gate({ CLI_MODE: 'fail', COMBINED: combined() })
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain('    local-unit: missing')
      })

      it('refuses when no SaaSFoundryAI CLI is found at all, as when it fails', async () => {
        await manifest(placed('github'))
        await rm(path.join(root, 'bin', 'saasfoundryai'))
        // a CLI of the PATH of this computer would answer: the sandbox gets the system folders, and jq and git (which may live elsewhere) by link
        const tools = path.join(root, 'tools')
        mkdirSync(tools)
        for (const name of ['jq', 'git']) {
          const found = (process.env.PATH ?? '')
            .split(path.delimiter)
            .map((folder) => path.join(folder, name))
            .find((file) => existsSync(file))
          if (found !== undefined && !existsSync(`/usr/bin/${name}`) && !existsSync(`/bin/${name}`)) symlinkSync(found, path.join(tools, name))
        }
        const result = await gate({ PATH: [path.join(root, 'bin'), tools, hermeticPath('/usr/bin:/bin')].join(path.delimiter), ...forge([checkRun()]), COMBINED: statuses })
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain('no SaaSFoundryAI CLI was found (node_modules/.bin/saasfoundryai, bin/sf.js or saasfoundryai on the PATH)')
        expect(result.stderr).toContain('.saasfoundry.json puts it on github')
      })

      it('does not ask the reader at all, so does not refuse, when the manifest has no ci block', async () => {
        await manifest(undefined)
        const result = await gate({ CLI_MODE: 'fail', COMBINED: statuses })
        expect(result.code).toBe(0)
        expect(result.stderr).not.toContain('⚠')
      })

      it('lets the developer skip the gate, with a reason, as with any other state of it', async () => {
        await manifest(placed('github'))
        const result = await run(['ready-pr', '42', '--skip-local-ci', 'cli not installed yet'], { CLI_MODE: 'fail' })
        expect(result.code).toBe(0)
        expect(result.stderr).toContain('⚠ Local CI gate skipped: cli not installed yet')
      })

      it.each([
        ['a version of the answer it does not know', (placement: Record<string, unknown>) => ({ ...placement, placementVersion: 2 })],
        ['an answer with no kinds', (placement: Record<string, unknown>) => ({ ...placement, kinds: 'none' })],
        [
          'an answer with no pull-request-ready check',
          (placement: Record<string, unknown>) => ({ ...placement, kinds: (placement.kinds as Array<Record<string, unknown>>).filter((placed) => placed.kind !== 'prReady') })
        ]
      ])('refuses a check the manifest puts on GitHub when it gets %s', async (_name, answering) => {
        await manifest(placed('github'), undefined, answering)
        const result = await gate({ ...forge([checkRun()]), COMBINED: statuses })
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain('    sf ci placement --json gave an answer this gate does not know')
        expect(result.stderr).toContain('.saasfoundry.json puts it on github')
        expect(calls()).not.toContain('rules/branches')
      })

      it('falls back for the same answers when the manifest puts the check on this computer', async () => {
        await manifest(placed('local'), undefined, (placement) => ({ ...placement, placementVersion: 2 }))
        const result = await gate({ COMBINED: statuses })
        expect(result.code).toBe(0)
        expect(result.stderr).toContain('gave an answer this gate does not know, and .saasfoundry.json puts the check on this computer')
      })
    })
  })

  // A pull request from a fork never runs on this computer or on a machine lent to the CI: its code comes from outside the project. The
  // harness never delivers one (a delivery pull request comes from this repository), so it is refused before the gate, whatever the placement,
  // and no status published from this computer or from a lent machine is ever read for it.
  describe('a pull request from a fork never gets evidence read for it', () => {
    const forked = () => ({ PRS: JSON.stringify([pr({ isCrossRepository: true })]) })

    it.each([
      ['this computer', placed('local'), { COMBINED: combined(ok('local-unit'), ok('local-lint')) }],
      ['a machine an executor drives', onMachine(), { COMBINED: combined(ok('local-unit', 'ran on mac-mini'), ok('local-lint', 'ran on mac-mini')) }],
      ['a self-hosted runner', onMachine({ via: 'runner' }), forge([checkRun()])],
      ['GitHub', placed('github'), forge([checkRun()])]
    ])('refuses it whatever its evidence says, when the check is placed on %s', async (_name, ci, data) => {
      await manifest(ci)
      for (const args of [
        ['local-ci-gate', '42'],
        ['ready-pr', '42']
      ]) {
        const result = await run(args, { ...(data as NodeJS.ProcessEnv), ...forked() })
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain('delivery PR must come from this repository')
      }
      expect(calls()).not.toContain('/status?per_page=100')
      expect(calls()).not.toContain('check-runs')
      expect(calls()).not.toContain('rules/branches')
      expect(calls()).not.toContain('saasfoundryai')
      expect(calls()).not.toContain('pr ready')
    })

    it('refuses it by number as well, from a checkout that is not the ticket branch', async () => {
      await manifest(placed('github'))
      git('checkout', '-b', 'scratch')
      const result = await run(['local-ci-gate', '42', '--pr', '123'], { ...forge([checkRun()]), ...forked() })
      expect(result.code).not.toBe(0)
      expect(calls()).not.toContain('check-runs')
      expect(calls()).not.toContain('rules/branches')
    })
  })

  // The shell reads the placement through the CLI (`sf ci placement --json`), and `sf status`, `sf workflow show` and `sf ci placement` read it
  // with src/ci/pr-ready-gate.ts: on the same manifest the two must name the same check, or the CLI would show one gate and the script would
  // apply another
  describe('the shell and src/ci/pr-ready-gate.ts read the same placement the same way', () => {
    /** The functions that read the placement, as the script holds them. */
    const readerOf = (file: string): string => {
      const source = readFileSync(file, 'utf8')
      const functions = ['resolve_pr_ready_cli', 'pr_ready_reader_unreadable', 'resolve_pr_ready_placement'].map((name) => new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}\\n`, 'm').exec(source)?.[0])
      if (functions.some((body) => body === undefined)) throw new Error('the functions that read the placement were not found in the script')
      return `PR_READY_CLI=()\n${functions.join('\n')}`
    }
    const resolveInShell = (): string[] => {
      const probe = path.join(root, 'probe.sh')
      writeFileSync(
        probe,
        `#!/bin/bash\nset -e\n${readerOf(CLI)}\nresolve_pr_ready_placement\nprintf '%s\\n' "$PR_READY_RESOURCE" "$PR_READY_MODE" "$PR_READY_VIA" "$PR_READY_OVERFLOW" "$PR_READY_RECORDED" "$PR_READY_NOTE"\nstates=$(printf '%s\\n' "$PR_READY_STATE" | cut -f1 | grep . | paste -sd, - || true)\nprintf '%s\\n' "$states"\n`
      )
      return execFileSync('/bin/bash', [probe], { cwd: work, env, encoding: 'utf8' }).split('\n').slice(0, 7)
    }
    const label = (length: number) => 'a'.repeat(length)
    const windows = (...entries: unknown[]) => ({ commitment: { windows: entries } })
    const full = (extra: Record<string, unknown> = {}) =>
      onMachine({ arch: 'arm64', commitment: { maxCores: 4, maxMemoryGb: 8, maxDiskGb: 40, lowPriority: true, windows: [{ days: ['mon', 'tue'], from: '20:00', to: '07:00' }] }, ...extra })
    const withMachines = (machines: unknown[], rest: Record<string, unknown> = {}) => ({ resources: { machines }, placement: { prReady: 'mac-mini' }, ...rest })

    const fixtures: Array<[string, unknown]> = [
      ['no ci block', undefined],
      ['an empty ci block', {}],
      ['a ci block that is a string', 'x'],
      ['a ci block that is null', null],
      ['a ci block that is a list', []],
      ['the default block', { resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' } }],
      ['a prReady on GitHub', placed('github')],
      ['a prReady on this computer', placed('local')],
      ['a prReady that is a number', placed(7)],
      ['a prReady that is null', placed(null)],
      ['a prReady that is a list', placed(['local'])],
      ['a prReady that is an object', placed({ a: 1 })],
      ['a prReady in another case', placed('Github')],
      ['a prReady that is empty', placed('')],
      ['a placement that is a string', { placement: 'github' }],
      ['a placement that is null', { placement: null }],
      ['a placement that is a list', { placement: [] }],
      ['a placement with no prReady', { placement: { nightly: 'github' } }],
      ['a machine, default via', onMachine()],
      ['a machine, via executor', onMachine({ via: 'executor' })],
      ['a machine, via runner', onMachine({ via: 'runner' })],
      ['a machine, via that is not one', onMachine({ via: 'ssh' })],
      ['a machine, via null', onMachine({ via: null })],
      ['a machine, via runner and every key it can hold', full({ via: 'runner' })],
      ['a machine with every key it can hold', full()],
      ['a machine with no platform', onMachine({ platform: undefined })],
      ['a machine with a platform that is not one', onMachine({ platform: 'plan9' })],
      ['a machine with a platform that is a list', onMachine({ platform: ['linux'] })],
      ['a machine whose trusted is a string', onMachine({ trusted: 'yes' })],
      ['a machine with no trusted', onMachine({ trusted: undefined })],
      ['a machine with an arch that is not one', onMachine({ arch: 'mips' })],
      ['a machine with an arch that is null', onMachine({ arch: null })],
      ['a machine whose commitment is a string', onMachine({ commitment: 'all' })],
      ['a machine whose maxCores is 0', onMachine({ commitment: { maxCores: 0 } })],
      ['a machine whose maxCores is 1.5', onMachine({ commitment: { maxCores: 1.5 } })],
      ['a machine whose maxMemoryGb is 0', onMachine({ commitment: { maxMemoryGb: 0 } })],
      ['a machine whose maxMemoryGb is 0.5', onMachine({ commitment: { maxMemoryGb: 0.5 } })],
      ['a machine whose maxDiskGb is a string', onMachine({ commitment: { maxDiskGb: '40' } })],
      ['a machine whose lowPriority is 1', onMachine({ commitment: { lowPriority: 1 } })],
      ['a machine whose windows is empty', onMachine(windows())],
      ['a machine whose window has the same from and to', onMachine(windows({ days: ['mon'], from: '08:00', to: '08:00' }))],
      ['a machine whose window crosses midnight', onMachine(windows({ days: ['sat', 'sun'], from: '20:00', to: '07:00' }))],
      ['a machine whose window has a day twice', onMachine(windows({ days: ['mon', 'mon'], from: '08:00', to: '09:00' }))],
      ['a machine whose window has a day that is not one', onMachine(windows({ days: ['monday'], from: '08:00', to: '09:00' }))],
      ['a machine whose window has no days', onMachine(windows({ days: [], from: '08:00', to: '09:00' }))],
      ['a machine whose window time is 24:00', onMachine(windows({ days: ['mon'], from: '08:00', to: '24:00' }))],
      ['a machine whose window time is 7:00', onMachine(windows({ days: ['mon'], from: '7:00', to: '08:00' }))],
      ['a machine whose window is a string', onMachine(windows('mon'))],
      ['a machine with a key it must not hold', onMachine({ host: 'ci.example.com' })],
      ['a machine with a label of 32 characters', placed(label(32), { resources: { machines: [machine({ label: label(32) })] } })],
      ['a machine with a label of 33 characters', placed(label(33), { resources: { machines: [machine({ label: label(33) })] } })],
      ['a machine labelled with a host name', placed('ci.example.com', { resources: { machines: [machine({ label: 'ci.example.com' })] } })],
      ['a machine labelled with digits only', placed('4242', { resources: { machines: [machine({ label: '4242' })] } })],
      ['a machine labelled with a trailing hyphen', placed('mac-', { resources: { machines: [machine({ label: 'mac-' })] } })],
      ['a machine labelled github', placed('github', { resources: { machines: [machine({ label: 'github' })] } })],
      ['a machine labelled Local', placed('Local', { resources: { machines: [machine({ label: 'Local' })] } })],
      ['a machine labelled with a number', placed(5, { resources: { machines: [machine({ label: 5 })] } })],
      ['two machines of one label in two cases, the first usable', withMachines([machine(), machine({ label: 'MAC-MINI', via: 'runner' })])],
      [
        'two machines of one label in two cases, the placement on the second',
        { resources: { machines: [machine(), machine({ label: 'MAC-MINI', via: 'runner' })] }, placement: { prReady: 'MAC-MINI' } }
      ],
      ['two machines of one label, the first dropped', withMachines([machine({ platform: undefined }), machine({ via: 'runner' })])],
      ['two machines, the placement on the second', { resources: { machines: [machine(), machine({ label: 'box', platform: 'linux', via: 'runner' })] }, placement: { prReady: 'box' } }],
      ['a machine list that is a string', withMachines('mac-mini' as unknown as unknown[])],
      ['a machine list that is an object', withMachines({ label: 'mac-mini' } as unknown as unknown[])],
      ['a machine that is a string', withMachines(['mac-mini'])],
      ['resources that are a string', { resources: 'github', placement: { prReady: 'mac-mini' } }],
      ['resources that are null', { resources: null, placement: { prReady: 'github' } }],
      ['an overflow on GitHub', { overflow: { to: 'github', when: 'loaded' } }],
      ['an overflow on GitHub, a placement on GitHub', placed('github', { overflow: { to: 'github', when: 'loaded' } })],
      ['an overflow on a declared machine', onMachine({}, { overflow: { to: 'mac-mini', when: 'loaded' } })],
      ['an overflow on a declared machine, the placement on this computer', placed('local', { resources: { machines: [machine()] }, overflow: { to: 'mac-mini', when: 'loaded' } })],
      ['an overflow on a machine the reader drops', placed('local', { resources: { machines: [machine({ platform: undefined })] }, overflow: { to: 'mac-mini', when: 'loaded' } })],
      ['an overflow on a machine that is not declared', { overflow: { to: 'box', when: 'loaded' } }],
      ['an overflow on a machine in another case', placed('local', { resources: { machines: [machine()] }, overflow: { to: 'MAC-MINI', when: 'loaded' } })],
      ['an overflow on this computer', { overflow: { to: 'local', when: 'loaded' } }],
      ['an overflow on GitHub in another case', { overflow: { to: 'GitHub', when: 'loaded' } }],
      ['an overflow with another condition', { overflow: { to: 'github', when: 'always' } }],
      ['an overflow with no condition', { overflow: { to: 'github' } }],
      ['an overflow with no target', { overflow: { when: 'loaded' } }],
      ['an overflow whose target is a number', { overflow: { to: 7, when: 'loaded' } }],
      ['an overflow that is a string', { overflow: 'github' }],
      ['an overflow that is null', { overflow: null }]
    ]

    it.each(fixtures)('names the same check, the same machine and the same overflow for %s', async (_name, ci) => {
      await manifest(ci)
      const [resource, mode, via, overflow, recorded, note, states] = resolveInShell()
      const typed = resolvePrReadyGate(work, JSON.parse(readFileSync(path.join(work, '.saasfoundry.json'), 'utf8')))
      expect({ resource, mode, via, overflow, recorded, fallback: note !== '', states }).toEqual({
        resource: typed.resource,
        mode: typed.mode,
        via: typed.via ?? '',
        overflow: typed.overflow ?? '',
        recorded: typed.recorded ? 'recorded' : '',
        fallback: typed.fallback !== undefined,
        // the state issues about the check itself, whatever the reader says besides
        states: typed.stateIssues.map((stateIssue) => stateIssue.path).join(',')
      })
    })

    // the reader says things about other kinds of work and about the pull requests of a fork: neither reaches the gate, in the shell or in the module
    it.each([
      ['another kind of work', stateIssue('ci.placement.nightly', 'The nightly full suites cannot be placed.', 'Declare a trusted machine.')],
      ['the pull requests of a fork', stateIssue('ci.placement.forkPullRequests', 'Pull requests from a fork cannot be placed.', 'Set ci.resources.github.trusted to true.')]
    ])('leaves out a state issue about %s, as the module does', async (_name, other) => {
      await manifest(placed('github'), undefined, reporting(other, stateIssue('ci.placement.prReady', 'It no longer holds.', 'Fix it.')))
      const [, , , , , , states] = resolveInShell()
      const reading = readCiPlacement({ ci: placed('github') }, { context: { localPlatform: localPlatformOf() } })
      const typed = resolvePrReadyGate(work, { ci: placed('github') }, { ...reading, issues: [other, stateIssue('ci.placement.prReady', 'It no longer holds.', 'Fix it.')] })
      expect(states).toBe('ci.placement.prReady')
      expect(typed.stateIssues.map((stateIssue) => stateIssue.path)).toEqual(['ci.placement.prReady'])
    })

    it('is the one the template of the harness ships: the dogfood copy and the template hold the same reading', () => {
      expect(readerOf(CLI)).toBe(readerOf(TEMPLATE))
    })
  })
})
