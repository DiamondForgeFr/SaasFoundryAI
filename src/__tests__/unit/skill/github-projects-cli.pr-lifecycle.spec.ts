import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const CLI = path.resolve(__dirname, '../../../../.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
const pr = {
  number: 123,
  url: 'https://github.com/FakeOrg/FakeRepo/pull/123',
  title: '[#42] Sample ticket',
  headRefName: 'feature/42-work',
  headRefOid: 'abc123',
  baseRefName: 'develop',
  isCrossRepository: false,
  body: 'Resolves #42',
  closingIssuesReferences: [{ number: 42, url: 'https://github.com/FakeOrg/FakeRepo/issues/42' }],
  isDraft: true
}
const releasePr = {
  ...pr,
  headRefName: 'rc-1.0.0',
  baseRefName: 'master',
  isCrossRepository: false,
  body: 'Release candidate\n\nCloses #42',
  closingIssuesReferences: [{ number: 42, url: 'https://github.com/FakeOrg/FakeRepo/issues/42' }]
}

// Exercise real Bash control flow with observable Git/GitHub boundaries. No network.
describe('GitHub PR draft lifecycle (#655)', () => {
  let dir: string
  let env: NodeJS.ProcessEnv
  let log: string
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'sf-pr-lifecycle-'))
    await mkdir(path.join(dir, 'bin'))
    await writeFile(
      path.join(dir, '.saasfoundry.json'),
      JSON.stringify({ workflow: { workingBranch: 'develop', prTargetBranch: 'develop', releaseBranch: 'master', branchNaming: { release: 'rc-{version}' } } })
    )
    log = path.join(dir, 'calls')
    const gh = `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
case "$1 $2" in
  'issue view') echo 'Sample ticket';;
  'repo view') echo 'FakeOrg/FakeRepo';;
  'pr list')
    [ "$FETCH_FAIL" = 1 ] && exit 1
    if [ -f "$READY_MARKER" ] && [ "$READY_NOOP" != 1 ]; then
      printf '%s' "$PRS" | jq --argjson draft "$(cat "$READY_MARKER")" 'map(.isDraft = $draft)'
    else printf '%s' "$PRS"; fi;;
  'pr create') echo 'https://github.com/FakeOrg/FakeRepo/pull/123';;
  'pr ready') [ "$READY_FAIL" = 1 ] && exit 1; if [ "$4" = --undo ]; then echo true; else echo false; fi > "$READY_MARKER";;
  'pr comment') ;;
  'api repos/FakeOrg/FakeRepo/commits/abc123/status?per_page=100') printf '%s' "\${STATUSES:-[]}";;
  *) exit 1;;
esac
`
    const git = `#!/bin/bash
printf 'git %s\\n' "$*" >> "$CALLS"
case "$1" in
  rev-parse) if [ "$2" = HEAD ]; then echo abc123; else echo "\${BRANCH:-feature/42-work}"; fi;;
  ls-remote) printf '%s\\trefs/heads/%s\\n' "\${REMOTE_SHA:-abc123}" "\${REMOTE_BRANCH:-feature/42-work}";;
  push) [ "$PUSH_FAIL" != 1 ];;
  *) exit 1;;
esac
`
    for (const [name, content] of [
      ['gh', gh],
      ['git', git]
    ]) {
      const file = path.join(dir, 'bin', name)
      writeFileSync(file, content)
      chmodSync(file, 0o755)
    }
    // A project that declares nothing needs the status its agent publishes after the suite ran (#1104)
    env = {
      ...process.env,
      PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
      CALLS: log,
      READY_MARKER: path.join(dir, 'ready'),
      PRS: JSON.stringify([pr]),
      STATUSES: JSON.stringify([{ context: 'AI testing / Local CI', state: 'success' }])
    }
  })
  afterEach(async () => rm(dir, { recursive: true, force: true }))

  async function run(args: string[], changes: NodeJS.ProcessEnv = {}) {
    try {
      const result = await exec('/bin/bash', [CLI, ...args], { cwd: dir, env: { ...env, ...changes } })
      return { code: 0, ...result }
    } catch (error) {
      return error as { code: number; stdout: string; stderr: string }
    }
  }
  const calls = () => readFileSync(log, 'utf8')

  it('creates a draft only on explicit --draft', async () => {
    expect((await run(['create-pr', '42', '--draft'], { PRS: '[]' })).code).toBe(0)
    expect(calls()).toContain('pr create --title [#42] Sample ticket --body Resolves #42 --base develop --draft')
  })
  it('keeps ready creation available for internal and solo workflows', async () => {
    expect((await run(['create-pr', '42'], { PRS: '[]' })).code).toBe(0)
    expect(calls()).toContain('pr create')
    expect(calls()).not.toContain('--draft')
  })
  it('creates a release PR against the release branch with one exact closing directive', async () => {
    expect((await run(['create-pr', '42', '--draft'], { BRANCH: 'rc-1.0.0', PRS: '[]' })).code).toBe(0)
    expect(calls()).toContain('pr create --title [#42] Sample ticket --body Closes #42 --base master --draft')
  })
  it('targets prTargetBranch when it differs from the working branch', async () => {
    await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { workingBranch: 'develop', prTargetBranch: 'integration', releaseBranch: 'master', branchNaming: {} } }))
    expect((await run(['create-pr', '42'], { PRS: '[]' })).code).toBe(0)
    expect(calls()).toContain('--body Resolves #42 --base integration')
  })
  // #1434 — the line of the ticket, found by workflow-cli.sh (base-branch) and passed as --base
  describe('--base, the line a delivery pull request targets', () => {
    it('opens a delivery pull request against that line instead of the working branch', async () => {
      expect((await run(['create-pr', '42', '--draft', '--base', 'milestone/1.7.0'], { PRS: '[]' })).code).toBe(0)
      expect(calls()).toContain('pr create --title [#42] Sample ticket --body Resolves #42 --base milestone/1.7.0 --draft')
      expect(calls()).not.toContain('--base develop')
    })
    it('takes the line over prTargetBranch too', async () => {
      await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { workingBranch: 'develop', prTargetBranch: 'integration', releaseBranch: 'master', branchNaming: {} } }))
      expect((await run(['create-pr', '42', '--base', 'stream/skylode'], { PRS: '[]' })).code).toBe(0)
      expect(calls()).toContain('--body Resolves #42 --base stream/skylode')
    })
    it('opens it with the pushed ticket branch of a host branch, as --head does', async () => {
      expect((await run(['create-pr', '42', '--draft', '--head', 'feature/42-work', '--base', 'milestone/1.7.0'], { BRANCH: 'worktree-agent-1', PRS: '[]' })).code).toBe(0)
      expect(calls()).toContain('--base milestone/1.7.0 --head feature/42-work --draft')
    })
    it('keeps the release branch for a release pull request, whatever the line says', async () => {
      expect((await run(['create-pr', '42', '--draft', '--base', 'milestone/1.7.0'], { BRANCH: 'rc-1.0.0', PRS: '[]' })).code).toBe(0)
      expect(calls()).toContain('pr create --title [#42] Sample ticket --body Closes #42 --base master --draft')
      expect(calls()).not.toContain('milestone/1.7.0')
    })
    it('refuses the release branch as the base of a delivery pull request, and opens nothing', async () => {
      const result = await run(['create-pr', '42', '--draft', '--base', 'master'], { PRS: '[]' })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('--base master is the release branch')
      expect(calls()).not.toContain('pr create')
    })
    it('accepts the pull request that already exists on that line and keeps its draft state', async () => {
      const result = await run(['create-pr', '42', '--draft', '--base', 'milestone/1.7.0'], { PRS: JSON.stringify([{ ...pr, baseRefName: 'milestone/1.7.0' }]) })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('Pull request already exists')
      expect(calls()).not.toContain('pr create')
    })
    it.each([
      ['no value', ['create-pr', '42', '--base']],
      ['another option as its value', ['create-pr', '42', '--base', '--draft']],
      ['two bases', ['create-pr', '42', '--base', 'milestone/1.7.0', '--base', 'stream/skylode']]
    ])('refuses %s, and opens nothing', async (_name, args) => {
      const result = await run(args, { PRS: '[]' })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('--base')
      expect(calls()).not.toContain('pr create')
    })
    it.each(['ready-pr', 'draft-pr', 'local-ci-gate'])('is refused by %s: only create-pr chooses a base', async (command) => {
      const result = await run([command, '42', '--base', 'milestone/1.7.0'])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('--base applies to create-pr')
      expect(calls()).not.toContain('pr ready')
    })
    it('is in the usage of create-pr', async () => {
      const result = await run(['create-pr'])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('create-pr <ticket-number> [--draft] [--head <branch>] [--base <branch>]')
    })
  })
  it('supports legacy ticket/name placeholders in delivery branch conventions', async () => {
    await writeFile(
      path.join(dir, '.saasfoundry.json'),
      JSON.stringify({
        workflow: {
          workingBranch: 'develop',
          prTargetBranch: 'develop',
          releaseBranch: 'master',
          branchNaming: { feature: 'work/{ticket}-{name}', fix: 'repair/{number}-{description}', release: 'rc-{version}' }
        }
      })
    )
    expect((await run(['create-pr', '42'], { BRANCH: 'work/42-change', PRS: '[]' })).code).toBe(0)
    expect(calls()).toContain('--base develop')
  })
  it('supports a ticket-only delivery branch convention', async () => {
    await writeFile(
      path.join(dir, '.saasfoundry.json'),
      JSON.stringify({
        workflow: {
          workingBranch: 'develop',
          prTargetBranch: 'develop',
          releaseBranch: 'master',
          branchNaming: { feature: 'feature/{ticket}', fix: 'fix/{ticket}', release: 'rc-{version}' }
        }
      })
    )
    expect((await run(['create-pr', '42'], { BRANCH: 'feature/42', PRS: '[]' })).code).toBe(0)
  })
  it('treats manifest punctuation as literal text rather than shell regex syntax', async () => {
    const manifest = {
      workflow: {
        workingBranch: 'develop',
        prTargetBranch: 'develop',
        releaseBranch: 'master',
        branchNaming: { feature: 'feature/{N}-hot[12]', fix: 'fix/{N}-{description}', release: 'rc-{version}' }
      }
    }
    await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify(manifest))

    expect((await run(['create-pr', '42'], { BRANCH: 'feature/42-hot1', PRS: '[]' })).code).not.toBe(0)
    expect(calls()).not.toContain('git push')

    writeFileSync(log, '')
    expect((await run(['create-pr', '42'], { BRANCH: 'feature/42-hot[12]', PRS: '[]' })).code).toBe(0)
    expect(calls()).toContain('git push')
  })
  it.each([true, false])('reuses an existing PR without changing draft=%s', async (draft) => {
    expect((await run(['create-pr', '42', '--draft'], { PRS: JSON.stringify([{ ...pr, isDraft: draft }]) })).code).toBe(0)
    expect(calls()).toContain('git push')
    expect(calls()).not.toContain('pr create')
    expect(calls()).not.toContain('pr ready')
  })
  // #918 — a PR opened for review, or marked ready, needs the project's declared local CI statuses
  describe('local CI gate', () => {
    const gated = () =>
      writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { workingBranch: 'develop', prTargetBranch: 'develop', localCi: { requiredStatuses: ['local-check', 'local-e2e'] } } }))
    const statuses = (local_check: string, local_e2e?: string) => JSON.stringify([{ context: 'local-check', state: local_check }, ...(local_e2e ? [{ context: 'local-e2e', state: local_e2e }] : [])])

    it('refuses a ready PR while a declared status is missing or red, and creates nothing', async () => {
      await gated()
      const result = await run(['create-pr', '42'], { PRS: '[]', STATUSES: statuses('success') })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('local-e2e: missing')
      expect(calls()).not.toContain('pr create')
    })
    it('lets a draft open before the local CI has run', async () => {
      await gated()
      expect((await run(['create-pr', '42', '--draft'], { PRS: '[]' })).code).toBe(0)
      expect(calls()).toContain('pr create')
    })
    it('opens a ready PR once every declared status is green on the head', async () => {
      await gated()
      expect((await run(['create-pr', '42'], { PRS: '[]', STATUSES: statuses('success', 'success') })).code).toBe(0)
      expect(calls()).toContain('pr create')
    })
    it('records the reason of an explicit --skip-local-ci on the PR', async () => {
      await gated()
      expect((await run(['create-pr', '42', '--skip-local-ci', 'docs only, owner approved'], { PRS: '[]' })).code).toBe(0)
      expect(calls()).toContain('Local CI gate skipped: docs only, owner approved')
    })
    it('keeps the PR a draft when ready-pr meets a red status', async () => {
      await gated()
      const result = await run(['ready-pr', '42'], { STATUSES: statuses('failure', 'success') })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('local-check: failure')
      expect(calls()).not.toContain('pr ready')
    })
    it('changes nothing for a project that records an empty list: it declares no local CI', async () => {
      await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { workingBranch: 'develop', prTargetBranch: 'develop', localCi: { requiredStatuses: [] } } }))
      const result = await run(['ready-pr', '42'], { STATUSES: '[]' })
      expect(result.code).toBe(0)
      expect(calls()).not.toContain('commits/abc123/status')
    })
    it('no longer passes silently for a project that declares nothing: it needs the agent status (#1104)', async () => {
      const result = await run(['ready-pr', '42'], { STATUSES: '[]' })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('AI testing / Local CI: missing')
      expect(calls()).not.toContain('pr ready')
    })
  })

  it('promotes explicitly and verifies the new state', async () => {
    expect((await run(['ready-pr', '42'])).code).toBe(0)
    expect(calls()).toContain('pr ready 123')
    expect(calls().match(/pr list/g)).toHaveLength(2)
    expect(calls()).not.toContain('git push')
  })
  it('is idempotent when the PR is already ready', async () => {
    expect((await run(['ready-pr', '42'], { PRS: JSON.stringify([{ ...pr, isDraft: false }]) })).code).toBe(0)
    expect(calls()).not.toContain('pr ready')
  })
  it.each([{ baseRefName: 'master' }, { isCrossRepository: true }])('refuses a delivery PR with the wrong target or repository: %j', async (changes) => {
    const result = await run(['ready-pr', '42'], { PRS: JSON.stringify([{ ...pr, ...changes }]) })
    expect(result.code).not.toBe(0)
    expect(calls()).not.toContain('pr ready')
  })
  // #1280 — a pull request stacked on another ticket's branch (or into a work stream) targets that branch, not the
  // delivery branch. It is still the ticket's pull request: only a fork's and one into the release branch are not.
  describe('a pull request stacked on another branch (#1280)', () => {
    const stacked = (changes: Record<string, unknown> = {}) => ({ ...pr, baseRefName: 'feature/41-parent', ...changes })

    it.each(['feature/41-parent', 'fix/41-parent', 'stream/billing'])('ready-pr promotes the pull request that targets %s', async (baseRefName) => {
      expect((await run(['ready-pr', '42'], { PRS: JSON.stringify([stacked({ baseRefName })]) })).code).toBe(0)
      expect(calls()).toContain('pr ready 123')
    })
    it('draft-pr returns it to draft', async () => {
      expect((await run(['draft-pr', '42'], { PRS: JSON.stringify([stacked({ isDraft: false })]) })).code).toBe(0)
      expect(calls()).toContain('pr ready 123 --undo')
    })
    it('create-pr reuses it, keeps its draft state and opens no second one', async () => {
      const result = await run(['create-pr', '42', '--draft'], { PRS: JSON.stringify([stacked({ isDraft: false })]) })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('Pull request already exists')
      expect(calls()).not.toContain('pr create')
      expect(calls()).not.toContain('pr ready')
    })
    it('local-ci-gate reads its head commit', async () => {
      const result = await run(['local-ci-gate', '42'], { PRS: JSON.stringify([stacked()]) })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('Local CI green on abc123')
    })
    it('local-ci-gate refuses it, naming the status, while the local CI is not green on that head', async () => {
      const result = await run(['local-ci-gate', '42'], { PRS: JSON.stringify([stacked()]), STATUSES: '[]' })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('AI testing / Local CI: missing')
      expect(result.stderr).toContain('Pull request #123 has not passed the local CI gate')
    })
    it('does not hardcode a base: it follows the configured PR target and still accepts a stacked pull request', async () => {
      await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { workingBranch: 'develop', prTargetBranch: 'integration', releaseBranch: 'master', branchNaming: {} } }))
      expect((await run(['ready-pr', '42'], { PRS: JSON.stringify([stacked({ baseRefName: 'integration' })]) })).code).toBe(0)
      expect((await run(['ready-pr', '42'], { PRS: JSON.stringify([stacked({ baseRefName: 'stream/billing' })]) })).code).toBe(0)
    })
    it.each([
      ['comes from a fork', { isCrossRepository: true }],
      ['has no repository information', { isCrossRepository: undefined }],
      ['targets the release branch', { baseRefName: 'master' }],
      ['has no base', { baseRefName: '' }]
    ])('still refuses one that %s', async (_label, changes) => {
      const result = await run(['ready-pr', '42'], { PRS: JSON.stringify([stacked(changes)]) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('delivery PR must come from this repository')
      expect(calls()).not.toContain('pr ready')
    })
    it('keeps the release PR rule: it must target the release branch', async () => {
      const result = await run(['ready-pr', '42'], { BRANCH: 'rc-1.0.0', PRS: JSON.stringify([{ ...releasePr, baseRefName: 'feature/41-parent' }]) })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('release PR must target master')
      expect(calls()).not.toContain('pr ready')
    })
  })

  it('returns a ready PR to draft explicitly and verifies it', async () => {
    expect((await run(['draft-pr', '42'], { PRS: JSON.stringify([{ ...pr, isDraft: false }]) })).code).toBe(0)
    expect(calls()).toContain('pr ready 123 --undo')
    expect(calls().match(/pr list/g)).toHaveLength(2)
  })
  it('keeps an existing draft idempotently', async () => {
    expect((await run(['draft-pr', '42'])).code).toBe(0)
    expect(calls()).not.toContain('pr ready')
  })
  it('returns the configured release PR to draft when it closes exactly the ticket', async () => {
    expect((await run(['draft-pr', '42'], { BRANCH: 'rc-1.0.0', PRS: JSON.stringify([{ ...releasePr, isDraft: false }]) })).code).toBe(0)
    expect(calls()).toContain('pr ready 123 --undo')
  })
  it('promotes the configured release PR when it closes exactly the ticket', async () => {
    expect((await run(['ready-pr', '42'], { BRANCH: 'rc-1.0.0', PRS: JSON.stringify([releasePr]) })).code).toBe(0)
    expect(calls()).toContain('pr ready 123')
  })
  it('refuses a release PR whose immutable merge-title marker does not identify the ticket', async () => {
    const result = await run(['ready-pr', '42'], {
      BRANCH: 'rc-1.0.0',
      PRS: JSON.stringify([{ ...releasePr, title: '[#43] Different ticket' }])
    })
    expect(result.code).not.toBe(0)
    expect(calls()).not.toContain('pr ready')
  })
  it.each([
    { baseRefName: 'develop' },
    { isCrossRepository: true },
    { body: '' },
    { body: 'Closes #43' },
    { body: 'Closes #42\nCloses #43' },
    { body: 'Closes #42\nCloses #42' },
    { body: 'Resolves #42' }
  ])('refuses a release PR with an unverified delivery link: %j', async (changes) => {
    const result = await run(['ready-pr', '42'], { BRANCH: 'rc-1.0.0', PRS: JSON.stringify([{ ...releasePr, ...changes }]) })
    expect(result.code).not.toBe(0)
    expect(calls()).not.toContain('pr ready')
  })
  it.each([
    { PRS: '[]' },
    { PRS: JSON.stringify([pr, { ...pr, number: 124 }]) },
    { PRS: JSON.stringify([{ ...pr, isDraft: undefined }]) },
    { PRS: '{}' },
    { FETCH_FAIL: '1' },
    { REMOTE_SHA: 'old' },
    { PRS: JSON.stringify([{ ...pr, headRefOid: 'old' }]) },
    // Another ticket's branch, which is also the only one origin holds: it is not ticket 42's (#1036 keeps this refusal)
    { BRANCH: 'feature/420-other', REMOTE_BRANCH: 'feature/420-other' }
  ])('refuses promotion for unverified state %j', async (changes) => {
    expect((await run(['ready-pr', '42'], changes)).code).not.toBe(0)
    expect(calls()).not.toContain('pr ready')
  })
  it.each([
    { feature: 'feature/{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
    { feature: 'feature/{N}-{ticket}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
    { feature: 'feature/{N}-{description}-{name}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
    { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-release' },
    { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}-{version}' }
  ])('fails before push for an invalid manifest branch contract: %j', async (branchNaming) => {
    await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { workingBranch: 'develop', prTargetBranch: 'develop', releaseBranch: 'master', branchNaming } }))
    const result = await run(['create-pr', '42'], { BRANCH: 'feature/42-work', PRS: '[]' })
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('invalid workflow.branchNaming contract')
    expect(calls()).not.toContain('git push')
  })
  it.each([{ READY_FAIL: '1' }, { READY_NOOP: '1' }])('does not claim successful promotion on failure %j', async (changes) => {
    const result = await run(['ready-pr', '42'], changes)
    expect(result.code).not.toBe(0)
    expect(result.stdout).not.toContain('is ready for review')
  })
  it.each([
    ['create-pr', '42', '--wat'],
    ['create-pr', '42', '--draft', '--draft'],
    ['ready-pr', '42', '--draft'],
    ['ready-pr', '0']
  ])('rejects invalid arguments %j', async (...args) => {
    expect((await run(args)).code).not.toBe(0)
  })
})
