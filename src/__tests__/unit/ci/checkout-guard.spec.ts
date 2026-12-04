import { mkdtemp, mkdir, realpath, rm, symlink, unlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { execFileSync } from '../../helpers/bounded-child'

const REPO_ROOT = resolve(__dirname, '../../../..')

interface CheckoutSnapshot {
  root: string
  head: string
  files: Record<string, string | null>
}

// jest.checkout-guard.js is plain CommonJS for the global hooks, which Jest loads untransformed.
const guard = require(join(REPO_ROOT, 'jest.checkout-guard.js')) as {
  snapshotCheckout: (root: string) => CheckoutSnapshot | undefined
  changedSince: (snapshot: CheckoutSnapshot | undefined) => string[]
  changedCheckoutMessage: (root: string, changed: string[]) => string
}
const config = require(join(REPO_ROOT, 'jest.config.js')) as { globalSetup?: string; globalTeardown?: string }

// #1382: a local CI run removed the SRS hook from the tracked `.claude/settings.json` of the checkout it ran
// from, and every job stayed green. The global hooks of the Jest config now fail a run that changes a tracked file.
describe('the checkout guard of the test run (#1382)', () => {
  it('records the checkout before the run and compares it after, for every project', () => {
    expect(config.globalSetup).toBe('<rootDir>/jest.global-setup.js')
    expect(config.globalTeardown).toBe('<rootDir>/jest.global-teardown.js')
  })

  it('starts a spec file in a scratch directory of the run, so a command left running cannot write into the checkout', async () => {
    const cwd = await realpath(process.cwd())
    expect(cwd.startsWith(await realpath(REPO_ROOT))).toBe(false)
    expect(cwd.startsWith(await realpath(process.env.SF_SPEC_SCRATCH_DIR ?? ''))).toBe(true)
  })

  describe('on a Git checkout', () => {
    let root: string
    // A commit hook exports GIT_DIR and GIT_INDEX_FILE: the throwaway repository must not inherit them.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, env, stdio: 'pipe' })
    const write = (path: string, content: string) => writeFile(join(root, path), content)

    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'sf-checkout-guard-')))
      git('init', '-q', '-b', 'main')
      await mkdir(join(root, '.claude'))
      await write('.claude/settings.json', '{ "hooks": {} }\n')
      await write('README.md', 'readme\n')
      await write('notes.md', 'notes\n')
      git('add', '.')
      git('commit', '-q', '-m', 'first')
    })

    afterEach(async () => rm(root, { recursive: true, force: true }))

    it('reports nothing when the run leaves the tracked files alone', async () => {
      const snapshot = guard.snapshotCheckout(root)
      await write('untracked.txt', 'a file the run created and git does not track\n')
      expect(guard.changedSince(snapshot)).toEqual([])
    })

    it('names a tracked file the run rewrote, created or deleted', async () => {
      const snapshot = guard.snapshotCheckout(root)
      await write('.claude/settings.json', '{\n  "hooks": {}\n}\n')
      await unlink(join(root, 'notes.md'))
      expect(guard.changedSince(snapshot)).toEqual(['.claude/settings.json', 'notes.md'])
    })

    it('leaves out work in progress the run did not touch, and names it when the run changed it again', async () => {
      await write('README.md', 'the developer is editing this\n')
      const snapshot = guard.snapshotCheckout(root)
      expect(guard.changedSince(snapshot)).toEqual([])

      await write('README.md', 'a spec wrote here\n')
      expect(guard.changedSince(snapshot)).toEqual(['README.md'])
    })

    it('names a file the run put back to HEAD while it was being edited, since the edit is lost', async () => {
      await write('README.md', 'the developer is editing this\n')
      const snapshot = guard.snapshotCheckout(root)
      await write('README.md', 'readme\n')
      expect(guard.changedSince(snapshot)).toEqual(['README.md'])
    })

    it('does not count a commit made during the run', async () => {
      await write('README.md', 'work in progress\n')
      const snapshot = guard.snapshotCheckout(root)
      git('commit', '-q', '-am', 'second')
      expect(guard.changedSince(snapshot)).toEqual([])
    })

    it('compares a tracked symbolic link by what it holds', async () => {
      await symlink('README.md', join(root, 'link.md'))
      git('add', 'link.md')
      git('commit', '-q', '-m', 'link')
      const snapshot = guard.snapshotCheckout(root)
      expect(guard.changedSince(snapshot)).toEqual([])
      await unlink(join(root, 'link.md'))
      await symlink('notes.md', join(root, 'link.md'))
      expect(guard.changedSince(snapshot)).toEqual(['link.md'])
    })

    it('says which files changed, and how a spec usually comes to write there', () => {
      const message = guard.changedCheckoutMessage(root, ['.claude/settings.json'])
      expect(message).toContain('  - .claude/settings.json')
      expect(message).toContain('process.chdir')
    })
  })

  it('checks nothing outside a Git checkout', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sf-checkout-guard-plain-')))
    try {
      expect(guard.snapshotCheckout(root)).toBeUndefined()
      expect(guard.changedSince(undefined)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
