import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// One spawn at a time in a clone (#1579). Two runs at once each read a board without the tickets of the other, and create the version twice.
// The lock is a file in the Git folder the worktrees of the clone share, and holds the id of the process. One whose process is gone (killed, or
// a terminal that was closed) is taken over. It says nothing of another clone.

export const SPAWN_LOCK = 'srs-spawn.lock'
/** A lock with nothing in it is one whose process is about to write its id, or was killed before it did. */
const EMPTY_LOCK_MS = 5_000
/** How long a process may take to judge the lock of another one. */
const TAKEOVER_MS = 30_000

export type SpawnLock =
  | { release: () => void }
  /** Another run holds it. `pid` is missing when the file does not say it. */
  | { heldBy: { pid?: number; file: string } }
  /** It could not be written. The run goes on, as it did before there was a lock. */
  | { unwritable: string }

const ageOf = (file: string): number => {
  try {
    return Date.now() - statSync(file).mtimeMs
  } catch {
    return 0
  }
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Somebody else's process is one all the same
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const remove = (file: string): void => {
  try {
    unlinkSync(file)
  } catch {
    // Gone already
  }
}

/** Who holds the lock: a process, nobody any more, or somebody the file does not name. */
function holderOf(file: string): { pid?: number; gone: boolean } {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    // Released since, or not a file: a folder is never removed
    return { gone: (error as NodeJS.ErrnoException).code === 'ENOENT' }
  }
  if (text === '') return { gone: ageOf(file) > EMPTY_LOCK_MS }
  const pid = /^[1-9]\d{0,9}\n$/.test(text) ? Number(text) : undefined
  return { pid, gone: pid !== undefined && !isAlive(pid) }
}

const isTaken = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'EEXIST'

/** The lock of the clone `folder` is in, or `undefined` when it is in none: there is then nowhere to keep it. */
export function takeSpawnLock(folder = '.'): SpawnLock | undefined {
  let shared: string
  try {
    shared = execFileSync('git', ['-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return undefined
  }
  if (!shared) return undefined
  const file = join(shared, 'saasfoundry', SPAWN_LOCK)
  const mine = `${process.pid}\n`
  // Only the one that holds this file may remove the lock of a process that is gone: otherwise a second one could remove the lock the first just took
  const takeover = `${file}.takeover`
  try {
    mkdirSync(join(shared, 'saasfoundry'), { recursive: true, mode: 0o700 })
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        writeFileSync(file, mine, { flag: 'wx', mode: 0o600 })
        return {
          release: () => {
            if (holderOf(file).pid === process.pid) remove(file)
          }
        }
      } catch (error) {
        if (!isTaken(error)) throw error
      }
      const { pid, gone } = holderOf(file)
      if (!gone) return { heldBy: { pid, file } }
      try {
        writeFileSync(takeover, mine, { flag: 'wx', mode: 0o600 })
      } catch (error) {
        if (!isTaken(error)) throw error
        if (ageOf(takeover) <= TAKEOVER_MS) return { heldBy: { file } }
        remove(takeover)
        continue
      }
      try {
        if (holderOf(file).gone) remove(file)
      } finally {
        remove(takeover)
      }
    }
    return { heldBy: { file } }
  } catch (error) {
    return { unwritable: `${file} (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})` }
  }
}
