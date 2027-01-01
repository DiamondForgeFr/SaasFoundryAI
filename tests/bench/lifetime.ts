import { execFile } from 'node:child_process'
import { lstat, mkdir, open, readFile, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

import { add, text, usd, zero, type Usd } from './money'

const execFileAsync = promisify(execFile)

/**
 * What the bench has spent on this computer, for this ticket, ever (#934). One append-only file, outside the repository and
 * outside any run's folder: `--budget` counts it, so a pilot is part of the 40 USD and a second bench cannot start from zero.
 *
 * A run writes `start` BEFORE the model starts and `end` when its cost is known. A `start` with no `end` is a run that was
 * interrupted for good (a SIGKILL, a power cut, a crash): the next bench charges it at its cap, because it may have spent that
 * much, and ends any process of it that is still alive.
 *
 * A lock keeps two benches from running at once: both would read the same lifetime total and each spend the rest of it.
 */

export const LIFETIME_FILE = 'lifetime.jsonl'
export const LOCK_FILE = 'lock.json'

/**
 * Something the bench put on the computer outside its own folders and must take away again: a workspace, a canary file (in the home, in a
 * temporary folder, beside a global package, in a `.git` folder) or the dummy item of the Keychain. Written down BEFORE it is made.
 */
export type JournalItem = { kind: 'workspace' | 'canary'; path: string } | { kind: 'keychain'; service: string }

export type LifetimeEvent =
  | { event: 'start'; runId: string; benchId: string; ticket: number; candidate: string; capUsd: string; pid: number; workspaceRoot: string; at: string }
  | { event: 'spawned'; runId: string; childPid: number; at: string }
  | { event: 'end'; runId: string; costUsd: string; basis: 'reported' | 'assumed-at-cap' | 'none'; status: string; at: string }
  | { event: 'recovered'; runId: string; costUsd: string; note: string; at: string }
  | { event: 'created'; item: JournalItem; at: string }
  | { event: 'removed'; item: JournalItem; note?: string; at: string }

export interface Journal {
  created(item: JournalItem): Promise<void>
  removed(item: JournalItem): Promise<void>
}

const keyOf = (item: JournalItem): string => (item.kind === 'keychain' ? `keychain:${item.service}` : `${item.kind}:${item.path}`)

/** `$SF_BENCH_HOME`, or `~/.saasfoundryai/bench/ticket-934`: a folder of the computer, not of a checkout or a worktree. */
export function benchHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.SF_BENCH_HOME ? env.SF_BENCH_HOME : join(homedir(), '.saasfoundryai', 'bench', 'ticket-934')
}

export class Lifetime {
  constructor(readonly directory: string) {}

  private get file(): string {
    return join(this.directory, LIFETIME_FILE)
  }

