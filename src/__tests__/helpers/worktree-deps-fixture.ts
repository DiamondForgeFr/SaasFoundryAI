import { constants, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { cp, link, mkdir } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

import { createHost, fileSystemType, type CloneProbe, type DepsHost, type RunResult } from '../../worktree/host'
import { execFileSync } from './bounded-child'
import { sandboxGitEnv } from './pushed-git-sandbox'

/**
 * A primary checkout with an npm install, and a linked worktree of it, for the specs of `sf worktree deps` (#1454). The Git is
 * real (a `git worktree add` is what the helper has to find its way in); the install is a few files and a `.bin` shim written by
 * hand, with the hidden lockfile npm leaves in `node_modules`, so that no registry is needed.
 */

/**
 * Whether this machine clones copy-on-write inside its temporary directory, asked the way the helper asks it but synchronously, so that
 * a spec can skip itself where it does not (APFS on macOS; Btrfs or XFS with reflinks on Linux).
 */
export function machineClones(): boolean {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'sf-worktree-clone-probe-')))
  try {
    if (process.platform === 'darwin') return fileSystemType(directory, execFileSync('mount', { encoding: 'utf8' })) === 'apfs'
    if (process.platform !== 'linux') return false
    writeFileSync(path.join(directory, 'a'), 'probe')
    copyFileSync(path.join(directory, 'a'), path.join(directory, 'b'), constants.COPYFILE_FICLONE_FORCE)
    return true
  } catch {
    return false
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export interface LockShape {
  name: string
  version: string
  lockfileVersion: number
  requires: boolean
  packages: Record<string, Record<string, unknown>>
}

export const PACKAGE_JSON = { name: 'fixture', version: '1.0.0', private: true, dependencies: { 'dep-a': '^1.0.0' } }

export function lockfile(overrides: Record<string, Record<string, unknown>> = {}): LockShape {
  return {
    name: 'fixture',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'fixture', version: '1.0.0', dependencies: { 'dep-a': '^1.0.0' } },
      'node_modules/dep-a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/dep-a/-/dep-a-1.0.0.tgz', integrity: 'sha512-aaaa' },
      'node_modules/dep-opt': { version: '2.0.0', resolved: 'https://registry.npmjs.org/dep-opt/-/dep-opt-2.0.0.tgz', integrity: 'sha512-bbbb', optional: true },
      ...overrides
    }
  }
}

/** What npm records in `node_modules/.package-lock.json`: the lockfile without its root entry, and without what it did not install. */
export function hiddenLockfile(lock: LockShape, skip: string[] = ['node_modules/dep-opt']): LockShape {
  const packages = { ...lock.packages }
  delete packages['']
  for (const key of skip) delete packages[key]
  return { ...lock, packages }
}

export interface DepsFixture {
  root: string
  primary: string
  worktree: string
  lock: LockShape
  git: (args: string[], cwd?: string) => string
  /** Writes an install of `lock` into `directory/node_modules`: two packages, a relative `.bin` shim and the hidden lockfile. */
  writeInstall: (directory: string, lock?: LockShape) => void
  cleanup: () => void
}

export interface DepsFixtureOptions {
  lock?: LockShape
  scripts?: Record<string, string>
  /** Extra tracked files, by path from the root of the repository. */
  files?: Record<string, string>
  /** Write an install in the primary checkout (the default). */
  installed?: boolean
}

