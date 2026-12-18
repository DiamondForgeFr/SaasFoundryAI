import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { linesRepo, type LinesRepo } from '../../helpers/lines-git-fixture'
import {
  PRIVATE_REF_NAMESPACE,
  SCRATCH_DIRECTORY_PREFIX,
  RewriteRefusal,
  assertRewritable,
  fastForwardPushArgs,
  gitIsAtLeast,
  isAncestor,
  isPlainBranchName,
  isShallowClone,
  leasePushArgs,
  openRewriteSession,
  pruneStaleRewrites,
  readDefaultBranch,
  readPushUrl,
  readWorktrees,
  replayCount,
  rewritePolicyFor,
  rewriteRefusalOf,
  type RewritePolicy,
  type RewriteSession
} from '../../../lines/rewrite'

// #1438 (FR-LINES-007, NFR-LINES-003) — the engine that rewrites the branches of a line. The two things that matter most are proved on real
// git, in a throwaway repository with a bare origin of its own: nothing the developer has is ever touched (no local branch, no checkout), and
// nothing but a milestone line, a stream line or the head of a pull request into one is ever pushed to, always under an explicit lease.

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

const policyOf = (rewritable: string[], over: Partial<RewritePolicy> = {}): RewritePolicy => ({
  workingBranch: 'develop',
  prTargetBranch: 'develop',
  releaseBranch: 'master',
  releasePattern: 'rc-{version}',
  defaultBranch: 'develop',
  rewritable: new Set(rewritable),
  ...over
})

describe('what may be rewritten', () => {
  const policy = policyOf(['milestone/1.7.0', 'stream/skylode', 'feature/1501-x'])

  it.each([['milestone/1.7.0'], ['stream/skylode'], ['feature/1501-x']])('accepts %s: a line of the report, or the head of a pull request into one', (branch) => {
    expect(rewriteRefusalOf(branch, policy)).toBeNull()
    expect(() => assertRewritable(branch, policy)).not.toThrow()
  })

  it.each([
    ['the working branch', 'develop', policyOf(['develop'])],
    ['the PR target', 'integration', policyOf(['integration'], { prTargetBranch: 'integration' })],
    ['the release branch', 'production', policyOf(['production'], { releaseBranch: 'production' })],
    ['the default branch of origin', 'stable', policyOf(['stable'], { defaultBranch: 'stable' })],
    ['a release line', 'rc-1.6.0', policyOf(['rc-1.6.0'])],
    ['a branch that merely starts like a release line', 'rc-anything', policyOf(['rc-anything'])],
    ['a release line of a project that renamed its pattern', 'release/1.6.0', policyOf(['release/1.6.0'], { releasePattern: 'release/{version}' })],
    ['a trunk by its name, whatever the manifest says', 'main', policyOf(['main'])],
    ['a trunk by its name, whatever the manifest says (master)', 'master', policyOf(['master'], { releaseBranch: 'production' })]
  ])('refuses %s even when it was listed as rewritable', (_name, branch, over) => {
    const refusal = rewriteRefusalOf(branch, over)

    expect(refusal?.code).toBe('protected')
    expect(() => assertRewritable(branch, over)).toThrow(RewriteRefusal)
  })

  it('refuses a branch the run was not told it may rewrite', () => {
    expect(rewriteRefusalOf('feature/9999-other', policy)).toMatchObject({ code: 'not-rewritable' })
    expect(rewriteRefusalOf('milestone/1.8.0', policy)).toMatchObject({ code: 'not-rewritable' })
  })

  it.each([
    [''],
    ['-f'],
    ['--force'],
    ['HEAD'],
    ['refs/heads/milestone/1.7.0'],
    ['a..b'],
    ['a b'],
    ['a~1'],
    ['a^'],
    ['a:b'],
    ['a?'],
    ['a*'],
    ['a[b'],
    ['a\\b'],
    ['a@{u}'],
    ['x.lock'],
    ['a/'],
    ['/a'],
    ['a//b'],
    ['a/.b'],
    ['a\nb'],
    ['+milestone/1.7.0']
  ])('refuses %j as a name no push may carry', (name) => {
    const refusal = rewriteRefusalOf(name, policyOf([name]))

    expect(refusal?.code).toBe('invalid-name')
    expect(isPlainBranchName(name)).toBe(false)
  })

  it('keeps a legitimate name that merely looks unusual', () => {
    expect(isPlainBranchName('feature/1501-x_y.z')).toBe(true)
    expect(isPlainBranchName('milestone/1.7.0')).toBe(true)
  })

  it('has no way to lift the deny-list: a branch that is both listed and denied is denied', () => {
    expect(rewriteRefusalOf('develop', policyOf(['develop', 'master', 'rc-1.6.0']))).not.toBeNull()
  })
})

