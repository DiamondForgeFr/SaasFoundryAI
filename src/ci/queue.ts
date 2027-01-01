import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { constants as osConstants, hostname as systemHostname } from 'node:os'
import { join } from 'node:path'
import { mkdir, open, readdir, readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises'

import { resolveGitCommonDir } from '../harness/git-agent-scope'
import { isTicketRef, showTicket } from '../workflow/ticket-key'
import type { QueueLimitIssue } from './queue-limit'

/**
 * The queue of full test runs of delegated agents (#1330): `sf ci queue run -- <command>` waits for one of N slots of this
 * clone, runs the command with its argument list (never a shell line), releases the slot and exits with the command's code.
 *
 * The state is plain files under `<git-common-dir>/saasfoundry/ci-queue/`, the directory every worktree of the clone shares
 * and Git never tracks: `slot-<i>.json` (taken with `open(…, 'wx')`), `wait-<key>.json` (a run in line) and `runs.jsonl` (the
 * green runs a same clean tree reuses). No daemon and no host integration: any host that can run a command gets the queue.
 * The files hold no absolute path, no environment and no token beyond the random lock token; the hostname tells the entries
 * of this machine from the others.
 */

export const QUEUE_SUBDIR = 'ci-queue'
export const SLOT_ENV = 'SAASFOUNDRY_CI_QUEUE_SLOT'
export const QUEUE_EXIT_BUSY = 75
export const QUEUE_EXIT_UNUSABLE = 1
export const DEFAULT_WAIT_MINUTES = 180

const POLL_MS = 2_000
const CLAIM_GRACE_MS = 30_000
const FOREIGN_STALE_MS = 10 * 60_000
const SAME_HOST_MAX_AGE_MS = 12 * 60 * 60_000
const LEASE_MS = 5 * 60_000
const HEARTBEAT_MS = 30_000
const RUNS_CAP_BYTES = 64 * 1024
const RECENT_RUNS = 5
const SLOT_FILE = /^slot-(\d+)\.json$/
const WAIT_FILE = /^wait-[0-9a-f]{32}\.json$/
const RUNS_FILE = 'runs.jsonl'
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

export const QUEUE_STAGES = ['local-ci', 'suites'] as const
export type QueueStage = (typeof QUEUE_STAGES)[number]

/** A run that is an error for the queue: the caller prints the message and the remediation, then exits with `exitCode`. */
export class QueueError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly remediation?: string
  ) {
    super(message)
  }
}

/** The host seam: the clock, the liveness of a process, the machine name and the randomness, so a spec can drive the queue. */
export interface QueueHost {
  hostname: string
  now(): number
  alive(pid: number): boolean
  sleep(ms: number): Promise<void>
  random(): number
}

