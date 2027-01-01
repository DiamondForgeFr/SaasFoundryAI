import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// One spawn at a time in a clone (#1579). Two runs at once each read a board without the tickets of the other, and create the version twice.
// The lock is a file in the Git folder the worktrees of the clone share, and holds the id of the process. One whose process is gone (killed, or
// a terminal that was closed) is taken over. It says nothing of another clone.

export const SPAWN_LOCK = 'srs-spawn.lock'
/** A lock with nothing in it is one whose process is about to write its id, or was killed before it did. */
const EMPTY_LOCK_MS = 5_000

export type SpawnLock =
  | { release: () => void }
  /** Another run holds it. `pid` is missing when the file does not say it. `files` are the ones to remove when no run is left. */
  | { heldBy: { pid?: number; files: string[] } }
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

/** `held` also when the file does not say by whom, or is not a file. `dead` is a lock that is there and whose process is gone: `absent` is not. */
function readLock(file: string): { state: 'held' | 'dead' | 'absent'; pid?: number } {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'held' }
  }
  if (text === '') return { state: ageOf(file) > EMPTY_LOCK_MS ? 'dead' : 'held' }
  const pid = /^[1-9]\d{0,9}\n$/.test(text) ? Number(text) : undefined
  return { state: pid !== undefined && !isAlive(pid) ? 'dead' : 'held', pid }
}

/** Writes a file that must not be there. Returns false when it is. */
function writeNew(file: string, text: string): boolean {
  try {
    writeFileSync(file, text, { flag: 'wx', mode: 0o600 })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

/** The lock of the clone `folder` is in, or `undefined` when it is in none: there is then nowhere to keep it. */
export function takeSpawnLock(folder = '.'): SpawnLock | undefined {
  let shared: string
  try {
    // Git before 2.31 knows no `--path-format` and prints it back as if it were an answer. Without it the path is relative to `folder`
    shared = execFileSync('git', ['-C', folder, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\r?\n$/, '')
  } catch {
    return undefined
  }
  if (!shared) return undefined
  const home = join(resolve(folder, shared), 'saasfoundry')
  const file = join(home, SPAWN_LOCK)
  const mine = `${process.pid}\n`
  // Only the run that holds this file removes a dead lock, so the lock it judged is the one it removes. It holds it for an instant: one that stays is
  // from a run that was killed in that instant. Nobody removes it but a person, since two runs could each remove the one the other just took
  const takeover = `${file}.takeover`
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    for (let attempt = 0; attempt < 3; attempt++) {
      if (writeNew(file, mine)) {
        return {
          release: () => {
            if (readLock(file).pid === process.pid) remove(file)
          }
        }
      }
      const { state, pid } = readLock(file)
      if (state === 'held') return { heldBy: { pid, files: [file] } }
      if (state === 'absent') continue
      if (!writeNew(takeover, mine)) return { heldBy: { files: [file, takeover] } }
      try {
        // Another run may have taken the lock over since: one that is absent here can be written at any moment, and is not ours to remove
        if (readLock(file).state === 'dead') remove(file)
      } finally {
        remove(takeover)
      }
    }
    return { heldBy: { files: [file] } }
  } catch (error) {
    return { unwritable: `${file} (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})` }
  }
}
