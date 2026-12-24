import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { resolveGitCommonDir } from '../harness/git-agent-scope'
import type { CiKind } from '../types'
import { isObject } from './config-issue'
import { CI_KINDS } from './kinds'
import { isMachineLabel } from './resources'
import { printable } from './usage-core'

/**
 * The journal of an executor (#1424 defined it for `sf ci report`, #1423 completes it): what a program that drives the machines a project lends writes down
 * when a machine crossed its commitment, and what it did about it. **SaaSFoundry never writes it and reads it only through this file**: `sf ci report` counts
 * it, `sf ci events` tells it, and both go through `scanExecutorJournal`, so that a line is read by one parser and a hostile one is refused in one place.
 *
 * ## The file
 *
 * `<git directory of the clone>/saasfoundry/ci-executor-events.jsonl`: the clone's own, never committed, where DS-CIP-001 keeps what must not reach the
 * repository. One JSON object per line, nothing else on a line, appended by the executor:
 *
 * ```json
 * {"v":1,"at":"2026-12-03T02:14:00Z","machine":"mac-mini","type":"breach","commitment":"maxCores","job":"unit","action":"suspended"}
 * ```
 *
 * It stays at **version 1**, and a field that a later release adds is optional, so that a reader of version 1 still reads the line (a field it does not know is
 * ignored). Every line is hostile data: whoever can write to the Git directory of the clone can write one, and so can a program that is confused. **Nothing a
 * line says is printed as it says it**: a journal is shown on screens and in reports, and no filter of the shapes an address can take is ever complete, so a text
 * field is shown only when it **is** a name that the project itself declares (a label of `ci.resources`, a job of its workflows or of `.molten/project.json`), or
 * one of a closed set. It is then shown in the spelling of the project, never in the journal's. What is neither is replaced by a neutral word, counted, and never
 * printed.
 *
 * | key          | |
 * | ------------ | --- |
 * | `v`          | `1`. A line of another version is not read, and is counted. |
 * | `at`         | When it happened: an ISO 8601 instant **with its zone** (`2026-12-03T02:14:00Z`, `2026-12-03T04:14:00+02:00`). A date with no zone, a day that does not exist (`2026-02-30`) or any other spelling makes the line unreadable. An event dated in the future is flagged. |
 * | `machine`    | The label of a machine of `ci.resources.machines` (any case). An event of another machine is not counted, and is counted as such. It is shown as the project spells it. |
 * | `type`       | `breach` (the machine crossed a commitment), `suspension` (a job was suspended or sent elsewhere) or `incident` (a protected site crossed its threshold). |
 * | `commitment` | Optional. The commitment a breach crossed, one of `maxCores`, `maxMemoryGb`, `maxDiskGb`, `window`, `windows`, `load`, `maxLoadPerCore`. Any other name is withheld. |
 * | `site`       | Optional. The label of the protected site of an incident, as the machine lists it in `commitment.protect`. Any other text is withheld (its URL stays on the executor's computer). |
 * | `job`        | Optional. The job the event is about, **by the name the project declares** (a job of the workflow `sf ci generate` writes, of a workflow of the project, a job of `.molten/project.json` or a status of `workflow.localCi.requiredStatuses`). Any other name is shown as `a job this project does not declare`. |
 * | `action`     | Optional. What the executor did: `waited`, `suspended`, `resumed`, `rescheduled`, `cancelled` or `notified`. Any other word is not read. |
 * | `to`         | Optional, for a rescheduled job. The resource it went to: `github`, or the label of a machine of the project. Any other text is not read. It names a place and never locates one. |
 * | `kind`       | Optional. The kind of work of the job: `agentTests`, `prReady`, `nightly` or `release`. |
 *
 * An empty journal is an executor that watched and saw nothing. A line that cannot be read is counted, and makes the totals a lower bound, and so does a journal
 * longer than the limits: **the most recent part is read** (the end of the file, from the first whole line the limit leaves), and the oldest events are said not to
 * have been, with the oldest date that was. A line repeated exactly is counted once. A last line that has no end yet (an executor is appending it) is not read, and says so.
 */

