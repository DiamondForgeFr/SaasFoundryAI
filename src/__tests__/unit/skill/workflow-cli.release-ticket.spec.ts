import { execFile } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { initPushedRepo, sandboxGitEnv, type PushedRepo } from '../../helpers/pushed-git-sandbox'

const execFileP = promisify(execFile)

const REPO_ROOT = path.resolve(__dirname, '../../../..')
// SF_WORKFLOW_CLI_UNDER_TEST runs the spec against another copy of the script (an older one, to see it fail)
const CLI = process.env.SF_WORKFLOW_CLI_UNDER_TEST ?? path.resolve(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'
const REPOSITORY = 'FakeOrg/FakeRepo'
const TITLE = 'chore(#42): release v1.0.0'

jest.setTimeout(60_000)

// #1321 — the RC branch of a release is deleted once merged. The release ticket (#42 here) could not move any more: no
// branch of it on origin for AI testing, no open pull request for In review. Both guards accept, instead, the proof
// that its RC pull request is merged into the release branch, and nothing less. The repositories are real, with a bare
// `origin` and a real merge commit; `gh` answers from files, and a file that is missing is an API error.

interface Sandbox {
  repo: PushedRepo
  env: NodeJS.ProcessEnv
  toolLogPath: string
  headSha: string
  mergeSha: string
  developSha: string
  /** Writes what `gh` answers; `null` makes that call fail. */
  answer: (name: string, value: unknown) => void
  commitJson: (sha: string) => { message: string; tree: { sha: string }; parents: Array<{ sha: string }> }
  releasePr: (changes?: Record<string, unknown>) => Record<string, unknown>
  cleanup: () => Promise<void>
}

async function buildSandbox(options: { status?: string; nature?: string; statuses?: string[] } = {}): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-release-'))
  const toolDir = path.join(dir, '.claude/skills/sf-tool-github-projects')
  const binDir = path.join(dir, 'bin')
  const dataDir = path.join(binDir, 'gh-data')
  const toolLogPath = path.join(dir, 'tool-calls.log')
  await mkdir(toolDir, { recursive: true })
  await mkdir(path.join(dataDir, 'commits'), { recursive: true })
  await writeFile(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: {
        tool: 'github-projects',
        projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
        workingBranch: 'develop',
        prTargetBranch: 'develop',
        releaseBranch: 'master',
        branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' },
        statuses: (options.statuses ?? ['Backlog', 'In progress', 'AI testing', 'In review', 'Done']).map((name) => ({ name }))
      }
    })
  )
  // The board: the status of the ticket is a file the shim moves, so a route can be walked
  const statusFile = path.join(binDir, 'status')
  writeFileSync(statusFile, options.status ?? 'In progress')
  const toolPath = path.join(toolDir, 'github-projects-cli.sh')
  writeFileSync(
    toolPath,
    `#!/bin/bash
printf '%s\\n' "$*" >> '${toolLogPath}'
case "$1" in
  get-labels) printf '%s\\n' 'complexity: low'${options.nature ? ` 'nature:${options.nature}'` : ''} ;;
  get-parent) printf '%s' '{"number":42}' ;;
  get-issue-type) printf '%s' '{"name":"sf-task"}' ;;
  list-incomplete-children) printf '%s' '[]' ;;
  status) printf 'Status: %s\\n' "$(cat '${statusFile}')" ;;
  update-status) printf '%s' "$3" > '${statusFile}'; echo "✓ Ticket #$2 → $3" ;;
  *) exit 0 ;;
esac
`
  )
  chmodSync(toolPath, 0o755)
  const ghPath = path.join(binDir, 'gh')
  writeFileSync(
    ghPath,
    `#!/bin/bash
data='${dataDir}'
if [ "$1 $2" = "pr list" ]; then
  case " $* " in
    *" --base develop "*) exec cat "$data/sync" ;;
    *" --base rc-"*) exec cat "$data/rc-merged" ;;
    *" --state merged "*) exec cat "$data/merged" ;;
    *" --state all "*) exec jq -s add "$data/open" "$data/merged" ;;
    *) exec cat "$data/open" ;;
  esac
fi
if [ "$1 $2" = "repo view" ]; then exec cat "$data/repo"; fi
if [ "$1" = api ]; then
  case "$2" in
    */git/commits/*) exec cat "$data/commits/\${2##*/}" ;;
    */compare/*) exec cat "$data/compare-\${2##*...}" ;;
  esac
fi
exit 1
`
  )
  chmodSync(ghPath, 0o755)

  // The release: rc-1.0.0 from develop, merged into master with a merge commit, then deleted from origin
  const repo = initPushedRepo(dir, 'rc-1.0.0')
  const headSha = repo.git(['rev-parse', 'HEAD'])
  const developSha = repo.git(['rev-parse', 'develop'])
  repo.git(['checkout', '-b', 'master', 'develop'])
  repo.git(['merge', '--no-ff', 'rc-1.0.0', '-m', `Merge pull request #807 from FakeOrg/rc-1.0.0\n\n${TITLE}`])
  const mergeSha = repo.git(['rev-parse', 'HEAD'])
  repo.git(['push', 'origin', 'master'])
  repo.git(['push', 'origin', '--delete', 'rc-1.0.0'])
  repo.git(['checkout', 'develop'])

  const answer = (name: string, value: unknown) => {
    const file = path.join(dataDir, name)
    if (value === null) return rmSync(file, { force: true })
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const commitJson = (sha: string) => ({
    message: repo.git(['log', '-1', '--format=%B', sha]),
    tree: { sha: repo.git(['rev-parse', `${sha}^{tree}`]) },
    parents: repo
      .git(['log', '-1', '--format=%P', sha])
      .split(' ')
      .filter(Boolean)
      .map((parent) => ({ sha: parent }))
  })
  const releasePr = (changes: Record<string, unknown> = {}) => ({
    number: 807,
    title: TITLE,
    headRefName: 'rc-1.0.0',
    headRefOid: headSha,
    headRepository: { name: 'FakeRepo' },
    headRepositoryOwner: { login: 'FakeOrg' },
    isCrossRepository: false,
    baseRefName: 'master',
    body: 'Release candidate\n\nCloses #42',
    closingIssuesReferences: [],
    mergedAt: '2026-09-27T20:00:00Z',
    mergeCommit: { oid: mergeSha },
    state: 'MERGED',
    ...changes
  })
  answer('open', [])
  answer('merged', [releasePr()])
  answer('sync', [])
  answer('rc-merged', [])
  answer('repo', REPOSITORY)
  answer('compare-master', 'identical')
  answer(`commits/${mergeSha}`, commitJson(mergeSha))
  answer(`commits/${headSha}`, commitJson(headSha))

  const env: NodeJS.ProcessEnv = { ...sandboxGitEnv(), PWD: dir, PATH: `${binDir}:${process.env.PATH ?? ''}` }
  delete env.GITHUB_REPOSITORY
  delete env.GH_REPO
  return {
    repo,
    env,
    toolLogPath,
    headSha,
    mergeSha,
    developSha,
    answer,
    commitJson,
    releasePr,
    cleanup: async () => {
      repo.cleanup()
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
}

describe('sf-workflow CLI — a release ticket whose RC branch is merged and deleted (#1321)', () => {
  let sandbox: Sandbox

  afterEach(async () => {
    if (sandbox) await sandbox.cleanup()
  })

  const move = async (target: string, ticket = '42') => {
    try {
      const { stdout, stderr } = await execFileP(BASH, [CLI, 'update-status', ticket, target], { cwd: sandbox.repo.dir, env: sandbox.env })
      return { stdout, stderr, code: 0 }
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number }
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: typeof e.code === 'number' ? e.code : 1 }
    }
  }
  const moves = () => {
    try {
      return readFileSync(sandbox.toolLogPath, 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('update-status'))
    } catch {
      return []
    }
  }
  const expectRefused = (res: { code: number; stderr: string }) => {
    expect(res.code).toBe(2)
    expect(res.stderr).toContain('ask the developer')
    expect(res.stderr).not.toContain('SF_WORKFLOW_BYPASS_')
    expect(moves()).toEqual([])
  }

  it('reaches Done without a hatch, through AI testing and In review, past the no-op synchronization pull requests', async () => {
    sandbox = await buildSandbox()
    const { repo, answer, commitJson, mergeSha, developSha } = sandbox
    repo.git(['branch', '-D', 'rc-1.0.0'])
    // A rebase or squash merge of master into develop added nothing: GitHub records develop's previous head
    repo.git(['merge', '--no-ff', 'origin/master', '-m', 'Merge pull request #820 from FakeOrg/master'])
    const syncSha = repo.git(['rev-parse', 'HEAD'])
    repo.git(['push', 'origin', 'develop'])
    const sync = (number: number, oid: string) => ({
      number,
      headRefName: 'master',
      headRefOid: mergeSha,
      baseRefName: 'develop',
      mergedAt: '2026-09-28T10:00:00Z',
      mergeCommit: { oid },
      body: 'Brings v1.0.0 back to develop.\n\nPart of #42',
      closingIssuesReferences: [],
      isCrossRepository: false
    })
    answer('sync', [sync(820, syncSha), sync(819, developSha), sync(818, developSha)])
    answer(`commits/${developSha}`, commitJson(developSha))
    answer(`commits/${syncSha}`, commitJson(syncSha))
    answer('compare-develop', 'identical')

    const aiTesting = await move('AI testing')
    expect(aiTesting.stderr).toContain('pull request is verified merged into the release branch (#807, rc-1.0.0')
    expect(aiTesting.code).toBe(0)
    const inReview = await move('In review')
    expect(inReview.stderr).toContain("pull request #807 (rc-1.0.0) is verified merged: 'In Review' needs no open PR")
    expect(inReview.code).toBe(0)
    const done = await move('Done')
    expect(done.stderr).toContain('Ignored synchronization PR #819, #818')
    expect(done.code).toBe(0)
    expect(moves()).toEqual(['update-status 42 AI testing', 'update-status 42 In review', 'update-status 42 Done'])
  })

  // #1441 — a branch that was rebased holds the same work under other commit ids, so the release checks read content, with
  // ancestry as the fast path GitHub's own comparison gives. The merge commit of the release is no ancestor of these branches.
  describe('after the release branch or the working branch was rebased', () => {
    /** Rewrites `branch` of origin: the work commit of the release is copied after another commit, so nothing of the old history stays. */
    const rewrite = (s: Sandbox, branch: string, upon: string) => {
      s.repo.git(['checkout', '-B', `rewritten-${branch}`, upon])
      s.repo.commit(`later-${branch}.txt`)
      s.repo.git(['cherry-pick', s.headSha])
      s.repo.git(['push', '--force', 'origin', `rewritten-${branch}:${branch}`])
      s.repo.git(['checkout', 'develop'])
    }
    const isAncestorOfOrigin = (s: Sandbox, sha: string, branch: string) => {
      try {
        s.repo.git(['merge-base', '--is-ancestor', sha, `origin/${branch}`])
        return true
      } catch {
        return false
      }
    }

    it('accepts a release whose commits origin master holds as copies, though its merge commit is not on it', async () => {
      sandbox = await buildSandbox()
      rewrite(sandbox, 'master', sandbox.developSha)
      sandbox.answer('compare-master', 'diverged')
      expect(isAncestorOfOrigin(sandbox, sandbox.mergeSha, 'master')).toBe(false)

      const res = await move('AI testing')
      expect(res.stderr).toContain('pull request is verified merged into the release branch (#807, rc-1.0.0')
      expect(res.code).toBe(0)
      expect(moves()).toEqual(['update-status 42 AI testing'])
    })

    it('reaches Done when develop holds the commits of the synchronization as copies, though its merge is not on it', async () => {
      sandbox = await buildSandbox()
      const { repo, answer, commitJson, mergeSha, developSha } = sandbox
      repo.git(['branch', '-D', 'rc-1.0.0'])
      repo.git(['merge', '--no-ff', 'origin/master', '-m', 'Merge pull request #820 from FakeOrg/master'])
      const syncSha = repo.git(['rev-parse', 'HEAD'])
      repo.git(['push', 'origin', 'develop'])
      answer('sync', [
        {
          number: 820,
          headRefName: 'master',
          headRefOid: mergeSha,
          baseRefName: 'develop',
          mergedAt: '2026-09-28T10:00:00Z',
          mergeCommit: { oid: syncSha },
          body: 'Brings v1.0.0 back to develop.\n\nPart of #42',
          closingIssuesReferences: [],
          isCrossRepository: false
        }
      ])
      answer(`commits/${syncSha}`, commitJson(syncSha))
      // develop is then rebased: the synchronization merge is gone from it, the release's commit is there again
      rewrite(sandbox, 'develop', developSha)
      answer('compare-develop', 'diverged')
      expect(isAncestorOfOrigin(sandbox, syncSha, 'develop')).toBe(false)

      expect((await move('AI testing')).code).toBe(0)
      expect((await move('In review')).code).toBe(0)
      const done = await move('Done')
      expect(done.stderr).toContain('holds the content of its commits')
      expect(done.code).toBe(0)
      expect(moves()).toEqual(['update-status 42 AI testing', 'update-status 42 In review', 'update-status 42 Done'])
    })

    it('still refuses Done when develop holds neither the merge nor the content of the synchronization', async () => {
      sandbox = await buildSandbox()
      const { repo, answer, commitJson, mergeSha, developSha } = sandbox
      repo.git(['branch', '-D', 'rc-1.0.0'])
      repo.git(['merge', '--no-ff', 'origin/master', '-m', 'Merge pull request #820 from FakeOrg/master'])
      const syncSha = repo.git(['rev-parse', 'HEAD'])
      answer('sync', [
        {
          number: 820,
          headRefName: 'master',
          headRefOid: mergeSha,
          baseRefName: 'develop',
          mergedAt: '2026-09-28T10:00:00Z',
          mergeCommit: { oid: syncSha },
          body: 'Brings v1.0.0 back to develop.\n\nPart of #42',
          closingIssuesReferences: [],
          isCrossRepository: false
        }
      ])
      answer(`commits/${syncSha}`, commitJson(syncSha))
      // origin's develop never took the release: it stays where it was
      repo.git(['push', '--force', 'origin', `${developSha}:refs/heads/develop`])
      answer('compare-develop', 'diverged')

      expect((await move('AI testing')).code).toBe(0)
      expect((await move('In review')).code).toBe(0)
      const done = await move('Done')
      expect(done.code).toBe(2)
      expect(done.stderr).toContain('not an ancestor')
      expect(done.stderr).toContain('content of its commits is not on it either')
      expect(moves()).toEqual(['update-status 42 AI testing', 'update-status 42 In review'])
    })
  })

  // What the proof needs. Each of these leaves the guards as they were before: refused.
  const unproven: Array<[string, (s: Sandbox) => void]> = [
    ['it is an ordinary ticket with no pull request', (s) => s.answer('merged', [])],
    [
      'it is an ordinary ticket with a merged pull request of its own',
      (s) => s.answer('merged', [{ ...s.releasePr(), headRefName: 'feature/42-add-stuff', baseRefName: 'develop', body: 'Resolves #42' }])
    ],
    [
      'it is an ordinary ticket that a merged pull request resolves',
      (s) => s.answer('merged', [{ ...s.releasePr(), headRefName: 'feature/43-other', baseRefName: 'develop', body: 'Resolves #43\nResolves #42' }])
    ],
    ['its release pull request names another ticket', (s) => s.answer('merged', [s.releasePr({ body: 'Closes #43' })])],
    ['its release pull request names two tickets', (s) => s.answer('merged', [s.releasePr({ body: 'Closes #42\nCloses #43' })])],
    ['the release pull request only mentions it', (s) => s.answer('merged', [s.releasePr({ body: 'See #42' })])],
    ['its RC is merged into the working branch, not the release branch', (s) => s.answer('merged', [s.releasePr({ baseRefName: 'develop' })])],
    ['its merged pull request comes from a fork', (s) => s.answer('merged', [s.releasePr({ isCrossRepository: true })])],
    ['its merged pull request belongs to another repository', (s) => s.answer('merged', [s.releasePr({ headRepositoryOwner: { login: 'OtherOrg' } })])],
    ['its merged pull request has no merge commit', (s) => s.answer('merged', [s.releasePr({ mergeCommit: null })])],
    ['its merged pull request has no merge date', (s) => s.answer('merged', [s.releasePr({ mergedAt: null })])],
    ['two release pull requests share the latest merge date', (s) => s.answer('merged', [s.releasePr(), s.releasePr({ number: 808, headRefName: 'rc-1.0.1' })])],
    [
      'the body of the pull request was redirected to it: the merge commit names another ticket',
      (s) => s.answer(`commits/${s.mergeSha}`, { ...s.commitJson(s.mergeSha), message: 'chore(#43): release v1.0.0' })
    ],
    ['its release was squashed or rebased', (s) => s.answer(`commits/${s.mergeSha}`, { ...s.commitJson(s.mergeSha), parents: [{ sha: s.developSha }] })],
    ['the merge commit does not keep the RC head', (s) => s.answer(`commits/${s.mergeSha}`, { ...s.commitJson(s.mergeSha), parents: [{ sha: s.developSha }, { sha: 'a'.repeat(40) }] })],
    ['the merge tree differs from the RC tree', (s) => s.answer(`commits/${s.headSha}`, { ...s.commitJson(s.headSha), tree: { sha: 'f'.repeat(40) } })],
    [
      'the merge commit is not on the release branch, by ancestry or by content',
      (s) => {
        // GitHub says so, and origin's master really is elsewhere: it holds none of the release
        s.answer('compare-master', 'diverged')
        s.repo.git(['push', '--force', 'origin', `${s.developSha}:refs/heads/master`])
      }
    ],
    ['the merge commit answer is malformed', (s) => s.answer(`commits/${s.mergeSha}`, '{}')],
    ['the repository cannot be resolved', (s) => s.answer('repo', null)],
    ['the merge commit cannot be read', (s) => s.answer(`commits/${s.mergeSha}`, null)],
    ['the RC head cannot be read', (s) => s.answer(`commits/${s.headSha}`, null)],
    ['the release branch cannot be compared', (s) => s.answer('compare-master', null)],
    ['the merged pull requests cannot be read', (s) => s.answer('merged', null)]
  ]

  describe('→ AI testing: the pushed-commits guard', () => {
    it('accepts it from the working branch when origin holds no branch of the ticket', async () => {
      sandbox = await buildSandbox()
      expect((await move('AI testing')).code).toBe(0)
      expect(moves()).toEqual(['update-status 42 AI testing'])
    })

    it.each(unproven)('refuses when %s', async (_label, arrange) => {
      sandbox = await buildSandbox()
      arrange(sandbox)
      const res = await move('AI testing')
      expectRefused(res)
      expect(res.stderr).toContain('origin holds no branch of #42')
    })

    it('refuses while a pull request of the ticket is open: a new RC is work in flight', async () => {
      sandbox = await buildSandbox()
      sandbox.answer('open', [sandbox.releasePr({ number: 810, headRefName: 'rc-1.0.1', mergedAt: null, mergeCommit: null, state: 'OPEN' })])
      expectRefused(await move('AI testing'))
    })

    it('refuses when the open pull requests cannot be read', async () => {
      sandbox = await buildSandbox()
      sandbox.answer('open', null)
      const res = await move('AI testing')
      expectRefused(res)
      expect(res.stderr).toContain('could not be verified')
    })

    // #1347 — an RC branch counts only for the ticket it is tied to: here by its own commits, with no pull request
    const pushRc = (name: string, ...subjects: string[]) => {
      sandbox.repo.git(['checkout', '-b', name, 'develop'])
      subjects.forEach((subject, index) => {
        writeFileSync(path.join(sandbox.repo.dir, `${name}-${index}.txt`), `${subject}\n`)
        sandbox.repo.git(['add', `${name}-${index}.txt`])
        sandbox.repo.git(['commit', '-m', subject])
      })
      sandbox.repo.git(['push', 'origin', name])
      sandbox.repo.git(['checkout', 'develop'])
    }

    it('picks the RC branch of the ticket among several on origin', async () => {
      sandbox = await buildSandbox()
      pushRc('rc-2.0.0', 'chore(#43): release v2.0.0')
      pushRc('rc-1.0.1', 'chore(#42): release v1.0.1')
      sandbox.repo.git(['push', 'origin', 'develop:refs/heads/rc-2.1.0'])
      const res = await move('AI testing')
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('origin has rc-1.0.1')
      expect(moves()).toEqual(['update-status 42 AI testing'])
    })

    it('still refuses several RC branches tied to the ticket', async () => {
      sandbox = await buildSandbox()
      pushRc('rc-1.0.1', 'chore(#42): release v1.0.1')
      pushRc('rc-1.0.2', 'chore(#42): release v1.0.2')
      const res = await move('AI testing')
      expectRefused(res)
      expect(res.stderr).toContain('several branches')
    })

    it('refuses an RC branch tied to the ticket among others: its work cannot be told apart', async () => {
      sandbox = await buildSandbox()
      pushRc('rc-1.0.1', 'chore(#42): release v1.0.1', 'fix(#43): late fix')
      const res = await move('AI testing')
      expectRefused(res)
      expect(res.stderr).toContain('rc-1.0.1 (#42, #43) cannot be told apart')
    })

    // #1441 — the working branch took the late fix of #43 by rebase or cherry-pick: it holds the work under another id
    it('ties an RC branch to the ticket alone when the working branch already holds the other tickets work as copies', async () => {
      sandbox = await buildSandbox()
      pushRc('rc-1.0.1', 'chore(#42): release v1.0.1', 'fix(#43): late fix')
      const lateFix = sandbox.repo.git(['rev-parse', 'origin/rc-1.0.1'])
      sandbox.repo.git(['cherry-pick', lateFix])
      sandbox.repo.git(['push', 'origin', 'develop'])
      expect(sandbox.repo.git(['rev-parse', 'HEAD'])).not.toBe(lateFix)
      const res = await move('AI testing')
      expect(res.stderr).toContain('origin has rc-1.0.1')
      expect(res.code).toBe(0)
      expect(moves()).toEqual(['update-status 42 AI testing'])
    })

    // #1435 — the late fixes of a frozen release are other tickets' pull requests merged into the RC branch itself, by a merge
    // commit, a squash or a rebase: they name their own tickets in the commits, and they are not the release's
    describe('with pull requests merged into the RC branch', () => {
      const RC = 'rc-1.0.1'
      const fixPr = (number: number, headRefName: string, changes: Record<string, unknown> = {}) => ({
        number,
        headRefName,
        baseRefName: RC,
        isCrossRepository: false,
        body: '',
        state: 'MERGED',
        mergedAt: '2026-09-28T10:00:00Z',
        ...changes
      })
      const threeFixes = [fixPr(901, 'fix/43-late-fix'), fixPr(902, 'fix/44-squashed'), fixPr(903, 'feature/45-rebased')]
      const rcWithFixes = (...extra: string[]) =>
        pushRc(RC, 'chore(#42): release v1.0.1', 'fix(#43): late fix', 'Merge pull request #901 from FakeOrg/fix/43-late-fix', 'fix(#44): squashed fix (#902)', '[#45] rebased fix', ...extra)

      it('ties the RC branch to the release ticket alone after three fix pull requests merged into it', async () => {
        sandbox = await buildSandbox()
        rcWithFixes()
        sandbox.answer('rc-merged', threeFixes)
        const res = await move('AI testing')
        expect(res.stderr).toContain('origin has rc-1.0.1')
        expect(res.code).toBe(0)
        expect(moves()).toEqual(['update-status 42 AI testing'])
      })

      it('refuses as before when the merged pull requests of the RC branch cannot be read', async () => {
        sandbox = await buildSandbox()
        rcWithFixes()
        sandbox.answer('rc-merged', null)
        const res = await move('AI testing')
        expectRefused(res)
        expect(res.stderr).toContain('rc-1.0.1 (#42, #43, #44, #45) cannot be told apart')
      })

      it('keeps a fix pushed straight onto the RC branch ambiguous: no pull request delivers it', async () => {
        sandbox = await buildSandbox()
        rcWithFixes('fix(#46): pushed straight')
        sandbox.answer('rc-merged', threeFixes)
        const res = await move('AI testing')
        expectRefused(res)
        expect(res.stderr).toContain('rc-1.0.1 (#42, #46) cannot be told apart')
      })

      it('subtracts the ticket of a Resolves line as well as the one of the branch', async () => {
        sandbox = await buildSandbox()
        pushRc(RC, 'chore(#42): release v1.0.1', 'fix(#46): resolved by a technical branch')
        sandbox.answer('rc-merged', [fixPr(904, 'chore/late-fixes', { body: 'Late fixes\n\nResolves #46' })])
        const res = await move('AI testing')
        expect(res.stderr).toContain('origin has rc-1.0.1')
        expect(res.code).toBe(0)
      })

      it.each([
        ['a pull request into another branch', { baseRefName: 'develop' }],
        ['a pull request from a fork', { isCrossRepository: true }],
        ['a branch of no ticket', { headRefName: 'docs/late-fix' }],
        ['a pull request that only mentions the ticket', { headRefName: 'docs/late-fix', body: 'See #43' }]
      ])('does not subtract %s', async (_label, changes) => {
        sandbox = await buildSandbox()
        pushRc(RC, 'chore(#42): release v1.0.1', 'fix(#43): late fix')
        sandbox.answer('rc-merged', [fixPr(901, 'fix/43-late-fix', changes)])
        const res = await move('AI testing')
        expectRefused(res)
        expect(res.stderr).toContain('rc-1.0.1 (#42, #43) cannot be told apart')
      })
    })

    it('refuses when the pull requests of an RC branch cannot be read', async () => {
      sandbox = await buildSandbox()
      pushRc('rc-1.0.1', 'chore(#42): release v1.0.1')
      sandbox.answer('open', null)
      const res = await move('AI testing')
      expectRefused(res)
      expect(res.stderr).toContain('rc-1.0.1 (pull requests that could not be read)')
    })

    it('picks the release pull request whose title names the ticket when two merged in the same second', async () => {
      sandbox = await buildSandbox()
      sandbox.answer('merged', [sandbox.releasePr(), sandbox.releasePr({ number: 808, headRefName: 'rc-1.0.1', title: 'Release v1.0.1' })])
      const res = await move('AI testing')
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('(#807, rc-1.0.0')
    })

    it('refuses a bundled child of the release ticket: the proof is the ticket own', async () => {
      sandbox = await buildSandbox({ nature: 'bundled-pr' })
      expectRefused(await move('AI testing', '43'))
    })

    it('refuses a feature branch of the release ticket that was never pushed', async () => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['checkout', '-b', 'feature/42-more'])
      sandbox.repo.commit('more.txt')
      const res = await move('AI testing')
      expectRefused(res)
      expect(res.stderr).toContain('feature/42-more is not on origin')
    })

    it('refuses the same branch from the primary checkout, where a worktree holds it', async () => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['branch', 'feature/42-more'])
      const worktree = sandbox.repo.addWorktree('feature/42-more')
      sandbox.repo.commit('more.txt', 'more\n', worktree)
      expectRefused(await move('AI testing'))
    })

    describe('on the RC branch, still checked out', () => {
      beforeEach(async () => {
        sandbox = await buildSandbox()
        sandbox.repo.git(['checkout', 'rc-1.0.0'])
      })

      it('accepts it at the merged RC head', async () => {
        expect((await move('AI testing')).code).toBe(0)
      })

      it('refuses a commit that the merged RC head does not contain', async () => {
        sandbox.repo.commit('late.txt')
        const res = await move('AI testing')
        expectRefused(res)
        expect(res.stderr).toContain('rc-1.0.0 is not on origin')
      })

      it('refuses a modified tracked file', async () => {
        writeFileSync(path.join(sandbox.repo.dir, 'work.txt'), 'changed\n')
        expectRefused(await move('AI testing'))
      })

      it('refuses the branch of another RC that was never pushed', async () => {
        sandbox.repo.git(['checkout', '-b', 'rc-1.0.1'])
        expectRefused(await move('AI testing'))
      })
    })

    describe('on a branch the host named', () => {
      beforeEach(async () => {
        sandbox = await buildSandbox()
        sandbox.repo.git(['checkout', '-b', 'worktree-agent-abc123'])
      })

      it('accepts it when everything in the checkout is on origin', async () => {
        expect((await move('AI testing')).code).toBe(0)
      })

      it('refuses a commit that neither the release nor origin has', async () => {
        sandbox.repo.commit('late.txt')
        const res = await move('AI testing')
        expectRefused(res)
        expect(res.stderr).toContain('holds work')
      })

      // #1441 — the work of the release, copied under another id, is the release's own
      it('accepts a commit that is a copy of one of the release by content', async () => {
        sandbox.repo.git(['cherry-pick', sandbox.headSha])
        sandbox.repo.git(['commit', '--amend', '-m', 'chore: work.txt, reworded'])
        expect(sandbox.repo.git(['rev-parse', 'HEAD'])).not.toBe(sandbox.headSha)
        const res = await move('AI testing')
        expect(res.stderr).toContain('pull request is verified merged into the release branch')
        expect(res.code).toBe(0)
      })

      it('refuses a modified tracked file', async () => {
        writeFileSync(path.join(sandbox.repo.dir, 'README.md'), 'changed\n')
        expectRefused(await move('AI testing'))
      })
    })
  })

  describe('→ In review: the PR existence guard', () => {
    it('accepts it with no open pull request', async () => {
      sandbox = await buildSandbox({ status: 'AI testing' })
      expect((await move('In review')).code).toBe(0)
      expect(moves()).toEqual(['update-status 42 In review'])
    })

    it.each(unproven)('refuses when %s', async (_label, arrange) => {
      sandbox = await buildSandbox({ status: 'AI testing' })
      arrange(sandbox)
      const res = await move('In review')
      expectRefused(res)
      expect(res.stderr).toContain('has no open PR')
    })

    it('refuses while a draft of a new RC is open', async () => {
      sandbox = await buildSandbox({ status: 'AI testing' })
      sandbox.answer('open', [sandbox.releasePr({ number: 810, headRefName: 'rc-1.0.1', isDraft: true, mergedAt: null, mergeCommit: null, state: 'OPEN' })])
      const res = await move('In review')
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('requires a non-draft PR')
      expect(moves()).toEqual([])
    })

    // #1347 — two RC branches with an open pull request each that closes the ticket: its title decides
    const openRc = (number: number, headRefName: string, changes: Record<string, unknown> = {}) =>
      sandbox.releasePr({ number, headRefName, isDraft: false, mergedAt: null, mergeCommit: null, state: 'OPEN', ...changes })

    it('picks the open release pull request whose title names the ticket', async () => {
      sandbox = await buildSandbox({ status: 'AI testing' })
      sandbox.answer('open', [openRc(811, 'rc-1.0.2', { title: 'Release v1.0.2', isDraft: true }), openRc(810, 'rc-1.0.1')])
      const res = await move('In review')
      expect(res.code).toBe(0)
      expect(moves()).toEqual(['update-status 42 In review'])
    })

    it('still refuses two open release pull requests whose titles both name the ticket', async () => {
      sandbox = await buildSandbox({ status: 'AI testing' })
      sandbox.answer('open', [openRc(811, 'rc-1.0.2'), openRc(810, 'rc-1.0.1')])
      const res = await move('In review')
      expect(res.code).toBe(2)
      // #1403 lets several delivery pull requests through, never two RCs of one release ticket
      expect(res.stderr).toContain('ambiguous release pull requests: #811 (rc-1.0.2), #810 (rc-1.0.1) all close ticket #42')
      expect(moves()).toEqual([])
    })

    it('refuses when the open pull requests cannot be read', async () => {
      sandbox = await buildSandbox({ status: 'AI testing' })
      sandbox.answer('open', null)
      const res = await move('In review')
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('unable to verify PR state')
      expect(moves()).toEqual([])
    })

    it('keeps asking Human testing for an open draft pull request', async () => {
      sandbox = await buildSandbox({ status: 'AI testing', statuses: ['Backlog', 'Ready', 'In progress', 'AI testing', 'Human testing', 'In review', 'Done'] })
      const res = await move('Human testing')
      expectRefused(res)
      expect(res.stderr).toContain('has no open PR')
    })

    it('leaves the nature axis alone: a Team ticket without nature:internal does not skip Human testing', async () => {
      sandbox = await buildSandbox({ status: 'AI testing', statuses: ['Backlog', 'Ready', 'In progress', 'AI testing', 'Human testing', 'In review', 'Done'] })
      const res = await move('In review')
      expectRefused(res)
      expect(res.stderr).toContain('cannot skip Human Testing')
    })
  })
})
