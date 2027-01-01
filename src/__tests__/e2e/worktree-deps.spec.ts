import { existsSync, lstatSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'

import { spawnSync } from '../helpers/bounded-child'
import { depsFixture, machineClones, type DepsFixture } from '../helpers/worktree-deps-fixture'

const CLI_ROOT = resolve(__dirname, '../../..')

// #1454 — `sf worktree deps` through the compiled CLI, on a real repository and a real linked worktree: what it prints, the exit codes,
// and the refusals that leave everything where it was.

describe('sf worktree deps through the compiled CLI', () => {
  let fixture: DepsFixture

  beforeEach(() => {
    fixture = depsFixture()
  })
  afterEach(() => fixture.cleanup())

  /** No colour, whatever the runner sets (FORCE_COLOR with NO_COLOR makes Node warn on stderr), and no `GIT_*` of the suite's own repository. */
  const cliEnv = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, SF_SKILL_NO_WARN: '1', FORCE_COLOR: '0', NO_COLOR: undefined }
    for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name]
    return env
  }
  const sf = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [join(CLI_ROOT, 'bin/sf.js'), 'worktree', ...args], { cwd, encoding: 'utf8', env: cliEnv() })

  it('lists the command and its options in its help', () => {
    const run = sf(fixture.worktree, 'deps', '--help')
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('sf worktree deps [options] [path]')
    expect(run.stdout).toContain('--force')
    expect(run.stdout).toContain('--no-clone')
  })

  it('AC-3: refuses to run in the primary checkout, exits 1, and writes nothing there', () => {
    const run = sf(fixture.primary, 'deps')
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('is the primary checkout of this clone')
    expect(run.stdout).toBe('')
    expect(readFileSync(join(fixture.primary, 'node_modules/dep-a/package.json'), 'utf8')).toContain('"dep-a"')
    expect(fixture.git(['status', '--porcelain'], fixture.primary)).toBe('')
  })

  it('refuses the primary checkout given as the path, from anywhere', () => {
    const run = sf(fixture.root, 'deps', fixture.primary)
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('primary checkout')
  })

  it('says it handles npm only, and exits 1, in a project with another lockfile', () => {
    rmSync(join(fixture.worktree, 'package-lock.json'))
    writeFileSync(join(fixture.worktree, 'yarn.lock'), '# yarn lockfile v1\n')
    const run = sf(fixture.worktree, 'deps')
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('has no package-lock.json (it has a Yarn lockfile)')
    expect(run.stderr).toContain('npm projects only')
  })

  it('refuses a worktree that already has a node_modules unless --force, and removes nothing', () => {
    fixture.writeInstall(fixture.worktree)
    const run = sf(fixture.worktree, 'deps')
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('--force')
    expect(existsSync(join(fixture.worktree, 'node_modules/dep-a/package.json'))).toBe(true)
  })

  // where there is no clone, the fallback would run the npm of the machine and reach for a registry: these two run the clone path only
  const itClones = machineClones() ? it : it.skip

  itClones("--force on a node_modules that is a link to the primary checkout's unlinks it and leaves the primary checkout's install whole", () => {
    symlinkSync(join(fixture.primary, 'node_modules'), join(fixture.worktree, 'node_modules'))

    const run = sf(fixture.worktree, 'deps', '--force')

    expect(run.status).toBe(0)
    expect(lstatSync(join(fixture.worktree, 'node_modules')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(fixture.primary, 'node_modules/dep-a/package.json'), 'utf8')).toContain('"dep-a"')
  })

  itClones("AC-1: clones the primary checkout's node_modules, prints the path it took, the entries and the time, and exits 0", () => {
    const run = sf(fixture.worktree, 'deps')

    expect(run.status).toBe(0)
    expect(run.stderr).toBe('')
    expect(run.stdout).toContain(`Dependencies of ${fixture.worktree}`)
    expect(run.stdout).toContain('path:        clone, copy-on-write from the primary checkout')
    expect(run.stdout).toContain('entries:     8 (3 files, 1 links, 4 directories)')
    expect(run.stdout).toMatch(/elapsed: {5}\d+\.\d s/)
    expect(lstatSync(join(fixture.worktree, 'node_modules')).isSymbolicLink()).toBe(false)
    expect(fixture.git(['status', '--porcelain'], fixture.worktree)).toBe('')
  })
})