export function systemQueueHost(): QueueHost {
  return {
    hostname: systemHostname(),
    now: () => Date.now(),
    alive: (pid) => {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random: () => Math.random()
  }
}

/**
 * The stage of a run, which orders the queue: the heavy local validation (`molten ci run`, `npm run test:pre-push`) goes before the
 * suites, first in first out within a stage (Q6 a). Any other command is a suite run.
 */
export function inferStage(command: readonly string[]): QueueStage {
  const [program, ...rest] = command
  if (program === 'molten' && rest[0] === 'ci' && rest[1] === 'run') return 'local-ci'
  if (program === 'npm' && rest[0] === 'run' && rest[1] === 'test:pre-push') return 'local-ci'
  return 'suites'
}

export function isQueueStage(value: unknown): value is QueueStage {
  return (QUEUE_STAGES as readonly unknown[]).includes(value)
}

const STAGE_RANK: Record<QueueStage, number> = { 'local-ci': 0, suites: 1 }

export interface SlotRecord {
  v: 1
  token: string
  pid: number
  childPid?: number
  host: string
  ticket?: string
  stage: QueueStage
  command: string[]
  startedAt: number
  worktree: string
}

export interface WaiterRecord {
  v: 1
  token: string
  pid: number
  host: string
  ticket?: string
  stage: QueueStage
  enqueuedAt: number
  leaseUntil?: number
  worktree: string
}

export interface GreenRun {
  v: 1
  tree: string
  head: string
  command: string[]
  ticket?: string
  stage: QueueStage
  exit: number
  finishedAt: string
  durationMs: number
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string')

function hasBase(value: Record<string, unknown>): boolean {
  return (
    value.v === 1 &&
    typeof value.token === 'string' &&
    Number.isInteger(value.pid) &&
    typeof value.host === 'string' &&
    isQueueStage(value.stage) &&
    typeof value.worktree === 'string' &&
    (value.ticket === undefined || typeof value.ticket === 'string')
  )
}

const isSlotRecord = (value: unknown): value is SlotRecord =>
  isObject(value) && hasBase(value) && typeof value.startedAt === 'number' && isStringArray(value.command) && (value.childPid === undefined || Number.isInteger(value.childPid))

const isWaiterRecord = (value: unknown): value is WaiterRecord =>
  isObject(value) && hasBase(value) && typeof value.enqueuedAt === 'number' && (value.leaseUntil === undefined || typeof value.leaseUntil === 'number')

const isGreenRun = (value: unknown): value is GreenRun =>
  isObject(value) &&
  value.v === 1 &&
  typeof value.tree === 'string' &&
  typeof value.head === 'string' &&
  isStringArray(value.command) &&
  isQueueStage(value.stage) &&
  value.exit === 0 &&
  typeof value.finishedAt === 'string' &&
  typeof value.durationMs === 'number'

type Read<T> = { kind: 'missing' } | { kind: 'corrupt'; mtimeMs: number } | { kind: 'ok'; value: T; mtimeMs: number }

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code
}

/** One entry of the queue. An empty or unparsable file is `corrupt`: it is never read as free. */
async function readEntry<T>(path: string, isRecord: (value: unknown) => value is T): Promise<Read<T>> {
  try {
    const [text, info] = await Promise.all([readFile(path, 'utf8'), stat(path)])
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { kind: 'corrupt', mtimeMs: info.mtimeMs }
    }
    return isRecord(parsed) ? { kind: 'ok', value: parsed, mtimeMs: info.mtimeMs } : { kind: 'corrupt', mtimeMs: info.mtimeMs }
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { kind: 'missing' }
    throw error
  }
}

/** A slot is live while its wrapper or its child runs on this machine; another machine's slot is live while its heartbeat is fresh. */
export function slotIsLive(entry: Read<SlotRecord>, host: QueueHost, now: number): boolean {
  if (entry.kind === 'missing') return false
  if (entry.kind === 'corrupt') return now - entry.mtimeMs <= CLAIM_GRACE_MS
  const { value, mtimeMs } = entry
  if (value.host === host.hostname) {
    if (now - value.startedAt > SAME_HOST_MAX_AGE_MS) return false
    return host.alive(value.pid) || (value.childPid !== undefined && host.alive(value.childPid))
  }
  return now - mtimeMs <= FOREIGN_STALE_MS
}

/** A waiter is live while its process runs, while its lease (`--no-wait`) runs, or, on another machine, while it is fresh. */
export function waiterIsLive(entry: Read<WaiterRecord>, host: QueueHost, now: number): boolean {
  if (entry.kind === 'missing') return false
  if (entry.kind === 'corrupt') return now - entry.mtimeMs <= CLAIM_GRACE_MS
  const { value, mtimeMs } = entry
  const leased = value.leaseUntil !== undefined && value.leaseUntil > now
  if (value.host === host.hostname) return leased || host.alive(value.pid)
  return leased || now - mtimeMs <= FOREIGN_STALE_MS
}

async function listNames(dir: string, pattern: RegExp): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => pattern.test(name)).sort()
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return []
    throw error
  }
}