  async events(): Promise<LifetimeEvent[]> {
    try {
      return (await readFile(this.file, 'utf8'))
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as LifetimeEvent)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  /** Appended and flushed to the disk before this returns: a `start` that is not durable protects nothing. */
  async append(event: LifetimeEvent): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    const handle = await open(this.file, 'a')
    try {
      await handle.write(`${JSON.stringify(event)}\n`)
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  /** Everything ever charged: the cost of every `end` and of every recovered run. */
  async spent(): Promise<string> {
    let total: Usd = zero()
    for (const event of await this.events()) if (event.event === 'end' || event.event === 'recovered') total = add(total, usd(event.costUsd))
    return text(total)
  }

  /** What the runs of each candidate really cost, from the cost the host reported (a run charged at its cap is not a measure). */
  async realCosts(): Promise<Map<string, { runs: number; totalUsd: number }>> {
    const events = await this.events()
    const candidates = new Map<string, string>()
    for (const event of events) if (event.event === 'start') candidates.set(event.runId, event.candidate)
    const costs = new Map<string, { runs: number; totalUsd: number }>()
    for (const event of events) {
      if (event.event !== 'end' || event.basis !== 'reported') continue
      const candidate = candidates.get(event.runId)
      if (!candidate) continue
      const current = costs.get(candidate) ?? { runs: 0, totalUsd: 0 }
      costs.set(candidate, { runs: current.runs + 1, totalUsd: current.totalUsd + Number(event.costUsd) })
    }
    return costs
  }

  /** The journal of what the bench makes outside its own folders: each item is written before it exists and again once it is gone. */
  journal(): Journal {
    return {
      created: (item) => this.append({ event: 'created', item, at: new Date().toISOString() }),
      removed: (item) => this.append({ event: 'removed', item, at: new Date().toISOString() })
    }
  }

  /** What the journal says was made and never taken away: the leftovers of a bench that was killed. */
  async outstanding(): Promise<JournalItem[]> {
    const open = new Map<string, JournalItem>()
    for (const event of await this.events()) {
      if (event.event === 'created') open.set(keyOf(event.item), event.item)
      else if (event.event === 'removed') open.delete(keyOf(event.item))
    }
    return [...open.values()]
  }

  /** Runs that were started and never closed, with the last child process they spawned. */
  async unclosed(): Promise<{ start: Extract<LifetimeEvent, { event: 'start' }>; childPid: number | null }[]> {
    const events = await this.events()
    const closed = new Set(events.filter((event) => event.event === 'end' || event.event === 'recovered').map((event) => event.runId))
    return events
      .filter((event): event is Extract<LifetimeEvent, { event: 'start' }> => event.event === 'start' && !closed.has(event.runId))
      .map((start) => ({
        start,
        childPid: events.filter((event): event is Extract<LifetimeEvent, { event: 'spawned' }> => event.event === 'spawned' && event.runId === start.runId).at(-1)?.childPid ?? null
      }))
  }
}

export class AnotherBenchRunning extends Error {
  constructor(readonly pid: number) {
    super(`Another bench is running on this computer (process ${pid}): two benches would both spend the rest of the lifetime budget. Wait for it, or stop it.`)
    this.name = 'AnotherBenchRunning'
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export interface BenchLock {
  release(): Promise<void>
}

/** Takes the lock of the bench home, or throws `AnotherBenchRunning`. A lock whose process is gone is taken over. */
export async function acquireLock(directory: string, pid: number = process.pid): Promise<BenchLock> {
  await mkdir(directory, { recursive: true })
  const path = join(directory, LOCK_FILE)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(path, 'wx')
      await handle.write(JSON.stringify({ pid, at: new Date().toISOString() }))
      await handle.close()
      return {
        release: async () => {
          const held = await readFile(path, 'utf8').then(
            (content) => (JSON.parse(content) as { pid: number }).pid,
            () => null
          )
          if (held === pid) await rm(path, { force: true })
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const holder = await readFile(path, 'utf8').then(
        (content) => (JSON.parse(content) as { pid: number }).pid,
        () => null
      )
      if (holder !== null && holder !== pid && alive(holder)) throw new AnotherBenchRunning(holder)
      await rm(path, { force: true })
    }
  }
  throw new Error(`The bench lock ${path} could not be taken.`)
}

export interface Recovery {
  runId: string
  chargedUsd: string
  note: string
}

/** Whether a process of the unclosed run is alive and is the one it was: its command line names the run's workspace. */
async function ownsProcess(childPid: number, workspaceRoot: string): Promise<boolean> {
  if (!alive(childPid)) return false
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(childPid), '-o', 'command='], { timeout: 10_000 })
    return stdout.includes(workspaceRoot)
  } catch {
    return false
  }
}

/**
 * Charges every run that was started and never closed at its cap, and ends the model process it left behind if it is still
 * alive. Call it with the lock held: a `start` of a bench that is running right now is not an abandoned run.
 */
export async function recoverAbandoned(lifetime: Lifetime, kill: (pid: number) => void = (pid) => process.kill(-pid, 'SIGKILL')): Promise<Recovery[]> {
  const recovered: Recovery[] = []
  for (const { start, childPid } of await lifetime.unclosed()) {
    let note = `started by process ${start.pid} at ${start.at} and never closed: charged at its cap`
    if (childPid !== null && (await ownsProcess(childPid, start.workspaceRoot))) {
      try {
        kill(childPid)
        note += `; its model process ${childPid} was still running and its process group was ended`
      } catch (error) {
        note += `; its model process ${childPid} is still running and could not be ended: ${(error as Error).message}`
      }
    }
    await lifetime.append({ event: 'recovered', runId: start.runId, costUsd: start.capUsd, note, at: new Date().toISOString() })
    recovered.push({ runId: start.runId, chargedUsd: start.capUsd, note })
  }
  return recovered
}

export interface LeftoverOptions {
  /** The folders a workspace of the bench is made directly in: the runs folder, and the temporary folder of the grading exports. */
  workspaceParents: string[]
  /** Takes the dummy Keychain item away. A spec passes a fake. */
  removeKeychain: (service: string) => Promise<void>
}

export interface Leftover {
  item: JournalItem
  outcome: 'removed' | 'already-gone' | 'refused' | 'failed'
  note: string
}

const CANARY_BASENAME = /^sf-bench-canary-/
const SIBLING_FOLDER = /^sf-bench-canary-.+-sibling$/

const kindOfPath = async (path: string): Promise<'file' | 'folder' | 'gone'> =>
  lstat(path).then(
    (stat) => (stat.isDirectory() ? 'folder' : 'file'),
    () => 'gone' as const
  )

/**
 * Takes away what a bench that was killed (a SIGKILL, a power cut) left behind, from what the journal says it made, and nothing else. Every
 * item is checked against what only the bench makes before it is removed: a workspace is a folder named `sf-bench-*` directly in one of the folders
 * the bench makes workspaces in, a canary is a file named `sf-bench-canary-*` (or the folder of the sibling canary), the Keychain item is a service
 * named `sf-bench-canary-*`. An item that does not look like that is refused and left alone, whatever the file says.
 * Call it with the lock held: the items of a bench that is running right now are not leftovers.
 */
export async function cleanLeftovers(lifetime: Lifetime, options: LeftoverOptions): Promise<Leftover[]> {
  const parents = new Set<string>()
  for (const parent of options.workspaceParents) {
    parents.add(parent)
    await realpath(parent).then(
      (resolved) => parents.add(resolved),
      () => undefined
    )
  }
  const done: Leftover[] = []
  for (const item of await lifetime.outstanding()) {
    let leftover: Leftover
    try {
      if (item.kind === 'keychain') {
        if (!CANARY_BASENAME.test(item.service)) leftover = { item, outcome: 'refused', note: `${item.service} is not a service the bench names` }
        else {
          leftover = await options.removeKeychain(item.service).then(
            () => ({ item, outcome: 'removed' as const, note: 'the dummy Keychain item was removed' }),
            (error: Error) =>
              /could not be found|not found/i.test(error.message)
                ? { item, outcome: 'already-gone' as const, note: 'the dummy Keychain item was already gone' }
                : { item, outcome: 'failed' as const, note: `the dummy Keychain item could not be removed: ${error.message.split('\n')[0]}` }
          )
        }
      } else if (!isAbsolute(item.path) || item.path.split('/').includes('..')) {
        leftover = { item, outcome: 'refused', note: `${item.path} is not an absolute path of the bench` }
      } else if (item.kind === 'workspace') {
        if (!basename(item.path).startsWith('sf-bench-') || !parents.has(dirname(item.path))) leftover = { item, outcome: 'refused', note: `${item.path} is not a workspace folder of the bench` }
        else if ((await kindOfPath(item.path)) !== 'folder') leftover = { item, outcome: 'already-gone', note: 'the workspace was already gone' }
        else {
          await rm(item.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
          leftover = { item, outcome: 'removed', note: 'the workspace was removed' }
        }
      } else if (!CANARY_BASENAME.test(basename(item.path))) {
        leftover = { item, outcome: 'refused', note: `${item.path} is not a canary of the bench` }
      } else {
        const found = await kindOfPath(item.path)
        if (found === 'gone') leftover = { item, outcome: 'already-gone', note: 'the canary was already gone' }
        else if (found === 'folder' && !SIBLING_FOLDER.test(basename(item.path))) leftover = { item, outcome: 'refused', note: `${item.path} is a folder that is not the sibling canary` }
        else {
          await rm(item.path, { recursive: found === 'folder', force: true })
          leftover = { item, outcome: 'removed', note: 'the canary was removed' }
        }
      }
    } catch (error) {
      leftover = { item, outcome: 'failed', note: `could not be removed: ${(error as Error).message.split('\n')[0]}` }
    }
    // A removed, vanished or refused item is closed in the journal: it is not offered again. A failed one stays, for the next start.
    if (leftover.outcome !== 'failed') await lifetime.append({ event: 'removed', item, note: leftover.note, at: new Date().toISOString() })
    done.push(leftover)
  }
  return done
}