describe('the arguments of a push', () => {
  const policy = policyOf(['milestone/1.7.0', 'feature/1501-x'])
  const url = '/srv/origin.git'

  it('gives each ref its own explicit lease, and pushes them all or none', () => {
    const args = leasePushArgs(
      url,
      [
        { branch: 'milestone/1.7.0', sha: SHA_A, expected: SHA_B },
        { branch: 'feature/1501-x', sha: SHA_B, expected: SHA_A }
      ],
      policy
    )

    expect(args).toEqual([
      'push',
      '--no-verify',
      '--atomic',
      '--porcelain',
      url,
      `${SHA_A}:refs/heads/milestone/1.7.0`,
      `${SHA_B}:refs/heads/feature/1501-x`,
      `--force-with-lease=refs/heads/milestone/1.7.0:${SHA_B}`,
      `--force-with-lease=refs/heads/feature/1501-x:${SHA_A}`
    ])
  })

  it('never says --force, never a "+" refspec and never a lease without the commit that was read', () => {
    const args = leasePushArgs(url, [{ branch: 'milestone/1.7.0', sha: SHA_A, expected: SHA_B }], policy)

    expect(args.filter((arg) => arg === '--force' || arg === '-f' || arg.startsWith('+') || arg === '--force-with-lease')).toEqual([])
    for (const arg of args.filter((entry) => entry.startsWith('--force-with-lease'))) expect(arg).toMatch(/^--force-with-lease=refs\/heads\/[^:]+:[0-9a-f]{40}$/)
  })

  it.each([
    ['the working branch', 'develop', true],
    ['the release branch', 'master', true],
    ['a release line', 'rc-1.6.0', true],
    ['a branch that was never listed', 'feature/other', false],
    ['a refspec', '+milestone/1.7.0', true],
    ['an option', '--delete', true]
  ])('refuses to push to %s, before git is asked anything', (_name, branch, listed) => {
    const forbidding = policyOf(listed ? [branch, 'milestone/1.7.0'] : ['milestone/1.7.0'])

    expect(() => leasePushArgs(url, [{ branch, sha: SHA_A, expected: SHA_B }], forbidding)).toThrow(RewriteRefusal)
    expect(() => fastForwardPushArgs(url, [{ branch, sha: SHA_A }], forbidding)).toThrow(RewriteRefusal)
  })

  it('refuses a push of one allowed ref and one that is not: nothing is pushed', () => {
    expect(() =>
      leasePushArgs(
        url,
        [
          { branch: 'milestone/1.7.0', sha: SHA_A, expected: SHA_B },
          { branch: 'develop', sha: SHA_A, expected: SHA_B }
        ],
        policyOf(['milestone/1.7.0', 'develop'])
      )
    ).toThrow(/working branch/)
  })

  it.each([
    ['an empty expected commit', { branch: 'milestone/1.7.0', sha: SHA_A, expected: '' }],
    ['a short expected commit', { branch: 'milestone/1.7.0', sha: SHA_A, expected: 'abc1234' }],
    ['a branch name as the new commit', { branch: 'milestone/1.7.0', sha: 'origin/develop', expected: SHA_B }],
    ['an expected commit that carries an option', { branch: 'milestone/1.7.0', sha: SHA_A, expected: `${SHA_B} --force` }]
  ])('refuses %s', (_name, ref) => {
    expect(() => leasePushArgs(url, [ref], policy)).toThrow(RewriteRefusal)
  })

  it('refuses a push of no ref and the same ref twice', () => {
    expect(() => leasePushArgs(url, [], policy)).toThrow(RewriteRefusal)
    expect(() =>
      leasePushArgs(
        url,
        [
          { branch: 'milestone/1.7.0', sha: SHA_A, expected: SHA_B },
          { branch: 'milestone/1.7.0', sha: SHA_B, expected: SHA_A }
        ],
        policy
      )
    ).toThrow(/twice/)
  })

  it('pushes a merge as a plain fast-forward: no lease, no force', () => {
    expect(fastForwardPushArgs(url, [{ branch: 'milestone/1.7.0', sha: SHA_A }], policy)).toEqual(['push', '--no-verify', '--atomic', '--porcelain', url, `${SHA_A}:refs/heads/milestone/1.7.0`])
  })
})

