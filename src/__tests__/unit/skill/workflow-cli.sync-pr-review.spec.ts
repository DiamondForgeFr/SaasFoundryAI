import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { declaredContract, stubDeclares } from '../../helpers/board-contract'
import { WAITS } from '../../helpers/sync-waits'

const exec = promisify(execFile)
// SF_WORKFLOW_CLI_UNDER_TEST runs the spec against another copy of the script (an older one, to see it fail)
const CLI = process.env.SF_WORKFLOW_CLI_UNDER_TEST ?? path.resolve(__dirname, '../../../../.claude/skills/sf-workflow/workflow-cli.sh')
const repo = 'FakeOrg/FakeRepo'
const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const event = {
  action: 'ready_for_review',
  number: 100,
  repository: { full_name: repo, default_branch: 'develop' },
  pull_request: {
    number: 100,
    title: '[#42] Delivery',
    state: 'open',
    draft: false,
    head: { ref: 'feature/42-work', sha: head, repo: { full_name: repo } },
    base: { ref: 'develop', sha: base, repo: { full_name: repo } }
  }
}
const live = {
  number: 100,
  url: `https://github.com/${repo}/pull/100`,
  title: '[#42] Delivery',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'feature/42-work',
  headRefOid: head,
  baseRefName: 'develop',
  baseRefOid: base,
  headRepository: { name: 'FakeRepo' },
  headRepositoryOwner: { login: 'FakeOrg' },
  isCrossRepository: false,
  body: 'Delivery\n\nCloses #42',
  closingIssuesReferences: [{ number: 42, url: `https://github.com/${repo}/issues/42` }]
}

