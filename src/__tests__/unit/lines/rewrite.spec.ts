import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { linesRepo, type LinesRepo } from '../../helpers/lines-git-fixture'
import { sandboxGitEnv } from '../../helpers/pushed-git-sandbox'
import {
  PRIVATE_REF_NAMESPACE,
  SCRATCH_DIRECTORY_PREFIX,
  RewriteRefusal,
  assertRewritable,
  deleteBranchOnOrigin,
  deleteLeasePushArgs,
  fastForwardPushArgs,
  forkPointOf,
  gitIsAtLeast,
  independentOf,
  isAncestor,
  isPlainBranchName,
  isShallowClone,
  leasePushArgs,
  newBranchPushArgs,
  openRewriteSession,
  pruneStaleRewrites,
  readDefaultBranch,
  readDefaultBranchFromOrigin,
  readPushUrl,
  readWorktrees,
  replayCount,
  resolveDefaultBranch,
  rewritePolicyFor,
  rewriteRefusalOf,
  ticketBranchMatcher,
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
    expect(() => fastForwardPushArgs(url, [{ branch, sha: SHA_A, expected: SHA_B }], forbidding)).toThrow(RewriteRefusal)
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

  it('pushes a merge as a fast-forward with the lease of the commit that was read: no force, no "+"', () => {
    expect(fastForwardPushArgs(url, [{ branch: 'milestone/1.7.0', sha: SHA_A, expected: SHA_B }], policy)).toEqual([
      'push',
      '--no-verify',
      '--atomic',
      '--porcelain',
      url,
      `${SHA_A}:refs/heads/milestone/1.7.0`,
      `--force-with-lease=refs/heads/milestone/1.7.0:${SHA_B}`
    ])
  })

  // #1438 — the lease of a merge is as explicit as the one of a rebase: a ref with no commit that was read is no push
  it('refuses a fast-forward push of a ref with no commit that was read, or with a name that is not one', () => {
    expect(() => fastForwardPushArgs(url, [{ branch: 'milestone/1.7.0', sha: SHA_A, expected: '' }], policy)).toThrow(RewriteRefusal)
    expect(() => fastForwardPushArgs(url, [{ branch: 'milestone/1.7.0', sha: SHA_A, expected: 'origin/milestone/1.7.0' }], policy)).toThrow(RewriteRefusal)
    expect(() => fastForwardPushArgs(url, [{ branch: 'develop', sha: SHA_A, expected: SHA_B }], policy)).toThrow(RewriteRefusal)
  })

  // #1438 — a push URL that starts with "-" would be read by git as an option (`--receive-pack=<command>`): neither form pushes there
  it('refuses a URL that git would read as an option, and an empty one', () => {
    for (const bad of ['--receive-pack=touch /tmp/x', '-o', '', '--upload-pack=x']) {
      expect(() => leasePushArgs(bad, [{ branch: 'milestone/1.7.0', sha: SHA_A, expected: SHA_B }], policy)).toThrow(/starts with "-"/)
      expect(() => fastForwardPushArgs(bad, [{ branch: 'milestone/1.7.0', sha: SHA_A, expected: SHA_B }], policy)).toThrow(/starts with "-"/)
      expect(() => newBranchPushArgs(bad, { branch: 'milestone/1.7.0', sha: SHA_A }, policy)).toThrow(/starts with "-"/)
    }
  })

  // #1439 — the push that creates a branch: an empty expected value is the lease that says "the ref must not exist", so git itself refuses what is there
  describe('the push of a new branch', () => {
    const creating = policyOf(['feature/42-thing-1.7.0'])

    it('creates the ref only if it does not exist: the lease has an empty expected value, and there is no force and no "+"', () => {
      const args = newBranchPushArgs(url, { branch: 'feature/42-thing-1.7.0', sha: SHA_A }, creating)

      expect(args).toEqual(['push', '--no-verify', '--atomic', '--porcelain', url, `${SHA_A}:refs/heads/feature/42-thing-1.7.0`, '--force-with-lease=refs/heads/feature/42-thing-1.7.0:'])
      expect(args.filter((arg) => arg === '--force' || arg === '-f' || arg.startsWith('+') || arg === '--force-with-lease')).toEqual([])
    })

    it.each([
      ['the working branch', 'develop'],
      ['the release branch', 'master'],
      ['a release line', 'rc-1.6.0'],
      ['an option', '--delete'],
      ['a refspec', '+feature/42-x'],
      ['a branch that was never listed', 'feature/43-other']
    ])('refuses %s, before git is asked anything', (_name, branch) => {
      expect(() => newBranchPushArgs(url, { branch, sha: SHA_A }, policyOf(['feature/42-thing-1.7.0', branch === 'feature/43-other' ? 'feature/44-x' : branch]))).toThrow(RewriteRefusal)
    })

    it('refuses a commit that is not a full commit name', () => {
      for (const sha of ['', 'abc1234', 'origin/develop', `${SHA_A} --force`]) expect(() => newBranchPushArgs(url, { branch: 'feature/42-thing-1.7.0', sha }, creating)).toThrow(RewriteRefusal)
    })
  })

  // #1440 — the push that deletes a line once it landed: an empty source and the lease of the commit that was found on the working branch, so that git itself
  // refuses to delete a line that moved since. `--delete` stays forbidden for every other push; the deletion is the one the engine spells out itself.
  describe('the push that deletes a line', () => {
    const deleting = policyOf(['milestone/1.7.0'])

    it('is an empty source under the lease of the commit that was checked: no --delete, no force and no "+"', () => {
      const args = deleteLeasePushArgs(url, { branch: 'milestone/1.7.0', expected: SHA_A }, deleting)

      expect(args).toEqual(['push', '--no-verify', '--porcelain', url, ':refs/heads/milestone/1.7.0', `--force-with-lease=refs/heads/milestone/1.7.0:${SHA_A}`])
      expect(args.filter((arg) => arg === '--force' || arg === '-f' || arg === '--delete' || arg.startsWith('+') || arg === '--force-with-lease')).toEqual([])
    })

    it.each([
      ['the working branch', 'develop'],
      ['the release branch', 'master'],
      ['a release line', 'rc-1.6.0'],
      ['an option', '--delete'],
      ['a refspec', '+milestone/1.7.0'],
      ['a branch that was never listed', 'milestone/1.8.0']
    ])('refuses %s, before git is asked anything', (_name, branch) => {
      expect(() => deleteLeasePushArgs(url, { branch, expected: SHA_A }, deleting)).toThrow(RewriteRefusal)
    })

    it('refuses the default branch of origin and the PR target, whatever the caller lists', () => {
      expect(() => deleteLeasePushArgs(url, { branch: 'stable', expected: SHA_A }, policyOf(['stable'], { defaultBranch: 'stable' }))).toThrow(RewriteRefusal)
      expect(() => deleteLeasePushArgs(url, { branch: 'integration', expected: SHA_A }, policyOf(['integration'], { prTargetBranch: 'integration' }))).toThrow(RewriteRefusal)
    })

    it('refuses a deletion with no commit that was read, or with a name that is not one', () => {
      for (const expected of ['', 'abc1234', 'origin/milestone/1.7.0', `${SHA_A} --force`])
        expect(() => deleteLeasePushArgs(url, { branch: 'milestone/1.7.0', expected }, deleting)).toThrow(RewriteRefusal)
    })

    it('refuses a URL that git would read as an option, and an empty one', () => {
      for (const bad of ['', '--receive-pack=evil']) expect(() => deleteLeasePushArgs(bad, { branch: 'milestone/1.7.0', expected: SHA_A }, deleting)).toThrow()
    })
  })
})

