import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { currentBranch } from '../../../harness/checkout-kind'
import { evaluateToolCall } from '../../../harness/tool-call-guard'
import { lineBranchReaderFor } from '../../../lines/line-branches'
import { execFileSync } from '../../helpers/bounded-child'
import { LINE_MANIFEST } from '../../helpers/line-rewrite-pushes'

// #1473 — a forced push that names no branch goes where the checked-out branch goes, and the guard reads that branch from the `.git` entry of the directory, with
// no `git` process (the hook pays for what it does on every call that reaches Node). These are real repositories, in the temporary directory: nothing here is pushed.

describe('currentBranch', () => {
  let root: string

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'sf-current-branch-')))
    // a hook that runs the suite may export GIT_DIR or GIT_INDEX_FILE: they would point these commands at this repository
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
    const git = (args: string[]): void => {
      execFileSync('git', args, { cwd: root, stdio: 'ignore', env })
    }
    await mkdir(join(root, 'primary'))
    git(['-C', 'primary', 'init', '-q', '-b', 'milestone/1.7.0'])
    await writeFile(join(root, 'primary', 'a.txt'), 'a\n')
    git(['-C', 'primary', 'add', 'a.txt'])
    git(['-C', 'primary', '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'])
    git(['-C', 'primary', 'worktree', 'add', '-q', '-b', 'feature/1473-x', join(root, 'linked')])
    git(['-C', 'primary', 'worktree', 'add', '-q', '--detach', join(root, 'detached')])
    await mkdir(join(root, 'primary', 'src', 'deep'), { recursive: true })
    await mkdir(join(root, 'linked', 'src'), { recursive: true })
    await mkdir(join(root, 'plain'))
    // a submodule-like checkout: a `.git` file that points to a directory with no `HEAD`
    await mkdir(join(root, 'module'))
    await writeFile(join(root, 'module', '.git'), 'gitdir: ../primary/.git/modules/module\n')
    // a repository whose refs are in reftable: its `HEAD` is a stub that names no branch
    await mkdir(join(root, 'reftable', '.git'), { recursive: true })
    await writeFile(join(root, 'reftable', '.git', 'HEAD'), 'ref: refs/heads/.invalid\n')
    // a `.git` file with a relative path, and one with an absolute path
    await mkdir(join(root, 'relative'))
    await writeFile(join(root, 'relative', '.git'), 'gitdir: ../primary/.git/worktrees/linked\n')
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('reads the branch of a checkout, from any directory inside it', () => {
    expect(currentBranch(join(root, 'primary'))).toBe('milestone/1.7.0')
    expect(currentBranch(join(root, 'primary', 'src', 'deep'))).toBe('milestone/1.7.0')
  })

  it('reads the branch of a linked worktree, which has a `.git` file that points into the Git directory of the clone', () => {
    expect(currentBranch(join(root, 'linked'))).toBe('feature/1473-x')
    expect(currentBranch(join(root, 'linked', 'src'))).toBe('feature/1473-x')
  })

  it('follows a `.git` file that names its Git directory with a relative path', () => {
    expect(currentBranch(join(root, 'relative'))).toBe('feature/1473-x')
  })

  it('tells nothing for a detached HEAD, which is also what a rebase in the middle leaves', () => {
    expect(currentBranch(join(root, 'detached'))).toBeUndefined()
  })

  it('tells nothing outside a checkout, for a `.git` entry it cannot read, and for the stub of reftable', () => {
    expect(currentBranch(join(root, 'plain'))).toBeUndefined()
    expect(currentBranch(join(root, 'module'))).toBeUndefined()
    expect(currentBranch(join(root, 'reftable'))).toBeUndefined()
    expect(currentBranch(join(root, 'does-not-exist'))).toBeUndefined()
  })

  it('reads a branch the checkout changed to after the call began, not a copy', () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
    execFileSync('git', ['-C', join(root, 'primary'), 'checkout', '-q', '-b', 'stream/skylode'], { stdio: 'ignore', env })
    expect(currentBranch(join(root, 'primary'))).toBe('stream/skylode')
  })

  describe('drives the line rewrite rule on real checkouts', () => {
    const lineBranchOf = lineBranchReaderFor(LINE_MANIFEST)
    const refuses = (command: string, cwd: string): boolean =>
      evaluateToolCall({ host: 'claude-code', toolName: 'Bash', command, cwd, agentId: 'agent-a1', shellShape: 'off', workingBranch: 'develop', lineBranchOf, currentBranchOf: currentBranch })
        ?.rule === 'line-rewrite'

    it('refuses a forced push of the line that is checked out, and keeps the force of the ticket branch', () => {
      expect(refuses('git push --force-with-lease', join(root, 'primary', 'src'))).toBe(true)
      expect(refuses('git push -f origin HEAD', join(root, 'primary'))).toBe(true)
      expect(refuses('git push --force-with-lease', join(root, 'linked'))).toBe(false)
      expect(refuses('git push -f origin HEAD', join(root, 'linked', 'src'))).toBe(false)
    })

    it('reads the checkout a `git -C` and a `cd` lead to', () => {
      expect(refuses(`git -C ${join(root, 'primary')} push --force`, join(root, 'linked'))).toBe(true)
      expect(refuses(`cd ${join(root, 'primary')} && git push --force`, join(root, 'linked'))).toBe(true)
      expect(refuses(`git -C ${join(root, 'linked')} push --force`, join(root, 'primary'))).toBe(false)
    })

    it('refuses a forced push where the checkout has a detached HEAD, or none', () => {
      expect(refuses('git push --force origin', join(root, 'detached'))).toBe(true)
      expect(refuses('git push --force origin', join(root, 'plain'))).toBe(true)
      expect(refuses('git push --force origin HEAD:feature/1473-x', join(root, 'detached'))).toBe(false)
    })
  })
})