export const EXECUTOR_JOURNAL_FILE = 'ci-executor-events.jsonl'
export const EXECUTOR_EVENT_VERSION = 1
export const EXECUTOR_EVENT_TYPES = ['breach', 'suspension', 'incident'] as const
export type ExecutorEventType = (typeof EXECUTOR_EVENT_TYPES)[number]
/** What an executor did about an event: a closed set, so that a program cannot make the command say what it likes. */
export const EXECUTOR_EVENT_ACTIONS = ['waited', 'suspended', 'resumed', 'rescheduled', 'cancelled', 'notified'] as const
export type ExecutorEventAction = (typeof EXECUTOR_EVENT_ACTIONS)[number]
/** The commitments a breach or a suspension can name: a closed set, so that what an executor writes there is never an address or a sentence of its own. */
export const EXECUTOR_COMMITMENTS = ['maxCores', 'maxMemoryGb', 'maxDiskGb', 'window', 'windows', 'load', 'maxLoadPerCore'] as const
/** What stands in for a `commitment` or a `site` that did not hold: a word that is no value, so that nothing of what was written is shown. */
export const EXECUTOR_WITHHELD = '(withheld)'
/** What stands in for a `job` that the project does not declare, in the text and in the JSON: the name the journal gave is never shown. */
export const EXECUTOR_UNDECLARED_JOB = 'a job this project does not declare'

/** The most lines read (the last ones), the longest one and the most bytes (the last ones): a journal that is not what it says must not hold a command. */
export const EXECUTOR_MAX_LINES = 500_000
export const EXECUTOR_MAX_LINE_LENGTH = 16_384
export const EXECUTOR_MAX_BYTES = 256 * 1024 * 1024
/** An event dated further ahead than this is flagged: a clock that is a little fast is not a forged date. */
export const EXECUTOR_FUTURE_SKEW_MS = 5 * 60 * 1000

// ---- instants ---------------------------------------------------------------------------------------------------------------------------------

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2}):(\d{2}))$/