/**
 * Remove an entry judged stale. One breaker at a time (a guard file taken exclusively), and the entry is judged again once the
 * guard is held, so an entry a writer has just taken is never removed on an old judgement.
 */
async function breakIfStale(path: string, stillStale: () => Promise<boolean>): Promise<void> {
  const guard = `${path}.breaking`
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(guard, 'wx', 0o600)
  } catch {
    const info = await stat(guard).catch(() => undefined)
    if (info && Date.now() - info.mtimeMs > CLAIM_GRACE_MS) await unlink(guard).catch(() => undefined)
    return
  }
  try {
    if (await stillStale()) await unlink(path).catch(() => undefined)
  } finally {
    await handle.close()
    await unlink(guard).catch(() => undefined)
  }
}

export interface SlotScan {
  index: number
  path: string
  record?: SlotRecord
}

/** The slots of the clone that are live now; a stale one is removed on the way. */
export async function scanSlots(dir: string, host: QueueHost): Promise<SlotScan[]> {
  const live: SlotScan[] = []
  for (const name of await listNames(dir, SLOT_FILE)) {
    const index = Number(SLOT_FILE.exec(name)?.[1])
    const path = join(dir, name)
    const entry = await readEntry(path, isSlotRecord)
    if (slotIsLive(entry, host, host.now())) {
      live.push({ index, path, ...(entry.kind === 'ok' ? { record: entry.value } : {}) })
    } else if (entry.kind !== 'missing') {
      await breakIfStale(path, async () => !slotIsLive(await readEntry(path, isSlotRecord), host, host.now()))
    }
  }
  return live
}

interface WaiterScan {
  path: string
  record: WaiterRecord
}

async function scanWaiters(dir: string, host: QueueHost): Promise<WaiterScan[]> {
  const live: WaiterScan[] = []
  for (const name of await listNames(dir, WAIT_FILE)) {
    const path = join(dir, name)
    const entry = await readEntry(path, isWaiterRecord)
    if (entry.kind === 'ok' && waiterIsLive(entry, host, host.now())) live.push({ path, record: entry.value })
    else if (entry.kind !== 'missing') await breakIfStale(path, async () => !waiterIsLive(await readEntry(path, isWaiterRecord), host, host.now()))
  }
  return live.sort((a, b) => compareInLine(a.record, b.record))
}

/** The order of the line: the stage first (`local-ci` before `suites`), then arrival, then the token. */
export function compareInLine(a: Pick<WaiterRecord, 'stage' | 'enqueuedAt' | 'token'>, b: Pick<WaiterRecord, 'stage' | 'enqueuedAt' | 'token'>): number {
  return STAGE_RANK[a.stage] - STAGE_RANK[b.stage] || a.enqueuedAt - b.enqueuedAt || (a.token < b.token ? -1 : a.token > b.token ? 1 : 0)
}

export interface QueueContext {
  dir: string
  host: QueueHost
  limit: number
  stage: QueueStage
  ticket?: string
  worktree: string
  waitKey: string
  token: string
  command: string[]
}

/** The key of a run in line: the same checkout, ticket and stage find their own reservation again (a retry within the lease). */
export function waitKeyOf(root: string, ticket: string | undefined, stage: QueueStage): string {
  return createHash('sha256')
    .update(`${root}\n${ticket ?? ''}\n${stage}`)
    .digest('hex')
    .slice(0, 32)
}

const waiterPath = (ctx: QueueContext): string => join(ctx.dir, `wait-${ctx.waitKey}.json`)
export const slotFileName = (index: number): string => `slot-${index}.json`

