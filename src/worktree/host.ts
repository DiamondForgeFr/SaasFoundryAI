import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { copyFile, lstat, realpath, rm } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

import { isInside } from './tree'

/**
 * What `sf worktree deps` needs from the machine, behind one seam (#1454): the programs it runs (`git`, `cp`, `npm`), the
 * question whether a copy-on-write clone is possible between two places, and the clock. The helper never builds a shell line:
 * every program gets its arguments as a list, and a spec swaps this host for one that records the calls or answers them.
 */

export interface RunResult {
  /** The exit code; -1 when the program could not start, timed out or was killed. */
  code: number
  stdout: string
  stderr: string
}

export interface RunOptions {
  cwd: string
  /** The longest the program may run before it is killed (30 s when absent). */
  timeoutMs?: number
}

/** Whether a clone is possible, and what said it is not when it is not. */
export type CloneProbe = { ok: true } | { ok: false; reason: string }

export interface DepsHost {
  platform: NodeJS.Platform
  run(file: string, args: readonly string[], options: RunOptions): Promise<RunResult>
  /**
   * Whether the file system can clone `source` (a file that exists) into `directory` copy-on-write, so that `cp` clones a whole
   * tree between the two instead of copying it. It must answer no where `cp` would quietly copy the bytes.
   */
  canClone(source: string, directory: string): Promise<CloneProbe>
  /** How many `cp` programs may clone parts of one tree at the same time (at least 1). */
  concurrency: number
  /** Milliseconds from any fixed origin: only differences are read. */
  now(): number
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_BUFFER = 64 * 1024 * 1024
/**
 * A clone is one `clonefile` or reflink per file, so cloning a `node_modules` (twenty thousand entries) one `cp` after the other is
 * bound by one core; the entries are shared out among a few `cp` programs instead, no more than the machine has cores.
 */
const CLONE_CONCURRENCY = Math.max(1, Math.min(8, availableParallelism()))

/** The variables a git hook (or a test run from one) sets to point at its own repository: they must not redirect this one. */
const GIT_LOCAL_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']

export function gitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env }
  for (const name of GIT_LOCAL_ENV) delete copy[name]
  return copy
}

/** The file system type of the mount `path` lies on, read from the output of `mount` (`<device> on <mount point> (<type>, <options>)`). */
export function fileSystemType(path: string, mountOutput: string): string | undefined {
  let best: { mountPoint: string; type: string } | undefined
  for (const line of mountOutput.split('\n')) {
    const match = /^.+? on (.+?) \(([A-Za-z0-9_.-]+)[,)]/.exec(line)
    if (!match) continue
    const [, mountPoint, type] = match
    if (isInside(mountPoint, path) && (!best || mountPoint.length > best.mountPoint.length)) best = { mountPoint, type }
  }
  return best?.type
}

/**
 * macOS: a clone is `clonefile(2)`, which APFS has and no other file system of the Mac has, within one volume. Node cannot ask for
 * one (`COPYFILE_FICLONE_FORCE` answers ENOSYS there), and `cp -c` copies the bytes when the clone is refused, so the file system
 * is asked instead: the same volume, and APFS.
 */
async function canCloneOnMac(source: string, directory: string, run: DepsHost['run']): Promise<CloneProbe> {
  try {
    const [from, into] = await Promise.all([lstat(source), lstat(directory)])
    if (from.dev !== into.dev) return { ok: false, reason: 'the primary checkout and the worktree are on different volumes' }
    const mounts = await run('mount', [], { cwd: directory })
    const type = mounts.code === 0 ? fileSystemType(await realpath(directory), mounts.stdout) : undefined
    return type === 'apfs' ? { ok: true } : { ok: false, reason: `the file system is ${type ?? 'unknown'}, not apfs` }
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code ?? String(error) }
  }
}

/** Linux and the rest: one file is cloned for real, with the call that fails where the file system has no clone. */
async function canCloneByProbe(source: string, directory: string): Promise<CloneProbe> {
  const probe = join(directory, `.sf-worktree-deps-probe-${process.pid}`)
  try {
    await copyFile(source, probe, constants.COPYFILE_FICLONE_FORCE)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code ?? String(error) }
  } finally {
    await rm(probe, { force: true })
  }
}

export function createHost(platform: NodeJS.Platform = process.platform): DepsHost {
  const run: DepsHost['run'] = (file, args, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS }) =>
    new Promise<RunResult>((resolve) => {
      execFile(
        file,
        [...args],
        {
          cwd,
          encoding: 'utf8',
          maxBuffer: MAX_BUFFER,
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
          env: file === 'git' ? gitEnvironment(process.env) : process.env,
          // npm is `npm.cmd` on Windows, which Node starts through a shell only; its arguments are fixed words here.
          shell: platform === 'win32' && file === 'npm'
        },
        (error, stdout, stderr) => {
          if (!error) return resolve({ code: 0, stdout, stderr })
          const code = (error as { code?: unknown }).code
          resolve(typeof code === 'number' ? { code, stdout, stderr } : { code: -1, stdout, stderr: `${error.message}\n${stderr}`.trim() })
        }
      )
    })
  return {
    platform,
    run,
    concurrency: CLONE_CONCURRENCY,
    now: () => performance.now(),
    canClone: (source, directory) => {
      if (platform === 'darwin') return canCloneOnMac(source, directory, run)
      if (platform === 'win32') return Promise.resolve({ ok: false, reason: 'Windows has no cp -R --reflink' })
      return canCloneByProbe(source, directory)
    }
  }
}