const isLeap = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
const daysIn = (year: number, month: number): number => (month === 2 ? (isLeap(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31)

function validDay(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysIn(year, month)
}

/**
 * An instant as the contract spells it, in epoch milliseconds, or `undefined`: ISO 8601 with a zone (`Z` or `+HH:MM`), a day that exists (`2026-02-30` is not
 * read as the 2nd of March), a time of the day that exists, and nothing else around it. With `day` set, a bare day (`2026-12-01`, UTC midnight) is read too.
 */
export function parseInstant(value: string, options: { day?: boolean } = {}): number | undefined {
  const bare = DAY.exec(value)
  if (bare !== null) {
    if (options.day !== true || !validDay(Number(bare[1]), Number(bare[2]), Number(bare[3]))) return undefined
    const parsed = Date.parse(`${value}T00:00:00Z`)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  const match = INSTANT.exec(value)
  if (match === null) return undefined
  const [, year, month, day, hour, minute, second, , offsetHour, offsetMinute] = match
  if (!validDay(Number(year), Number(month), Number(day))) return undefined
  if (Number(hour) > 23 || Number(minute) > 59 || (second !== undefined && Number(second) > 59)) return undefined
  if (offsetHour !== undefined && (Number(offsetHour) > 23 || Number(offsetMinute) > 59)) return undefined
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : parsed
}

/** An instant for a sentence: `2026-12-03T02:14Z`. */
export const instantText = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16)}Z`

// ---- one event --------------------------------------------------------------------------------------------------------------------------------

/** One event of the journal, as the parser keeps it: the text fields are plain (no control character), and the closed ones are what the closed sets hold. */
export interface ExecutorEvent {
  /** Epoch milliseconds. */
  at: number
  /** The label the journal wrote. It is matched to a declared machine and never printed as written. */
  machine: string
  type: ExecutorEventType
  commitment?: string
  site?: string
  job?: string
  action?: ExecutorEventAction
  /** The resource a rescheduled job went to: `github` or a label. */
  to?: string
  kind?: CiKind
  /** Dated after now (by more than the skew): the clock of the machine that wrote it is ahead, or the date is forged. Set by the scan, never by the line. */
  future?: true
}

/** Where the journal of a clone is. */
export async function executorJournalPath(root: string): Promise<string | undefined> {
  const commonDir = await resolveGitCommonDir(root)
  return commonDir === undefined ? undefined : join(commonDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE)
}

/** The fields that a line carried and this version could not read or would not show: named, never echoed. */
type DroppedField = 'action' | 'to' | 'kind' | 'commitment' | 'site' | 'job'
const DROPPED_PHRASE: Readonly<Record<DroppedField, string>> = {
  action: 'an action that this version does not read: it is shown as not stated',
  to: 'a target that is neither github nor a machine of the project: it is shown as not stated',
  kind: 'a kind of work that this version does not read: it is shown as not stated',
  commitment: `a commitment that is none of ${EXECUTOR_COMMITMENTS.join(', ')}: it is shown as ${EXECUTOR_WITHHELD}`,
  site: `a site that the machine does not list in commitment.protect: it is shown as ${EXECUTOR_WITHHELD}`,
  job: `a job that this project does not declare: it is shown as "${EXECUTOR_UNDECLARED_JOB}"`
}

/**
 * The jobs a project declares, as the reader of the journal needs them: the name the project gives a job, for a name that the journal wrote. A name that is not
 * one of the project's gives `undefined`, and is never shown: no filter of the shapes an address can take is ever complete, so what is shown is what the project
 * itself named, in its spelling (`declared-jobs.ts` reads them).
 */
export interface DeclaredJobs {
  resolve: (name: string) => string | undefined
  /** Why no name, or not every name, can be shown: said in the note that counts the jobs left out. Absent: every place that declares jobs was read. */
  why?: string
}

export interface EventContext {
  /** The protected sites a machine lists in `commitment.protect`, by the label the journal gives the machine (any case); `undefined` for a machine that is not declared. */
  sites?: (machine: string) => readonly string[] | undefined
  /**
   * The name the project gives a job that the journal names, or `undefined` for a job it does not declare. Absent: the project's jobs are not known, so no job is
   * read (the caller shows none).
   */
  job?: (name: string) => string | undefined
  /** The resource of the project that a name stands for (`github`, or a machine of the project, any case), spelled as the project does, or `undefined`. Absent: `github` only. */
  resource?: (name: string) => string | undefined
}

const githubOnly = (name: string): string | undefined => (name.toLowerCase() === 'github' ? 'github' : undefined)

/**
 * One line as an event, or `undefined` when it is not an event of this version: not JSON, not an object, another version, no instant, an instant that is not ISO
 * 8601 with a zone, no machine, a type outside the closed set, or longer than an event can be. An optional field that does not hold is left out and named in
 * `dropped`: the event is still one. A `commitment` or a `site` that does not hold is replaced by `(withheld)`, a `job` that the project does not declare by
 * `a job this project does not declare`, and each is named in `dropped` too.
 */
export function parseExecutorEvent(line: string, context: EventContext = {}): { event: ExecutorEvent; dropped: DroppedField[] } | undefined {
  if (line.length > EXECUTOR_MAX_LINE_LENGTH) return undefined
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isObject(value) || value.v !== EXECUTOR_EVENT_VERSION) return undefined
  const at = typeof value.at === 'string' ? parseInstant(value.at) : undefined
  if (at === undefined || typeof value.machine !== 'string' || !(EXECUTOR_EVENT_TYPES as readonly unknown[]).includes(value.type)) return undefined
  const dropped: DroppedField[] = []
  /** A text that is there: not blank, and a string. Anything else is left out, silently, as it always was. */
  const present = (field: unknown): string | undefined => (typeof field === 'string' && field.trim() !== '' ? field.trim() : undefined)

  let commitment: string | undefined
  const crossed = present(value.commitment)
  if (crossed !== undefined) {
    if ((EXECUTOR_COMMITMENTS as readonly string[]).includes(crossed)) commitment = crossed
    else {
      commitment = EXECUTOR_WITHHELD
      dropped.push('commitment')
    }
  }
  let site: string | undefined
  const named = present(value.site)
  if (named !== undefined) {
    const declared = context.sites?.(value.machine)
    const listed = declared === undefined ? undefined : declared.find((label) => label.toLowerCase() === named.toLowerCase())
    if (isMachineLabel(named) && (declared === undefined || listed !== undefined)) site = listed ?? named
    else {
      site = EXECUTOR_WITHHELD
      dropped.push('site')
    }
  }
  // a job is shown only when it IS a name the project declares, and then in the project's spelling: what the journal wrote is never what is shown
  let job: string | undefined
  const worked = present(value.job)
  if (worked !== undefined && context.job !== undefined) {
    const declared = context.job(worked)
    if (declared !== undefined) job = declared
    else {
      job = EXECUTOR_UNDECLARED_JOB
      dropped.push('job')
    }
  }

  let action: ExecutorEventAction | undefined
  if (value.action !== undefined) {
    if ((EXECUTOR_EVENT_ACTIONS as readonly unknown[]).includes(value.action)) action = value.action as ExecutorEventAction
    else dropped.push('action')
  }
  // a place is named, never located: only `github` or a machine the project declares is read, in the project's spelling
  let to: string | undefined
  if (value.to !== undefined) {
    const place = typeof value.to === 'string' ? (context.resource ?? githubOnly)(value.to.trim()) : undefined
    if (place !== undefined) to = place
    else dropped.push('to')
  }
  let kind: CiKind | undefined
  if (value.kind !== undefined) {
    if ((CI_KINDS as readonly unknown[]).includes(value.kind)) kind = value.kind as CiKind
    else dropped.push('kind')
  }
  return {
    event: {
      at,
      machine: value.machine,
      type: value.type as ExecutorEventType,
      ...(commitment !== undefined ? { commitment } : {}),
      ...(site !== undefined ? { site } : {}),
      ...(job !== undefined ? { job } : {}),
      ...(action !== undefined ? { action } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(kind !== undefined ? { kind } : {})
    },
    dropped
  }
}

// ---- the file ---------------------------------------------------------------------------------------------------------------------------------

export interface JournalScanOptions {
  maxLines?: number
  maxBytes?: number
  /** The protected sites each machine lists, by the label of the machine: an incident names one of them, or its site is withheld. Absent: any label is accepted. */
  sites?: ReadonlyMap<string, readonly string[]>
  /**
   * The jobs the project declares: a job of the journal is shown by the name the project gives it, or as `a job this project does not declare`. Absent: the
   * caller shows no job (`sf ci report` counts none), so no job is read, and none is counted as undeclared.
   */
  jobs?: DeclaredJobs
  /** Epoch milliseconds that "now" is, to flag the events dated after it. */
  now?: number
}

/** The protected sites that each declared machine lists in `commitment.protect`, by the label of the machine: what an incident of the journal may name. */
export function protectedSites(machines: readonly { label: string; commitment?: { protect?: readonly { label: string }[] } }[]): Map<string, string[]> {
  return new Map(machines.map((machine) => [machine.label, (machine.commitment?.protect ?? []).map((site) => site.label)]))
}

/** Why a journal cannot be read: told apart, because what each says about the machines is not the same. */
export type JournalCause = 'not-a-checkout' | 'not-there' | 'permission' | 'link' | 'folder' | 'pipe' | 'not-a-file' | 'unreadable'

/** The journal holds more than the part read: its oldest events were left out, and `oldest` is the date of the oldest event that was read (`null`: none of them has one). */
export interface JournalOlder {
  oldest: number | null
  /** What cut the file: its size, or its number of lines. */
  limit: 'bytes' | 'lines'
}

/** What a scan found around the events it handed over. */
export type JournalScan =
  | { available: false; reason: string; cause: JournalCause }
  | {
      available: true
      /** Why the totals are a lower bound. Empty: every line was read. */
      problems: string[]
      partial: boolean
      /** What was read and could not be used in full, without making the totals a lower bound: said, never an error. */
      notes: string[]
      /** The lines (not empty) that were read. */
      lines: number
      /** `null`: the whole journal was read. */
      older: JournalOlder | null
    }

const sizeText = (bytes: number): string => (bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MiB` : `${bytes} bytes`)
const unavailable = (cause: JournalCause, reason: string): JournalScan => ({ available: false, reason, cause })