/** Write or refresh this run's place in line. A lease left by an earlier attempt of the same run keeps its arrival time. */
async function writeWaiter(ctx: QueueContext, leaseUntil: number | undefined): Promise<WaiterRecord> {
  const now = ctx.host.now()
  const previous = await readEntry(waiterPath(ctx), isWaiterRecord)
  const own = previous.kind === 'ok' && previous.value.token === ctx.token
  const reserved =
    previous.kind === 'ok' && previous.value.leaseUntil !== undefined && previous.value.leaseUntil > now && !(previous.value.host === ctx.host.hostname && ctx.host.alive(previous.value.pid))
  const enqueuedAt = (own || reserved) && previous.kind === 'ok' ? previous.value.enqueuedAt : now
  const record: WaiterRecord = {
    v: 1,
    token: ctx.token,
    pid: process.pid,
    host: ctx.host.hostname,
    ...(ctx.ticket ? { ticket: ctx.ticket } : {}),
    stage: ctx.stage,
    enqueuedAt,
    ...(leaseUntil !== undefined ? { leaseUntil } : {}),
    worktree: ctx.worktree
  }
  await writeFile(waiterPath(ctx), JSON.stringify(record) + '\n', { mode: 0o600 })
  return record
}

/** Take the slot file `path` exclusively, or report that another run holds it. */
async function claimSlot(path: string, record: SlotRecord): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, 'wx', 0o600)
  } catch (error) {
    if (isErrno(error, 'EEXIST')) return false
    throw error
  }
  try {
    await handle.writeFile(JSON.stringify(record) + '\n')
  } finally {
    await handle.close()
  }
  return true
}

async function removeWaiter(ctx: QueueContext): Promise<void> {
  const entry = await readEntry(waiterPath(ctx), isWaiterRecord)
  if (entry.kind === 'ok' && entry.value.token === ctx.token) await unlink(waiterPath(ctx)).catch(() => undefined)
}

/** Release a slot, but only when it still carries our token: a late release never frees somebody else's slot. */
export async function releaseSlot(path: string, token: string): Promise<void> {
  const entry = await readEntry(path, isSlotRecord)
  if (entry.kind === 'ok' && entry.value.token === token) await unlink(path).catch(() => undefined)
}

export type AcquireAttempt = { slot: number; position?: undefined; queued?: undefined; holders?: undefined } | { slot: undefined; position: number; queued: number; holders: SlotRecord[] }

/**
 * One pass over the line. A run takes a free slot when fewer runs are ahead of it in line than there are free slots, so the
 * first in line gets the first slot and a run that cannot be served waits without taking one. Two runs racing for one slot
 * are safe: `wx` lets exactly one through.
 */
export async function tryAcquire(ctx: QueueContext, leaseUntil?: number): Promise<AcquireAttempt> {
  const mine = await writeWaiter(ctx, leaseUntil)
  const slots = await scanSlots(ctx.dir, ctx.host)
  const line = await scanWaiters(ctx.dir, ctx.host)
  const ahead = line.filter((waiter) => waiter.record.token !== ctx.token && compareInLine(waiter.record, mine) < 0).length
  const free = ctx.limit - slots.length
  if (free > 0 && ahead < free) {
    const taken = new Set(slots.map((slot) => slot.index))
    for (let index = 0; index < ctx.limit; index++) {
      if (taken.has(index)) continue
      const record: SlotRecord = {
        v: 1,
        token: ctx.token,
        pid: process.pid,
        host: ctx.host.hostname,
        ...(ctx.ticket ? { ticket: ctx.ticket } : {}),
        stage: ctx.stage,
        command: ctx.command,
        startedAt: ctx.host.now(),
        worktree: ctx.worktree
      }
      if (await claimSlot(join(ctx.dir, slotFileName(index)), record)) {
        await removeWaiter(ctx)
        return { slot: index }
      }
    }
  }
  return {
    slot: undefined,
    position: ahead + 1,
    queued: line.length,
    holders: slots.flatMap((slot) => (slot.record ? [slot.record] : []))
  }
}

function ordinal(n: number): string {
  const suffix = ['th', 'st', 'nd', 'rd']
  const v = n % 100
  return `${n}${suffix[(v - 20) % 10] ?? suffix[v] ?? suffix[0]}`
}

