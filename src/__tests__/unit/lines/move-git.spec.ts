import { existsSync } from 'fs'

import type { MoveMergedPullRequest } from '../../../lines/move'
import { fetchPushed, moveGitReads, patchIdsOf, withBranchWorktree, withDetachedWorktree } from '../../../lines/move-git'
import { linesRepo, type LinesRepo } from '../../helpers/lines-git-fixture'

// #1439 — the git side of `sf workflow line move`, on a real repository with a real (bare) origin. What it reads is the refs of origin as the clone holds them:
// a local branch is never asked, and nothing here writes to a branch or to the checkout.

describe('the git side of sf workflow line move (#1439)', () => {
  let fixture: LinesRepo

  beforeEach(() => {
    fixture = linesRepo()
    fixture.repo.commit('shared.txt', 'base\n')
    fixture.repo.git(['push', '-q', 'origin', 'develop'])
  })
  afterEach(() => fixture.cleanup())

  const git = (args: string[], cwd?: string): string => fixture.repo.git(args, cwd)
  const options = (): { env: NodeJS.ProcessEnv } => ({ env: fixture.env })
  const reads = () => moveGitReads(fixture.dir, options())

  /** Commits `file` on a new branch cut from `from` (a line of origin, by name), pushes it, and leaves the checkout on develop. */
  const branchWith = (branch: string, from: string, file: string, content = `${file}\n`): string => {
    git(['checkout', '-q', '-b', branch, `origin/${from}`])
    const made = fixture.repo.commit(file, content)
    git(['push', '-q', 'origin', branch])
    git(['checkout', '-q', 'develop'])
    return made
  }
  const line = (name: string): void => {
    git(['push', '-q', 'origin', `develop:refs/heads/${name}`])
  }
  /** The patch id of one commit, as the verb of the workflow CLI computes the patch id of a pull request. */
  const patchIdOf = (commit: string): string => {
    const found = patchIdsOf(fixture.dir, git(['log', '-1', '-p', '--format=commit %H', commit]), options())
    return found?.[0]?.[0] ?? ''
  }
  const merged = (patchId: string | null, over: Partial<MoveMergedPullRequest> = {}): MoveMergedPullRequest => ({
    number: 50,
    head: 'feature/42-thing',
    base: 'milestone/1.8.0',
    mergedAt: new Date().toISOString(),
    mergeCommit: 'e'.repeat(40),
    patchId,
    ...over
  })

  describe('patchIdsOf', () => {
    it('gives the patch id of each commit of a log, newest first, and nothing for no diff', () => {
      const first = fixture.repo.commit('a.txt')
      const second = fixture.repo.commit('b.txt')
      const found = patchIdsOf(fixture.dir, git(['log', '-2', '-p', '--format=commit %H']), options())
      expect(found?.map(([, commit]) => commit)).toEqual([second, first])
      expect(found?.every(([id]) => /^[0-9a-f]{40}$/.test(id))).toBe(true)
      expect(patchIdsOf(fixture.dir, '', options())).toEqual([])
      expect(patchIdsOf(fixture.dir, '  \n', options())).toEqual([])
    })

    it('gives the same patch id to the same change on another base', () => {
      git(['checkout', '-q', '-b', 'other', 'HEAD~1'])
      const a = fixture.repo.commit('same.txt', 'x\n')
      git(['checkout', '-q', 'develop'])
      const b = fixture.repo.commit('same.txt', 'x\n')
      expect(patchIdOf(a)).toBe(patchIdOf(b))
      expect(patchIdOf(a)).not.toBe('')
    })
  })

  describe('forkCheck: whether the line a branch would go into holds what it was cut from', () => {
    it('says it does when the target line has everything the source line had when the branch was cut', () => {
      line('milestone/1.7.0')
      branchWith('feature/42-thing', 'milestone/1.7.0', 'ticket.txt')
      line('milestone/1.8.0')
      const forkPoint = git(['rev-parse', 'origin/milestone/1.7.0'])
      expect(reads().forkCheck('feature/42-thing', 'milestone/1.7.0', 'milestone/1.8.0')).toEqual({ fork: forkPoint, head: git(['rev-parse', 'origin/feature/42-thing']), onTarget: true })
    })

    it('says it does not when the branch carries commits of its line that the target line does not have', () => {
      line('milestone/1.7.0')
      git(['checkout', '-q', '-b', 'seven-work', 'origin/milestone/1.7.0'])
      fixture.repo.commit('seven.txt')
      git(['push', '-q', 'origin', 'seven-work:milestone/1.7.0'])
      git(['checkout', '-q', 'develop'])
      line('milestone/1.8.0')
      branchWith('feature/42-thing', 'milestone/1.7.0', 'ticket.txt')
      const check = reads().forkCheck('feature/42-thing', 'milestone/1.7.0', 'milestone/1.8.0')
      expect(check).toMatchObject({ fork: git(['rev-parse', 'origin/milestone/1.7.0']), onTarget: false })
    })

    it('cannot tell when a ref is not on origin, even if a local branch is called like it', () => {
      line('milestone/1.7.0')
      branchWith('feature/42-thing', 'milestone/1.7.0', 'ticket.txt')
      git(['branch', 'milestone/1.8.0', 'develop'])
      expect(reads().forkCheck('feature/42-thing', 'milestone/1.7.0', 'milestone/1.8.0')).toMatchObject({ fork: null, onTarget: null })
      expect(reads().forkCheck('feature/missing', 'milestone/1.7.0', 'develop')).toEqual({ fork: null, head: null, onTarget: null })
    })
  })

  describe('pickable: the commit of a line that carries a merged pull request as one commit', () => {
    it('finds the squash commit by the patch id of the whole diff, whatever its id is', () => {
      line('milestone/1.8.0')
      git(['checkout', '-q', '-b', 'squash', 'origin/milestone/1.8.0'])
      const squash = fixture.repo.commit('ticket.txt', 'the work\n')
      fixture.repo.commit('later.txt')
      git(['push', '-q', 'origin', 'squash:milestone/1.8.0'])
      git(['checkout', '-q', 'develop'])
      expect(reads().pickable(merged(patchIdOf(squash)), 'milestone/1.8.0')).toEqual({ ok: true, commit: squash })
    })

    it('takes the oldest commit when the same patch appears twice on the line', () => {
      line('milestone/1.8.0')
      git(['checkout', '-q', '-b', 'twice', 'origin/milestone/1.8.0'])
      const first = fixture.repo.commit('ticket.txt', 'the work\n')
      git(['revert', '--no-edit', 'HEAD'])
      const again = fixture.repo.commit('ticket.txt', 'the work\n')
      git(['push', '-q', 'origin', 'twice:milestone/1.8.0'])
      git(['checkout', '-q', 'develop'])
      expect(patchIdOf(again)).toBe(patchIdOf(first))
      expect(reads().pickable(merged(patchIdOf(first)), 'milestone/1.8.0')).toEqual({ ok: true, commit: first })
    })

    it('refuses a pull request whose diff is no commit of the line: a merge commit or several commits keep no such patch', () => {
      line('milestone/1.8.0')
      git(['checkout', '-q', '-b', 'series', 'origin/milestone/1.8.0'])
      const one = fixture.repo.commit('a.txt')
      fixture.repo.commit('b.txt')
      git(['push', '-q', 'origin', 'series:milestone/1.8.0'])
      git(['checkout', '-q', 'develop'])
      // the patch of the first commit and the second together is no commit's patch
      const whole = patchIdsOf(fixture.dir, git(['diff', `${one}~1`, 'origin/milestone/1.8.0']), options())?.[0]?.[0] ?? ''
      expect(whole).not.toBe('')
      expect(reads().pickable(merged(whole), 'milestone/1.8.0')).toMatchObject({ ok: false, code: 'not-squashed', detail: 'no commit of milestone/1.8.0 has the patch of the whole diff of #50' })
    })

    it('cannot tell without a patch id, or on a line the clone does not know', () => {
      expect(reads().pickable(merged(null), 'milestone/1.8.0')).toMatchObject({ ok: false, code: 'unknown', detail: 'the diff of pull request #50 could not be read, so its commit cannot be told' })
      expect(reads().pickable(merged('a'.repeat(40)), 'milestone/9.9.9')).toMatchObject({ ok: false, code: 'unknown', detail: 'origin/milestone/9.9.9 is not a commit this clone knows' })
    })

    it('ignores the commits older than a day before the merge', () => {
      line('milestone/1.8.0')
      git(['checkout', '-q', '-b', 'old', 'origin/milestone/1.8.0'])
      const old = fixture.repo.commit('ticket.txt', 'the work\n')
      git(['push', '-q', 'origin', 'old:milestone/1.8.0'])
      git(['checkout', '-q', 'develop'])
      const merge = merged(patchIdOf(old), { mergedAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString() })
      expect(reads().pickable(merge, 'milestone/1.8.0')).toMatchObject({ ok: false, code: 'not-squashed' })
    })
  })

  describe('holds: whether a branch of origin carries the patch of some commits on top of a base', () => {
    it('says it does for a branch that has them applied again, under other commit ids', () => {
      line('milestone/1.8.0')
      git(['checkout', '-q', '-b', 'squash', 'origin/milestone/1.8.0'])
      const squash = fixture.repo.commit('ticket.txt', 'the work\n')
      git(['push', '-q', 'origin', 'squash:milestone/1.8.0'])
      line('milestone/1.7.0')
      git(['checkout', '-q', '-b', 'feature/42-thing-1.7.0', 'origin/milestone/1.7.0'])
      git(['cherry-pick', '-x', squash])
      git(['push', '-q', 'origin', 'feature/42-thing-1.7.0'])
      git(['checkout', '-q', 'develop'])
      expect(reads().holds('feature/42-thing-1.7.0', 'milestone/1.7.0', [squash])).toBe(true)
    })

    it('says it does not for a branch that does not have them', () => {
      line('milestone/1.7.0')
      const other = branchWith('feature/42-other', 'milestone/1.7.0', 'other.txt')
      const wanted = branchWith('feature/43-wanted', 'milestone/1.7.0', 'wanted.txt')
      expect(reads().holds('feature/42-other', 'milestone/1.7.0', [wanted])).toBe(false)
      expect(other).not.toBe(wanted)
    })

    it('cannot tell when the branch or the base is not a ref of origin, or a commit is not known', () => {
      line('milestone/1.7.0')
      const made = branchWith('feature/42-other', 'milestone/1.7.0', 'other.txt')
      expect(reads().holds('feature/missing', 'milestone/1.7.0', [made])).toBeNull()
      expect(reads().holds('feature/42-other', 'milestone/9.9.9', [made])).toBeNull()
      expect(reads().holds('feature/42-other', 'milestone/1.7.0', ['f'.repeat(40)])).toBeNull()
    })
  })

  describe('withDetachedWorktree', () => {
    it('runs in a detached checkout at the commit, leaves the primary checkout alone, and removes the worktree', async () => {
      const made = branchWith('feature/42-thing', 'develop', 'ticket.txt')
      let seen = ''
      const result = await withDetachedWorktree(
        fixture.dir,
        made,
        async (dir) => {
          seen = dir
          expect(git(['rev-parse', 'HEAD'], dir)).toBe(made)
          expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], dir)).toBe('HEAD')
          expect(existsSync(`${dir}/ticket.txt`)).toBe(true)
          return 'used'
        },
        options()
      )
      expect(result).toEqual({ ok: true, value: 'used' })
      expect(existsSync(seen)).toBe(false)
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('develop')
      expect(
        git(['worktree', 'list', '--porcelain'])
          .split('\n')
          .filter((entry) => entry.startsWith('worktree '))
      ).toHaveLength(1)
      expect(git(['status', '--porcelain'])).toBe('')
    })

    it('removes the worktree when what runs in it throws, and passes the failure on', async () => {
      const made = branchWith('feature/42-thing', 'develop', 'ticket.txt')
      let seen = ''
      await expect(
        withDetachedWorktree(
          fixture.dir,
          made,
          async (dir) => {
            seen = dir
            throw new Error('create-pr failed')
          },
          options()
        )
      ).rejects.toThrow('create-pr failed')
      expect(existsSync(seen)).toBe(false)
      expect(
        git(['worktree', 'list', '--porcelain'])
          .split('\n')
          .filter((entry) => entry.startsWith('worktree '))
      ).toHaveLength(1)
    })

    it('refuses what is not a full commit name, and a commit the clone does not have', async () => {
      expect(await withDetachedWorktree(fixture.dir, 'develop', async () => 'x', options())).toEqual({ ok: false, error: '"develop" is not a full commit name' })
      expect(await withDetachedWorktree(fixture.dir, '--detach', async () => 'x', options())).toMatchObject({ ok: false })
      expect(await withDetachedWorktree(fixture.dir, 'f'.repeat(40), async () => 'x', options())).toMatchObject({ ok: false })
    })
  })

  // the guards of AI Testing look at the branch they run on: the checkout the ticket is reopened from is on the new branch, at the commit that was pushed
  describe('withBranchWorktree', () => {
    const worktrees = (): number =>
      git(['worktree', 'list', '--porcelain'])
        .split('\n')
        .filter((entry) => entry.startsWith('worktree ')).length
    const heads = (): string => git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])
    /** The new branch as the move leaves it: pushed to origin, and not a branch of this clone. */
    const pushedOnly = (): string => {
      const made = branchWith('feature/42-thing-1.7.0', 'develop', 'ticket.txt')
      git(['branch', '-q', '-D', 'feature/42-thing-1.7.0'])
      return made
    }

    it('runs on a local branch of that name, not detached, at the commit; then removes the worktree and the branch it made', async () => {
      const made = pushedOnly()
      const before = heads()
      let seen = ''
      const result = await withBranchWorktree(
        fixture.dir,
        'feature/42-thing-1.7.0',
        made,
        async (dir) => {
          seen = dir
          expect(git(['symbolic-ref', '--short', '-q', 'HEAD'], dir)).toBe('feature/42-thing-1.7.0')
          expect(git(['rev-parse', 'HEAD'], dir)).toBe(made)
          expect(git(['status', '--porcelain'], dir)).toBe('')
          return 'used'
        },
        options()
      )
      expect(result).toEqual({ ok: true, value: 'used' })
      expect(existsSync(seen)).toBe(false)
      expect(worktrees()).toBe(1)
      expect(heads()).toBe(before)
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('develop')
      expect(git(['status', '--porcelain'])).toBe('')
    })

    it('removes the branch it made when what runs in it throws, and passes the failure on', async () => {
      const made = pushedOnly()
      const before = heads()
      await expect(
        withBranchWorktree(
          fixture.dir,
          'feature/42-thing-1.7.0',
          made,
          async () => {
            throw new Error('update-status failed')
          },
          options()
        )
      ).rejects.toThrow('update-status failed')
      expect(worktrees()).toBe(1)
      expect(heads()).toBe(before)
    })

    it('uses a local branch of that name that is at the commit as it is, and leaves it there', async () => {
      const made = pushedOnly()
      git(['branch', 'feature/42-thing-1.7.0', made])
      const before = heads()
      const result = await withBranchWorktree(fixture.dir, 'feature/42-thing-1.7.0', made, async (dir) => git(['symbolic-ref', '--short', '-q', 'HEAD'], dir), options())
      expect(result).toEqual({ ok: true, value: 'feature/42-thing-1.7.0' })
      expect(heads()).toBe(before)
      expect(worktrees()).toBe(1)
    })

    it('never moves a local branch of that name that is at another commit: it is refused', async () => {
      const made = pushedOnly()
      git(['branch', 'feature/42-thing-1.7.0', 'develop'])
      const before = heads()
      let ran = false
      const result = await withBranchWorktree(
        fixture.dir,
        'feature/42-thing-1.7.0',
        made,
        async () => {
          ran = true
          return 'x'
        },
        options()
      )
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('is left as it is') })
      expect(ran).toBe(false)
      expect(heads()).toBe(before)
      expect(worktrees()).toBe(1)
    })

    it('refuses a branch another checkout has, and leaves the branch and that checkout alone', async () => {
      const made = pushedOnly()
      git(['branch', 'feature/42-thing-1.7.0', made])
      git(['switch', '-q', 'feature/42-thing-1.7.0'])
      const result = await withBranchWorktree(fixture.dir, 'feature/42-thing-1.7.0', made, async () => 'x', options())
      expect(result).toMatchObject({ ok: false })
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature/42-thing-1.7.0')
      expect(worktrees()).toBe(1)
    })

    it('refuses what is not a full commit name, and a name that is no plain branch', async () => {
      const made = pushedOnly()
      expect(await withBranchWorktree(fixture.dir, 'feature/42-thing-1.7.0', 'develop', async () => 'x', options())).toEqual({ ok: false, error: '"develop" is not a full commit name' })
      expect(await withBranchWorktree(fixture.dir, '--detach', made, async () => 'x', options())).toMatchObject({ ok: false })
      expect(await withBranchWorktree(fixture.dir, 'refs/heads/x', made, async () => 'x', options())).toMatchObject({ ok: false })
      expect(await withBranchWorktree(fixture.dir, 'feature/42-thing-1.7.0', 'f'.repeat(40), async () => 'x', options())).toMatchObject({ ok: false })
    })
  })

  describe('fetchPushed', () => {
    it('brings the origin ref of a branch this run pushed into the clone', () => {
      const made = branchWith('feature/42-thing-1.7.0', 'develop', 'ticket.txt')
      git(['update-ref', '-d', 'refs/remotes/origin/feature/42-thing-1.7.0'])
      expect(fetchPushed(fixture.dir, 'feature/42-thing-1.7.0', options())).toEqual({ ok: true })
      expect(git(['rev-parse', 'refs/remotes/origin/feature/42-thing-1.7.0'])).toBe(made)
    })

    it('says so when origin has no such branch', () => {
      expect(fetchPushed(fixture.dir, 'feature/missing', options())).toMatchObject({ ok: false })
    })
  })
})