/** What a path that is not a regular file is, in the words of the reason. */
function notAFile(found: Stats): JournalScan {
  if (found.isSymbolicLink()) return unavailable('link', 'the journal of the executor is a symbolic link, and a link is never followed')
  if (found.isDirectory()) return unavailable('folder', 'the journal of the executor is a folder, not a file')
  if (found.isFIFO()) return unavailable('pipe', 'the journal of the executor is a pipe (FIFO), not a file')
  return unavailable('not-a-file', 'the journal of the executor is neither a file nor a folder (a socket or a device)')
}

function failed(error: unknown): JournalScan {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT') return unavailable('not-there', 'no executor has recorded anything in this clone (the journal is not there)')
  if (code === 'ELOOP') return unavailable('link', 'the journal of the executor is a symbolic link, and a link is never followed')
  const shown = printable(String(code ?? 'unknown error'), 20)
  if (code === 'EACCES' || code === 'EPERM') return unavailable('permission', `the journal of the executor is there, but the system refuses to read it (${shown})`)
  return unavailable('unreadable', `the journal of the executor cannot be read (${shown})`)
}

interface RawLine {
  text: string
  /** The line was longer than an event can be: its text is not kept. */
  oversize: boolean
  /** The line ended with a line feed. The last one of a file may not: an executor may be appending it. */
  terminated: boolean
}