/** Who a run of the queue is: its ticket as messages write it, or its worktree. `--ticket` takes any text, so one that is no ticket is shown behind a `#`, as it always was. */
export function runName(run: { ticket?: string; worktree: string }): string {
  if (!run.ticket) return run.worktree
  return isTicketRef(run.ticket) ? showTicket(run.ticket) : `#${run.ticket}`
}

/** The one line that says where a run stands: its place, and who holds the slots, with how long each has held them. */
export function describeQueue(attempt: { position: number; queued: number; holders: SlotRecord[] }, now: number): string {
  const holders = attempt.holders.map((holder) => `${runName(holder)} (${holder.stage}, ${Math.max(0, Math.round((now - holder.startedAt) / 60_000))} min)`).join(', ')
  return `${ordinal(attempt.position)} of ${attempt.queued}; held by ${holders || 'no run, the line is ahead'}`
}

async function waitForSlot(ctx: QueueContext, deps: QueueDeps, waitMinutes: number): Promise<number> {
  const deadline = deps.host.now() + waitMinutes * 60_000
  let last: string | undefined
  for (;;) {
    const attempt = await tryAcquire(ctx)
    if (attempt.slot !== undefined) return attempt.slot
    const line = describeQueue(attempt, deps.host.now())
    if (line !== last) {
      deps.err(`sf ci queue: waiting, ${line}`)
      last = line
    }
    if (deps.host.now() >= deadline) {
      await removeWaiter(ctx)
      throw new QueueError(`timed out after ${waitMinutes} min waiting for a slot: ${line}`, QUEUE_EXIT_BUSY, 'Retry later, or raise the limit with sf ci queue limit <n>.')
    }
    await deps.host.sleep(POLL_MS + Math.floor(deps.host.random() * (POLL_MS / 2)))
  }
}

export interface TreeState {
  clean: boolean
  tree: string
  head: string
}

export type GitRunner = (cwd: string, args: string[]) => Promise<string | undefined>

/** `git` with an argument list and `-C`, never a shell line; undefined when it fails. */
export function gitOutput(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(error ? undefined : stdout))
  })
}

/** Whether the checkout is clean (untracked files count: a new spec changes what Jest runs), with its tree and head. */
export async function treeState(root: string, git: GitRunner): Promise<TreeState | undefined> {
  const status = await git(root, ['status', '--porcelain'])
  const tree = await git(root, ['rev-parse', 'HEAD^{tree}'])
  const head = await git(root, ['rev-parse', 'HEAD'])
  if (status === undefined || tree === undefined || head === undefined) return undefined
  return { clean: status.trim() === '', tree: tree.trim(), head: head.trim() }
}

async function readRuns(dir: string): Promise<GreenRun[]> {
  let text: string
  try {
    text = await readFile(join(dir, RUNS_FILE), 'utf8')
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return []
    throw error
  }
  const runs: GreenRun[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isGreenRun(parsed)) runs.push(parsed)
    } catch {
      // A line that is not JSON is skipped: the record is a cache, never a source of truth.
    }
  }
  return runs
}

/** The latest green run of the same command on the same tree, if any. */
export async function findGreenRun(dir: string, tree: string, command: readonly string[]): Promise<GreenRun | undefined> {
  const wanted = JSON.stringify(command)
  return (await readRuns(dir)).reverse().find((run) => run.tree === tree && JSON.stringify(run.command) === wanted)
}

/** Append a green run. The file is capped at 64 KiB: the oldest records go first. Best effort: a lost record is only a rerun. */
export async function appendGreenRun(dir: string, run: GreenRun): Promise<void> {
  const lines = (await readRuns(dir)).map((entry) => JSON.stringify(entry))
  lines.push(JSON.stringify(run))
  while (lines.length > 1 && Buffer.byteLength(lines.join('\n') + '\n') > RUNS_CAP_BYTES) lines.shift()
  await writeFile(join(dir, RUNS_FILE), lines.join('\n') + '\n', { mode: 0o600 })
}