describe('workflow sync-pr-review (#658)', () => {
  let dir: string
  let env: NodeJS.ProcessEnv
  let log: string
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'sf-sync-review-'))
    await mkdir(path.join(dir, 'bin'))
    await mkdir(path.join(dir, '.claude/skills/sf-tool-github-projects'), { recursive: true })
    await writeFile(
      path.join(dir, '.saasfoundry.json'),
      JSON.stringify({
        workflow: {
          tool: 'github-projects',
          workingBranch: 'develop',
          prTargetBranch: 'develop',
          releaseBranch: 'master',
          branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' }
        }
      })
    )
    await writeFile(path.join(dir, 'event.json'), JSON.stringify(event))
    log = path.join(dir, 'calls')
    const gh = `#!/bin/bash
printf 'gh %s\\n' "$*" >> "$CALLS"
case "$1 $2" in
  'pr view') [ "$FETCH_FAIL" = 1 ] && exit 1; printf '%s' "$LIVE";;
  'pr list')
    case "$*" in
      *'--state merged'*) printf '%s' "\${MERGED_LIST:-[]}";;
      *) if [ -n "$OPEN_LIST" ]; then printf '%s' "$OPEN_LIST"; else printf '%s' "$LIVE" | jq '[{number,headRefName,baseRefName,isDraft,isCrossRepository,body,closingIssuesReferences}]'; fi;;
    esac;;
  *) echo 'unexpected gh request' >&2; exit 1;;
esac
`
    const tool = `#!/bin/bash
${stubDeclares()}printf 'tool %s\\n' "$*" >> "$CALLS"
case "$1" in
  status) v="STATUS_$2"; jq -n --arg status "\${!v:-$STATUS}" '{status: $status}';;
  get-labels) [ "$LABEL_FAIL" = 1 ] && exit 1; printf '%s\\n' "$LABELS";;
  update-status) echo "Ticket #$2 → $3";;
  get-issue-type) printf '{"name":"sf-issue"}';;
  list-incomplete-children) printf '%s' "\${CHILDREN:-[]}";;
  milestone) [ "$2" = of ] || exit 1; [ "$MILESTONE_FAIL" = 1 ] && exit 1; printf '%s\\n' "$MILESTONE";;
  *) exit 1;;
esac
`
    for (const [name, content] of [
      ['bin/gh', gh],
      ['.claude/skills/sf-tool-github-projects/github-projects-cli.sh', tool]
    ]) {
      const file = path.join(dir, name)
      writeFileSync(file, content)
      chmodSync(file, 0o755)
    }
    env = {
      ...process.env,
      PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
      CALLS: log,
      GITHUB_REPOSITORY: repo,
      GITHUB_EVENT_PATH: path.join(dir, 'event.json'),
      LIVE: JSON.stringify(live),
      STATUS: 'Human testing',
      LABELS: 'complexity: medium'
    }
  })
  afterEach(async () => rm(dir, { recursive: true, force: true }))
  async function run(changes: NodeJS.ProcessEnv = {}) {
    try {
      const result = await exec('/bin/bash', [CLI, 'sync-pr-review', '100'], { cwd: dir, env: { ...env, ...changes } })
      return { code: 0, ...result }
    } catch (error) {
      return error as { code: number; stdout: string; stderr: string }
    }
  }
  function calls() {
    try {
      return readFileSync(log, 'utf8')
    } catch {
      return ''
    }
  }
  const changedTicket = () => calls().includes('tool update-status')

  it('moves only the branch ticket through existing guarded update-status', async () => {
    expect((await run()).code).toBe(0)
    expect(calls()).toContain(`gh pr view 100 --repo ${repo}`)
    expect(calls()).toContain('tool update-status 42 In review')
    expect(calls()).not.toContain('graphql')
  })
  // #1503 — the adapter is asked only once the event and the live pull request are verified, and an adapter whose contract the script cannot read moves nothing
  describe('the adapter contract', () => {
    const toolPath = () => path.join(dir, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
    const declareContract = (contract: number) => writeFileSync(toolPath(), readFileSync(toolPath(), 'utf8').replace(stubDeclares(), stubDeclares(declaredContract({ contract }))))

    it('refuses an adapter of another contract version, names it, and moves no ticket', async () => {
      declareContract(9)

      const result = await run()

      expect(result.code).toBe(2)
      expect(result.stderr).toContain('declares contract 9')
      expect(calls()).toContain(`gh pr view 100 --repo ${repo}`)
      expect(calls()).not.toContain('tool update-status')
      expect(calls()).not.toContain('tool get-labels')
    })
    it('refuses the merge of a delivery the same way, before reading the labels of its ticket', async () => {
      declareContract(9)
      const mergedEvent = { ...event, action: 'closed', pull_request: { ...event.pull_request, state: 'closed', merged: true, merge_commit_sha: 'c'.repeat(40) } }
      await writeFile(path.join(dir, 'event.json'), JSON.stringify(mergedEvent))
      const mergedLive = { ...live, state: 'MERGED', mergeCommit: { oid: 'c'.repeat(40) } }

      const result = await run({ LIVE: JSON.stringify(mergedLive) })

      expect(result.code).toBe(2)
      expect(result.stderr).toContain('declares contract 9')
      expect(calls()).not.toContain('tool get-labels')
      expect(calls()).not.toContain('tool update-status')
    })
  })
  it('moves the single verified release ticket for the configured RC into review', async () => {
    const releaseEvent = {
      ...event,
      pull_request: {
        ...event.pull_request,
        body: 'Delivery\n\nCloses #42',
        head: { ...event.pull_request.head, ref: 'rc-1.0.0' },
        base: { ...event.pull_request.base, ref: 'master' }
      }
    }
    const releaseLive = {
      ...live,
      headRefName: 'rc-1.0.0',
      baseRefName: 'master',
      closingIssuesReferences: []
    }
    await writeFile(path.join(dir, 'event.json'), JSON.stringify(releaseEvent))

    expect((await run({ LIVE: JSON.stringify(releaseLive) })).code).toBe(0)
    expect(calls()).toContain('tool update-status 42 In review')
  })
  it('validates a clean release-to-working-branch synchronization PR without moving a ticket', async () => {
    const syncEvent = {
      ...event,
      pull_request: {
        ...event.pull_request,
        title: 'chore: synchronize released code into develop',
        body: 'Technical post-release synchronization.',
        head: { ...event.pull_request.head, ref: 'master' },
        base: { ...event.pull_request.base, ref: 'develop' }
      }
    }
    const syncLive = {
      ...live,
      title: syncEvent.pull_request.title,
      headRefName: 'master',
      baseRefName: 'develop',
      body: syncEvent.pull_request.body,
      closingIssuesReferences: []
    }
    await writeFile(path.join(dir, 'event.json'), JSON.stringify(syncEvent))

    const result = await run({ LIVE: JSON.stringify(syncLive) })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('no ticket transition is required')
    expect(calls()).toContain(`gh pr view 100 --repo ${repo}`)
    expect(changedTicket()).toBe(false)
  })
  it('rejects a release synchronization PR that could close a delivery ticket', async () => {
    const syncEvent = {
      ...event,
      pull_request: {
        ...event.pull_request,
        title: 'chore: synchronize released code into develop',
        body: 'Closes #42',
        head: { ...event.pull_request.head, ref: 'master' },
        base: { ...event.pull_request.base, ref: 'develop' }
      }
    }
    await writeFile(path.join(dir, 'event.json'), JSON.stringify(syncEvent))

    expect((await run()).code).toBe(2)
    expect(calls()).toBe('')
    expect(changedTicket()).toBe(false)
  })
  it('rejects a release title that cannot be preserved as an immutable ticket marker', async () => {
    const releaseEvent = {
      ...event,
      pull_request: {
        ...event.pull_request,
        title: 'Release without ticket marker',
        body: 'Delivery\n\nCloses #42',
        head: { ...event.pull_request.head, ref: 'rc-1.0.0' },
        base: { ...event.pull_request.base, ref: 'master' }
      }
    }
    const releaseLive = {
      ...live,
      title: 'Release without ticket marker',
      headRefName: 'rc-1.0.0',
      baseRefName: 'master',
      closingIssuesReferences: []
    }
    await writeFile(path.join(dir, 'event.json'), JSON.stringify(releaseEvent))

    expect((await run({ LIVE: JSON.stringify(releaseLive) })).code).toBe(2)
    expect(changedTicket()).toBe(false)
  })
  it('uses the exact body association for a delivery target that is not the default branch', async () => {
    await writeFile(
      path.join(dir, '.saasfoundry.json'),
      JSON.stringify({
        workflow: {
          tool: 'github-projects',
          workingBranch: 'develop',
          prTargetBranch: 'integration',
          releaseBranch: 'master',
          branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' }
        }
      })
    )
    await writeFile(
      path.join(dir, 'event.json'),
      JSON.stringify({
        ...event,
        repository: { ...event.repository, default_branch: 'main' },
        pull_request: {
          ...event.pull_request,
          body: 'Delivery\n\nResolves #42',
          base: { ...event.pull_request.base, ref: 'integration' }
        }
      })
    )
    const integrationLive = {
      ...live,
      baseRefName: 'integration',
      body: 'Delivery\n\nResolves #42',
      closingIssuesReferences: []
    }
    expect((await run({ LIVE: JSON.stringify(integrationLive) })).code).toBe(0)
    expect(calls()).toContain('tool update-status 42 In review')
  })
  // #845 — a merge into the PR target moves the ticket to Done through the guards.
  describe('merged pull requests', () => {
    const mergeSha = 'c'.repeat(40)
    const mergedEvent = { ...event, action: 'closed', pull_request: { ...event.pull_request, state: 'closed', merged: true, merge_commit_sha: mergeSha } }
    const mergedLive = { ...live, state: 'MERGED', mergeCommit: { oid: mergeSha }, body: 'Resolves #42', closingIssuesReferences: [] }
    const mergedList = JSON.stringify([
      {
        number: 100,
        title: '[#42] Delivery',
        headRefName: 'feature/42-work',
        headRefOid: head,
        headRepository: { name: 'FakeRepo' },
        headRepositoryOwner: { login: 'FakeOrg' },
        isCrossRepository: false,
        baseRefName: 'develop',
        body: 'Resolves #42',
        mergedAt: '2026-10-01T12:00:00Z',
        mergeCommit: { oid: mergeSha }
      }
    ])
    const merge = (changes: NodeJS.ProcessEnv = {}) => run({ LIVE: JSON.stringify(mergedLive), MERGED_LIST: mergedList, OPEN_LIST: '[]', STATUS: 'In review', ...changes })

    beforeEach(async () => writeFile(path.join(dir, 'event.json'), JSON.stringify(mergedEvent)))

    it('moves an In Review ticket to Done through the guarded update-status', async () => {
      const result = await merge()
      expect(result.code).toBe(0)
      expect(calls()).toContain('tool update-status 42 Done')
    })

    // #961 — every SF_WORKFLOW_BYPASS_* variable is cleared, not only the first five.
    it('ignores a children-guard bypass present in the listener environment', async () => {
      const result = await merge({
        CHILDREN: JSON.stringify([{ number: 43, title: 'Open child', status: 'In progress' }]),
        SF_WORKFLOW_BYPASS_CHILDREN_GUARD: '1',
        SF_WORKFLOW_BYPASS_BUNDLED_PARENT_GUARD: '1'
      })
      expect(result.code).not.toBe(0)
      expect(changedTicket()).toBe(false)
      expect(calls()).not.toContain('tool comment')
    })

    // With the pull request merged, the moves to Done from these statuses skip the testing, the mockup and the review: none is advised
    it.each([
      ['Backlog', 'Backlog'],
      ['Ready', 'Ready'],
      ['In progress', 'In progress'],
      ['AI testing', 'AI testing'],
      ['Human testing', 'Human testing'],
      ['', 'without a status']
    ])('does not let a merge skip the review: from %j it warns, stays green, and names no command (#1582)', async (status, told) => {
      const result = await merge({ STATUS: status })
      expect(result.code).toBe(0)
      expect(result.stdout).toBe(`::warning::Ticket #42 is ${told}, not In Review: a merge does not skip the review, so no ticket changed. The developer decides what comes next.\n`)
      expect(result.stdout + result.stderr).not.toMatch(/update-status|workflow-cli/)
      expect(changedTicket()).toBe(false)
    })

    it.each(WAITS)('waits for a record as asked within three waits of 10 seconds, else as by default: %j (#1582)', async (asked, waited) => {
      const toolPath = path.join(dir, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh')
      const moved = JSON.stringify({ status: 'Done', drift: 'moved', record: { status: 'In review', at: '2026-12-26T10:00:00Z', by: 'workflow-cli' } })
      writeFileSync(
        toolPath,
        readFileSync(toolPath, 'utf8').replace(/^ {2}status\) .*$/m, () => `  status) echo '${moved}';;`)
      )
      writeFileSync(path.join(dir, 'bin/sleep'), '#!/bin/bash\necho "sleep $1" >> "$CALLS"\n')
      chmodSync(path.join(dir, 'bin/sleep'), 0o755)
      const result = await merge({ SF_WORKFLOW_SYNC_WAITS: asked })
      expect(result.code).toBe(2)
      expect([...calls().matchAll(/^sleep (\S+)$/gm)].map((match) => match[1]).join(' ')).toBe(waited)
      expect(changedTicket()).toBe(false)
    })

    it.each([
      ['closed without merging', { pull_request: { ...mergedEvent.pull_request, merged: false } }],
      ['merged into another branch', { pull_request: { ...mergedEvent.pull_request, base: { ...mergedEvent.pull_request.base, ref: 'master' } } }]
    ])('does nothing for a pull request %s', async (_label, change) => {
      await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...mergedEvent, ...change }))
      const result = await merge()
      expect(result.code).toBe(0)
      expect(changedTicket()).toBe(false)
      expect(calls()).not.toContain('gh pr view')
    })

    it('refuses when the live pull request does not confirm the merge', async () => {
      const result = await merge({ LIVE: JSON.stringify({ ...mergedLive, state: 'OPEN' }) })
      expect(result.code).toBe(2)
      expect(changedTicket()).toBe(false)
    })

    it('refuses a merged branch that names no ticket', async () => {
      await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...mergedEvent, pull_request: { ...mergedEvent.pull_request, head: { ...mergedEvent.pull_request.head, ref: 'chore/cleanup' } } }))
      const result = await merge({ LIVE: JSON.stringify({ ...mergedLive, headRefName: 'chore/cleanup' }) })
      expect(result.code).toBe(2)
      expect(changedTicket()).toBe(false)
    })

    // #1347 — the release branch merged back into the working branch (#1320) names no ticket and delivers none:
    // the check failed on every sync-back. It is skipped, with the reason in its output.
    it('skips the merge of the release branch back into the working branch, and says why', async () => {
      await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...mergedEvent, pull_request: { ...mergedEvent.pull_request, head: { ...mergedEvent.pull_request.head, ref: 'master' } } }))
      const result = await merge({ LIVE: JSON.stringify({ ...mergedLive, headRefName: 'master', body: 'Brings v1.0.0 back to develop.' }) })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('::notice::Pull request #100 merges the release branch master back into develop')
      expect(result.stdout).toContain('delivers no ticket, so it is skipped')
      expect(changedTicket()).toBe(false)
    })

    it.each(['complexity: low\nnature:bundled-pr', 'srs:new'])('leaves a ticket labelled %j alone', async (labels) => {
      const result = await merge({ LABELS: labels })
      expect(result.code).toBe(0)
      expect(changedTicket()).toBe(false)
    })
  })

  // #846 — a refused event names the condition it failed.
  describe('rejection reasons', () => {
    const integrationManifest = JSON.stringify({
      workflow: {
        tool: 'github-projects',
        workingBranch: 'develop',
        prTargetBranch: 'integration',
        releaseBranch: 'master',
        branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' }
      }
    })
    const integrationEvent = (body: string) => ({
      ...event,
      repository: { ...event.repository, default_branch: 'main' },
      pull_request: { ...event.pull_request, body, base: { ...event.pull_request.base, ref: 'integration' } }
    })

    it('explains that the Resolves line must read exactly `Resolves #N`', async () => {
      await writeFile(path.join(dir, '.saasfoundry.json'), integrationManifest)
      await writeFile(path.join(dir, 'event.json'), JSON.stringify(integrationEvent('Resolves #42 — FR-FORK-005: continuous integration')))
      const result = await run()
      expect(result.code).toBe(2)
      expect(result.stderr).toContain('must contain one line per ticket that reads exactly `Resolves #<ticket>` and nothing else (found 0)')
      expect(result.stderr).toContain('no ticket changed')
      expect(changedTicket()).toBe(false)
    })

    // #1093 — several tickets are several lines; the same ticket twice is a mistake and is named.
    it('names a ticket that appears on two Resolves lines', async () => {
      await writeFile(path.join(dir, '.saasfoundry.json'), integrationManifest)
      await writeFile(path.join(dir, 'event.json'), JSON.stringify(integrationEvent('Resolves #42\nResolves #42')))
      const result = await run()
      expect(result.code).toBe(2)
      expect(result.stderr).toContain('names the same ticket on several `Resolves #<ticket>` lines (#42)')
      expect(changedTicket()).toBe(false)
    })

    it.each([
      [{ action: 'edited' }, 'event action "edited" is not opened, reopened or ready_for_review'],
      [{ pull_request: { ...event.pull_request, draft: true } }, 'pull request #100 is a draft'],
      [{ pull_request: { ...event.pull_request, state: 'closed' } }, 'pull request #100 is not open'],
      [{ pull_request: { ...event.pull_request, base: { ...event.pull_request.base, ref: 'experiments' } } }, 'targets "experiments", which is neither the PR target "develop" nor the release branch']
    ])('names the failed condition for %j', async (change, reason) => {
      await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...event, ...change }))
      const result = await run()
      expect(result.code).toBe(2)
      expect(result.stderr).toContain(reason)
    })
  })

  it('does not misclassify a feature PR when delivery and release targets are the same branch', async () => {
    await writeFile(
      path.join(dir, '.saasfoundry.json'),
      JSON.stringify({
        workflow: {
          tool: 'github-projects',
          workingBranch: 'master',
          prTargetBranch: 'master',
          releaseBranch: 'master',
          branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' }
        }
      })
    )
    await writeFile(
      path.join(dir, 'event.json'),
      JSON.stringify({
        ...event,
        repository: { ...event.repository, default_branch: 'master' },
        pull_request: { ...event.pull_request, base: { ...event.pull_request.base, ref: 'master' } }
      })
    )
    expect((await run({ LIVE: JSON.stringify({ ...live, baseRefName: 'master' }) })).code).toBe(0)
    expect(calls()).toContain('tool update-status 42 In review')
  })
  it.each([[''], ['Closes #42\nCloses #43'], ['Closes #42\nCloses #42'], ['Resolves #42']] as Array<[string]>)(
    'rejects a release PR without exactly one explicit closing directive: %j',
    async (body) => {
      const releaseEvent = {
        ...event,
        pull_request: {
          ...event.pull_request,
          body,
          head: { ...event.pull_request.head, ref: 'rc-1.0.0' },
          base: { ...event.pull_request.base, ref: 'master' }
        }
      }
      const releaseLive = {
        ...live,
        headRefName: 'rc-1.0.0',
        baseRefName: 'master',
        body,
        closingIssuesReferences: []
      }
      await writeFile(path.join(dir, 'event.json'), JSON.stringify(releaseEvent))

      expect((await run({ LIVE: JSON.stringify(releaseLive) })).code).toBe(2)
      expect(changedTicket()).toBe(false)
    }
  )
  it('ignores a release ready event when the live ticket association changed', async () => {
    const releaseEvent = {
      ...event,
      pull_request: {
        ...event.pull_request,
        body: 'Delivery\n\nCloses #42',
        head: { ...event.pull_request.head, ref: 'rc-1.0.0' },
        base: { ...event.pull_request.base, ref: 'master' }
      }
    }
    await writeFile(path.join(dir, 'event.json'), JSON.stringify(releaseEvent))
    const result = await run({
      LIVE: JSON.stringify({ ...live, headRefName: 'rc-1.0.0', baseRefName: 'master', body: 'Delivery\n\nCloses #43', closingIssuesReferences: [] })
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Skipped stale')
    expect(changedTicket()).toBe(false)
  })
  it('rejects a conventional feature branch targeting the release branch before any GitHub call', async () => {
    await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...event, pull_request: { ...event.pull_request, base: { ...event.pull_request.base, ref: 'master' } } }))
    expect((await run()).code).toBe(2)
    expect(calls()).toBe('')
  })
  it.each(['In review', 'Done'])('is idempotent when ticket is %s', async (status) => {
    expect((await run({ STATUS: status })).code).toBe(0)
    expect(changedTicket()).toBe(false)
  })
  it.each(['Backlog', 'Ready', 'In progress'])('does not skip stages from %s, and reports the early click as a notice, not a failure (#1003)', async (status) => {
    const result = await run({ STATUS: status })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`::notice::Ticket #42 is ${status}, not awaiting review yet`)
    expect(changedTicket()).toBe(false)
  })
  it('fails when the ticket status cannot be read', async () => {
    expect((await run({ STATUS: '' })).code).toBe(2)
    expect(changedTicket()).toBe(false)
  })
  it('allows internal AI testing directly', async () => {
    expect((await run({ STATUS: 'AI testing', LABELS: 'complexity: low\nnature:internal' })).code).toBe(0)
    expect(changedTicket()).toBe(true)
  })
  it('requires human validation for user-facing AI testing despite bypass flags, without failing the check (#1003)', async () => {
    const result = await run({ STATUS: 'AI testing', SF_WORKFLOW_BYPASS_NATURE_GUARD: '1' })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('::notice::Ticket #42 is in AI testing and needs Human testing before review')
    expect(changedTicket()).toBe(false)
  })
  it('supports solo workflows without Human testing', async () => {
    await writeFile(path.join(dir, '.saasfoundry.json'), JSON.stringify({ workflow: { tool: 'github-projects', workingBranch: 'develop', statuses: [{ name: 'AI testing' }, { name: 'In review' }] } }))
    expect((await run({ STATUS: 'AI testing' })).code).toBe(0)
    expect(changedTicket()).toBe(true)
  })
  it.each([{ isDraft: true }, { state: 'MERGED' }, { baseRefName: 'master' }, { headRefName: 'feature/43-other' }])('ignores stale events after PR changed: %j', async (change) => {
    const result = await run({ LIVE: JSON.stringify({ ...live, ...change }) })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Skipped stale')
    expect(changedTicket()).toBe(false)
  })
  it.each([{ headRefOid: 'c'.repeat(40) }, { baseRefOid: 'd'.repeat(40) }])('ignores a stale ready event after commit movement: %j', async (change) => {
    const result = await run({ LIVE: JSON.stringify({ ...live, ...change }) })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Skipped stale')
    expect(changedTicket()).toBe(false)
  })
  it.each([
    { FETCH_FAIL: '1' },
    { LIVE: '{}' },
    { LIVE: JSON.stringify({ ...live, isDraft: null }) },
    { LIVE: JSON.stringify({ ...live, closingIssuesReferences: [] }) },
    { LIVE: JSON.stringify({ ...live, closingIssuesReferences: [{ number: 43, url: `https://github.com/${repo}/issues/43` }] }) },
    { LIVE: JSON.stringify({ ...live, closingIssuesReferences: [{ number: 42, url: 'https://github.com/Other/Repo/issues/42' }] }) },
    { LABEL_FAIL: '1' },
    { LABELS: 'complexity: low\nnature:bundled-pr' },
    { LABELS: 'complexity: low\nsrs:drafting' },
    { LABELS: '' }
  ])('fails safely on unavailable or untrusted state %j', async (change) => {
    expect((await run(change)).code).toBe(2)
    expect(changedTicket()).toBe(false)
  })
  // #876 — opened and reopened PRs that are ready count like ready_for_review.
  it.each(['opened', 'reopened'])('moves the branch ticket for a PR %s ready for review', async (action) => {
    await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...event, action }))
    expect((await run()).code).toBe(0)
    expect(changedTicket()).toBe(true)
  })
  it('ignores a PR opened as a draft', async () => {
    await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...event, action: 'opened', pull_request: { ...event.pull_request, draft: true } }))
    expect((await run()).code).toBe(2)
    expect(changedTicket()).toBe(false)
  })
  it.each([{ action: 'edited' }, { action: 'labeled' }, { number: 101 }, { repository: { full_name: 'Other/Repo' } }])('rejects wrong event envelope %j', async (change) => {
    await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...event, ...change }))
    expect((await run()).code).toBe(2)
    expect(changedTicket()).toBe(false)
  })
  it('rejects fork event data before any GitHub call', async () => {
    await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...event, pull_request: { ...event.pull_request, head: { ...event.pull_request.head, repo: { full_name: 'Attacker/Repo' } } } }))
    expect((await run()).code).toBe(2)
    expect(calls()).toBe('')
  })
  it('honors literal custom branch conventions without treating punctuation as regex', async () => {
    const branch = 'task.v1/42_work'
    await writeFile(
      path.join(dir, '.saasfoundry.json'),
      JSON.stringify({
        workflow: {
          tool: 'github-projects',
          workingBranch: 'develop',
          branchNaming: { feature: 'task.v1/{ticket}_{name}', fix: 'bug/{number}-{description}' }
        }
      })
    )
    await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...event, pull_request: { ...event.pull_request, head: { ...event.pull_request.head, ref: branch } } }))
    expect((await run({ LIVE: JSON.stringify({ ...live, headRefName: branch }) })).code).toBe(0)
    expect(changedTicket()).toBe(true)
  })
  it('never trusts executable PR text to choose another ticket', async () => {
    await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...event, pull_request: { ...event.pull_request, title: '#99' } }))
    const result = await run({ LIVE: JSON.stringify({ ...live, body: 'Resolves #99\n$(touch /tmp/unsafe-sync)', title: '#99' }) })
    expect(result.code).toBe(0)
    expect(calls()).toContain('tool update-status 42 In review')
    expect(calls()).not.toContain('99')
  })

  // #1016 — a head that names no ticket under workflow.branchNaming has nothing to sync: a green no-op.
  describe('ticketless heads (#1016)', () => {
    async function pullRequest(ref: string, base: string, body: string) {
      await writeFile(
        path.join(dir, 'event.json'),
        JSON.stringify({ ...event, pull_request: { ...event.pull_request, body, head: { ...event.pull_request.head, ref }, base: { ...event.pull_request.base, ref: base } } })
      )
      return { LIVE: JSON.stringify({ ...live, headRefName: ref, baseRefName: base, body, closingIssuesReferences: [] }) }
    }

    it('turns a sync-back branch into a green no-op with a notice and no ticket change', async () => {
      const result = await run(await pullRequest('chore/sync-back-v1.1.0', 'develop', 'Technical sync-back.'))
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('::notice::chore/sync-back-v1.1.0 names no ticket under workflow.branchNaming: nothing to sync.')
      expect(changedTicket()).toBe(false)
    })
    it('keeps resolving the Closes #N of a release branch targeting master', async () => {
      const result = await run(await pullRequest('rc-1.1.0', 'master', 'Delivery\n\nCloses #42'))
      expect(result.code).toBe(0)
      expect(calls()).toContain('tool update-status 42 In review')
    })
    it('keeps failing a release branch that does not target master', async () => {
      const result = await run(await pullRequest('rc-1.1.0', 'develop', 'Delivery\n\nCloses #42'))
      expect(result.code).toBe(2)
      expect(result.stderr).toContain('does not identify exactly one verified ticket')
      expect(changedTicket()).toBe(false)
    })
    it('keeps failing a ticket branch without its Resolves line', async () => {
      const result = await run(await pullRequest('feature/12-x', 'develop', 'Delivery'))
      expect(result.code).toBe(2)
      expect(changedTicket()).toBe(false)
    })
  })

  // #1065 — a pull request that delivers only part of a ticket says `Part of #N` and leaves the ticket where it is.
  describe('partial pull requests (#1065)', () => {
    // The PR target (develop) is not the default branch, as in a Solo workflow released from master.
    async function partial(body: string, { defaultBranch = 'master', ref = 'fix/42-probe' } = {}) {
      await writeFile(
        path.join(dir, 'event.json'),
        JSON.stringify({
          ...event,
          repository: { ...event.repository, default_branch: defaultBranch },
          pull_request: { ...event.pull_request, body, head: { ...event.pull_request.head, ref } }
        })
      )
      return { LIVE: JSON.stringify({ ...live, headRefName: ref, body, closingIssuesReferences: [] }) }
    }

    it('turns a `Part of #N` pull request into a green no-op with a notice and no ticket change', async () => {
      const result = await run(await partial('Signing probe.\n\nPart of #42'))
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('::notice::Pull request #100 delivers part of ticket #42')
      expect(result.stdout).toContain('no ticket changed')
      expect(changedTicket()).toBe(false)
      expect(calls()).not.toContain('tool status')
    })
    it('is neutral too when the PR target is the default branch', async () => {
      const result = await run(await partial('Part of #42', { defaultBranch: 'develop' }))
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('delivers part of ticket #42')
      expect(changedTicket()).toBe(false)
    })
    it('still syncs a pull request that carries its Resolves line next to a Part of line', async () => {
      const result = await run(await partial('Part of #41\n\nResolves #42'))
      expect(result.code).toBe(0)
      expect(calls()).toContain('tool update-status 42 In review')
    })
    it('still fails a pull request with neither line, and names the partial marker', async () => {
      const result = await run(await partial('Delivery'))
      expect(result.code).toBe(2)
      expect(result.stderr).toContain('(found 0)')
      expect(result.stderr).toContain('`Part of #<ticket>`')
      expect(changedTicket()).toBe(false)
    })
    it('still fails a Part of line that names another ticket than the branch', async () => {
      const result = await run(await partial('Part of #43'))
      expect(result.code).toBe(2)
      expect(result.stderr).toContain('no verified closing association to ticket #42')
      expect(result.stderr).toContain('`Part of #42`')
      expect(changedTicket()).toBe(false)
    })
    it('leaves the ticket where it is when a partial pull request is merged', async () => {
      const mergeSha = 'c'.repeat(40)
      await writeFile(
        path.join(dir, 'event.json'),
        JSON.stringify({
          ...event,
          action: 'closed',
          pull_request: { ...event.pull_request, state: 'closed', merged: true, merge_commit_sha: mergeSha, head: { ...event.pull_request.head, ref: 'fix/42-probe' } }
        })
      )
      const result = await run({
        LIVE: JSON.stringify({ ...live, state: 'MERGED', headRefName: 'fix/42-probe', mergeCommit: { oid: mergeSha }, body: 'Part of #42', closingIssuesReferences: [] }),
        STATUS: 'In review'
      })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('::notice::Pull request #100 delivers part of ticket #42')
      expect(changedTicket()).toBe(false)
    })
  })

  // #1093 — one pull request that resolves several tickets synchronizes each of them.
  describe('pull requests that resolve several tickets (#1093)', () => {
    const issue = (n: number) => ({ number: n, url: `https://github.com/${repo}/issues/${n}` })
    const integrationManifest = JSON.stringify({
      workflow: {
        tool: 'github-projects',
        workingBranch: 'develop',
        prTargetBranch: 'integration',
        releaseBranch: 'master',
        branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' }
      }
    })
    async function integrationPullRequest(body: string) {
      await writeFile(path.join(dir, '.saasfoundry.json'), integrationManifest)
      await writeFile(
        path.join(dir, 'event.json'),
        JSON.stringify({
          ...event,
          repository: { ...event.repository, default_branch: 'main' },
          pull_request: { ...event.pull_request, body, base: { ...event.pull_request.base, ref: 'integration' } }
        })
      )
      return { LIVE: JSON.stringify({ ...live, baseRefName: 'integration', body, closingIssuesReferences: [] }) }
    }

    it('moves every ticket of its Resolves lines into review when it targets a branch other than the default one', async () => {
      const result = await run(await integrationPullRequest('Five stories\n\nResolves #42\nResolves #43\nResolves #44'))
      expect(result.code).toBe(0)
      expect(calls()).toContain('tool update-status 42 In review')
      expect(calls()).toContain('tool update-status 43 In review')
      expect(calls()).toContain('tool update-status 44 In review')
      expect(result.stdout).toContain('Pull request #100 resolves 3 tickets: #42 #43 #44')
    })

    it('reads the tickets of a default-branch pull request from the closing references GitHub verified', async () => {
      const result = await run({
        LIVE: JSON.stringify({
          ...live,
          body: 'Resolves #42\nResolves #43\nResolves #45',
          closingIssuesReferences: [issue(42), issue(43), { number: 45, url: 'https://github.com/Other/Repo/issues/45' }]
        })
      })
      expect(result.code).toBe(0)
      expect(calls()).toContain('tool update-status 42 In review')
      expect(calls()).toContain('tool update-status 43 In review')
      expect(calls()).not.toContain('update-status 45')
    })

    it('names the cause for each ticket it cannot synchronize, and still moves the others', async () => {
      const result = await run({ ...(await integrationPullRequest('Resolves #42\nResolves #43\nResolves #44')), STATUS_43: 'Backlog', STATUS_44: 'Blocked' })
      expect(result.code).toBe(2)
      expect(calls()).toContain('tool update-status 42 In review')
      expect(calls()).not.toContain('update-status 43')
      expect(calls()).not.toContain('update-status 44')
      expect(result.stdout).toContain('#43: Ticket #43 is Backlog, not awaiting review yet')
      expect(result.stdout).toContain('#44: not synchronized — Error: ticket #44 is not awaiting review (Blocked)')
      expect(result.stderr).toContain('could not synchronize every ticket it resolves')
    })

    it('moves every ticket of a merged pull request to Done', async () => {
      const mergeSha = 'c'.repeat(40)
      const body = 'Resolves #42\nResolves #43'
      await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...event, action: 'closed', pull_request: { ...event.pull_request, state: 'closed', merged: true, merge_commit_sha: mergeSha } }))
      const mergedList = JSON.stringify([
        {
          number: 100,
          title: '[#42] Delivery',
          headRefName: 'feature/42-work',
          headRefOid: head,
          headRepository: { name: 'FakeRepo' },
          headRepositoryOwner: { login: 'FakeOrg' },
          isCrossRepository: false,
          baseRefName: 'develop',
          body,
          mergedAt: '2026-10-01T12:00:00Z',
          mergeCommit: { oid: mergeSha },
          closingIssuesReferences: [issue(42), issue(43)]
        }
      ])
      const result = await run({
        LIVE: JSON.stringify({ ...live, state: 'MERGED', mergeCommit: { oid: mergeSha }, body, closingIssuesReferences: [issue(42), issue(43)] }),
        MERGED_LIST: mergedList,
        OPEN_LIST: '[]',
        STATUS: 'In review'
      })
      expect(result.code).toBe(0)
      expect(calls()).toContain('tool update-status 42 Done')
      expect(calls()).toContain('tool update-status 43 Done')
    })
  })

  // #1435 (FR-LINES-004) — a pull request into a line (a release, milestone or stream branch) is a delivery like one into the PR
  // target: it moves its ticket to In review when it leaves draft and to Done when it merges. Whose line it is stays the Done
  // guard's to say, and a line brought onto another (the cascade) delivers no ticket.
  describe('pull requests into a line (#1435)', () => {
    const skylode = { name: 'skylode', label: 'stream: skylode' }
    const useManifest = (workflow: Record<string, unknown> = {}) =>
      writeFile(
        path.join(dir, '.saasfoundry.json'),
        JSON.stringify({
          workflow: {
            tool: 'github-projects',
            workingBranch: 'develop',
            prTargetBranch: 'develop',
            releaseBranch: 'master',
            branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
            lines: { streams: [skylode] },
            ...workflow
          }
        })
      )
    const delivery = { head: 'feature/42-work', body: 'Delivery\n\nResolves #42' }
    const ready = async (base: string, changes: { head?: string; body?: string } = {}, env: NodeJS.ProcessEnv = {}) => {
      const { head: headRef, body } = { ...delivery, ...changes }
      await writeFile(
        path.join(dir, 'event.json'),
        JSON.stringify({ ...event, pull_request: { ...event.pull_request, body, head: { ...event.pull_request.head, ref: headRef }, base: { ...event.pull_request.base, ref: base } } })
      )
      return run({ LIVE: JSON.stringify({ ...live, headRefName: headRef, baseRefName: base, body, closingIssuesReferences: [] }), ...env })
    }
    beforeEach(async () => useManifest())

    describe('ready for review', () => {
      it.each([
        ['a milestone line', 'milestone/1.7.0'],
        ['a release line', 'rc-1.6.0'],
        ['a stream line', 'stream/skylode']
      ])('moves the ticket to In review for %s (%s)', async (_label, base) => {
        const result = await ready(base)
        expect(result.code).toBe(0)
        expect(calls()).toContain('tool update-status 42 In review')
      })

      it('moves a fix branch the same way', async () => {
        const result = await ready('rc-1.6.0', { head: 'fix/42-late' })
        expect(result.code).toBe(0)
        expect(calls()).toContain('tool update-status 42 In review')
      })

      it('reads the line patterns of the manifest', async () => {
        await useManifest({ branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}', milestone: 'train/{version}', stream: 'work/{name}' } })
        expect((await ready('train/1.7.0')).code).toBe(0)
        expect((await ready('work/skylode')).code).toBe(0)
        expect((await ready('milestone/1.7.0')).code).toBe(2)
      })

      it('needs the exact Resolves line of a pull request that GitHub links to no ticket', async () => {
        const result = await ready('milestone/1.7.0', { body: 'Delivery' })
        expect(result.code).toBe(2)
        expect(result.stderr).toContain('its body must contain one line per ticket that reads exactly `Resolves #<ticket>`')
        expect(changedTicket()).toBe(false)
      })

      it('refuses the same ticket on two Resolves lines', async () => {
        const result = await ready('milestone/1.7.0', { body: 'Resolves #42\nResolves #42' })
        expect(result.code).toBe(2)
        expect(result.stderr).toContain('names the same ticket on several `Resolves #<ticket>` lines')
        expect(changedTicket()).toBe(false)
      })

      it('leaves a partial delivery open with a notice, as for the PR target', async () => {
        const result = await ready('milestone/1.7.0', { body: 'Part of #42' })
        expect(result.code).toBe(0)
        expect(result.stdout).toContain('delivers part of ticket #42')
        expect(changedTicket()).toBe(false)
      })

      it.each([
        ['a branch that is no line', 'feature/41-parent'],
        ['a stream that is not declared', 'stream/ghost'],
        ['a line branch that names no version', 'milestone/next']
      ])('still rejects %s (%s), and names the lines it would take', async (_label, base) => {
        const result = await ready(base)
        expect(result.code).toBe(2)
        expect(result.stderr).toContain(`targets "${base}", which is neither the PR target "develop" nor the release branch "master" nor a line (rc-{version}, milestone/{version}, stream/{name})`)
        expect(changedTicket()).toBe(false)
      })

      it('names the patterns of the manifest in that rejection', async () => {
        await useManifest({ branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'candidate/{version}', milestone: 'train/{version}' } })
        const result = await ready('experiments')
        expect(result.stderr).toContain('nor a line (candidate/{version}, train/{version}, stream/{name})')
      })

      it('leaves a line brought onto another to the cascade, with the reason', async () => {
        const result = await ready('milestone/1.7.0', { head: 'rc-1.6.0', body: 'Technical synchronization' })
        expect(result.code).toBe(2)
        expect(result.stderr).toContain('brings the line "rc-1.6.0" onto the line "milestone/1.7.0"')
        expect(changedTicket()).toBe(false)
      })

      it('does not take the release branch for a line: a feature branch still cannot go there', async () => {
        const result = await ready('master')
        expect(result.code).toBe(2)
        expect(calls()).toBe('')
      })

      it('moves the ticket of the branch only, and names the cause for the others', async () => {
        const result = await ready('milestone/1.7.0', { body: 'Resolves #42\nResolves #43' })
        expect(result.code).toBe(2)
        expect(calls()).toContain('tool update-status 42 In review')
        expect(calls()).not.toContain('update-status 43')
        expect(result.stdout).toContain('#43: not synchronized — Error: ticket #43 is resolved by a pull request into the line milestone/1.7.0, which moves only the ticket of its branch (#42)')
        expect(result.stderr).toContain('could not synchronize every ticket it resolves')
      })

      it('still moves a release pull request and a release synchronization as before', async () => {
        const releaseEvent = {
          ...event,
          pull_request: { ...event.pull_request, body: 'Delivery\n\nCloses #42', head: { ...event.pull_request.head, ref: 'rc-1.0.0' }, base: { ...event.pull_request.base, ref: 'master' } }
        }
        await writeFile(path.join(dir, 'event.json'), JSON.stringify(releaseEvent))
        const result = await run({ LIVE: JSON.stringify({ ...live, headRefName: 'rc-1.0.0', baseRefName: 'master', closingIssuesReferences: [] }) })
        expect(result.code).toBe(0)
        expect(calls()).toContain('tool update-status 42 In review')
      })
    })

    describe('merged', () => {
      const mergeSha = 'c'.repeat(40)
      const merged = async (base: string, changes: { head?: string; body?: string } = {}, env: NodeJS.ProcessEnv = {}) => {
        const { head: headRef, body } = { ...delivery, ...changes, body: changes.body ?? 'Resolves #42' }
        await writeFile(
          path.join(dir, 'event.json'),
          JSON.stringify({
            ...event,
            action: 'closed',
            pull_request: {
              ...event.pull_request,
              state: 'closed',
              merged: true,
              merge_commit_sha: mergeSha,
              head: { ...event.pull_request.head, ref: headRef },
              base: { ...event.pull_request.base, ref: base }
            }
          })
        )
        const list = JSON.stringify([
          {
            number: 100,
            title: '[#42] Delivery',
            headRefName: headRef,
            headRefOid: head,
            headRepository: { name: 'FakeRepo' },
            headRepositoryOwner: { login: 'FakeOrg' },
            isCrossRepository: false,
            baseRefName: base,
            body,
            mergedAt: '2026-10-01T12:00:00Z',
            mergeCommit: { oid: mergeSha }
          }
        ])
        return run({
          LIVE: JSON.stringify({ ...live, state: 'MERGED', mergeCommit: { oid: mergeSha }, headRefName: headRef, baseRefName: base, body, closingIssuesReferences: [] }),
          MERGED_LIST: list,
          OPEN_LIST: '[]',
          STATUS: 'In review',
          ...env
        })
      }

      it.each([
        ['a milestone line', 'milestone/1.7.0', 'v1.7.0'],
        ['a release line', 'rc-1.6.0', 'v1.6.0']
      ])('moves an In Review ticket to Done when it merged into %s of its milestone', async (_label, base, milestone) => {
        const result = await merged(base, {}, { MILESTONE: milestone })
        expect(result.code).toBe(0)
        expect(calls()).toContain('tool update-status 42 Done')
        expect(result.stderr).toContain(`pull request #100 merged into ${base}`)
      })

      it('moves it to Done when it merged into the line of its stream', async () => {
        const result = await merged('stream/skylode', {}, { LABELS: 'complexity: medium\nstream: skylode' })
        expect(result.code).toBe(0)
        expect(calls()).toContain('tool update-status 42 Done')
      })

      it('lets the Done guard refuse a merge into the line of another milestone, and says which line and which milestone', async () => {
        const result = await merged('milestone/1.7.0', {}, { MILESTONE: 'v1.8.0' })
        expect(result.code).not.toBe(0)
        expect(changedTicket()).toBe(false)
        expect(result.stderr).toContain('milestone/1.7.0 is the line of version 1.7.0, and the ticket is in the milestone v1.8.0')
      })

      it('refuses the merge when the milestone cannot be read, and moves nothing', async () => {
        const result = await merged('milestone/1.7.0', {}, { MILESTONE_FAIL: '1' })
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain('its milestone could not be read')
        expect(changedTicket()).toBe(false)
      })

      it('does not move a ticket that was not In review: a merge does not skip review, on a line either', async () => {
        const result = await merged('milestone/1.7.0', {}, { MILESTONE: 'v1.7.0', STATUS: 'AI testing' })
        expect(result.code).toBe(0)
        expect(result.stdout).toContain('a merge does not skip the review')
        expect(changedTicket()).toBe(false)
      })

      it('leaves the merge of a line brought onto another alone, as before: no ticket is delivered', async () => {
        const result = await merged('milestone/1.7.0', { head: 'rc-1.6.0' }, { MILESTONE: 'v1.7.0' })
        expect(result.code).toBe(0)
        expect(result.stdout).toContain('was not a delivery merged into the configured PR target or a line')
        expect(changedTicket()).toBe(false)
        expect(calls()).not.toContain('gh pr view')
      })

      it('says what it did not do for a merge into a branch that is no line', async () => {
        const result = await merged('feature/41-parent', {}, { MILESTONE: 'v1.7.0' })
        expect(result.code).toBe(0)
        expect(result.stdout).toContain('nothing to synchronize')
        expect(changedTicket()).toBe(false)
      })

      it('moves the ticket of the branch to Done and names the cause for the other tickets of the pull request', async () => {
        const result = await merged('milestone/1.7.0', { body: 'Resolves #42\nResolves #43' }, { MILESTONE: 'v1.7.0' })
        expect(result.code).toBe(2)
        expect(calls()).toContain('tool update-status 42 Done')
        expect(calls()).not.toContain('update-status 43')
        expect(result.stdout).toContain('#43: not synchronized — Error: ticket #43 is resolved by a pull request into the line milestone/1.7.0')
      })
    })

    // #1440 — `sf workflow line land` opens a draft pull request from the line into the working branch: it brings no ticket, and its head names none
    describe('landing a line', () => {
      const landingBody = 'Lands milestone/1.7.0 on develop.\n\nMerge it with: gh pr merge 100 --merge'
      const landingEvent = (headRef: string, baseRef: string, over: Record<string, unknown> = {}, defaultBranch = 'develop') => ({
        ...event,
        ...over,
        repository: { ...event.repository, default_branch: defaultBranch },
        pull_request: {
          ...event.pull_request,
          ...((over.pull_request as object | undefined) ?? {}),
          body: landingBody,
          head: { ...event.pull_request.head, ref: headRef },
          base: { ...event.pull_request.base, ref: baseRef }
        }
      })
      const landingLive = (headRef: string, baseRef: string, over: Record<string, unknown> = {}) => ({
        ...live,
        headRefName: headRef,
        baseRefName: baseRef,
        body: landingBody,
        closingIssuesReferences: [],
        ...over
      })
      const land = async (headRef: string, baseRef = 'develop', options: { defaultBranch?: string; body?: string; liveOver?: Record<string, unknown>; env?: NodeJS.ProcessEnv } = {}) => {
        const body = options.body ?? landingBody
        const shaped = landingEvent(headRef, baseRef, {}, options.defaultBranch)
        await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...shaped, pull_request: { ...shaped.pull_request, body } }))
        return run({ LIVE: JSON.stringify(landingLive(headRef, baseRef, { body, ...options.liveOver })), ...options.env })
      }

      describe('ready for review', () => {
        it.each([
          ['a milestone line', 'milestone/1.7.0'],
          ['a stream line', 'stream/skylode']
        ])('validates the landing of %s (%s) without moving a ticket', async (_label, headRef) => {
          const result = await land(headRef)
          expect(result.code).toBe(0)
          expect(result.stdout).toContain('Validated line landing pull request; no ticket transition is required.')
          expect(calls()).toContain(`gh pr view 100 --repo ${repo}`)
          expect(changedTicket()).toBe(false)
        })

        it('validates it when the default branch of the repository is not the working branch, which links no ticket to it', async () => {
          const result = await land('milestone/1.7.0', 'develop', { defaultBranch: 'master' })
          expect(result.code).toBe(0)
          expect(result.stdout).toContain('Validated line landing pull request')
          expect(changedTicket()).toBe(false)
        })

        it('reads the line patterns of the manifest', async () => {
          await useManifest({ branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}', milestone: 'train/{version}' } })
          expect((await land('train/1.7.0')).stdout).toContain('Validated line landing pull request')
          // the default pattern is no line of this manifest: the head names no ticket and no line, so it is no landing
          expect((await land('milestone/1.7.0')).stdout).not.toContain('Validated line landing pull request')
        })

        it('validates a landing on the working branch when the PR target is another branch', async () => {
          await useManifest({ prTargetBranch: 'integration' })
          const result = await land('milestone/1.7.0', 'develop')
          expect(result.code).toBe(0)
          expect(result.stdout).toContain('Validated line landing pull request')
          expect(changedTicket()).toBe(false)
        })

        it.each([['Closes #42'], ['Fixes #42'], ['Resolves #42'], ['Lands the line.\n\nClosed #7']])('refuses a landing whose body holds a closing line (%j), and says why', async (body) => {
          const result = await land('milestone/1.7.0', 'develop', { body })
          expect(result.code).toBe(2)
          expect(result.stderr).toContain('lands the line "milestone/1.7.0" on "develop": a landing delivers no ticket, so its body must hold no closing line')
          expect(result.stderr).not.toContain('must contain one line per ticket')
          expect(calls()).toBe('')
          expect(changedTicket()).toBe(false)
        })

        it('skips an event whose live pull request carries a closing reference GitHub verified', async () => {
          const result = await land('milestone/1.7.0', 'develop', { liveOver: { closingIssuesReferences: [{ number: 42, url: `https://github.com/${repo}/issues/42` }] } })
          expect(result.code).toBe(0)
          expect(result.stdout).toContain('Skipped stale ready event')
          expect(changedTicket()).toBe(false)
        })

        it('skips an event whose live pull request changed its body to a closing line', async () => {
          const result = await land('milestone/1.7.0', 'develop', { liveOver: { body: 'Closes #42' } })
          expect(result.code).toBe(0)
          expect(result.stdout).toContain('Skipped stale ready event')
          expect(changedTicket()).toBe(false)
        })

        it('does not take the head for a landing when it is no line: a branch that names no ticket still has nothing to sync, a feature branch still needs its Resolves line', async () => {
          const feature = await land('feature/42-work', 'develop', { body: 'Delivery' })
          expect(feature.stdout).not.toContain('Validated line landing pull request')
          expect(changedTicket()).toBe(false)
        })

        it('does not take a release line for a landing', async () => {
          const result = await land('rc-1.6.0', 'develop', { body: 'Technical synchronization' })
          expect(result.stdout).not.toContain('Validated line landing pull request')
          expect(changedTicket()).toBe(false)
        })

        it('does not take a stream that is not declared for a landing', async () => {
          const result = await land('stream/ghost')
          expect(result.stdout).not.toContain('Validated line landing pull request')
          expect(changedTicket()).toBe(false)
        })
      })

      describe('merged', () => {
        const mergeSha = 'c'.repeat(40)
        const landed = async (headRef: string, baseRef = 'develop', env: NodeJS.ProcessEnv = {}) => {
          const shaped = landingEvent(headRef, baseRef, { action: 'closed' })
          await writeFile(path.join(dir, 'event.json'), JSON.stringify({ ...shaped, pull_request: { ...shaped.pull_request, state: 'closed', merged: true, merge_commit_sha: mergeSha } }))
          return run({ LIVE: JSON.stringify(landingLive(headRef, baseRef, { state: 'MERGED', mergeCommit: { oid: mergeSha } })), MERGED_LIST: '[]', OPEN_LIST: '[]', STATUS: 'In review', ...env })
        }

        it.each([
          ['a milestone line', 'milestone/1.7.0'],
          ['a stream line', 'stream/skylode']
        ])('skips the merge of the landing of %s (%s), and says why', async (_label, headRef) => {
          const result = await landed(headRef)
          expect(result.code).toBe(0)
          expect(result.stdout).toContain(`::notice::Pull request #100 lands the line ${headRef} on develop: a landing delivers no ticket, so it is skipped.`)
          expect(changedTicket()).toBe(false)
          expect(calls()).not.toContain('gh pr view')
        })

        it('does not skip a merge whose head is a feature branch: it is read against the live pull request and goes on to the ticket', async () => {
          await writeFile(
            path.join(dir, 'event.json'),
            JSON.stringify({
              ...landingEvent('feature/42-work', 'develop', { action: 'closed' }),
              pull_request: { ...landingEvent('feature/42-work', 'develop').pull_request, state: 'closed', merged: true, merge_commit_sha: mergeSha }
            })
          )
          const result = await run({
            LIVE: JSON.stringify(landingLive('feature/42-work', 'develop', { state: 'MERGED', mergeCommit: { oid: mergeSha }, body: 'Resolves #42' })),
            MERGED_LIST: '[]',
            OPEN_LIST: '[]',
            STATUS: 'In review'
          })
          expect(result.stdout).not.toContain('lands the line')
          expect(calls()).toContain(`gh pr view 100 --repo ${repo}`)
          expect(calls()).toContain('tool get-labels 42')
        })

        it('leaves the merge of a line into another branch than the working one as it was', async () => {
          const result = await landed('milestone/1.7.0', 'master')
          expect(result.code).toBe(0)
          expect(result.stdout).toContain('was not a delivery merged into the configured PR target or a line')
          expect(result.stdout).not.toContain('lands the line')
        })
      })
    })
  })
})