/**
 * The lines of a stream of bytes, one at a time and never more than one line of text in memory (what is remembered of the lines already read is a fingerprint
 * each, in a table of a fixed size: `LineFingerprints`): a line that goes on past the length of an event is dropped as it comes, so that a file with no line feed
 * in it, or with a line of a gigabyte, costs no more than one without. Only a line feed ends a line; a carriage return before it is
 * dropped, and one inside a line makes it unreadable. `skipFirst`: the stream starts inside a line, whose end is dropped.
 */
async function* linesOf(source: AsyncIterable<Buffer | string> | Iterable<Buffer | string>, skipFirst: boolean): AsyncGenerator<RawLine> {
  const decoder = new StringDecoder('utf8')
  // a line this long, and its carriage return, may be an event
  const limit = EXECUTOR_MAX_LINE_LENGTH + 1
  let skipping = skipFirst
  let current = ''
  let oversize = false
  const add = (piece: string): void => {
    if (oversize) return
    if (current.length + piece.length > limit) {
      oversize = true
      current = ''
    } else current += piece
  }
  for await (const chunk of source) {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let from = 0
    if (skipping) {
      const first = text.indexOf('\n')
      if (first === -1) continue
      skipping = false
      from = first + 1
    }
    for (;;) {
      const feed = text.indexOf('\n', from)
      add(feed === -1 ? text.slice(from) : text.slice(from, feed))
      if (feed === -1) break
      yield { text: current.endsWith('\r') ? current.slice(0, -1) : current, oversize, terminated: true }
      current = ''
      oversize = false
      from = feed + 1
    }
  }
  if (skipping) return
  add(decoder.end())
  if (current !== '' || oversize) yield { text: current, oversize, terminated: false }
}

interface Part {
  /** Where the part that is read starts. */
  start: number
  /** The part starts inside a line, whose end is dropped. */
  skipFirst: boolean
  older: JournalOlder['limit'] | null
}

const SEEK_BLOCK = 1024 * 1024

/**
 * The part of the file that is read: its end. Going back from the end of the file, one block at a time, it stops at the first line feed that would leave more
 * lines than the limit holds, or at the limit of bytes, and starts after a whole line: the line that the limit of bytes cuts is dropped, with a count of nothing
 * (it is an older event, which the scan says was not read). A file no longer than the limit of lines in bytes cannot hold more lines than that, and is read whole.
 */
async function partOf(handle: FileHandle, size: number, maxLines: number, maxBytes: number): Promise<Part> {
  const floor = Math.max(0, size - maxBytes)
  if (size === 0 || (floor === 0 && size <= maxLines)) return { start: 0, skipFirst: false, older: null }
  const block = Buffer.allocUnsafe(Math.min(SEEK_BLOCK, size))
  let position = size
  let feeds = 0
  let target = 0
  while (position > floor) {
    const length = Math.min(block.length, position - floor)
    position -= length
    const { bytesRead } = await handle.read(block, 0, length, position)
    if (bytesRead !== length) throw Object.assign(new Error('the journal changed while it was read'), { code: 'EIO' })
    // the lines that the limit holds are the last ones: when the file ends with a line feed, that one closes the last line, and not a line more
    if (target === 0) target = block[bytesRead - 1] === 10 ? maxLines + 1 : maxLines
    for (let index = bytesRead - 1; index >= 0; index -= 1) {
      if (block[index] !== 10) continue
      feeds += 1
      if (feeds === target) return { start: position + index + 1, skipFirst: false, older: 'lines' }
    }
  }
  if (floor === 0) return { start: 0, skipFirst: false, older: null }
  // the limit of bytes cuts the file: its first byte starts a line when the one before it ends one
  const before = Buffer.alloc(1)
  await handle.read(before, 0, 1, floor - 1)
  return { start: floor, skipFirst: before[0] !== 10, older: 'bytes' }
}