describe('the deny-list of a run, from the manifest', () => {
  const manifest = { workflow: { workingBranch: 'develop', prTargetBranch: 'integration', releaseBranch: 'production', branchNaming: { release: 'release/{version}' } } }

  it('reads the working branch, the PR target, the release branch and the release pattern, and takes the rest from the caller', () => {
    const policy = rewritePolicyFor(manifest, { defaultBranch: 'stable', rewritable: ['milestone/1.7.0', 'feature/1-x'] })

    expect(policy).toMatchObject({ workingBranch: 'develop', prTargetBranch: 'integration', releaseBranch: 'production', releasePattern: 'release/{version}', defaultBranch: 'stable' })
    expect([...policy.rewritable]).toEqual(['milestone/1.7.0', 'feature/1-x'])
  })

  it('makes every name of the manifest refused, even when the caller lists it as rewritable', () => {
    const policy = rewritePolicyFor(manifest, { defaultBranch: 'stable', rewritable: ['develop', 'integration', 'production', 'stable', 'release/1.6.0', 'rc-1.6.0', 'milestone/1.7.0'] })

    for (const branch of ['develop', 'integration', 'production', 'stable', 'release/1.6.0', 'rc-1.6.0']) expect(rewriteRefusalOf(branch, policy)).not.toBeNull()
    expect(rewriteRefusalOf('milestone/1.7.0', policy)).toBeNull()
  })

  it('falls back to the working branch as the PR target, and to the default pattern, when the manifest says nothing', () => {
    const policy = rewritePolicyFor({}, { defaultBranch: null, rewritable: [] })

    expect(policy).toMatchObject({ workingBranch: 'develop', prTargetBranch: 'develop', releaseBranch: '', releasePattern: 'rc-{version}', defaultBranch: null })
    expect(rewriteRefusalOf('rc-1.6.0', { ...policy, rewritable: new Set(['rc-1.6.0']) })).not.toBeNull()
    expect(rewriteRefusalOf('main', { ...policy, rewritable: new Set(['main']) })).not.toBeNull()
  })

  it('does not take a manifest that is not an object for a reason to forget the trunk names', () => {
    for (const bad of [null, 'text', 3, [], { workflow: 'x' }]) {
      const policy = rewritePolicyFor(bad, { defaultBranch: null, rewritable: ['develop', 'master', 'main', 'trunk'] })

      for (const branch of ['develop', 'master', 'main', 'trunk']) expect(rewriteRefusalOf(branch, policy)).not.toBeNull()
    }
  })
})

describe('git versions', () => {
  it('knows when --update-refs exists (2.38)', () => {
    expect(gitIsAtLeast({ major: 2, minor: 38 }, { major: 2, minor: 38 })).toBe(true)
    expect(gitIsAtLeast({ major: 2, minor: 50 }, { major: 2, minor: 38 })).toBe(true)
    expect(gitIsAtLeast({ major: 3, minor: 0 }, { major: 2, minor: 38 })).toBe(true)
    expect(gitIsAtLeast({ major: 2, minor: 37 }, { major: 2, minor: 38 })).toBe(false)
    expect(gitIsAtLeast(null, { major: 2, minor: 38 })).toBe(false)
  })
})

