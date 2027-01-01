import { execFile } from 'child_process'
import { chmodSync, copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { promisify } from 'util'

import { stubDeclares } from '../../helpers/board-contract'
import { initPushedRepo, sandboxGitEnv, type PushedRepo } from '../../helpers/pushed-git-sandbox'

const execFileP = promisify(execFile)

const REPO_ROOT = path.resolve(__dirname, '../../../..')
// SF_WORKFLOW_CLI_UNDER_TEST runs the spec against another copy of the script (an older one, to see it fail)
const CLI = process.env.SF_WORKFLOW_CLI_UNDER_TEST ?? path.resolve(REPO_ROOT, '.claude/skills/sf-workflow/workflow-cli.sh')
const BASH = '/bin/bash'

// The pushed-commits guard (#1104): `update-status <ticket> "AI testing"` refuses a ticket whose work is not on
// origin. It reads git alone, in the checkout that holds the work, so these tests run against real repositories
// with a bare `origin`; only the tool CLI is a shim, to answer the labels and the native parent of the ticket.

interface Sandbox {
  repo: PushedRepo
  env: NodeJS.ProcessEnv
  toolLogPath: string
  cleanup: () => Promise<void>
}

async function buildSandbox(options: { natureLabel?: 'bundled-pr' | 'internal'; parent?: number; branch?: string; init?: boolean; openPrs?: unknown[] } = {}): Promise<Sandbox> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-pushed-'))
  const toolDir = path.join(dir, '.claude/skills/sf-tool-github-projects')
  const binDir = path.join(dir, 'bin')
  const toolLogPath = path.join(dir, 'tool-calls.log')
  await mkdir(toolDir, { recursive: true })
  await mkdir(binDir, { recursive: true })
  await writeFile(
    path.join(dir, '.saasfoundry.json'),
    JSON.stringify({
      workflow: {
        tool: 'github-projects',
        projectUrl: 'https://github.com/orgs/FakeOrg/projects/42',
        workingBranch: 'develop',
        prTargetBranch: 'develop',
        releaseBranch: 'master',
        branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', release: 'rc-{version}' }
      }
    })
  )
  const labels = ['complexity: low', ...(options.natureLabel ? [`nature:${options.natureLabel}`] : [])]
  const labelsBlock = labels.map((l) => `printf '%s\\n' '${l}'`).join('\n    ')
  const toolPath = path.join(toolDir, 'github-projects-cli.sh')
  writeFileSync(
    toolPath,
    `#!/bin/bash
${stubDeclares()}printf '%s\\n' "$*" >> '${toolLogPath}'
case "$1" in
  get-labels)
    ${labelsBlock}
    ;;
  get-parent) printf '%s' '{"number":${options.parent ?? 7}}' ;;
  get-issue-type) printf '%s' '{"name":"sf-task"}' ;;
  list-incomplete-children) printf '%s' '[]' ;;
  update-status) echo "✓ Ticket #$2 → $3" ;;
  *) exit 0 ;;
esac
`
  )
  chmodSync(toolPath, 0o755)
  const openPrs = JSON.stringify(options.openPrs ?? []).replace(/'/g, "'\\''")
  writeFileSync(path.join(binDir, 'gh'), `#!/bin/bash\nif [ "$1 $2" = "pr list" ]; then printf '%s' '${openPrs}'; fi\nexit 0\n`)
  chmodSync(path.join(binDir, 'gh'), 0o755)

  const repo = initPushedRepo(dir, options.branch)
  const env = { ...sandboxGitEnv(), PWD: dir, PATH: `${binDir}:${process.env.PATH ?? ''}` }
  return {
    repo,
    env,
    toolLogPath,
    cleanup: async () => {
      repo.cleanup()
      await rm(dir, { recursive: true, force: true })
    }
  }
}

async function runCli(args: string[], sandbox: Sandbox, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  try {
    const { stdout, stderr } = await execFileP(BASH, [CLI, ...args], { cwd: options.cwd ?? sandbox.repo.dir, env: { ...sandbox.env, ...options.env } })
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

describe('sf-workflow CLI — pushed-commits guard (→ AI testing)', () => {
  let sandbox: Sandbox

  afterEach(async () => {
    if (sandbox) await sandbox.cleanup()
  })

  const statusCalls = () => readLog(sandbox.toolLogPath).filter((l) => l.startsWith('update-status'))
  const toAiTesting = (options: Parameters<typeof runCli>[2] = {}, ticket = '42') => runCli(['update-status', ticket, 'AI testing'], sandbox, options)

  describe('on the ticket branch of this checkout', () => {
    it('lets a clean, pushed branch through', async () => {
      sandbox = await buildSandbox()
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it('refuses a modified tracked file, lists it, and names the commit and push commands', async () => {
      sandbox = await buildSandbox()
      writeFileSync(path.join(sandbox.repo.dir, 'work.txt'), 'changed\n')
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain("cannot enter 'AI Testing'")
      expect(res.stderr).toContain('work.txt')
      expect(res.stderr).toContain('git add <paths> && git commit -m "<type>(#42): <description>" && git push')
      expect(res.stderr).not.toContain('SF_WORKFLOW_BYPASS_')
      expect(res.stderr).toContain('ask the developer')
      expect(statusCalls()).toEqual([])
    })

    it('refuses a staged file', async () => {
      sandbox = await buildSandbox()
      writeFileSync(path.join(sandbox.repo.dir, 'staged.txt'), 'new\n')
      sandbox.repo.git(['add', 'staged.txt'])
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('staged.txt')
    })

    it('lists at most five paths', async () => {
      sandbox = await buildSandbox()
      for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) {
        writeFileSync(path.join(sandbox.repo.dir, `${name}.txt`), 'x\n')
        sandbox.repo.git(['add', `${name}.txt`])
      }
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('7 tracked file(s)')
      expect(res.stderr).toContain('    ...')
      expect(res.stderr).not.toContain('g.txt')
    })

    it('only warns about an untracked file', async () => {
      sandbox = await buildSandbox()
      writeFileSync(path.join(sandbox.repo.dir, 'scratch.txt'), 'notes\n')
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('Untracked files')
      expect(res.stderr).toContain('scratch.txt')
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it('refuses a commit that origin does not have, and names git push', async () => {
      sandbox = await buildSandbox()
      sandbox.repo.commit('more.txt')
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('1 commit(s) of feature/42-add-stuff')
      expect(res.stderr).toContain('Push them: git push')
      expect(statusCalls()).toEqual([])
    })

    it('refuses a branch that origin does not have, and names git push -u origin <branch>', async () => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['push', 'origin', '--delete', 'feature/42-add-stuff'])
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('feature/42-add-stuff is not on origin')
      expect(res.stderr).toContain('git push -u origin feature/42-add-stuff')
    })

    it('refuses a branch that origin has moved past, and names git pull --rebase', async () => {
      sandbox = await buildSandbox()
      const behind = sandbox.repo.git(['rev-parse', 'HEAD'])
      sandbox.repo.commit('later.txt')
      sandbox.repo.git(['push', 'origin', 'feature/42-add-stuff'])
      sandbox.repo.git(['reset', '--hard', behind])
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('does not contain')
      expect(res.stderr).toContain('git pull --rebase')
    })

    // #1441 — a rebase gives the pushed commits new ids: integrating origin first would duplicate every one of them
    describe('a branch that was rebased here', () => {
      /** develop moves on at origin, and the ticket branch is replayed on it: its commit is pushed, and now has another id. */
      const rebaseOnMovedDevelop = () => {
        const { repo } = sandbox
        const pushed = repo.git(['rev-parse', 'HEAD'])
        repo.git(['checkout', 'develop'])
        repo.commit('moved-on.txt')
        repo.git(['push', 'origin', 'develop'])
        repo.git(['checkout', 'feature/42-add-stuff'])
        repo.git(['rebase', 'develop'])
        expect(repo.git(['rev-parse', 'HEAD'])).not.toBe(pushed)
        return pushed
      }

      it('names git push --force-with-lease, pinned to origin copy, and not an integration of origin', async () => {
        sandbox = await buildSandbox()
        const pushed = rebaseOnMovedDevelop()
        const res = await toAiTesting()
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('holds the same work under other commit ids')
        expect(res.stderr).toContain(`git push --force-with-lease=feature/42-add-stuff:${pushed} origin HEAD:feature/42-add-stuff`)
        expect(res.stderr).not.toContain('Integrate origin first')
        expect(statusCalls()).toEqual([])
      })

      it('says the same when it also carries a commit of its own after the rebase', async () => {
        sandbox = await buildSandbox()
        rebaseOnMovedDevelop()
        sandbox.repo.commit('after-rebase.txt')
        const res = await toAiTesting()
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('holds the same work under other commit ids')
      })

      it('still asks to integrate origin first when origin has a commit that this branch does not hold, whatever its ids', async () => {
        sandbox = await buildSandbox()
        const { repo } = sandbox
        const pushed = repo.git(['rev-parse', 'HEAD'])
        repo.commit('theirs.txt')
        repo.git(['push', 'origin', 'feature/42-add-stuff'])
        repo.git(['reset', '--hard', pushed])
        repo.git(['checkout', 'develop'])
        repo.commit('moved-on.txt')
        repo.git(['push', 'origin', 'develop'])
        repo.git(['checkout', 'feature/42-add-stuff'])
        repo.git(['rebase', 'develop'])
        const res = await toAiTesting()
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('does not contain')
        expect(res.stderr).toContain('Integrate origin first')
        expect(res.stderr).not.toContain('--force-with-lease')
      })
    })

    it('refuses when origin cannot be read: an unverifiable push is not a push', async () => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['remote', 'set-url', 'origin', path.join(sandbox.repo.dir, 'no-such-origin.git')])
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('origin could not be read')
      expect(statusCalls()).toEqual([])
    })

    it('refuses a detached HEAD', async () => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['checkout', '--detach'])
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('HEAD is detached')
    })

    it('refuses a branch that delivers another ticket', async () => {
      sandbox = await buildSandbox({ branch: 'feature/43-other' })
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('delivers another ticket')
    })

    // #1093 — one PR delivers several tickets: the work of #42 is on the branch of the PR that resolves it.
    const bundle = { number: 178, headRefName: 'feature/43-other', baseRefName: 'develop', isCrossRepository: false, body: 'Resolves #43\nResolves #42', closingIssuesReferences: [] }

    it('checks the branch of the open pull request that resolves the ticket from another ticket branch', async () => {
      sandbox = await buildSandbox({ branch: 'feature/43-other', openPrs: [bundle] })
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('Ticket #42 is delivered by pull request #178, which resolves it from the branch of #43')
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it('still refuses another ticket branch when its pull request does not resolve the ticket', async () => {
      sandbox = await buildSandbox({ branch: 'feature/43-other', openPrs: [{ ...bundle, body: 'Resolves #43\nSee #42' }] })
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('delivers another ticket')
    })

    it('matches the ticket number exactly: #4 is not on feature/42-…', async () => {
      sandbox = await buildSandbox()
      const res = await toAiTesting({}, '4')
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('delivers another ticket')
    })

    it('reads a fix branch as well', async () => {
      sandbox = await buildSandbox({ branch: 'fix/42-broken' })
      expect((await toAiTesting()).code).toBe(0)
    })
  })

  describe('in a directory that is not a git repository', () => {
    it('refuses, naming the hatch', async () => {
      sandbox = await buildSandbox()
      const lone = mkdtempSync(path.join(tmpdir(), 'sf-wfcli-nogit-'))
      try {
        await writeFile(path.join(lone, '.saasfoundry.json'), readFileSync(path.join(sandbox.repo.dir, '.saasfoundry.json')))
        await mkdir(path.join(lone, '.claude/skills/sf-tool-github-projects'), { recursive: true })
        copyFileSync(path.join(sandbox.repo.dir, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh'), path.join(lone, '.claude/skills/sf-tool-github-projects/github-projects-cli.sh'))
        const res = await toAiTesting({ cwd: lone, env: { GIT_CEILING_DIRECTORIES: path.dirname(lone) } })
        expect(res.code).toBe(2)
        expect(res.stderr).toContain('not a git repository')
      } finally {
        rmSync(lone, { recursive: true, force: true })
      }
    })
  })

  describe('on a branch the host named (worktree-agent-<id>)', () => {
    const hostOnTicketTip = async () => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['checkout', '-b', 'worktree-agent-abc123'])
    }

    it('lets it through when it is at the tip of the ticket branch on origin', async () => {
      await hostOnTicketTip()
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it('names git push origin HEAD:<ticket branch> for a commit origin does not have', async () => {
      await hostOnTicketTip()
      sandbox.repo.commit('more.txt')
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('Push them: git push origin HEAD:feature/42-add-stuff')
    })

    it('names the integration when origin moved past the host branch', async () => {
      await hostOnTicketTip()
      const behind = sandbox.repo.git(['rev-parse', 'HEAD'])
      sandbox.repo.commit('later.txt')
      sandbox.repo.git(['push', 'origin', 'HEAD:feature/42-add-stuff'])
      sandbox.repo.git(['reset', '--hard', behind])
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('git pull --rebase origin feature/42-add-stuff && git push origin HEAD:feature/42-add-stuff')
    })

    it('refuses a modified tracked file and names the push to the ticket branch', async () => {
      await hostOnTicketTip()
      writeFileSync(path.join(sandbox.repo.dir, 'work.txt'), 'changed\n')
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('&& git push origin HEAD:feature/42-add-stuff')
    })

    it('refuses when origin holds no branch of the ticket', async () => {
      await hostOnTicketTip()
      sandbox.repo.git(['push', 'origin', '--delete', 'feature/42-add-stuff'])
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('origin holds no branch of #42')
      expect(res.stderr).toContain('git push origin HEAD:<branch>')
    })

    it('takes the branch at HEAD when origin holds several of the ticket', async () => {
      await hostOnTicketTip()
      sandbox.repo.git(['push', 'origin', 'HEAD:refs/heads/feature/42-older-attempt'])
      sandbox.repo.commit('more.txt')
      sandbox.repo.git(['push', 'origin', 'HEAD:refs/heads/feature/42-add-stuff'])
      const res = await toAiTesting()
      expect(res.code).toBe(0)
    })

    it('refuses when origin holds several branches of the ticket and none is at HEAD', async () => {
      await hostOnTicketTip()
      sandbox.repo.git(['push', 'origin', 'HEAD:refs/heads/feature/42-second'])
      sandbox.repo.commit('more.txt')
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('several branches of #42')
    })
  })

  // #1439 — `sf workflow line move` reopens a Done ticket whose work is applied again on an earlier line: origin holds the merged head of the ticket next to the
  // new branch (`<head>-<version>`). The command runs the status move from a worktree on the new branch, because no other checkout satisfies this guard.
  describe('a ticket reopened by sf workflow line move: the merged head and the new branch are both on origin', () => {
    const NEW_BRANCH = 'feature/42-add-stuff-1.7.0'
    let extra: string[] = []
    afterEach(() => {
      for (const dir of extra) rmSync(dir, { recursive: true, force: true })
      extra = []
    })

    const movedTicket = async (): Promise<void> => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['checkout', '-b', NEW_BRANCH, 'develop'])
      sandbox.repo.commit('moved.txt')
      sandbox.repo.git(['push', '-u', 'origin', NEW_BRANCH])
      sandbox.repo.git(['checkout', 'develop'])
    }
    /** A checkout of the new branch, with what a tracked project carries into every checkout of it: the manifest and the skills. */
    const worktreeWith = (add: string[], name: string): string => {
      const target = `${sandbox.repo.dir}-${name}`
      extra.push(target)
      sandbox.repo.git(['worktree', 'add', '-q', ...add.map((word) => (word === '<dir>' ? target : word))])
      cpSync(path.join(sandbox.repo.dir, '.saasfoundry.json'), path.join(target, '.saasfoundry.json'))
      cpSync(path.join(sandbox.repo.dir, '.claude'), path.join(target, '.claude'), { recursive: true })
      return target
    }

    it('refuses from the primary checkout: it finds several branches of the ticket and none that has the work', async () => {
      await movedTicket()
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('origin holds several branches of #42')
      expect(statusCalls()).toEqual([])
    })

    it('refuses from a detached checkout of the pushed commit', async () => {
      await movedTicket()
      const dir = worktreeWith(['--detach', '<dir>', sandbox.repo.git(['rev-parse', NEW_BRANCH])], 'detached')
      const res = await toAiTesting({ cwd: dir })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('HEAD is detached')
    })

    it('lets a worktree on a local branch of the new name, at the pushed commit, through, whatever else origin holds of the ticket', async () => {
      await movedTicket()
      // as the move makes it: the clone has no local branch of that name, the worktree creates it at the commit origin holds
      const pushed = sandbox.repo.git(['rev-parse', NEW_BRANCH])
      sandbox.repo.git(['branch', '-q', '-D', NEW_BRANCH])
      const dir = worktreeWith(['-b', NEW_BRANCH, '<dir>', pushed], 'branch')
      const res = await toAiTesting({ cwd: dir })
      expect({ code: res.code, stderr: res.stderr }).toEqual({ code: 0, stderr: '' })
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it('still refuses that worktree when the branch is not what origin holds', async () => {
      await movedTicket()
      const dir = worktreeWith(['<dir>', NEW_BRANCH], 'branch')
      sandbox.repo.commit('later.txt', 'later\n', dir)
      const res = await toAiTesting({ cwd: dir })
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('are not on origin')
    })
  })

  describe('from the primary checkout, on the working branch', () => {
    const onWorkingBranch = async () => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['checkout', 'develop'])
    }

    it('inspects the worktree that holds the ticket branch, and names it when it is dirty', async () => {
      await onWorkingBranch()
      const worktree = sandbox.repo.addWorktree('feature/42-add-stuff')
      writeFileSync(path.join(worktree, 'work.txt'), 'changed in the worktree\n')
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain(worktree)
      expect(res.stderr).toContain(`git -C ${worktree} add <paths>`)
      expect(statusCalls()).toEqual([])
    })

    it('names the push of the worktree for a commit origin does not have', async () => {
      await onWorkingBranch()
      const worktree = sandbox.repo.addWorktree('feature/42-add-stuff')
      sandbox.repo.commit('more.txt', 'more\n', worktree)
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain(`Push them: git -C ${worktree} push`)
    })

    it('lets a clean, pushed worktree through', async () => {
      await onWorkingBranch()
      sandbox.repo.addWorktree('feature/42-add-stuff')
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it('checks origin alone, and says so, when no worktree holds a branch of the ticket', async () => {
      await onWorkingBranch()
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('only origin was checked')
      expect(res.stderr).toContain('feature/42-add-stuff')
    })

    it('refuses when neither a worktree nor origin holds a branch of the ticket', async () => {
      await onWorkingBranch()
      sandbox.repo.git(['push', 'origin', '--delete', 'feature/42-add-stuff'])
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('origin holds no branch of #42')
    })
  })

  // #1347 — an RC branch carries no ticket number. It used to count for every ticket: one `rc-*` branch on origin
  // was accepted as the pushed work of any ticket that no worktree held. It now counts only for the ticket it is
  // tied to: its pull request into the release branch (title, `Closes #N`), or else its own commits.
  describe('an RC branch on origin', () => {
    const pushRc = (name: string, subject: string) => {
      sandbox.repo.git(['checkout', '-b', name, 'develop'])
      writeFileSync(path.join(sandbox.repo.dir, `${name}.txt`), `${subject}\n`)
      sandbox.repo.git(['add', `${name}.txt`])
      sandbox.repo.git(['commit', '-m', subject])
      sandbox.repo.git(['push', 'origin', name])
    }
    const rcPr = { number: 900, title: 'chore(#42): release v2.0.0', headRefName: 'rc-2.0.0', baseRefName: 'master', isCrossRepository: false, body: 'Closes #42', state: 'OPEN' }

    it('is not the pushed work of a ticket it is not tied to', async () => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['push', 'origin', '--delete', 'feature/42-add-stuff'])
      pushRc('rc-2.0.0', 'chore(#99): release v2.0.0')
      sandbox.repo.git(['checkout', 'develop'])
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('origin holds no branch of #42')
      expect(statusCalls()).toEqual([])
    })

    it('does not stand in for the ticket from a checkout on it', async () => {
      sandbox = await buildSandbox()
      pushRc('rc-2.0.0', 'chore(#99): release v2.0.0')
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('on the RC branch rc-2.0.0, which is tied to #99')
      expect(statusCalls()).toEqual([])
    })

    it('counts for the ticket its commits name', async () => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['push', 'origin', '--delete', 'feature/42-add-stuff'])
      pushRc('rc-2.0.0', 'chore(#42): release v2.0.0')
      sandbox.repo.git(['checkout', 'develop'])
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('origin has rc-2.0.0')
    })

    it('counts for the ticket its pull request names, whatever its commits say', async () => {
      sandbox = await buildSandbox({ openPrs: [rcPr] })
      sandbox.repo.git(['push', 'origin', '--delete', 'feature/42-add-stuff'])
      pushRc('rc-2.0.0', 'chore(#99): release v2.0.0')
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it('refuses a pull request whose title and Closes line name different tickets', async () => {
      sandbox = await buildSandbox({ openPrs: [{ ...rcPr, title: 'chore(#43): release v2.0.0' }] })
      sandbox.repo.git(['push', 'origin', '--delete', 'feature/42-add-stuff'])
      pushRc('rc-2.0.0', 'chore(#42): release v2.0.0')
      sandbox.repo.git(['checkout', 'develop'])
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('rc-2.0.0 (#42, #43) cannot be told apart')
    })
  })

  // #1345 — the command runs from a checkout on another ticket's branch, and a worktree holds the ticket's own
  // branch: the guard checks that worktree, as it does from the working branch, instead of refusing outright.
  describe('from a checkout on another ticket’s branch', () => {
    const onOtherTicketBranch = async () => {
      sandbox = await buildSandbox()
      sandbox.repo.git(['checkout', '-b', 'feature/43-other'])
    }

    it('lets a clean, pushed worktree of the ticket branch through', async () => {
      await onOtherTicketBranch()
      sandbox.repo.addWorktree('feature/42-add-stuff')
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(res.stderr).not.toContain('delivers another ticket')
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it('inspects that worktree, and names it when it is dirty', async () => {
      await onOtherTicketBranch()
      const worktree = sandbox.repo.addWorktree('feature/42-add-stuff')
      writeFileSync(path.join(worktree, 'work.txt'), 'changed in the worktree\n')
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain(`git -C ${worktree} add <paths>`)
      expect(statusCalls()).toEqual([])
    })

    it('names the push of that worktree for a commit origin does not have', async () => {
      await onOtherTicketBranch()
      const worktree = sandbox.repo.addWorktree('feature/42-add-stuff')
      sandbox.repo.commit('more.txt', 'more\n', worktree)
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain(`Push them: git -C ${worktree} push`)
    })

    it('ignores the changes of this checkout, which belong to the other ticket', async () => {
      await onOtherTicketBranch()
      sandbox.repo.addWorktree('feature/42-add-stuff')
      writeFileSync(path.join(sandbox.repo.dir, 'work.txt'), 'work of #43 in progress\n')
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it('refuses when several worktrees hold a branch of the ticket', async () => {
      await onOtherTicketBranch()
      sandbox.repo.git(['branch', 'fix/42-second', 'feature/42-add-stuff'])
      sandbox.repo.addWorktree('feature/42-add-stuff')
      sandbox.repo.addWorktree('fix/42-second')
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('several worktrees hold a branch of #42')
      expect(statusCalls()).toEqual([])
    })

    it('still refuses when no worktree holds a branch of the ticket, even with one on origin', async () => {
      await onOtherTicketBranch()
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('delivers another ticket')
      expect(res.stderr).toContain('no worktree of this repository holds a branch of #42')
      expect(statusCalls()).toEqual([])
    })
  })

  describe('for a nature:bundled-pr child, whose commit lands on its delivery parent’s branch', () => {
    it('inspects the parent branch of this checkout', async () => {
      sandbox = await buildSandbox({ natureLabel: 'bundled-pr', parent: 41, branch: 'feature/41-parent' })
      const res = await toAiTesting()
      expect(res.code).toBe(0)
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it('refuses an uncommitted change on the parent branch', async () => {
      sandbox = await buildSandbox({ natureLabel: 'bundled-pr', parent: 41, branch: 'feature/41-parent' })
      writeFileSync(path.join(sandbox.repo.dir, 'work.txt'), 'changed\n')
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('work.txt')
    })

    it('refuses a checkout on the branch of an unrelated ticket', async () => {
      sandbox = await buildSandbox({ natureLabel: 'bundled-pr', parent: 41, branch: 'feature/43-other' })
      const res = await toAiTesting()
      expect(res.code).toBe(2)
      expect(res.stderr).toContain('delivers another ticket')
    })
  })

  describe('the escape hatch and the other transitions', () => {
    it('SF_WORKFLOW_BYPASS_PUSHED_GUARD=1 lets an unpushed ticket through and announces it on the ticket', async () => {
      sandbox = await buildSandbox()
      sandbox.repo.commit('more.txt')
      const res = await toAiTesting({ env: { SF_WORKFLOW_BYPASS_PUSHED_GUARD: '1', SF_WORKFLOW_BYPASS_REASON: 'origin outage' } })
      expect(res.code).toBe(0)
      expect(res.stderr).toContain('SF_WORKFLOW_BYPASS_PUSHED_GUARD')
      expect(readLog(sandbox.toolLogPath).some((l) => l.startsWith('comment 42'))).toBe(true)
      expect(statusCalls()).toEqual(['update-status 42 AI testing'])
    })

    it.each(['In progress', 'Ready'])('does not look at the tree for a move to %s', async (target) => {
      sandbox = await buildSandbox()
      writeFileSync(path.join(sandbox.repo.dir, 'work.txt'), 'changed\n')
      const res = await runCli(['update-status', '42', target], sandbox)
      expect(res.code).toBe(0)
      expect(statusCalls()).toEqual([`update-status 42 ${target}`])
    })
  })
})
