import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'fs'
import path from 'path'

import { CLONE_CHUNK, FALLBACK_TEXT, prepareWorktreeDependencies, renderDepsResult, WorktreeDepsError, type WorktreeDepsOptions, type WorktreeDepsResult } from '../../../worktree/deps'
import { depsFixture, fakeHost, hiddenLockfile, lockfile, type DepsFixture, type FakeHostOptions } from '../../helpers/worktree-deps-fixture'

// #1454 — `sf worktree deps` on real worktrees: the clone path and its conditions, every way back to `npm ci`, the refusals, and what is
// never touched. `git` is real; `cp` and `npm` are simulated on real files, and their calls are recorded.

const TIMEOUT = 60_000

describe('prepareWorktreeDependencies (#1454)', () => {
  let fixture: DepsFixture

  afterEach(() => fixture?.cleanup())

  const run = (overrides: Partial<WorktreeDepsOptions> = {}, host: FakeHostOptions = {}, start?: string) => {
    const { host: fake, calls, activity } = fakeHost(host)
    const lines: string[] = []
    const result = prepareWorktreeDependencies({ path: start ?? fixture.worktree, force: false, clone: true, ...overrides }, fake, (line) => lines.push(line))
    return { result, calls, lines, activity }
  }
  /** The `cp` call that clones `names` of the primary checkout's node_modules into the worktree's. */
  const cloneCall = (flags: string, names: string[]): string =>
    `cp ${flags} ${[...names.map((name) => path.join(fixture.primary, 'node_modules', name)), path.join(fixture.worktree, 'node_modules')].join(' ')}`
  /** `count` packages more in the primary checkout's node_modules, so that its entries do not fit one `cp`. */
  const addPackages = (count: number) => {
    for (let index = 0; index < count; index++) {
      const directory = path.join(fixture.primary, 'node_modules', `extra-${String(index).padStart(3, '0')}`)
      mkdirSync(directory)
      writeFileSync(path.join(directory, 'package.json'), `{"name":"extra-${index}"}\n`)
    }
  }
  const programs = (calls: { file: string; args: string[] }[]): string[] => calls.filter((call) => call.file !== 'git').map((call) => `${call.file} ${call.args.join(' ')}`)
  const fails = async (promise: Promise<WorktreeDepsResult>): Promise<WorktreeDepsError> => {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(WorktreeDepsError)
    return error as WorktreeDepsError
  }

  describe('the clone path', () => {
    beforeEach(() => {
      fixture = depsFixture()
    })

    it(
      "AC-1: clones the primary checkout's node_modules when the lockfile is identical and the install matches it, and runs no install",
      async () => {
        const { result, calls } = run()
        const done = await result

        expect(done).toMatchObject({ path: 'clone', directories: ['node_modules'], worktree: fixture.worktree, primary: fixture.primary })
        expect(done.reason).toBeUndefined()
        expect(programs(calls)).toEqual([cloneCall('-c -R -P', ['.bin', '.package-lock.json', 'dep-a'])])
        expect(readFileSync(path.join(fixture.worktree, 'node_modules/dep-a/package.json'), 'utf8')).toContain('"dep-a"')
        // directories: node_modules, dep-a, bin, .bin; files: package.json, cli.js, .package-lock.json; links: the shim
        expect(done.count).toEqual({ files: 3, symlinks: 1, directories: 4 })
      },
      TIMEOUT
    )

    it("AC-3: the worktree's node_modules is a directory of its own, and its shims are relative links that resolve inside it", async () => {
      await run().result

      const modules = path.join(fixture.worktree, 'node_modules')
      expect(lstatSync(modules).isDirectory()).toBe(true)
      expect(lstatSync(modules).isSymbolicLink()).toBe(false)
      const shim = path.join(modules, '.bin/dep-a')
      expect(readlinkSync(shim)).toBe('../dep-a/bin/cli.js')
      expect(realpathSync(shim)).toBe(path.join(realpathSync(modules), 'dep-a/bin/cli.js'))
      expect(lstatSync(path.join(modules, '.package-lock.json')).ino).not.toBe(lstatSync(path.join(fixture.primary, 'node_modules/.package-lock.json')).ino)
    })

    it('clones with `cp -R -P --reflink=always` on Linux', async () => {
      const { result, calls } = run({}, { platform: 'linux' })
      await result
      expect(programs(calls)).toEqual([cloneCall('-R -P --reflink=always', ['.bin', '.package-lock.json', 'dep-a'])])
    })

    describe('a node_modules with more entries than one cp clones', () => {
      // .bin, .package-lock.json and dep-a are there already: with the packages added, two full chunks and half of another
      const ENTRIES = 2 * CLONE_CHUNK + CLONE_CHUNK / 2
      beforeEach(() => addPackages(ENTRIES - 3))

      it('shares the entries out among several cp, each entry cloned once, no more of them at the same time than the host allows', async () => {
        const { result, calls, activity } = run({}, { concurrency: 2, cpDelayMs: 20 })
        const done = await result

        const clones = calls.filter((call) => call.file === 'cp')
        expect(done.path).toBe('clone')
        // the entries are .bin, .package-lock.json, dep-a and the extra packages, CLONE_CHUNK to a cp
        expect(clones.map((call) => call.args.length - 4)).toEqual([CLONE_CHUNK, CLONE_CHUNK, CLONE_CHUNK / 2])
        const cloned = clones.flatMap((call) => call.args.slice(3, -1).map((source) => path.basename(source)))
        expect(cloned.sort()).toEqual(readdirSync(path.join(fixture.primary, 'node_modules')).sort())
        expect(clones.every((call) => call.args.at(-1) === path.join(fixture.worktree, 'node_modules'))).toBe(true)
        expect(activity.peak).toBe(2)
        expect(readdirSync(path.join(fixture.worktree, 'node_modules'))).toHaveLength(ENTRIES)
        expect(done.count.files).toBe(3 + ENTRIES - 3)
      })

      it('runs one cp at a time when the host allows one', async () => {
        const { result, activity } = run({}, { concurrency: 1, cpDelayMs: 5 })
        expect((await result).path).toBe('clone')
        expect(activity.peak).toBe(1)
      })

      it('starts no further cp once one failed, waits for the ones running, and installs with nothing left of the clone', async () => {
        const outcome = run({}, { concurrency: 2, cpDelayMs: 20, cp: { code: 1, stderr: 'cp: out of space', after: 1 } })
        const done = await outcome.result

        expect(done).toMatchObject({ path: 'npm-ci', reason: 'clone-failed', detail: 'cp: out of space' })
        // three cp were due: the first copied, the second failed while the first still ran, the third was never started
        expect(outcome.calls.filter((call) => call.file === 'cp')).toHaveLength(2)
        // and no cp is still writing when the helper removes the clone and goes on
        expect(outcome.activity.running).toBe(0)
        expect(existsSync(path.join(fixture.worktree, 'node_modules/dep-a'))).toBe(false)
        expect(existsSync(path.join(fixture.worktree, 'node_modules/extra-000'))).toBe(false)
      })
    })

    it("gives the clone the mode of the primary checkout's node_modules", async () => {
      chmodSync(path.join(fixture.primary, 'node_modules'), 0o750)
      try {
        await run().result
        expect(lstatSync(path.join(fixture.worktree, 'node_modules')).mode & 0o7777).toBe(0o750)
      } finally {
        chmodSync(path.join(fixture.primary, 'node_modules'), 0o755)
      }
    })

    it('finds the worktree from any directory of it', async () => {
      mkdirSync(path.join(fixture.worktree, 'deep/er'), { recursive: true })
      const done = await run({}, {}, path.join(fixture.worktree, 'deep/er')).result
      expect(done.worktree).toBe(fixture.worktree)
      expect(done.path).toBe('clone')
    })

    it('does not mind a package the primary checkout skipped because it is optional', async () => {
      // the fixture's lock has `dep-opt` (optional), which the hidden lockfile of the install leaves out
      expect((await run().result).path).toBe('clone')
    })

    it('clones the node_modules directories of workspace packages that the lockfile names, when the primary checkout has them', async () => {
      fixture.cleanup()
      const lock = lockfile({
        'apps/api': { name: 'api', version: '1.0.0' },
        'apps/api/node_modules/dep-b': { version: '3.0.0', resolved: 'https://registry.npmjs.org/dep-b/-/dep-b-3.0.0.tgz', integrity: 'sha512-cccc' }
      })
      fixture = depsFixture({ lock, files: { 'apps/api/package.json': '{"name":"api","version":"1.0.0"}\n' } })
      mkdirSync(path.join(fixture.primary, 'apps/api/node_modules/dep-b'), { recursive: true })
      writeFileSync(path.join(fixture.primary, 'apps/api/node_modules/dep-b/package.json'), '{"name":"dep-b"}\n')
      // the hidden lockfile of the primary install carries the nested package as well
      writeFileSync(path.join(fixture.primary, 'node_modules/.package-lock.json'), JSON.stringify(hiddenLockfile(lock)))

      const { result, calls } = run()
      const done = await result

      expect(done.directories).toEqual(['node_modules', 'apps/api/node_modules'])
      expect(programs(calls)).toHaveLength(2)
      expect(existsSync(path.join(fixture.worktree, 'apps/api/node_modules/dep-b/package.json'))).toBe(true)
    })

    it('runs the root install, postinstall and prepare scripts that the project declares, in that order, after the clone', async () => {
      fixture.cleanup()
      fixture = depsFixture({ scripts: { prepare: 'husky', postinstall: 'node scripts/setup.js', test: 'jest' } })
      const { result, calls } = run()
      const done = await result

      expect(done.scripts).toEqual(['postinstall', 'prepare'])
      expect(programs(calls).slice(1)).toEqual(['npm run postinstall', 'npm run prepare'])
      expect(calls.filter((call) => call.file === 'npm').every((call) => call.cwd === fixture.worktree)).toBe(true)
    })

    it('keeps the clone and says so when a script of the project fails', async () => {
      fixture.cleanup()
      fixture = depsFixture({ scripts: { prepare: 'husky' } })
      const { result } = run({}, { npm: () => ({ code: 1, stdout: '', stderr: 'husky: not a git repository' }) })

      const error = await fails(result)

      expect(error.code).toBe('script-failed')
      expect(error.message).toContain('npm run prepare failed (exit 1)')
      expect(error.message).toContain('husky: not a git repository')
      expect(existsSync(path.join(fixture.worktree, 'node_modules/dep-a'))).toBe(true)
    })
  })

  describe('AC-2: the way back to npm ci --prefer-offline', () => {
    beforeEach(() => {
      fixture = depsFixture()
    })

    const expectNpmCi = async (outcome: ReturnType<typeof run>, reason: keyof typeof FALLBACK_TEXT) => {
      const done = await outcome.result
      expect(done.path).toBe('npm-ci')
      expect(done.reason).toBe(reason)
      expect(programs(outcome.calls)).toEqual(['npm ci --prefer-offline'])
      expect(existsSync(path.join(fixture.worktree, 'node_modules/installed-by-npm-ci'))).toBe(true)
      return done
    }

    it("installs when the lockfile of the worktree is not the primary checkout's, byte for byte", async () => {
      writeFileSync(path.join(fixture.worktree, 'package-lock.json'), `${JSON.stringify(lockfile({ 'node_modules/dep-a': { version: '1.0.1' } }), null, 2)}\n`)
      await expectNpmCi(run(), 'lockfile-differs')
    })

    it('installs when the lockfile differs by one byte', async () => {
      const file = path.join(fixture.worktree, 'package-lock.json')
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n`)
      await expectNpmCi(run(), 'lockfile-differs')
    })

    it('installs when the primary checkout has no node_modules', async () => {
      fixture.cleanup()
      fixture = depsFixture({ installed: false })
      await expectNpmCi(run(), 'primary-not-installed')
    })

    it("installs when the primary checkout's node_modules was installed from another lockfile (a stale primary)", async () => {
      // the primary was pulled forward and not reinstalled: its tree holds dep-a 0.9.0
      const stale = lockfile({ 'node_modules/dep-a': { version: '0.9.0', resolved: 'https://registry.npmjs.org/dep-a/-/dep-a-0.9.0.tgz', integrity: 'sha512-old' } })
      fixture.writeInstall(fixture.primary, stale)
      const done = await expectNpmCi(run(), 'primary-install-stale')
      expect(done.detail).toBe("node_modules/dep-a is installed with another version than the lockfile's")
    })

    it('installs when a locked package is not installed in the primary checkout (and is not optional)', async () => {
      const missing = hiddenLockfile(fixture.lock)
      delete missing.packages['node_modules/dep-a']
      writeFileSync(path.join(fixture.primary, 'node_modules/.package-lock.json'), JSON.stringify(missing))
      const done = await expectNpmCi(run(), 'primary-install-stale')
      expect(done.detail).toBe('node_modules/dep-a is in the lockfile but not installed')
    })

    it("installs when the primary checkout's node_modules cannot be verified, for want of its hidden lockfile", async () => {
      writeFileSync(path.join(fixture.primary, 'node_modules/.package-lock.json'), 'not json')
      const done = await expectNpmCi(run(), 'primary-install-stale')
      expect(done.detail).toContain('cannot be verified')
    })

    it('installs when the file system cannot clone, and says what it answered', async () => {
      const done = await expectNpmCi(run({}, { canClone: { ok: false, reason: 'the file system is hfs, not apfs' } }), 'clone-unsupported')
      expect(done.detail).toBe('the file system is hfs, not apfs')
    })

    it('installs on a platform that has no copy-on-write `cp`', async () => {
      const done = await expectNpmCi(run({}, { platform: 'win32' }), 'clone-unsupported')
      expect(done.detail).toContain('win32')
    })

    it('installs when told not to clone (--no-clone)', async () => {
      await expectNpmCi(run({ clone: false }), 'clone-disabled')
    })

    it('installs when git has no primary checkout to name (a bare first entry)', async () => {
      await expectNpmCi(
        run({}, { git: (args) => (args[0] === 'worktree' ? { code: 0, stdout: `worktree ${fixture.primary}\nbare\n\nworktree ${fixture.worktree}\nHEAD abc\n`, stderr: '' } : undefined) }),
        'no-primary-checkout'
      )
    })

    it("installs when the worktree's lockfile is not JSON", async () => {
      writeFileSync(path.join(fixture.primary, 'package-lock.json'), 'not json')
      writeFileSync(path.join(fixture.worktree, 'package-lock.json'), 'not json')
      await expectNpmCi(run(), 'lockfile-unreadable')
    })

    it('installs when `cp` fails, and leaves nothing of the half-made clone behind', async () => {
      const outcome = run({}, { cp: { code: 1, stderr: 'cp: node_modules: Operation not supported' } })
      const done = await outcome.result
      expect(done).toMatchObject({ path: 'npm-ci', reason: 'clone-failed', detail: 'cp: node_modules: Operation not supported' })
      expect(programs(outcome.calls).map((call) => call.split(' ')[0])).toEqual(['cp', 'npm'])
      // the only node_modules there is, is the one npm ci made
      expect(existsSync(path.join(fixture.worktree, 'node_modules/dep-a'))).toBe(false)
    })

    it('installs, and removes the clone, when a shim of the clone does not resolve', async () => {
      symlinkSync('../missing/cli.js', path.join(fixture.primary, 'node_modules/.bin/ghost'))
      const outcome = run()
      const done = await outcome.result
      expect(done).toMatchObject({ path: 'npm-ci', reason: 'clone-check-failed', detail: 'node_modules/.bin/ghost does not resolve' })
      expect(existsSync(path.join(fixture.worktree, 'node_modules/dep-a'))).toBe(false)
    })

    it('AC-3: installs, and removes the clone, when it shares a file with the primary checkout (a hard link)', async () => {
      const outcome = run({}, { cp: 'share-a-file' })
      const done = await outcome.result
      expect(done).toMatchObject({ path: 'npm-ci', reason: 'clone-check-failed' })
      expect(done.detail).toContain("is the primary checkout's own file")
      expect(existsSync(path.join(fixture.worktree, 'node_modules/dep-a'))).toBe(false)
    })

    it('says why in the lines it prints', async () => {
      const done = await run({ clone: false }).result
      expect(renderDepsResult(done)).toContain('path:        npm ci --prefer-offline (cloning was turned off (--no-clone))')
    })

    it("fails with the end of npm's output when npm ci fails", async () => {
      const error = await fails(run({ clone: false }, { npm: () => ({ code: 1, stdout: '', stderr: 'npm ERR! code EUSAGE\nnpm ERR! lock out of sync' }) }).result)
      expect(error.code).toBe('install-failed')
      expect(error.message).toContain('npm ci --prefer-offline failed (exit 1)')
      expect(error.message).toContain('lock out of sync')
    })
  })

  describe("unsafe links in the primary checkout's node_modules", () => {
    beforeEach(() => {
      fixture = depsFixture()
    })

    it('AC-3: installs, and clones nothing, when a link points absolutely into the primary checkout', async () => {
      symlinkSync(path.join(fixture.primary, 'node_modules/dep-a'), path.join(fixture.primary, 'node_modules/alias'))
      const outcome = run()
      const done = await outcome.result
      expect(done.path).toBe('npm-ci')
      expect(done.reason).toBe('unsafe-symlink')
      expect(done.detail).toContain('alias ->')
      expect(done.detail).toContain('(into the primary checkout)')
      expect(programs(outcome.calls)).toEqual(['npm ci --prefer-offline'])
    })

    it('installs when a relative link would leave the worktree once cloned (a file: dependency)', async () => {
      symlinkSync('../../sibling', path.join(fixture.primary, 'node_modules/sibling'))
      const done = await run().result
      expect(done).toMatchObject({ path: 'npm-ci', reason: 'unsafe-symlink' })
      expect(done.detail).toContain('(leaves the worktree)')
    })

    it("clones when a link points absolutely to somewhere outside the primary checkout: it ties the worktree to nothing of the primary's", async () => {
      symlinkSync(path.join(fixture.root, 'elsewhere'), path.join(fixture.primary, 'node_modules/elsewhere'))
      expect((await run().result).path).toBe('clone')
    })
  })

  describe('refusals', () => {
    beforeEach(() => {
      fixture = depsFixture()
    })

    it('AC-3: refuses to run in the primary checkout, and writes nothing there', async () => {
      const outcome = run({}, {}, fixture.primary)
      const error = await fails(outcome.result)
      expect(error.code).toBe('primary-checkout')
      expect(error.message).toContain('primary checkout')
      expect(programs(outcome.calls)).toEqual([])
      expect(existsSync(path.join(fixture.primary, 'node_modules/installed-by-npm-ci'))).toBe(false)
    })

    it('refuses a directory of the primary checkout as well', async () => {
      mkdirSync(path.join(fixture.primary, 'sub'))
      expect((await fails(run({}, {}, path.join(fixture.primary, 'sub')).result)).code).toBe('primary-checkout')
    })

    it('refuses a directory that is not in a Git work tree', async () => {
      mkdirSync(path.join(fixture.root, 'plain'))
      const error = await fails(run({}, {}, path.join(fixture.root, 'plain')).result)
      expect(error.code).toBe('not-a-worktree')
    })

    it('refuses a path that does not exist', async () => {
      expect((await fails(run({}, {}, path.join(fixture.root, 'nowhere')).result)).code).toBe('not-a-worktree')
    })

    it('says npm only when the project has no package-lock.json, and names the package manager it does have', async () => {
      fixture.cleanup()
      fixture = depsFixture()
      fixture.git(['rm', '-q', 'package-lock.json'], fixture.worktree)
      writeFileSync(path.join(fixture.worktree, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
      const error = await fails(run().result)
      expect(error.code).toBe('unsupported-package-manager')
      expect(error.message).toContain('has no package-lock.json (it has a pnpm lockfile)')
      expect(error.message).toContain('npm projects only')
    })

    it('refuses a worktree that already has a node_modules, and removes nothing', async () => {
      fixture.writeInstall(fixture.worktree)
      const outcome = run()
      const error = await fails(outcome.result)
      expect(error.code).toBe('node-modules-present')
      expect(error.message).toContain('--force')
      expect(programs(outcome.calls)).toEqual([])
      expect(existsSync(path.join(fixture.worktree, 'node_modules/dep-a/package.json'))).toBe(true)
    })

    it("--force removes the worktree's own node_modules and fills it again", async () => {
      fixture.writeInstall(fixture.worktree)
      writeFileSync(path.join(fixture.worktree, 'node_modules/leftover'), 'old')
      const done = await run({ force: true }).result
      expect(done.path).toBe('clone')
      expect(existsSync(path.join(fixture.worktree, 'node_modules/leftover'))).toBe(false)
      expect(existsSync(path.join(fixture.worktree, 'node_modules/dep-a/package.json'))).toBe(true)
    })

    it('--force unlinks a node_modules that is a link, and never touches what it pointed to', async () => {
      // the dangerous state: the worktree's node_modules is a link to the primary checkout's
      symlinkSync(path.join(fixture.primary, 'node_modules'), path.join(fixture.worktree, 'node_modules'))
      expect((await fails(run().result)).code).toBe('node-modules-present')

      const done = await run({ force: true }).result

      expect(done.path).toBe('clone')
      expect(lstatSync(path.join(fixture.worktree, 'node_modules')).isSymbolicLink()).toBe(false)
      // the primary checkout's install is whole
      expect(readFileSync(path.join(fixture.primary, 'node_modules/dep-a/package.json'), 'utf8')).toContain('"dep-a"')
      expect(lstatSync(path.join(fixture.primary, 'node_modules/.bin/dep-a')).isSymbolicLink()).toBe(true)
    })
  })

  describe('what it prints', () => {
    beforeEach(() => {
      fixture = depsFixture()
    })

    it('names the path taken, the directories, the entries, and the time, for a clone', async () => {
      const done = await run().result
      const text = renderDepsResult(done)
      expect(text).toContain(`Dependencies of ${fixture.worktree}`)
      expect(text).toContain('path:        clone, copy-on-write from the primary checkout')
      expect(text).toContain('directories: node_modules')
      expect(text).toContain('entries:     8 (3 files, 1 links, 4 directories)')
      expect(text).toMatch(/elapsed: {5}\d+\.\d s/)
    })

    it('counts the entries of a tree with thousands of them with separators', () => {
      const result: WorktreeDepsResult = {
        worktree: '/w',
        primary: '/p',
        path: 'npm-ci',
        reason: 'lockfile-differs',
        directories: ['node_modules'],
        count: { files: 18326, symlinks: 41, directories: 2170 },
        scripts: [],
        elapsedMs: 20300
      }
      expect(renderDepsResult(result)).toContain("path:        npm ci --prefer-offline (the lockfile differs from the primary checkout's)")
      expect(renderDepsResult(result)).toContain('entries:     20,537 (18,326 files, 41 links, 2,170 directories)')
      expect(renderDepsResult(result)).toContain('elapsed:     20.3 s')
    })
  })
})