describe('the engine on real git', () => {
  let fixture: LinesRepo
  let temp: string
  let session: RewriteSession | undefined
  let beforePush: ((branches: string[]) => void) | undefined

  const git = (args: string[], cwd?: string): string => fixture.repo.git(args, cwd)
  const originGit = (args: string[]): string => fixture.repo.git(args, fixture.repo.originDir)
  const sha = (rev: string, cwd?: string): string => git(['rev-parse', rev], cwd)
  const heads = (): string => git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])
  const scratchLeft = (): string[] => readdirSync(temp).filter((name) => name.startsWith(SCRATCH_DIRECTORY_PREFIX))
  const privateRefs = (): string => git(['for-each-ref', PRIVATE_REF_NAMESPACE])

  /** Commits `file` on `branch` (created from `from` when it is new), pushes it, and leaves the checkout on develop. */
  const commitOn = (branch: string, file: string, from?: string): string => {
    if (from !== undefined) git(['checkout', '-q', '-b', branch, from])
    else git(['checkout', '-q', branch])
    const made = fixture.repo.commit(file)
    git(['push', '-q', 'origin', branch])
    git(['checkout', '-q', 'develop'])
    return made
  }

  const open = (rewritable: string[], over: Partial<RewritePolicy> = {}): RewriteSession => {
    const opened = openRewriteSession({ projectRoot: fixture.dir, env: fixture.env, policy: policyOf(rewritable, over), tempRoot: temp, beforePush: (branches) => beforePush?.(branches) })
    if (!opened.ok) throw new Error(opened.error)
    session = opened.session
    return opened.session
  }

  /**
   * milestone/1.7.0 holds m1 and m2 over develop; feature/1-x holds t1 on it; feature/3-y holds t3 on feature/1-x; feature/2-old forks from m1.
   * Then develop moves on (fix.txt). Everything is pushed, and the checkout is on develop.
   */
  const train = () => {
    const base = sha('develop')
    const m1 = commitOn('milestone/1.7.0', 'm1.txt', 'develop')
    commitOn('milestone/1.7.0', 'm2.txt')
    commitOn('feature/1-x', 't1.txt', 'milestone/1.7.0')
    commitOn('feature/3-y', 't3.txt', 'feature/1-x')
    commitOn('feature/2-old', 't2.txt', m1)
    fixture.repo.commit('fix.txt')
    git(['push', '-q', 'origin', 'develop'])
    git(['fetch', '-q', 'origin'])
    return { base, m1 }
  }

  beforeEach(() => {
    fixture = linesRepo()
    temp = mkdtempSync(path.join(tmpdir(), 'sf-rewrite-spec-'))
    beforePush = undefined
  })
  afterEach(() => {
    session?.close()
    session = undefined
    rmSync(temp, { recursive: true, force: true })
    fixture.cleanup()
  })

  it('moves a line and the tickets stacked on it, and a ticket forked from an older commit keeps only its own commit', () => {
    const { base } = train()
    const line = sha('origin/milestone/1.7.0')
    const develop = sha('origin/develop')
    const rewriting = open(['milestone/1.7.0', 'feature/1-x', 'feature/3-y', 'feature/2-old'])

    expect(rewriting.seed('milestone/1.7.0', line)).toEqual({ ok: true })
    const rebased = rewriting.rebase({ branch: 'milestone/1.7.0', onto: develop, upstream: base })
    expect(rebased.kind).toBe('ok')
    const lineTip = rebased.kind === 'ok' ? rebased.tip : ''

    for (const head of ['feature/1-x', 'feature/3-y', 'feature/2-old']) expect(rewriting.seed(head, sha(`origin/${head}`))).toEqual({ ok: true })
    // the leaves only: the ticket stacked under feature/3-y is carried by --update-refs
    const stacked = rewriting.rebase({ branch: 'feature/3-y', onto: lineTip, upstream: line })
    const forked = rewriting.rebase({ branch: 'feature/2-old', onto: lineTip, upstream: line })

    expect(stacked.kind).toBe('ok')
    expect(forked.kind).toBe('ok')
    expect(stacked.kind === 'ok' && stacked.moved.map((moved) => moved.branch)).toEqual(expect.arrayContaining(['feature/1-x', 'feature/3-y']))
    const inScratch = (args: string[]) => execFileSync('git', args, { cwd: path.join(rewriting.dir, 'repo'), env: fixture.env, encoding: 'utf8' }).trim()
    expect(inScratch(['rev-list', '--count', `${develop}..${lineTip}`])).toBe('2')
    expect(inScratch(['rev-list', '--count', `${lineTip}..${rewriting.tip('feature/1-x')}`])).toBe('1')
    expect(inScratch(['rev-list', '--count', `${lineTip}..${rewriting.tip('feature/3-y')}`])).toBe('2')
    expect(inScratch(['merge-base', '--is-ancestor', rewriting.tip('feature/1-x')!, rewriting.tip('feature/3-y')!])).toBe('')
    // forked from m1, replayed onto the new tip of the line: its pull request shows only its own commit
    expect(inScratch(['rev-list', '--count', `${lineTip}..${rewriting.tip('feature/2-old')}`])).toBe('1')
    expect(inScratch(['ls-tree', '-r', '--name-only', rewriting.tip('feature/2-old')!]).split('\n')).toEqual(expect.arrayContaining(['fix.txt', 'm1.txt', 'm2.txt', 't2.txt']))
  })

  it('drops by content a commit that is already upstream, so a fix cherry-picked onto the line is not replayed twice', () => {
    git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
    fixture.repo.commit('m1.txt')
    // the fix reaches the line first (a cherry-pick: another commit id, the same patch), then it lands on develop
    fixture.repo.commit('fix.txt')
    git(['push', '-q', 'origin', 'milestone/1.7.0'])
    git(['checkout', '-q', 'develop'])
    fixture.repo.commit('fix.txt')
    git(['push', '-q', 'origin', 'develop'])
    git(['fetch', '-q', 'origin'])
    const line = sha('origin/milestone/1.7.0')
    const develop = sha('origin/develop')
    const rewriting = open(['milestone/1.7.0'])
    rewriting.seed('milestone/1.7.0', line)

    // no upstream: git replays what the line has over develop and drops, by patch id, what develop already holds
    const rebased = rewriting.rebase({ branch: 'milestone/1.7.0', onto: develop })

    expect(rebased.kind).toBe('ok')
    const tip = rebased.kind === 'ok' ? rebased.tip : ''
    expect(execFileSync('git', ['rev-list', '--count', `${develop}..${tip}`], { cwd: path.join(rewriting.dir, 'repo'), env: fixture.env, encoding: 'utf8' }).trim()).toBe('1')
  })

  it('resumes after a stop: the second line, still built on the first line as it was, is rebased onto the rewritten first line without its old copies', () => {
    git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
    fixture.repo.commit('m17.txt')
    git(['push', '-q', 'origin', 'milestone/1.7.0'])
    git(['checkout', '-q', '-b', 'milestone/1.8.0', 'milestone/1.7.0'])
    fixture.repo.commit('m18.txt')
    git(['push', '-q', 'origin', 'milestone/1.8.0'])
    git(['checkout', '-q', 'develop'])
    fixture.repo.commit('fix.txt')
    git(['push', '-q', 'origin', 'develop'])
    git(['fetch', '-q', 'origin'])
    const develop = sha('origin/develop')
    const rewriting = open(['milestone/1.7.0', 'milestone/1.8.0'])
    rewriting.seed('milestone/1.7.0', sha('origin/milestone/1.7.0'))
    const first = rewriting.rebase({ branch: 'milestone/1.7.0', onto: develop })
    const firstTip = first.kind === 'ok' ? first.tip : ''
    rewriting.seed('milestone/1.8.0', sha('origin/milestone/1.8.0'))

    // the old first line is not known any more (a run that was stopped): the plain form still replays only the second line's own commit
    const second = rewriting.rebase({ branch: 'milestone/1.8.0', onto: firstTip })

    expect(second.kind).toBe('ok')
    const tip = second.kind === 'ok' ? second.tip : ''
    expect(execFileSync('git', ['rev-list', '--count', `${firstTip}..${tip}`], { cwd: path.join(rewriting.dir, 'repo'), env: fixture.env, encoding: 'utf8' }).trim()).toBe('1')
  })

  it('reports a conflict with its files and its commit, leaves nothing in progress, and keeps the branch where it was', () => {
    git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
    fixture.repo.commit('a.txt', 'line version\n')
    git(['push', '-q', 'origin', 'milestone/1.7.0'])
    git(['checkout', '-q', 'develop'])
    fixture.repo.commit('a.txt', 'develop version\n')
    git(['push', '-q', 'origin', 'develop'])
    git(['fetch', '-q', 'origin'])
    const line = sha('origin/milestone/1.7.0')
    const rewriting = open(['milestone/1.7.0'])
    rewriting.seed('milestone/1.7.0', line)

    const rebased = rewriting.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop') })

    expect(rebased).toEqual({ kind: 'conflict', files: ['a.txt'], commit: line, subject: 'chore: a.txt' })
    expect(rewriting.tip('milestone/1.7.0')).toBe(line)
    expect(existsSync(path.join(rewriting.dir, 'repo', '.git', 'rebase-merge'))).toBe(false)
    expect(existsSync(path.join(rewriting.dir, 'repo', '.git', 'rebase-apply'))).toBe(false)
    // the session is still usable after a conflict
    expect(rewriting.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop') }).kind).toBe('conflict')
  })

  it('merges the line before into a line with a merge commit, and says when there was nothing to merge', () => {
    git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
    fixture.repo.commit('m17.txt')
    git(['push', '-q', 'origin', 'milestone/1.7.0'])
    git(['checkout', '-q', 'develop'])
    fixture.repo.commit('fix.txt')
    git(['push', '-q', 'origin', 'develop'])
    git(['fetch', '-q', 'origin'])
    const develop = sha('origin/develop')
    const rewriting = open(['milestone/1.7.0'])
    rewriting.seed('milestone/1.7.0', sha('origin/milestone/1.7.0'))

    const merged = rewriting.merge({ branch: 'milestone/1.7.0', from: develop, message: 'Merge develop into milestone/1.7.0 (sf workflow line sync)' })

    expect(merged).toMatchObject({ kind: 'ok', changed: true })
    const inScratch = (args: string[]) => execFileSync('git', args, { cwd: path.join(rewriting.dir, 'repo'), env: fixture.env, encoding: 'utf8' }).trim()
    expect(inScratch(['rev-list', '--parents', '-n', '1', rewriting.tip('milestone/1.7.0')!]).split(' ')).toHaveLength(3)
    expect(inScratch(['rev-parse', `${rewriting.tip('milestone/1.7.0')}^2`])).toBe(develop)
    expect(rewriting.merge({ branch: 'milestone/1.7.0', from: develop, message: 'again' })).toMatchObject({ kind: 'ok', changed: false })
  })

  it('reports a merge conflict with its files and aborts it', () => {
    git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
    fixture.repo.commit('a.txt', 'line version\n')
    git(['push', '-q', 'origin', 'milestone/1.7.0'])
    git(['checkout', '-q', 'develop'])
    fixture.repo.commit('a.txt', 'develop version\n')
    git(['push', '-q', 'origin', 'develop'])
    git(['fetch', '-q', 'origin'])
    const line = sha('origin/milestone/1.7.0')
    const rewriting = open(['milestone/1.7.0'])
    rewriting.seed('milestone/1.7.0', line)

    const merged = rewriting.merge({ branch: 'milestone/1.7.0', from: sha('origin/develop'), message: 'merge' })

    expect(merged).toMatchObject({ kind: 'conflict', files: ['a.txt'], subject: 'chore: a.txt' })
    expect(rewriting.tip('milestone/1.7.0')).toBe(line)
    expect(existsSync(path.join(rewriting.dir, 'repo', '.git', 'MERGE_HEAD'))).toBe(false)
  })

  describe('what it leaves alone', () => {
    it('never moves a local branch of the checkout, even one that sits inside the range a rebase replays, and never moves the checkout', () => {
      const { base } = train()
      // the developer's own branches: the line itself (train() left a local one at origin's commit) and a branch in the middle of it, which is
      // exactly what `--update-refs` would move in a worktree that shares the refs of the checkout
      git(['branch', 'dev-in-the-middle', 'origin/milestone/1.7.0~1'])
      expect(sha('milestone/1.7.0')).toBe(sha('origin/milestone/1.7.0'))
      const before = heads()
      const status = git(['status', '--porcelain'])
      const worktrees = git(['worktree', 'list', '--porcelain'])
      const line = sha('origin/milestone/1.7.0')
      const rewriting = open(['milestone/1.7.0'])
      rewriting.seed('milestone/1.7.0', line)

      const rebased = rewriting.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop'), upstream: base })
      expect(rebased.kind).toBe('ok')
      const tip = rebased.kind === 'ok' ? rebased.tip : ''
      const pushed = rewriting.pushLeases([{ branch: 'milestone/1.7.0', sha: tip, expected: line }])

      expect(pushed).toEqual({ ok: true })
      expect(heads()).toBe(before)
      expect(git(['branch', '--show-current'])).toBe('develop')
      expect(git(['status', '--porcelain'])).toBe(status)
      expect(git(['worktree', 'list', '--porcelain'])).toBe(worktrees)
      expect(originGit(['rev-parse', 'refs/heads/milestone/1.7.0'])).toBe(tip)
    })

    it('removes its scratch repository and its temporary refs on close, and again if it is closed twice', () => {
      train()
      const line = sha('origin/milestone/1.7.0')
      const rewriting = open(['milestone/1.7.0'])
      rewriting.seed('milestone/1.7.0', line)
      const rebased = rewriting.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop'), upstream: sha('origin/develop~1') })
      expect(rebased.kind).toBe('ok')
      expect(scratchLeft()).toHaveLength(1)
      rewriting.pushLeases([{ branch: 'milestone/1.7.0', sha: rebased.kind === 'ok' ? rebased.tip : '', expected: line }])
      expect(privateRefs()).toContain('refs/sf-line-sync/')

      rewriting.close()
      rewriting.close()

      expect(scratchLeft()).toEqual([])
      expect(privateRefs()).toBe('')
    })

    it('runs no hook of the checkout: a pre-push and a pre-rebase that refuse do not stop it', () => {
      train()
      const hooks = path.join(fixture.dir, '.git', 'hooks')
      mkdirSync(hooks, { recursive: true })
      for (const hook of ['pre-push', 'pre-rebase', 'pre-commit', 'reference-transaction']) {
        writeFileSync(path.join(hooks, hook), '#!/bin/sh\necho "the hook ran" >&2\nexit 1\n')
        chmodSync(path.join(hooks, hook), 0o755)
      }
      const line = sha('origin/milestone/1.7.0')
      const rewriting = open(['milestone/1.7.0'])
      rewriting.seed('milestone/1.7.0', line)

      const rebased = rewriting.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop'), upstream: sha('origin/develop~1') })
      const pushed = rewriting.pushLeases([{ branch: 'milestone/1.7.0', sha: rebased.kind === 'ok' ? rebased.tip : '', expected: line }])

      expect(rebased.kind).toBe('ok')
      expect(pushed).toEqual({ ok: true })
    })

    it('seeds nothing that may not be rewritten', () => {
      const rewriting = open(['milestone/1.7.0'])

      expect(rewriting.seed('develop', sha('develop'))).toMatchObject({ ok: false, message: expect.stringContaining('working branch') })
      expect(rewriting.seed('rc-1.6.0', sha('develop'))).toMatchObject({ ok: false })
      expect(rewriting.seed('milestone/1.7.0', 'not-a-sha')).toMatchObject({ ok: false })
      expect(rewriting.seed('milestone/1.7.0', 'c'.repeat(40))).toMatchObject({ ok: false, message: expect.stringContaining('does not have the commit') })
    })
  })

  describe('the push', () => {
    it('pushes a line and its tickets together, each under its lease, and moves no remote-tracking ref of the checkout', () => {
      const { base } = train()
      const line = sha('origin/milestone/1.7.0')
      const ticket = sha('origin/feature/1-x')
      const tracking = git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin'])
      const rewriting = open(['milestone/1.7.0', 'feature/1-x'])
      rewriting.seed('milestone/1.7.0', line)
      const rebased = rewriting.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop'), upstream: base })
      const lineTip = rebased.kind === 'ok' ? rebased.tip : ''
      rewriting.seed('feature/1-x', ticket)
      const moved = rewriting.rebase({ branch: 'feature/1-x', onto: lineTip, upstream: line })
      const ticketTip = moved.kind === 'ok' ? moved.tip : ''

      const pushed = rewriting.pushLeases([
        { branch: 'milestone/1.7.0', sha: lineTip, expected: line },
        { branch: 'feature/1-x', sha: ticketTip, expected: ticket }
      ])

      expect(pushed).toEqual({ ok: true })
      expect(originGit(['rev-parse', 'refs/heads/milestone/1.7.0'])).toBe(lineTip)
      expect(originGit(['rev-parse', 'refs/heads/feature/1-x'])).toBe(ticketTip)
      expect(originGit(['rev-parse', 'refs/heads/develop'])).toBe(sha('origin/develop'))
      expect(git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin'])).toBe(tracking)
      // the objects are on origin for real, not only reachable through the scratch repository that is about to go
      rewriting.close()
      expect(originGit(['cat-file', '-t', ticketTip])).toBe('commit')
      expect(originGit(['fsck', '--connectivity-only', '--no-dangling'])).not.toContain('missing')
    })

    it('refuses the whole push when origin moved under a lease, and changes nothing on origin', () => {
      const { base } = train()
      const line = sha('origin/milestone/1.7.0')
      const ticket = sha('origin/feature/1-x')
      const rewriting = open(['milestone/1.7.0', 'feature/1-x'])
      rewriting.seed('milestone/1.7.0', line)
      const rebased = rewriting.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop'), upstream: base })
      const lineTip = rebased.kind === 'ok' ? rebased.tip : ''
      rewriting.seed('feature/1-x', ticket)
      const moved = rewriting.rebase({ branch: 'feature/1-x', onto: lineTip, upstream: line })
      const ticketTip = moved.kind === 'ok' ? moved.tip : ''
      // somebody pushes to the ticket branch from another clone between the read and the push
      beforePush = () => {
        const other = path.join(temp, 'other-clone')
        execFileSync('git', ['clone', '-q', fixture.repo.originDir, other], { env: fixture.env })
        execFileSync('git', ['checkout', '-q', 'feature/1-x'], { cwd: other, env: fixture.env })
        fixture.repo.commit('late.txt', 'late\n', other)
        execFileSync('git', ['push', '-q', 'origin', 'feature/1-x'], { cwd: other, env: fixture.env })
      }

      const pushed = rewriting.pushLeases([
        { branch: 'milestone/1.7.0', sha: lineTip, expected: line },
        { branch: 'feature/1-x', sha: ticketTip, expected: ticket }
      ])

      expect(pushed).toMatchObject({ ok: false, kind: 'lease' })
      expect(originGit(['rev-parse', 'refs/heads/milestone/1.7.0'])).toBe(line)
    })

    it('refuses to push a branch the policy forbids even if the engine is asked to, and runs no git for it', () => {
      train()
      const rewriting = open(['milestone/1.7.0'])
      let asked = 0
      beforePush = () => (asked += 1)

      for (const branch of ['develop', 'master', 'rc-1.6.0']) {
        const pushed = rewriting.pushLeases([{ branch, sha: SHA_A, expected: SHA_B }])
        expect(pushed).toMatchObject({ ok: false, kind: 'failed' })
      }

      expect(asked).toBe(0)
      expect(originGit(['rev-parse', 'refs/heads/develop'])).toBe(sha('origin/develop'))
    })

    it('refuses a push of a branch that is not at the commit it was told', () => {
      train()
      const rewriting = open(['milestone/1.7.0'])
      rewriting.seed('milestone/1.7.0', sha('origin/milestone/1.7.0'))

      const pushed = rewriting.pushLeases([{ branch: 'milestone/1.7.0', sha: sha('origin/develop'), expected: sha('origin/milestone/1.7.0') }])

      expect(pushed).toMatchObject({ ok: false, kind: 'failed', message: expect.stringContaining('is not at') })
    })

    it('pushes a merge as a fast-forward, and origin refuses what is not one', () => {
      git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
      fixture.repo.commit('m17.txt')
      git(['push', '-q', 'origin', 'milestone/1.7.0'])
      git(['checkout', '-q', 'develop'])
      fixture.repo.commit('fix.txt')
      git(['push', '-q', 'origin', 'develop'])
      git(['fetch', '-q', 'origin'])
      const rewriting = open(['milestone/1.7.0'])
      rewriting.seed('milestone/1.7.0', sha('origin/milestone/1.7.0'))
      const merged = rewriting.merge({ branch: 'milestone/1.7.0', from: sha('origin/develop'), message: 'merge' })
      const tip = merged.kind === 'ok' ? merged.tip : ''

      expect(rewriting.pushFastForward([{ branch: 'milestone/1.7.0', sha: tip }])).toEqual({ ok: true })
      expect(originGit(['rev-parse', 'refs/heads/milestone/1.7.0'])).toBe(tip)

      // a line that someone rewrote meanwhile: the same push is a non-fast-forward, and git refuses it with no force to say otherwise
      const other = path.join(temp, 'rewriter')
      execFileSync('git', ['clone', '-q', fixture.repo.originDir, other], { env: fixture.env })
      execFileSync('git', ['checkout', '-q', 'milestone/1.7.0'], { cwd: other, env: fixture.env })
      execFileSync('git', ['reset', '-q', '--hard', 'HEAD~2'], { cwd: other, env: fixture.env })
      fixture.repo.commit('other.txt', 'other\n', other)
      execFileSync('git', ['push', '-q', '--force', 'origin', 'milestone/1.7.0'], { cwd: other, env: fixture.env })
      const again = rewriting.merge({ branch: 'milestone/1.7.0', from: sha('origin/develop'), message: 'merge again' })
      expect(again.kind).toBe('ok')
      const refused = rewriting.pushFastForward([{ branch: 'milestone/1.7.0', sha: again.kind === 'ok' ? again.tip : '' }])
      expect(refused.ok).toBe(false)
    })
  })

  describe('opening a session', () => {
    it('refuses a shallow clone, which does not hold the history of the lines', () => {
      train()
      const shallow = path.join(temp, 'shallow')
      execFileSync('git', ['clone', '-q', '--depth', '1', `file://${fixture.repo.originDir}`, shallow], { env: fixture.env })

      const opened = openRewriteSession({ projectRoot: shallow, env: fixture.env, policy: policyOf(['milestone/1.7.0']), tempRoot: temp })

      expect(opened).toMatchObject({ ok: false, error: expect.stringContaining('shallow') })
      expect(scratchLeft()).toEqual([])
    })

    it('refuses a directory that is no repository, and a repository with no origin', () => {
      const plain = path.join(temp, 'plain')
      mkdirSync(plain)
      expect(openRewriteSession({ projectRoot: plain, env: fixture.env, policy: policyOf([]), tempRoot: temp })).toMatchObject({ ok: false })

      git(['remote', 'remove', 'origin'])
      expect(openRewriteSession({ projectRoot: fixture.dir, env: fixture.env, policy: policyOf([]), tempRoot: temp })).toMatchObject({ ok: false, error: expect.stringContaining('origin') })
      expect(scratchLeft()).toEqual([])
    })
  })

  describe('what a killed run leaves', () => {
    const leftover = (name: string, marker: Record<string, unknown>): string => {
      const dir = path.join(temp, `${SCRATCH_DIRECTORY_PREFIX}${name}`)
      mkdirSync(path.join(dir, 'repo'), { recursive: true })
      writeFileSync(path.join(dir, 'sf-line-sync.json'), JSON.stringify(marker))
      return dir
    }

    it('prunes the scratch directories of this checkout whose process is gone, and their temporary refs, and nothing else', () => {
      const dead = leftover('dead', { projectRoot: fixture.dir, pid: 2 ** 22 + 12345, createdAt: Date.now() })
      const old = leftover('old', { projectRoot: fixture.dir, pid: process.pid, createdAt: Date.now() - 2 * 24 * 60 * 60 * 1000 })
      const running = leftover('running', { projectRoot: fixture.dir, pid: process.pid, createdAt: Date.now() })
      const foreign = leftover('foreign', { projectRoot: '/Users/me/other-project', pid: 2 ** 22 + 12345, createdAt: Date.now() })
      const unmarked = path.join(temp, `${SCRATCH_DIRECTORY_PREFIX}unmarked`)
      mkdirSync(unmarked)
      git(['update-ref', `${PRIVATE_REF_NAMESPACE}/dead/milestone/1.7.0`, sha('develop')])
      git(['update-ref', `${PRIVATE_REF_NAMESPACE}/running/milestone/1.7.0`, sha('develop')])

      pruneStaleRewrites(fixture.dir, { tempRoot: temp, env: fixture.env })

      expect(existsSync(dead)).toBe(false)
      expect(existsSync(old)).toBe(false)
      expect(existsSync(running)).toBe(true)
      expect(existsSync(foreign)).toBe(true)
      expect(existsSync(unmarked)).toBe(true)
      expect(privateRefs()).toContain(`${PRIVATE_REF_NAMESPACE}/running/`)
      expect(privateRefs()).not.toContain(`${PRIVATE_REF_NAMESPACE}/dead/`)
    })
  })

  describe('the reads of the checkout', () => {
    it('reads the push URL (url.*.insteadOf applied), the default branch, the worktrees, ancestry and replay counts', () => {
      const { base } = train()
      git(['remote', 'set-url', 'origin', 'https://example.test/lines.git'])
      git(['config', `url.${fixture.repo.originDir}.insteadOf`, 'https://example.test/lines.git'])
      git(['fetch', '-q', 'origin'])
      git(['remote', 'set-head', 'origin', 'develop'])

      expect(readPushUrl(fixture.dir, { env: fixture.env })).toBe(fixture.repo.originDir)
      expect(readDefaultBranch(fixture.dir, { env: fixture.env })).toBe('develop')
      expect(readWorktrees(fixture.dir, { env: fixture.env })?.[0]).toMatchObject({ branch: 'develop' })
      expect(isAncestor(fixture.dir, base, sha('origin/milestone/1.7.0'), { env: fixture.env })).toBe(true)
      expect(isAncestor(fixture.dir, sha('origin/develop'), sha('origin/milestone/1.7.0'), { env: fixture.env })).toBe(false)
      expect(isAncestor(fixture.dir, 'not-a-commit', sha('origin/develop'), { env: fixture.env })).toBeNull()
      expect(replayCount(fixture.dir, sha('origin/develop'), sha('origin/milestone/1.7.0'), { env: fixture.env })).toBe(2)
    })

    it('reads no default branch when this clone has not recorded one', () => {
      expect(readDefaultBranch(fixture.dir, { env: fixture.env })).toBeNull()
    })

    it('tells a whole clone from a shallow one, and says nothing for a directory that is no repository', () => {
      expect(isShallowClone(fixture.dir, { env: fixture.env })).toBe(false)
      expect(isShallowClone(temp, { env: fixture.env })).toBeNull()
    })
  })
})
