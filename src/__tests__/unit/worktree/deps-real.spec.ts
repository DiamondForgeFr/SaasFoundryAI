import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'fs'
import path from 'path'

import { execFileSync } from '../../helpers/bounded-child'
import { CLONE_CHUNK, prepareWorktreeDependencies } from '../../../worktree/deps'
import { createHost } from '../../../worktree/host'
import { depsFixture, machineClones, type DepsFixture } from '../../helpers/worktree-deps-fixture'

// #1454 — the real thing, with no double for `cp` and `npm`: a clone on a file system that has clones, and the way back to `npm ci` with the
// npm of the machine. The clone test runs only where a copy-on-write clone is possible (APFS on macOS, Btrfs or XFS with reflinks on Linux).

const itClones = machineClones() ? it : it.skip

describe('sf worktree deps on a real file system (#1454)', () => {
  let fixture: DepsFixture

  afterEach(() => fixture?.cleanup())

  itClones("AC-1: clones node_modules copy-on-write with the real cp, shares no writable state with the primary checkout, and runs the project's prepare script", async () => {
    fixture = depsFixture({ scripts: { prepare: 'node prepare.js' }, files: { 'prepare.js': "require('fs').writeFileSync('prepared.txt', 'ok')\n" } })

    const result = await prepareWorktreeDependencies({ path: fixture.worktree, force: false, clone: true }, createHost())

    expect(result.path).toBe('clone')
    expect(result.scripts).toEqual(['prepare'])
    // the lifecycle script ran in the worktree, as `npm ci` would have run it
    expect(readFileSync(path.join(fixture.worktree, 'prepared.txt'), 'utf8')).toBe('ok')
    expect(existsSync(path.join(fixture.primary, 'prepared.txt'))).toBe(false)

    // AC-3: a directory of its own; relative shims; not one file shared with the primary checkout
    const modules = path.join(fixture.worktree, 'node_modules')
    expect(lstatSync(modules).isSymbolicLink()).toBe(false)
    expect(readlinkSync(path.join(modules, '.bin/dep-a'))).toBe('../dep-a/bin/cli.js')
    expect(realpathSync(path.join(modules, '.bin/dep-a'))).toBe(path.join(realpathSync(modules), 'dep-a/bin/cli.js'))
    for (const file of ['dep-a/package.json', 'dep-a/bin/cli.js', '.package-lock.json']) {
      expect(lstatSync(path.join(modules, file)).ino).not.toBe(lstatSync(path.join(fixture.primary, 'node_modules', file)).ino)
    }
    // the shim runs, from the worktree
    expect(execFileSync(path.join(modules, '.bin/dep-a'), { cwd: fixture.worktree, encoding: 'utf8' }).trim()).toBe('dep-a')

    // a write in the clone does not reach the primary checkout, and removing the clone leaves the primary's tree whole
    writeFileSync(path.join(modules, 'dep-a/package.json'), '{"name":"changed"}\n')
    expect(readFileSync(path.join(fixture.primary, 'node_modules/dep-a/package.json'), 'utf8')).toContain('"version":"1.0.0"')
    rmSync(modules, { recursive: true, force: true })
    expect(readFileSync(path.join(fixture.primary, 'node_modules/dep-a/bin/cli.js'), 'utf8')).toContain('dep-a')
    expect(lstatSync(path.join(fixture.primary, 'node_modules/.bin/dep-a')).isSymbolicLink()).toBe(true)
  })

  itClones('AC-1: clones a node_modules of more entries than one cp takes, several cp at once, to the same tree', async () => {
    fixture = depsFixture()
    const packages = CLONE_CHUNK * 10
    for (let index = 0; index < packages; index++) {
      const directory = path.join(fixture.primary, 'node_modules', `extra-${String(index).padStart(3, '0')}`)
      mkdirSync(path.join(directory, 'lib'), { recursive: true })
      writeFileSync(path.join(directory, 'lib', 'index.js'), `module.exports = ${index}\n`)
    }

    const host = createHost()
    expect(host.concurrency).toBeGreaterThan(0)
    const result = await prepareWorktreeDependencies({ path: fixture.worktree, force: false, clone: true }, host)

    expect(result.path).toBe('clone')
    const modules = path.join(fixture.worktree, 'node_modules')
    expect(readdirSync(modules).sort()).toEqual(readdirSync(path.join(fixture.primary, 'node_modules')).sort())
    expect(result.count.files).toBe(3 + packages)
    for (const index of [0, packages / 2, packages - 1]) {
      const file = `extra-${String(index).padStart(3, '0')}/lib/index.js`
      expect(readFileSync(path.join(modules, file), 'utf8')).toBe(`module.exports = ${index}\n`)
      expect(lstatSync(path.join(modules, file)).ino).not.toBe(lstatSync(path.join(fixture.primary, 'node_modules', file)).ino)
    }
    expect(lstatSync(modules).mode & 0o7777).toBe(lstatSync(path.join(fixture.primary, 'node_modules')).mode & 0o7777)
  })

  describe('the way back, with the npm of the machine', () => {
    const saved: Record<string, string | undefined> = {}

    beforeAll(() => {
      // no registry is asked for: the only dependency is a folder of the repository
      for (const [name, value] of Object.entries({ npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' })) {
        saved[name] = process.env[name]
        process.env[name] = value
      }
    })
    afterAll(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })

    it('AC-2: runs a real `npm ci --prefer-offline` when the primary checkout has no install, and links nothing to the primary checkout', async () => {
      fixture = depsFixture({
        installed: false,
        files: { 'vendor/dep-local/package.json': '{"name":"dep-local","version":"1.0.0"}\n', 'vendor/dep-local/index.js': 'module.exports = 1\n' }
      })
      // a project whose one dependency is a folder, locked by npm itself, so that npm ci needs no network
      writeFileSync(
        path.join(fixture.worktree, 'package.json'),
        `${JSON.stringify({ name: 'fixture', version: '1.0.0', private: true, dependencies: { 'dep-local': 'file:vendor/dep-local' } }, null, 2)}\n`
      )
      execFileSync('npm', ['install', '--package-lock-only', '--offline', '--ignore-scripts'], { cwd: fixture.worktree, stdio: 'ignore' })

      const result = await prepareWorktreeDependencies({ path: fixture.worktree, force: false, clone: true }, createHost())

      expect(result).toMatchObject({ path: 'npm-ci', reason: 'lockfile-differs' })
      const modules = path.join(fixture.worktree, 'node_modules')
      expect(lstatSync(modules).isSymbolicLink()).toBe(false)
      expect(realpathSync(path.join(modules, 'dep-local'))).toBe(path.join(fixture.worktree, 'vendor/dep-local'))
      expect(existsSync(path.join(fixture.primary, 'node_modules/dep-local'))).toBe(false)
    }, 120_000)
  })
})