// #1438 S3 — a pull request is moved with its line only when its head is named like the branch of a ticket
describe('which branch is a ticket branch', () => {
  it('takes the two patterns the harness generates when the project names none', () => {
    const matches = ticketBranchMatcher(undefined)

    for (const branch of ['feature/1438-line-sync', 'fix/12-a-bug', 'feature/7-x/y']) expect(matches(branch)).toBe(true)
    for (const branch of ['dependabot/npm_and_yarn/lodash-4.17.21', 'alice/experiment', 'feature/no-number', 'feature/12', 'release/1.0.0', 'xfeature/1-a', 'feature/1-a\n'])
      expect(matches(branch)).toBe(false)
  })

  it('takes the patterns of workflow.branchNaming that carry a ticket number, instead of the defaults', () => {
    const matches = ticketBranchMatcher({ workflow: { branchNaming: { feature: 'task/{N}-{slug}', release: 'rc-{version}' } } })

    expect(matches('task/9-export')).toBe(true)
    expect(matches('feature/9-export')).toBe(false)
    // the release pattern carries no ticket number: it is not the name of a ticket
    expect(matches('rc-1.6.0')).toBe(false)
  })

  it('reads a pattern as text: nothing in it is an expression', () => {
    const matches = ticketBranchMatcher({ workflow: { branchNaming: { feature: 'feat.(a|b)/{N}+{description}' } } })

    expect(matches('feat.(a|b)/12+x')).toBe(true)
    expect(matches('featxa/12+x')).toBe(false)
    expect(matches('feat.(a|b)/12-x')).toBe(false)
  })

  // #1575: in key style the ticket of a branch is a key of the project, and nothing else is a ticket branch
  it('reads a key of the project where the number stands, in key style', () => {
    const matches = ticketBranchMatcher({ workflow: { tool: 'jira', ticketKey: { style: 'key', projectKey: 'PROJ' } } })

    for (const branch of ['feature/PROJ-1438-line-sync', 'fix/PROJ-12-a-bug']) expect(matches(branch)).toBe(true)
    for (const branch of ['feature/1438-line-sync', 'feature/OTHER-12-x', 'feature/proj-12-x', 'feature/PROJ-012-x', 'feature/PROJ-12', 'feature/XPROJ-12-x']) expect(matches(branch)).toBe(false)
  })

  it('does not read the key of another project as one of this project where only a placeholder comes before it', () => {
    const of = (feature: string, ticketKey: object = { style: 'key', projectKey: 'PROJ' }) => ticketBranchMatcher({ workflow: { tool: 'jira', ticketKey, branchNaming: { feature } } })

    expect(of('{description}{N}')('fix-PROJ-1')).toBe(true)
    for (const branch of ['fix-A_PROJ-1', 'fix-XPROJ-1', 'fix-9PROJ-1']) expect(of('{description}{N}')(branch)).toBe(false)
    expect(of('T{N}-{description}')('TPROJ-1-x')).toBe(true)
    // the documented limit: with a `_` of the pattern before it, the name does not say which project it is
    expect(of('{description}_{N}')('fix-A_PROJ-1')).toBe(true)
    // number style matches as it always did
    expect(of('{description}{N}', { style: 'number' })('fix-A1')).toBe(true)
  })

  it('does not take a key for a number in number style', () => {
    expect(ticketBranchMatcher({ workflow: { ticketKey: { style: 'number' } } })('feature/PROJ-12-x')).toBe(false)
    expect(ticketBranchMatcher({ workflow: { ticketKey: { style: 'number' } } })('feature/12-x')).toBe(true)
  })

  it('finds no ticket branch when the style does not hold: nothing is rewritten on a guess', () => {
    for (const ticketKey of ['PROJ', { style: 'jira' }, { style: 'key', projectKey: 'proj' }, { style: 'key', projectKey: '.*' }]) {
      const matches = ticketBranchMatcher({ workflow: { tool: 'jira', ticketKey } })
      expect(['feature/12-x', 'feature/PROJ-12-x', 'feature/proj-12-x'].filter(matches)).toEqual([])
    }
  })

  it('falls back to the defaults for a manifest that is not an object or names nothing usable', () => {
    for (const bad of [null, 'text', 3, [], { workflow: 'x' }, { workflow: { branchNaming: 'x' } }, { workflow: { branchNaming: { feature: 3 } } }]) {
      expect(ticketBranchMatcher(bad)('feature/1-a')).toBe(true)
    }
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

  // #1439 — the work of a ticket merged on a later line is applied again on a new branch of an earlier one, in the scratch repository: a conflict is found before anything is pushed
  describe('applying merged work again on another line (cherry-pick)', () => {
    /** milestone/1.7.0 holds m17.txt; milestone/1.8.0 holds m18.txt and the squash of a ticket (ticket.txt). Returns the squash commit. */
    const lines = (ticketContent = 'the work\n', onSeven?: { file: string; content: string }): string => {
      git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
      fixture.repo.commit('m17.txt')
      if (onSeven !== undefined) fixture.repo.commit(onSeven.file, onSeven.content)
      git(['push', '-q', 'origin', 'milestone/1.7.0'])
      git(['checkout', '-q', '-b', 'milestone/1.8.0', 'develop'])
      fixture.repo.commit('m18.txt')
      const squash = fixture.repo.commit('ticket.txt', ticketContent)
      git(['push', '-q', 'origin', 'milestone/1.8.0'])
      git(['checkout', '-q', 'develop'])
      git(['fetch', '-q', 'origin'])
      return squash
    }
    const inScratch = (rewriting: RewriteSession, args: string[]): string => execFileSync('git', args, { cwd: path.join(rewriting.dir, 'repo'), env: fixture.env, encoding: 'utf8' }).trim()

    it('makes a branch at the tip of the line, with the commit applied on it and its message naming where it came from', () => {
      const squash = lines()
      const target = sha('origin/milestone/1.7.0')
      const rewriting = open(['feature/42-thing-1.7.0'])

      const picked = rewriting.cherryPick({ branch: 'feature/42-thing-1.7.0', onto: target, commits: [squash] })

      expect(picked.kind).toBe('ok')
      const tip = picked.kind === 'ok' ? picked.tip : ''
      expect(rewriting.tip('feature/42-thing-1.7.0')).toBe(tip)
      expect(inScratch(rewriting, ['rev-parse', `${tip}^`])).toBe(target)
      expect(inScratch(rewriting, ['log', '-1', '--format=%B', tip])).toContain(`(cherry picked from commit ${squash})`)
      expect(inScratch(rewriting, ['ls-tree', '-r', '--name-only', tip]).split('\n')).toEqual(expect.arrayContaining(['m17.txt', 'ticket.txt']))
      expect(inScratch(rewriting, ['ls-tree', '-r', '--name-only', tip])).not.toContain('m18.txt')
    })

    it('applies several commits in the order they are given, one commit each', () => {
      const first = lines()
      git(['checkout', '-q', 'milestone/1.8.0'])
      const second = fixture.repo.commit('second.txt')
      git(['push', '-q', 'origin', 'milestone/1.8.0'])
      git(['checkout', '-q', 'develop'])
      git(['fetch', '-q', 'origin'])
      const target = sha('origin/milestone/1.7.0')
      const rewriting = open(['feature/42-thing-1.7.0'])

      const picked = rewriting.cherryPick({ branch: 'feature/42-thing-1.7.0', onto: target, commits: [first, second] })

      expect(picked.kind).toBe('ok')
      const tip = picked.kind === 'ok' ? picked.tip : ''
      expect(inScratch(rewriting, ['rev-list', '--count', `${target}..${tip}`])).toBe('2')
      expect(inScratch(rewriting, ['log', '--format=%s', `${target}..${tip}`]).split('\n')).toEqual(['chore: second.txt', 'chore: ticket.txt'])
    })

    it('reports a conflict with its files and the commit, aborts it, and leaves the branch at the line: nothing was written anywhere', () => {
      const squash = lines('the work\n', { file: 'ticket.txt', content: 'another version\n' })
      const target = sha('origin/milestone/1.7.0')
      const rewriting = open(['feature/42-thing-1.7.0'])

      const picked = rewriting.cherryPick({ branch: 'feature/42-thing-1.7.0', onto: target, commits: [squash] })

      expect(picked).toEqual({ kind: 'conflict', files: ['ticket.txt'], commit: squash, subject: 'chore: ticket.txt' })
      expect(existsSync(path.join(rewriting.dir, 'repo', '.git', 'CHERRY_PICK_HEAD'))).toBe(false)
      expect(rewriting.tip('feature/42-thing-1.7.0')).toBe(target)
      expect(originGit(['for-each-ref', 'refs/heads/feature/42-thing-1.7.0'])).toBe('')
    })

    it('says an empty pick is a failure rather than a conflict: the change is there already', () => {
      const squash = lines()
      git(['checkout', '-q', 'milestone/1.7.0'])
      fixture.repo.commit('ticket.txt', 'the work\n')
      git(['push', '-q', 'origin', 'milestone/1.7.0'])
      git(['checkout', '-q', 'develop'])
      git(['fetch', '-q', 'origin'])
      const rewriting = open(['feature/42-thing-1.7.0'])

      const picked = rewriting.cherryPick({ branch: 'feature/42-thing-1.7.0', onto: sha('origin/milestone/1.7.0'), commits: [squash] })

      expect(picked).toMatchObject({ kind: 'failed' })
      expect(existsSync(path.join(rewriting.dir, 'repo', '.git', 'CHERRY_PICK_HEAD'))).toBe(false)
    })

    it('stays usable after a conflict, and never touches the checkout or its branches', () => {
      const squash = lines('the work\n', { file: 'ticket.txt', content: 'another version\n' })
      const before = heads()
      const rewriting = open(['feature/42-thing-1.7.0'])

      expect(rewriting.cherryPick({ branch: 'feature/42-thing-1.7.0', onto: sha('origin/milestone/1.7.0'), commits: [squash] }).kind).toBe('conflict')
      expect(rewriting.cherryPick({ branch: 'feature/42-thing-1.7.0', onto: sha('origin/milestone/1.7.0'), commits: [squash] }).kind).toBe('conflict')

      expect(heads()).toBe(before)
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('develop')
      expect(git(['status', '--porcelain'])).toBe('')
    })

    it('refuses what is not a full commit name, no commit at all, and a branch the policy does not list', () => {
      const squash = lines()
      const target = sha('origin/milestone/1.7.0')
      const rewriting = open(['feature/42-thing-1.7.0'])

      expect(rewriting.cherryPick({ branch: 'feature/42-thing-1.7.0', onto: 'origin/milestone/1.7.0', commits: [squash] })).toMatchObject({ kind: 'failed' })
      expect(rewriting.cherryPick({ branch: 'feature/42-thing-1.7.0', onto: target, commits: ['HEAD'] })).toMatchObject({ kind: 'failed' })
      expect(rewriting.cherryPick({ branch: 'feature/42-thing-1.7.0', onto: target, commits: [] })).toEqual({ kind: 'failed', message: 'There is no commit to apply.' })
      expect(rewriting.cherryPick({ branch: 'feature/43-other', onto: target, commits: [squash] })).toMatchObject({ kind: 'failed' })
    })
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
    it('pushes a line and its tickets together, each under its lease, and moves no remote-tracking ref but the ones of what it pushed', () => {
      const { base } = train()
      const line = sha('origin/milestone/1.7.0')
      const ticket = sha('origin/feature/1-x')
      const trackingRefs = (): Record<string, string> =>
        Object.fromEntries(
          git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin'])
            .split('\n')
            .map((row) => row.split(' ') as [string, string])
        )
      const tracking = trackingRefs()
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
      // The push goes to a URL, and whether git then also moves the remote-tracking ref of a branch it pushed depends on its version: the git of
      // the CI (2.56) does when the URL is the one of a configured remote, the ones before do not. Either way the ref is left where it was or put on
      // the commit that was pushed (which the caller's fetch would do), and no other ref of the remote moves, none appears and none goes.
      const after = trackingRefs()
      expect(Object.keys(after).sort()).toEqual(Object.keys(tracking).sort())
      const pushedTips: Record<string, string> = { 'refs/remotes/origin/milestone/1.7.0': lineTip, 'refs/remotes/origin/feature/1-x': ticketTip }
      for (const [ref, was] of Object.entries(tracking)) {
        expect([was, pushedTips[ref]].filter((value) => value !== undefined)).toContain(after[ref])
      }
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
      const read = sha('origin/milestone/1.7.0')
      rewriting.seed('milestone/1.7.0', read)
      const merged = rewriting.merge({ branch: 'milestone/1.7.0', from: sha('origin/develop'), message: 'merge' })
      const tip = merged.kind === 'ok' ? merged.tip : ''

      expect(rewriting.pushFastForward([{ branch: 'milestone/1.7.0', sha: tip, expected: read }])).toEqual({ ok: true })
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
      const refused = rewriting.pushFastForward([{ branch: 'milestone/1.7.0', sha: again.kind === 'ok' ? again.tip : '', expected: tip }])
      expect(refused.ok).toBe(false)
    })

    // #1438 — the lease of a merge: even a push git would accept as a fast-forward is refused when the line is not where it was read
    it('refuses to push a merge onto a line that moved since it was read, even when the push would be a fast-forward', () => {
      git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
      fixture.repo.commit('m17.txt')
      git(['push', '-q', 'origin', 'milestone/1.7.0'])
      git(['checkout', '-q', 'develop'])
      fixture.repo.commit('fix.txt')
      git(['push', '-q', 'origin', 'develop'])
      git(['fetch', '-q', 'origin'])
      const rewriting = open(['milestone/1.7.0'])
      const read = sha('origin/milestone/1.7.0')
      rewriting.seed('milestone/1.7.0', read)
      const merged = rewriting.merge({ branch: 'milestone/1.7.0', from: sha('origin/develop'), message: 'merge' })
      const tip = merged.kind === 'ok' ? merged.tip : ''
      // somebody moves the line meanwhile, to a commit the merge holds (the other parent): the push stays a fast-forward, and only the lease says it moved
      const develop = sha('origin/develop')
      git(['push', '-q', '--force', 'origin', `${develop}:refs/heads/milestone/1.7.0`])
      // the merge commit lives in the scratch repository: develop is its second parent, so the push of it onto develop is a fast-forward
      expect(() => execFileSync('git', ['merge-base', '--is-ancestor', develop, tip], { cwd: path.join(rewriting.dir, 'repo'), env: fixture.env })).not.toThrow()

      const refused = rewriting.pushFastForward([{ branch: 'milestone/1.7.0', sha: tip, expected: read }])

      expect(refused).toMatchObject({ ok: false, kind: 'lease' })
      expect(originGit(['rev-parse', 'refs/heads/milestone/1.7.0'])).toBe(develop)
    })

    // #1439 — a branch is created with the work of a ticket applied again, only if nobody has made it meanwhile, and nothing else on origin moves
    describe('a new branch', () => {
      const prepared = (): { rewriting: RewriteSession; tip: string } => {
        git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
        fixture.repo.commit('m17.txt')
        git(['push', '-q', 'origin', 'milestone/1.7.0'])
        git(['checkout', '-q', '-b', 'milestone/1.8.0', 'develop'])
        const squash = fixture.repo.commit('ticket.txt')
        git(['push', '-q', 'origin', 'milestone/1.8.0'])
        git(['checkout', '-q', 'develop'])
        git(['fetch', '-q', 'origin'])
        const rewriting = open(['feature/42-thing-1.7.0'])
        const picked = rewriting.cherryPick({ branch: 'feature/42-thing-1.7.0', onto: sha('origin/milestone/1.7.0'), commits: [squash] })
        return { rewriting, tip: picked.kind === 'ok' ? picked.tip : '' }
      }

      it('creates the branch on origin at the commit of the scratch repository, touches no other ref, and leaves the objects on origin for real', () => {
        const { rewriting, tip } = prepared()
        const others = originGit(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])

        expect(rewriting.pushNewBranch({ branch: 'feature/42-thing-1.7.0', sha: tip })).toEqual({ ok: true })

        expect(originGit(['rev-parse', 'refs/heads/feature/42-thing-1.7.0'])).toBe(tip)
        expect(originGit(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])).toBe(`${others}\nrefs/heads/feature/42-thing-1.7.0 ${tip}`.split('\n').sort().join('\n'))
        rewriting.close()
        expect(originGit(['cat-file', '-t', tip])).toBe('commit')
        expect(originGit(['fsck', '--connectivity-only', '--no-dangling'])).not.toContain('missing')
      })

      it('refuses, with the lease, a branch that somebody created since it was read, and changes nothing on origin', () => {
        const { rewriting, tip } = prepared()
        beforePush = () => {
          git(['push', '-q', 'origin', 'develop:refs/heads/feature/42-thing-1.7.0'])
        }

        const pushed = rewriting.pushNewBranch({ branch: 'feature/42-thing-1.7.0', sha: tip })

        expect(pushed).toMatchObject({ ok: false, kind: 'lease' })
        expect(originGit(['rev-parse', 'refs/heads/feature/42-thing-1.7.0'])).toBe(sha('develop'))
      })

      it('refuses a branch the policy forbids, and runs no git for it', () => {
        const { rewriting, tip } = prepared()
        let asked = 0
        beforePush = () => (asked += 1)

        for (const branch of ['develop', 'master', 'rc-1.6.0', 'milestone/1.7.0']) {
          expect(rewriting.pushNewBranch({ branch, sha: tip })).toMatchObject({ ok: false, kind: 'failed' })
        }

        expect(asked).toBe(0)
        expect(originGit(['rev-parse', 'refs/heads/develop'])).toBe(sha('origin/develop'))
      })
    })

    // #1440 — `line land` deletes a line once it is on the working branch, from the checkout and under the lease of the commit it checked
    describe('the deletion of a line', () => {
      const deletable = (): { tip: string; policy: RewritePolicy } => {
        git(['checkout', '-q', '-b', 'milestone/1.7.0', 'develop'])
        const tip = fixture.repo.commit('seven.txt')
        git(['push', '-q', 'origin', 'milestone/1.7.0'])
        git(['checkout', '-q', 'develop'])
        git(['fetch', '-q', 'origin'])
        return { tip, policy: policyOf(['milestone/1.7.0']) }
      }
      const refs = (): string => originGit(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])

      it('deletes the line on origin and no other ref, without a scratch repository and without moving the checkout', () => {
        const { tip, policy } = deletable()
        const before = refs()
        const local = heads()

        expect(deleteBranchOnOrigin(fixture.dir, { branch: 'milestone/1.7.0', expected: tip }, policy, { env: fixture.env })).toEqual({ ok: true })

        expect(refs()).toBe(
          before
            .split('\n')
            .filter((line) => !line.startsWith('refs/heads/milestone/1.7.0 '))
            .join('\n')
        )
        expect(heads()).toBe(local)
        expect(git(['branch', '--show-current'])).toBe('develop')
        expect(scratchLeft()).toEqual([])
      })

      it('refuses, with the lease, a line that moved since it was checked, and deletes nothing', () => {
        const { tip, policy } = deletable()
        let asked = ''
        const moved = (branch: string): void => {
          asked = branch
          git(['checkout', '-q', '--detach', 'origin/milestone/1.7.0'])
          fixture.repo.commit('late.txt')
          git(['push', '-q', 'origin', 'HEAD:refs/heads/milestone/1.7.0'])
          git(['checkout', '-q', 'develop'])
        }

        const result = deleteBranchOnOrigin(fixture.dir, { branch: 'milestone/1.7.0', expected: tip }, policy, { env: fixture.env, beforePush: moved })

        expect(asked).toBe('milestone/1.7.0')
        expect(result).toMatchObject({ ok: false, kind: 'lease' })
        expect(originGit(['rev-parse', 'refs/heads/milestone/1.7.0'])).not.toBe(tip)
      })

      it('says a line that is gone already is a failure of the lease, not a deletion', () => {
        const { tip, policy } = deletable()
        git(['push', '-q', 'origin', '--delete', 'milestone/1.7.0'])

        expect(deleteBranchOnOrigin(fixture.dir, { branch: 'milestone/1.7.0', expected: tip }, policy, { env: fixture.env })).toMatchObject({ ok: false })
      })

      it('refuses a branch the policy forbids, and runs no git for it', () => {
        const { tip } = deletable()
        let asked = 0
        const before = refs()

        for (const branch of ['develop', 'master', 'rc-1.6.0', 'milestone/1.7.0']) {
          const result = deleteBranchOnOrigin(fixture.dir, { branch, expected: tip }, policyOf([]), { env: fixture.env, beforePush: () => (asked += 1) })
          expect(result).toMatchObject({ ok: false, kind: 'failed' })
        }

        expect(asked).toBe(0)
        expect(refs()).toBe(before)
      })

      it('reports a rule of origin that refuses the deletion, with its words', () => {
        const { tip, policy } = deletable()
        const hook = path.join(fixture.repo.originDir, 'hooks', 'pre-receive')
        mkdirSync(path.dirname(hook), { recursive: true })
        writeFileSync(hook, '#!/bin/sh\necho "error: GH013: Cannot delete this protected ref." >&2\nexit 1\n')
        chmodSync(hook, 0o755)

        const result = deleteBranchOnOrigin(fixture.dir, { branch: 'milestone/1.7.0', expected: tip }, policy, { env: fixture.env })

        expect(result).toMatchObject({ ok: false, kind: 'rejected' })
        expect(result.ok ? '' : result.message).toContain('Cannot delete this protected ref')
        expect(originGit(['rev-parse', 'refs/heads/milestone/1.7.0'])).toBe(tip)
      })

      it('refuses a repository with no origin', () => {
        const { tip, policy } = deletable()
        git(['remote', 'remove', 'origin'])

        expect(deleteBranchOnOrigin(fixture.dir, { branch: 'milestone/1.7.0', expected: tip }, policy, { env: fixture.env })).toMatchObject({ ok: false, kind: 'failed' })
      })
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
    /** The repository the marker names: the common git directory, the same from the checkout and from each of its worktrees. */
    const repository = (): string => realpathSync(path.join(fixture.dir, '.git'))

    it('prunes the scratch directories of this repository whose process is gone, and their temporary refs, and nothing else', () => {
      const dead = leftover('dead', { repository: repository(), pid: 2 ** 22 + 12345, createdAt: Date.now() })
      const old = leftover('old', { repository: repository(), pid: process.pid, createdAt: Date.now() - 2 * 24 * 60 * 60 * 1000 })
      const running = leftover('running', { repository: repository(), pid: process.pid, createdAt: Date.now() })
      const foreign = leftover('foreign', { repository: '/Users/me/other-project/.git', pid: 2 ** 22 + 12345, createdAt: Date.now() })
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

    // #1438 S3 — the default branch is never rewritten, and a clone that never recorded one asks origin rather than guess
    it('asks origin for its default branch when this clone has not recorded one, and says nothing when origin cannot answer', () => {
      expect(readDefaultBranchFromOrigin(fixture.dir, { env: fixture.env })).toBe('develop')
      expect(resolveDefaultBranch(fixture.dir, { env: fixture.env })).toBe('develop')

      git(['remote', 'set-head', 'origin', 'develop'])
      expect(resolveDefaultBranch(fixture.dir, { env: fixture.env })).toBe('develop')

      git(['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD'])
      git(['remote', 'set-url', 'origin', path.join(temp, 'no-such-origin.git')])
      expect(readDefaultBranchFromOrigin(fixture.dir, { env: fixture.env })).toBeNull()
      expect(resolveDefaultBranch(fixture.dir, { env: fixture.env })).toBeNull()
    })

    // #1438 P5 — the leaves of a stack in one call, not one call per pair of tickets
    it('tells the leaves of a stack from the branches under them, in one call', () => {
      train()
      const tips = ['feature/1-x', 'feature/3-y', 'feature/2-old'].map((head) => sha(`origin/${head}`))

      const leaves = independentOf(fixture.dir, tips, { env: fixture.env })

      expect(leaves).toEqual(new Set([sha('origin/feature/3-y'), sha('origin/feature/2-old')]))
      expect(independentOf(fixture.dir, [], { env: fixture.env })).toEqual(new Set())
      expect(independentOf(fixture.dir, ['not-a-commit'], { env: fixture.env })).toBeNull()
    })

    // #1438 L2 — the commit a ticket was built on is found in the reflog of the line it follows, after the line was rewritten
    it('finds the commit a branch was built on in the reflog of the line that was rewritten since', () => {
      const first = commitOn('milestone/1.7.0', 'm1.txt', 'develop')
      const ticket = commitOn('feature/1-x', 't1.txt', 'milestone/1.7.0')
      git(['fetch', '-q', 'origin'])
      // develop moves, the line is rebased onto it and forced: this clone sees the new line, and its reflog keeps the old one
      fixture.repo.commit('fix.txt')
      git(['push', '-q', 'origin', 'develop'])
      git(['checkout', '-q', 'milestone/1.7.0'])
      git(['rebase', '-q', 'develop'])
      git(['push', '-q', '--force', 'origin', 'milestone/1.7.0'])
      git(['checkout', '-q', 'develop'])
      git(['fetch', '-q', 'origin'])

      expect(sha('origin/milestone/1.7.0')).not.toBe(first)
      expect(forkPointOf(fixture.dir, 'refs/remotes/origin/milestone/1.7.0', ticket, { env: fixture.env })).toBe(first)
      // a branch the line never held has no fork point, and a ref that is not one says nothing
      expect(forkPointOf(fixture.dir, 'refs/remotes/origin/milestone/1.7.0', sha('origin/develop'), { env: fixture.env })).toBeNull()
      expect(forkPointOf(fixture.dir, 'refs/remotes/origin/no-such-line', ticket, { env: fixture.env })).toBeNull()
    })
  })

  // #1438 L5 — a worktree in the middle of a rebase has a detached HEAD, and its branch is somebody's work in progress: it is read as that branch
  describe('a worktree in the middle of a rebase', () => {
    const ticketInConflict = (): string => {
      git(['checkout', '-q', '-b', 'feature/5-w', 'develop'])
      fixture.repo.commit('a.txt', 'ticket\n')
      git(['push', '-q', 'origin', 'feature/5-w'])
      git(['checkout', '-q', 'develop'])
      fixture.repo.commit('a.txt', 'develop\n')
      git(['push', '-q', 'origin', 'develop'])
      return fixture.repo.addWorktree('feature/5-w')
    }
    const rebaseStops = (worktree: string, args: string[]): void => {
      expect(() => git(args, worktree)).toThrow()
    }

    it.each([
      ['the merge backend', ['rebase', 'develop'], 'rebase-merge'],
      ['the apply backend', ['rebase', '--apply', 'develop'], 'rebase-apply']
    ])('reads the branch a worktree is rebasing with %s, where git itself says detached', (_name, args, directory) => {
      const worktree = ticketInConflict()
      expect(readWorktrees(fixture.dir, { env: fixture.env })).toContainEqual({ path: worktree, branch: 'feature/5-w' })

      rebaseStops(worktree, args)

      expect(git(['worktree', 'list', '--porcelain'])).toContain('detached')
      expect(existsSync(path.join(git(['rev-parse', '--absolute-git-dir'], worktree), directory))).toBe(true)
      expect(readWorktrees(fixture.dir, { env: fixture.env })).toContainEqual({ path: worktree, branch: 'feature/5-w' })
    })

    it('leaves a detached worktree that is not rebasing with no branch', () => {
      git(['checkout', '-q', '-b', 'feature/6-d', 'develop'])
      git(['checkout', '-q', 'develop'])
      const worktree = fixture.repo.addWorktree('feature/6-d')
      git(['checkout', '-q', '--detach'], worktree)

      expect(readWorktrees(fixture.dir, { env: fixture.env })).toContainEqual({ path: worktree, branch: null })
    })
  })

  // #1438 P1 — nothing of the user's own configuration changes what a rebase of a line does
  describe('what the scratch repository reads of the machine', () => {
    const globalConfigWithSigner = (): string => {
      const file = path.join(temp, 'global-gitconfig')
      writeFileSync(file, ['[commit]', '\tgpgsign = true', '[tag]', '\tgpgsign = true', '[gpg]', `\tprogram = ${path.join(temp, 'no-such-signer')}`, ''].join('\n'))
      return file
    }

    it('does not sign the commits it replays, even when the global configuration signs every commit with a signer that fails', () => {
      const { base } = train()
      const env = { ...fixture.env, GIT_CONFIG_GLOBAL: globalConfigWithSigner() }
      // the signer is real trouble: a commit of the checkout itself is refused with this configuration
      expect(() => execFileSync('git', ['commit', '--allow-empty', '-m', 'chore: signed'], { cwd: fixture.dir, env, encoding: 'utf8', stdio: 'pipe' })).toThrow()
      const opened = openRewriteSession({ projectRoot: fixture.dir, env, policy: policyOf(['milestone/1.7.0']), tempRoot: temp })
      if (!opened.ok) throw new Error(opened.error)
      session = opened.session
      const line = sha('origin/milestone/1.7.0')
      session.seed('milestone/1.7.0', line)

      const rebased = session.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop'), upstream: base })

      expect(rebased.kind).toBe('ok')
      const tipOf = rebased.kind === 'ok' ? rebased.tip : ''
      const raw = execFileSync('git', ['cat-file', '-p', tipOf], { cwd: path.join(session.dir, 'repo'), env: fixture.env, encoding: 'utf8' })
      expect(raw).not.toContain('gpgsig')
    })

    it('reports a rebase that stops with no file in conflict as a failure with the words of git, not as a conflict', () => {
      train()
      // no identity anywhere: git refuses to make the commits it replays, and the rebase stops with nothing to resolve
      const env = sandboxGitEnv(process.env, { identity: false })
      const opened = openRewriteSession({ projectRoot: fixture.dir, env, policy: policyOf(['milestone/1.7.0']), tempRoot: temp })
      if (!opened.ok) throw new Error(opened.error)
      session = opened.session
      session.seed('milestone/1.7.0', sha('origin/milestone/1.7.0'))

      const rebased = session.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop') })

      expect(rebased).toMatchObject({ kind: 'failed', message: expect.stringMatching(/identity|email|name|stopped/i) })
      expect(existsSync(path.join(session.dir, 'repo', '.git', 'rebase-merge'))).toBe(false)
    })

    it('says nothing about a signer it does not know when a rule of origin refuses the push for another reason', () => {
      train()
      const hook = path.join(fixture.repo.originDir, 'hooks', 'pre-receive')
      writeFileSync(hook, '#!/bin/sh\necho "no thanks" >&2\nexit 1\n')
      chmodSync(hook, 0o755)
      const rewriting = open(['milestone/1.7.0'])
      rewriting.seed('milestone/1.7.0', sha('origin/milestone/1.7.0'))
      const rebased = rewriting.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop'), upstream: sha('origin/develop~1') })
      const tip = rebased.kind === 'ok' ? rebased.tip : ''

      const refused = rewriting.pushLeases([{ branch: 'milestone/1.7.0', sha: tip, expected: sha('origin/milestone/1.7.0') }])

      expect(refused).toMatchObject({ ok: false, message: expect.stringContaining('no thanks') })
      expect(refused.ok ? '' : refused.message).not.toContain('are not signed')
    })

    it('names the signature when a rule of origin refuses the commits for want of one', () => {
      train()
      const hook = path.join(fixture.repo.originDir, 'hooks', 'pre-receive')
      writeFileSync(hook, '#!/bin/sh\necho "GH013: commits must have verified signatures" >&2\nexit 1\n')
      chmodSync(hook, 0o755)
      const rewriting = open(['milestone/1.7.0'])
      rewriting.seed('milestone/1.7.0', sha('origin/milestone/1.7.0'))
      const rebased = rewriting.rebase({ branch: 'milestone/1.7.0', onto: sha('origin/develop'), upstream: sha('origin/develop~1') })
      const tip = rebased.kind === 'ok' ? rebased.tip : ''

      const refused = rewriting.pushLeases([{ branch: 'milestone/1.7.0', sha: tip, expected: sha('origin/milestone/1.7.0') }])

      expect(refused).toMatchObject({ ok: false, message: expect.stringContaining('the commits a sync replays are not signed') })
    })
  })

  // #1438 S5, S6 — the marker of a run, and a push URL that git would read as an option
  describe('the scratch directory of a run', () => {
    it('holds a marker that names the repository (its common git directory) and the process, from the first moment', () => {
      const rewriting = open([])
      const marker = JSON.parse(readFileSync(path.join(rewriting.dir, 'sf-line-sync.json'), 'utf8')) as Record<string, unknown>

      expect(marker).toMatchObject({ repository: realpathSync(path.join(fixture.dir, '.git')), projectRoot: fixture.dir, pid: process.pid })
    })

    it('is the same for a worktree of the repository as for the checkout, so that a run killed in one is pruned from the other', () => {
      git(['checkout', '-q', '-b', 'feature/7-z', 'develop'])
      git(['checkout', '-q', 'develop'])
      const worktree = fixture.repo.addWorktree('feature/7-z')
      const dead = path.join(temp, `${SCRATCH_DIRECTORY_PREFIX}dead`)
      mkdirSync(path.join(dead, 'repo'), { recursive: true })
      writeFileSync(path.join(dead, 'sf-line-sync.json'), JSON.stringify({ repository: realpathSync(path.join(fixture.dir, '.git')), pid: 2 ** 22 + 12345, createdAt: Date.now() }))

      pruneStaleRewrites(worktree, { tempRoot: temp, env: fixture.env })

      expect(existsSync(dead)).toBe(false)
    })

    it('refuses to open a session when the URL origin pushes to starts with "-", and leaves no scratch directory', () => {
      git(['config', 'remote.origin.url', '--receive-pack=touch /tmp/sf-line-sync-should-not-exist'])

      const opened = openRewriteSession({ projectRoot: fixture.dir, env: fixture.env, policy: policyOf([]), tempRoot: temp })

      expect(opened).toMatchObject({ ok: false, error: expect.stringContaining('starts with "-"') })
      expect(scratchLeft()).toEqual([])
      expect(existsSync('/tmp/sf-line-sync-should-not-exist')).toBe(false)
    })
  })
})