export interface QueueRunOptions {
  /** The checkout the command runs in (a worktree root). */
  root: string
  command: string[]
  ticket?: string
  stage?: QueueStage
  waitMinutes?: number
  /** One attempt: exit 75 with the place kept for `LEASE_MS` when no slot is free. */
  noWait?: boolean
  /** Run even when a green run on the same tree is recorded. */
  noReuse?: boolean
}

export interface QueueDeps {
  host: QueueHost
  /** The clone's queue directory (`<git-common-dir>/saasfoundry/ci-queue`). */
  dir: string
  /** The number of full runs that may go at once in the clone. */
  limit: number
  env: NodeJS.ProcessEnv
  git: GitRunner
  out: (text: string) => void
  err: (text: string) => void
}

/** The queue directory of the clone `root` belongs to; a checkout without a Git directory has none. */
export async function queueDirFor(root: string): Promise<string> {
  const commonDir = await resolveGitCommonDir(root)
  if (!commonDir) throw new QueueError('this is not a Git checkout: the queue lives in the Git directory of the clone.', QUEUE_EXIT_UNUSABLE, 'Run it from a checkout of the project.')
  return join(commonDir, 'saasfoundry', QUEUE_SUBDIR)
}

async function ensureDir(dir: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    if (['EACCES', 'EPERM', 'EROFS'].some((code) => isErrno(error, code)))
      throw new QueueError(
        `cannot write the queue directory ${dir}.`,
        QUEUE_EXIT_UNUSABLE,
        'Allow the write under the Git directory, or run the command directly as the developer: a fallback directory would silently break the limit.'
      )
    throw error
  }
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  return 128 + (signal ? (osConstants.signals[signal] ?? 0) : 0)
}

/** Run the command with its argument list, its stdio inherited, and forward the signals that reach this process to it. */
function runChild(command: string[], env: NodeJS.ProcessEnv, cwd: string, deps: QueueDeps, onSpawn: (pid: number) => Promise<void>): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env, cwd })
    const forwarders = SIGNALS.map((signal) => [signal, () => child.kill(signal)] as const)
    for (const [signal, forward] of forwarders) process.on(signal, forward)
    let spawned: Promise<void> = Promise.resolve()
    const finish = (code: number): void => {
      for (const [signal, forward] of forwarders) process.off(signal, forward)
      void spawned.then(() => resolve(code))
    }
    child.once('spawn', () => {
      if (child.pid !== undefined) spawned = onSpawn(child.pid).catch(() => undefined)
    })
    child.once('error', (error) => {
      deps.err(`sf ci queue: cannot run ${command[0]}: ${error.message}`)
      finish(1)
    })
    child.once('exit', (code, signal) => finish(code ?? signalExitCode(signal)))
  })
}

/**
 * `sf ci queue run`: wait for a slot, run the command, release the slot. A command run inside another queued run (the nested
 * token is in the environment and names a live slot) runs at once, so an npm script that calls the queue does not wait for itself.
 */