/**
 * What a line is read against: the machines the project declares (a place a job went to is `github` or one of them, in the project's spelling), the sites each
 * lists, and the jobs the project declares.
 */
function contextOf(labels: readonly string[], options: JournalScanOptions): EventContext {
  const machines = new Map(labels.map((label) => [label.toLowerCase(), label]))
  const sites = options.sites
  const jobs = options.jobs
  return {
    ...(sites === undefined ? {} : { sites: (machine: string) => (machines.has(machine.toLowerCase()) ? (sites.get(machines.get(machine.toLowerCase()) as string) ?? []) : undefined) }),
    ...(jobs === undefined ? {} : { job: jobs.resolve }),
    resource: (name) => githubOnly(name) ?? machines.get(name.toLowerCase())
  }
}

/**
 * Read the journal of an executor and hand each event of a declared machine to `onEvent`, with the label the project gives that machine (the journal's own
 * spelling is never printed). The one place a line of the journal is read: a line that is not an event of version 1, an event of a machine the project does
 * not declare, a journal longer than the limits (its most recent part is read, and the oldest events are said not to have been), a last line that is not
 * complete: each is counted and said in `problems`, which make the totals of a caller a lower bound. A journal that is not there, is not a file or cannot be
 * read is **unavailable**, with the cause, which a caller says as such and never as zero events: nobody may have been watching. The scan never throws.
 */