export function depsFixture(options: DepsFixtureOptions = {}): DepsFixture {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sf-worktree-deps-')))
  const primary = path.join(root, 'primary')
  const worktree = path.join(root, 'worktree')
  const lock = options.lock ?? lockfile()
  const env = sandboxGitEnv()
  const git = (args: string[], cwd: string = primary): string => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

  mkdirSync(primary)
  git(['init', '-b', 'develop'])
  const scripts = options.scripts ? { scripts: options.scripts } : {}
  writeFileSync(path.join(primary, 'package.json'), `${JSON.stringify({ ...PACKAGE_JSON, ...scripts }, null, 2)}\n`)
  writeFileSync(path.join(primary, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`)
  writeFileSync(path.join(primary, '.gitignore'), 'node_modules\n')
  for (const [file, content] of Object.entries(options.files ?? {})) {
    mkdirSync(path.dirname(path.join(primary, file)), { recursive: true })
    writeFileSync(path.join(primary, file), content)
  }
  git(['add', '-A'])
  git(['commit', '-m', 'chore: fixture'])
  git(['worktree', 'add', '-b', 'feature/1454-fixture', worktree])

  const writeInstall = (directory: string, installed: LockShape = lock): void => {
    const modules = path.join(directory, 'node_modules')
    rmSync(modules, { recursive: true, force: true })
    mkdirSync(path.join(modules, 'dep-a', 'bin'), { recursive: true })
    mkdirSync(path.join(modules, '.bin'), { recursive: true })
    writeFileSync(path.join(modules, 'dep-a', 'package.json'), '{"name":"dep-a","version":"1.0.0","bin":"bin/cli.js"}\n')
    writeFileSync(path.join(modules, 'dep-a', 'bin', 'cli.js'), '#!/usr/bin/env node\nconsole.log("dep-a")\n', { mode: 0o755 })
    symlinkSync('../dep-a/bin/cli.js', path.join(modules, '.bin', 'dep-a'))
    writeFileSync(path.join(modules, '.package-lock.json'), `${JSON.stringify(hiddenLockfile(installed), null, 2)}\n`)
  }
  if (options.installed !== false) writeInstall(primary)

  return { root, primary, worktree, lock, git, writeInstall, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

export interface HostCall {
  file: string
  args: string[]
  cwd: string
}

export interface FakeHostOptions {
  platform?: NodeJS.Platform
  /** The answer to "can the file system clone?" (yes by default). */
  canClone?: CloneProbe
  /**
   * What `cp` does with the entries it is given: copy them (default), fail with a status (from the call after `after` calls that
   * copied, the first by default), or copy them and hard-link the marker file the way `cp -l` would (a clone that shares a file with
   * its source).
   */
  cp?: 'copy' | 'share-a-file' | { code: number; stderr: string; after?: number }
  /** How many `cp` the host lets the helper run at once (2 by default). */
  concurrency?: number
  /** How long each `cp` takes, so that several of them overlap (0 by default). */
  cpDelayMs?: number
  /** The answer to each `npm` call; by default `npm ci` writes a `node_modules` and everything else succeeds. */
  npm?: (args: string[], cwd: string) => RunResult | Promise<RunResult>
  /** The answer to a `git` call this returns a result for; every other call is the real `git`. */
  git?: (args: string[]) => RunResult | undefined
}

/** How many simulated `cp` run now, and the most that ran together. */
export interface CpActivity {
  running: number
  peak: number
}

/** A host that runs the real `git`, simulates `cp` and `npm` on real files, and records every program it was asked to run. */
export function fakeHost(options: FakeHostOptions = {}): { host: DepsHost; calls: HostCall[]; activity: CpActivity } {
  const real = createHost()
  const calls: HostCall[] = []
  const activity: CpActivity = { running: 0, peak: 0 }
  let copies = 0
  let clock = 0
  const ok: RunResult = { code: 0, stdout: '', stderr: '' }
  const host: DepsHost = {
    platform: options.platform ?? 'darwin',
    concurrency: options.concurrency ?? 2,
    now: () => (clock += 250),
    canClone: async () => options.canClone ?? { ok: true },
    run: async (file, args, { cwd }) => {
      calls.push({ file, args: [...args], cwd })
      if (file === 'git') return options.git?.([...args]) ?? real.run(file, args, { cwd })
      if (file === 'cp') {
        const behaviour = options.cp ?? 'copy'
        // `cp [flags] <source>... <directory>`: the sources are absolute paths, so no flag is taken for one
        const operands = args.filter((argument) => !argument.startsWith('-'))
        const destination = operands[operands.length - 1]
        const sources = operands.slice(0, -1)
        activity.running += 1
        activity.peak = Math.max(activity.peak, activity.running)
        try {
          if (options.cpDelayMs) await new Promise((resolve) => setTimeout(resolve, options.cpDelayMs))
          if (typeof behaviour === 'object' && copies >= (behaviour.after ?? 0)) return { code: behaviour.code, stdout: '', stderr: behaviour.stderr }
          copies += 1
          for (const source of sources) await cp(source, path.join(destination, path.basename(source)), { recursive: true, verbatimSymlinks: true, errorOnExist: true })
          const original = sources.find((source) => path.basename(source) === '.package-lock.json')
          if (behaviour === 'share-a-file' && original) {
            const marker = path.join(destination, '.package-lock.json')
            rmSync(marker)
            await link(original, marker)
          }
          return ok
        } finally {
          activity.running -= 1
        }
      }
      if (file === 'npm') {
        if (options.npm) return options.npm([...args], cwd)
        if (args[0] === 'ci') {
          await mkdir(path.join(cwd, 'node_modules', 'installed-by-npm-ci'), { recursive: true })
        }
        return ok
      }
      return ok
    }
  }
  return { host, calls, activity }
}