export async function runQueued(options: QueueRunOptions, deps: QueueDeps): Promise<number> {
  const { command } = options
  if (command.length === 0) throw new QueueError('no command to run: give it after --, such as sf ci queue run -- npm test.', QUEUE_EXIT_UNUSABLE)
  const nested = deps.env[SLOT_ENV]
  if (nested !== undefined && (await scanSlots(deps.dir, deps.host)).some((slot) => slot.record?.token === nested)) return runChild(command, deps.env, options.root, deps, async () => undefined)
  const stage = options.stage ?? inferStage(command)
  if (!options.noReuse) {
    const start = await treeState(options.root, deps.git)
    const green = start?.clean ? await findGreenRun(deps.dir, start.tree, command) : undefined
    if (green) {
      deps.out(`reused: green on ${green.head} (same tree), ${green.finishedAt}`)
      return 0
    }
  }
  await ensureDir(deps.dir)
  const ctx: QueueContext = {
    dir: deps.dir,
    host: deps.host,
    limit: deps.limit,
    stage,
    ...(options.ticket ? { ticket: options.ticket } : {}),
    worktree: options.root.split(/[\\/]/).filter(Boolean).pop() ?? 'worktree',
    waitKey: waitKeyOf(options.root, options.ticket, stage),
    token: randomUUID(),
    command
  }
  let slot: number
  if (options.noWait) {
    const attempt = await tryAcquire(ctx, deps.host.now() + LEASE_MS)
    if (attempt.slot === undefined) throw new QueueError(`no slot free: ${describeQueue(attempt, deps.host.now())}`, QUEUE_EXIT_BUSY, 'Retry within 5 minutes to keep your place in line.')
    slot = attempt.slot
  } else {
    slot = await waitForSlot(ctx, deps, options.waitMinutes ?? DEFAULT_WAIT_MINUTES)
  }
  const slotPath = join(deps.dir, slotFileName(slot))
  const heartbeat = setInterval(() => void utimes(slotPath, new Date(), new Date()).catch(() => undefined), HEARTBEAT_MS)
  heartbeat.unref()
  const before = await treeState(options.root, deps.git)
  const startedAt = deps.host.now()
  let code: number
  try {
    code = await runChild(command, { ...deps.env, [SLOT_ENV]: ctx.token }, options.root, deps, async (pid) => {
      const entry = await readEntry(slotPath, isSlotRecord)
      if (entry.kind === 'ok' && entry.value.token === ctx.token) await writeFile(slotPath, JSON.stringify({ ...entry.value, childPid: pid }) + '\n', { mode: 0o600 })
    })
  } finally {
    clearInterval(heartbeat)
    await releaseSlot(slotPath, ctx.token)
  }
  if (code === 0 && before?.clean) {
    const after = await treeState(options.root, deps.git)
    if (after?.clean && after.tree === before.tree)
      await appendGreenRun(deps.dir, {
        v: 1,
        tree: before.tree,
        head: before.head,
        command,
        ...(options.ticket ? { ticket: options.ticket } : {}),
        stage,
        exit: 0,
        finishedAt: new Date(deps.host.now()).toISOString(),
        durationMs: deps.host.now() - startedAt
      })
  }
  return code
}

export interface QueueStatusView {
  limit: number
  source: 'manifest' | 'default'
  issues: QueueLimitIssue[]
  holders: { ticket?: string; stage: QueueStage; worktree: string; startedAt: string; command: string[] }[]
  waiters: { position: number; ticket?: string; stage: QueueStage; worktree: string; enqueuedAt: string }[]
  recentGreen: { head: string; command: string[]; finishedAt: string }[]
}

/** What `sf ci queue status` reports: the limit and its source, the holders and the line, and the last green runs. */
export async function queueStatus(dir: string, host: QueueHost, limit: number, source: 'manifest' | 'default', issues: QueueLimitIssue[]): Promise<QueueStatusView> {
  const slots = await scanSlots(dir, host)
  const line = await scanWaiters(dir, host)
  const runs = (await readRuns(dir)).slice(-RECENT_RUNS).reverse()
  return {
    limit,
    source,
    issues,
    holders: slots.flatMap((slot) =>
      slot.record
        ? [
            {
              ...(slot.record.ticket ? { ticket: slot.record.ticket } : {}),
              stage: slot.record.stage,
              worktree: slot.record.worktree,
              startedAt: new Date(slot.record.startedAt).toISOString(),
              command: slot.record.command
            }
          ]
        : []
    ),
    waiters: line.map((waiter, index) => ({
      position: index + 1,
      ...(waiter.record.ticket ? { ticket: waiter.record.ticket } : {}),
      stage: waiter.record.stage,
      worktree: waiter.record.worktree,
      enqueuedAt: new Date(waiter.record.enqueuedAt).toISOString()
    })),
    recentGreen: runs.map((run) => ({ head: run.head, command: run.command, finishedAt: run.finishedAt }))
  }
}