export async function scanExecutorJournal(
  path: string | undefined,
  labels: readonly string[],
  onEvent: (event: ExecutorEvent, label: string) => void,
  options: JournalScanOptions = {}
): Promise<JournalScan> {
  const maxLines = options.maxLines ?? EXECUTOR_MAX_LINES
  const maxBytes = options.maxBytes ?? EXECUTOR_MAX_BYTES
  const now = options.now ?? Date.now()
  if (path === undefined) return unavailable('not-a-checkout', 'this is not a Git checkout, so there is no journal of an executor')

  let handle: FileHandle | undefined
  try {
    const found = await lstat(path)
    if (!found.isFile()) return notAFile(found)
    // never follow a link and never wait for a pipe, whatever the path became since it was looked at
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = await handle.stat()
    if (!opened.isFile()) return notAFile(opened)
    const part = await partOf(handle, opened.size, maxLines, maxBytes)
    return await readPart(handle, opened.size, part, { labels, onEvent, maxLines, maxBytes, now, context: contextOf(labels, options), jobsWhy: options.jobs?.why })
  } catch (error) {
    return failed(error)
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

interface ReadSetup {
  labels: readonly string[]
  onEvent: (event: ExecutorEvent, label: string) => void
  maxLines: number
  maxBytes: number
  now: number
  context: EventContext
  /** Why no job name, or not every one, can be shown (`DeclaredJobs.why`), said beside the count of the jobs left out. */
  jobsWhy: string | undefined
}

/**
 * The lines already read, remembered by a 64-bit fingerprint each, in a table of a fixed size: a line repeated exactly is one event. The table holds twice the
 * lines the scan can read (8 MiB for the 500000 of the limit), whatever the journal is, and no line is kept. A line whose fingerprint is that of an earlier one
 * is a repeat (the chance that two different lines share one is about one in 10^8 for 500000 lines); when the table is full (it cannot be, by the limit of
 * lines) a line is read as new, never as a repeat, so that an event is never dropped for want of room.
 */
export class LineFingerprints {
  private readonly slots: Uint32Array
  private readonly mask: number
  private readonly room: number
  private used = 0

  constructor(lines: number) {
    let capacity = 16
    while (capacity < lines * 2) capacity *= 2
    this.slots = new Uint32Array(capacity * 2)
    this.mask = capacity - 1
    this.room = Math.floor(capacity * 0.75)
  }

  /** What the table costs, in bytes: fixed by the number of lines it is made for, and the same whatever the journal holds. */
  get bytes(): number {
    return this.slots.byteLength
  }

  /** `true` when a line with this text was seen before; otherwise the line is remembered. */
  seen(text: string): boolean {
    const digest = createHash('sha256').update(text).digest()
    const high = digest.readUInt32LE(0)
    // zero in both halves stands for an empty slot
    const low = digest.readUInt32LE(4) || 1
    let slot = high & this.mask
    for (;;) {
      const at = slot * 2
      if (this.slots[at] === 0 && this.slots[at + 1] === 0) {
        if (this.used < this.room) {
          this.slots[at] = high
          this.slots[at + 1] = low
          this.used += 1
        }
        return false
      }
      if (this.slots[at] === high && this.slots[at + 1] === low) return true
      slot = (slot + 1) & this.mask
    }
  }
}

async function readPart(handle: FileHandle, size: number, part: Part, setup: ReadSetup): Promise<JournalScan> {
  const { onEvent, maxLines, maxBytes, now, context } = setup
  const byLabel = new Map(setup.labels.map((label) => [label.toLowerCase(), label]))
  const seen = new LineFingerprints(maxLines)
  const dropped = new Map<DroppedField, number>()
  let unreadable = 0
  let unknownMachine = 0
  let duplicates = 0
  let future = 0
  let incomplete = false
  let lines = 0
  let oldest: number | undefined

  // the part is read up to the size that was looked at: what an executor appends meanwhile is for the next reading
  const source = size === 0 ? [] : handle.createReadStream({ start: part.start, end: size - 1, autoClose: false })
  for await (const line of linesOf(source, part.skipFirst)) {
    if (!line.oversize && line.text.trim() === '') continue
    lines += 1
    if (line.oversize) {
      unreadable += 1
      continue
    }
    // a line repeated exactly (an executor that writes it again after a crash) is one event
    if (seen.seen(line.text)) {
      duplicates += 1
      continue
    }
    const parsed = parseExecutorEvent(line.text, context)
    if (parsed === undefined) {
      // the last line of a file that has no end, and that is no longer than an event: an executor is appending it, or it was cut. It is not an event that was
      // refused, it is one that is not there yet
      if (!line.terminated) incomplete = true
      else unreadable += 1
      continue
    }
    if (oldest === undefined || parsed.event.at < oldest) oldest = parsed.event.at
    const label = byLabel.get(parsed.event.machine.toLowerCase())
    if (label === undefined) {
      unknownMachine += 1
      continue
    }
    for (const field of parsed.dropped) dropped.set(field, (dropped.get(field) ?? 0) + 1)
    if (parsed.event.at > now + EXECUTOR_FUTURE_SKEW_MS) {
      future += 1
      onEvent({ ...parsed.event, future: true }, label)
    } else onEvent(parsed.event, label)
  }

  const older: JournalOlder | null = part.older === null ? null : { oldest: oldest ?? null, limit: part.older }
  const problems: string[] = []
  if (unreadable > 0) problems.push(`${unreadable} line(s) of the journal of the executor are not events of version ${EXECUTOR_EVENT_VERSION} and were not counted`)
  if (unknownMachine > 0) problems.push(`${unknownMachine} event(s) of the journal name a machine that ci.resources.machines does not declare and were not counted`)
  if (older !== null) problems.push(olderText(older, maxLines, maxBytes))
  if (incomplete) problems.push('the last line of the journal of the executor is not complete (an executor may be writing it) and was not counted')
  // in the order of the fields, so that the same journal always gives the same notes
  const notes = (Object.keys(DROPPED_PHRASE) as DroppedField[])
    .filter((field) => dropped.has(field))
    .map((field) => `${dropped.get(field)} event(s) carry ${DROPPED_PHRASE[field]}${field === 'job' && setup.jobsWhy !== undefined ? ` (${setup.jobsWhy})` : ''}`)
  if (future > 0)
    notes.push(`${future} event(s) are dated in the future (the clock of the machine that wrote them is ahead, or the date is forged): sf ci events flags them, and sf ci report does not count them`)
  if (duplicates > 0) notes.push(`${duplicates} line(s) repeat an earlier line of the journal exactly and were counted once`)
  return { available: true, problems, partial: problems.length > 0, notes, lines, older }
}

/** Why the oldest events were not read, and from when they were. */
export function olderText(older: JournalOlder, maxLines: number, maxBytes: number): string {
  const size =
    older.limit === 'bytes'
      ? `the journal of the executor is larger than ${sizeText(maxBytes)}: only its last ${sizeText(maxBytes)} were read`
      : `the journal of the executor has more than ${maxLines} lines: only its last ${maxLines} were read`
  return `${size}, so its older events were not read (${older.oldest === null ? 'no event of the part read has a date' : `the oldest event read is dated ${instantText(older.oldest)}`})`
}
