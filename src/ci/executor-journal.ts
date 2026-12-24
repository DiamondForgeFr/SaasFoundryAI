import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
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
 * ignored). Every line is hostile data: whoever can write to the Git directory of the clone can write one, and so can a program that is confused.
 *
 * | key          | |
 * | ------------ | --- |
 * | `v`          | `1`. A line of another version is not read, and is counted. |
 * | `at`         | When it happened, an ISO 8601 instant. |
 * | `machine`    | The label of a machine of `ci.resources.machines`. An event of another machine is not counted, and is counted as such. |
 * | `type`       | `breach` (the machine crossed a commitment), `suspension` (a job was suspended or sent elsewhere) or `incident` (a protected site crossed its threshold). |
 * | `commitment` | Optional. The commitment a breach crossed (`maxCores`, `window`, `load`...). Plain text of at most 40 characters. |
 * | `site`       | Optional. The label of the protected site of an incident (its URL stays on the executor's computer). Plain text of at most 40 characters. |
 * | `job`        | Optional. The job the event is about, as the executor names it. Plain text of at most 80 characters. |
 * | `action`     | Optional. What the executor did: `waited`, `suspended`, `resumed`, `rescheduled`, `cancelled` or `notified`. Any other word is not read. |
 * | `to`         | Optional, for a rescheduled job. The resource it went to: `github`, or the label of a machine. It names a place and never locates one. |
 * | `kind`       | Optional. The kind of work of the job: `agentTests`, `prReady`, `nightly` or `release`. |
 *
 * An empty journal is an executor that watched and saw nothing. A line that cannot be read is counted, and makes the totals a lower bound. A last line that
 * has no end yet (an executor is appending it) is not read, and says so.
 */

export const EXECUTOR_JOURNAL_FILE = 'ci-executor-events.jsonl'
export const EXECUTOR_EVENT_VERSION = 1
export const EXECUTOR_EVENT_TYPES = ['breach', 'suspension', 'incident'] as const
export type ExecutorEventType = (typeof EXECUTOR_EVENT_TYPES)[number]
/** What an executor did about an event: a closed set, so that a program cannot make the command say what it likes. */
export const EXECUTOR_EVENT_ACTIONS = ['waited', 'suspended', 'resumed', 'rescheduled', 'cancelled', 'notified'] as const
export type ExecutorEventAction = (typeof EXECUTOR_EVENT_ACTIONS)[number]

/** The most lines read, the longest one and the most bytes: a journal that is not what it says must not hold a command. */
export const EXECUTOR_MAX_LINES = 500_000
export const EXECUTOR_MAX_LINE_LENGTH = 16_384
export const EXECUTOR_MAX_BYTES = 256 * 1024 * 1024
const KEY_LENGTH = 40
const JOB_LENGTH = 80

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
}

/** Where the journal of a clone is. */
export async function executorJournalPath(root: string): Promise<string | undefined> {
  const commonDir = await resolveGitCommonDir(root)
  return commonDir === undefined ? undefined : join(commonDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE)
}

/** The fields of the optional ones that a line carried and this version could not read: named, never echoed. */
type DroppedField = 'action' | 'to' | 'kind'
const DROPPED_PHRASE: Readonly<Record<DroppedField, string>> = { action: 'an action', to: 'a target', kind: 'a kind of work' }

/**
 * One line as an event, or `undefined` when it is not an event of this version: not JSON, not an object, another version, no instant, no machine, a type
 * outside the closed set, or longer than an event can be. An optional field that does not hold is left out and named in `dropped`: the event is still one.
 */
export function parseExecutorEvent(line: string): { event: ExecutorEvent; dropped: DroppedField[] } | undefined {
  if (line.length > EXECUTOR_MAX_LINE_LENGTH) return undefined
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isObject(value) || value.v !== EXECUTOR_EVENT_VERSION) return undefined
  const at = typeof value.at === 'string' ? Date.parse(value.at) : Number.NaN
  if (Number.isNaN(at) || typeof value.machine !== 'string' || !(EXECUTOR_EVENT_TYPES as readonly unknown[]).includes(value.type)) return undefined
  const text = (field: unknown, max: number): string | undefined => (typeof field === 'string' && field.trim() !== '' ? printable(field.trim(), max) : undefined)
  const dropped: DroppedField[] = []
  const commitment = text(value.commitment, KEY_LENGTH)
  const site = text(value.site, KEY_LENGTH)
  const job = text(value.job, JOB_LENGTH)

  let action: ExecutorEventAction | undefined
  if (value.action !== undefined) {
    if ((EXECUTOR_EVENT_ACTIONS as readonly unknown[]).includes(value.action)) action = value.action as ExecutorEventAction
    else dropped.push('action')
  }
  let to: string | undefined
  if (value.to !== undefined) {
    // a place is named, never located: a label is letters and digits, and has no dot, no slash and no space for an address to hide in
    if (isMachineLabel(value.to)) to = value.to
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

export interface JournalScanOptions {
  maxLines?: number
  maxBytes?: number
}

/** What a scan found around the events it handed over. */
export type JournalScan =
  | { available: false; reason: string }
  | {
      available: true
      /** Why the totals are a lower bound. Empty: every line was read. */
      problems: string[]
      partial: boolean
      /** What was read and could not be used in full, without making the totals a lower bound: said, never an error. */
      notes: string[]
      /** The lines (not empty) that were read. */
      lines: number
    }

const sizeText = (bytes: number): string => (bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MiB` : `${bytes} bytes`)

interface RawLine {
  text: string
  /** The line was longer than an event can be: its text is not kept. */
  oversize: boolean
  /** The line ended with a line feed. The last one of a file may not: an executor may be appending it. */
  terminated: boolean
}

/**
 * The lines of a file, one at a time and never more than one in memory: a line that goes on past the length of an event is dropped as it comes, so that a
 * file with no line feed in it, or with a line of a gigabyte, costs no more than one without. Only a line feed ends a line; a carriage return before it is
 * dropped, and one inside a line makes it unreadable.
 */
async function* linesOf(path: string, maxBytes: number): AsyncGenerator<RawLine> {
  const decoder = new StringDecoder('utf8')
  // a line this long, and its carriage return, may be an event
  const limit = EXECUTOR_MAX_LINE_LENGTH + 1
  let current = ''
  let oversize = false
  const add = (piece: string): void => {
    if (oversize) return
    if (current.length + piece.length > limit) {
      oversize = true
      current = ''
    } else current += piece
  }
  for await (const chunk of createReadStream(path, { start: 0, end: maxBytes - 1 })) {
    const text = decoder.write(chunk as Buffer)
    let from = 0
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
  add(decoder.end())
  if (current !== '' || oversize) yield { text: current, oversize, terminated: false }
}

/**
 * Read the journal of an executor and hand each event of a declared machine to `onEvent`, with the label the project gives that machine (the journal's own
 * spelling is never printed). The one place a line of the journal is read: a line that is not an event of version 1, an event of a machine the project does
 * not declare, a journal longer than the limits, a last line that is not complete: each is counted and said in `problems`, which make the totals of a caller a
 * lower bound. A journal that is not there, is not a file or cannot be read is **unavailable**, which a caller says as such and never as zero events: nobody
 * may have been watching. The scan never throws.
 */
export async function scanExecutorJournal(
  path: string | undefined,
  labels: readonly string[],
  onEvent: (event: ExecutorEvent, label: string) => void,
  options: JournalScanOptions = {}
): Promise<JournalScan> {
  const maxLines = options.maxLines ?? EXECUTOR_MAX_LINES
  const maxBytes = options.maxBytes ?? EXECUTOR_MAX_BYTES
  if (path === undefined) return { available: false, reason: 'this is not a Git checkout, so there is no journal of an executor' }
  let size: number
  try {
    const found = await lstat(path)
    if (!found.isFile()) return { available: false, reason: 'the journal of the executor is not a file' }
    size = found.size
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT'
      ? { available: false, reason: 'no executor has recorded anything in this clone (the journal is not there)' }
      : { available: false, reason: `the journal of the executor cannot be read (${printable(String(code ?? 'unknown error'), 20)})` }
  }

  const byLabel = new Map(labels.map((label) => [label.toLowerCase(), label]))
  let unreadable = 0
  let unknownMachine = 0
  let incomplete = false
  let lines = 0
  let truncatedLines = false
  const dropped = new Map<DroppedField, number>()
  // a journal longer than the limit is read as far as the limit: the end of a line it cuts is not a line that is being written
  const truncatedBytes = size > maxBytes

  try {
    for await (const line of linesOf(path, maxBytes)) {
      if (!line.oversize && line.text.trim() === '') continue
      lines += 1
      if (lines > maxLines) {
        truncatedLines = true
        break
      }
      const parsed = line.oversize ? undefined : parseExecutorEvent(line.text)
      if (parsed === undefined) {
        // the last line of a file that has no end, and that is no longer than an event: an executor is appending it, or it was cut. It is not an event that was
        // refused, it is one that is not there yet. A line that is too long to be an event is refused whatever its end, and a line that the limit of bytes cut is not
        // a line that is being written
        if (!line.terminated && !line.oversize && !truncatedBytes) incomplete = true
        else unreadable += 1
        continue
      }
      const label = byLabel.get(parsed.event.machine.toLowerCase())
      if (label === undefined) {
        unknownMachine += 1
        continue
      }
      for (const field of parsed.dropped) dropped.set(field, (dropped.get(field) ?? 0) + 1)
      onEvent(parsed.event, label)
    }
  } catch (error) {
    return { available: false, reason: `the journal of the executor cannot be read (${printable(String((error as NodeJS.ErrnoException).code ?? 'unknown error'), 20)})` }
  }

  const problems: string[] = []
  if (unreadable > 0) problems.push(`${unreadable} line(s) of the journal of the executor are not events of version ${EXECUTOR_EVENT_VERSION} and were not counted`)
  if (unknownMachine > 0) problems.push(`${unknownMachine} event(s) of the journal name a machine that ci.resources.machines does not declare and were not counted`)
  if (truncatedLines) problems.push(`the journal of the executor has more than ${maxLines} lines: the first ${maxLines} were read`)
  if (truncatedBytes) problems.push(`the journal of the executor is larger than ${sizeText(maxBytes)}: the first ${sizeText(maxBytes)} were read`)
  if (incomplete) problems.push('the last line of the journal of the executor is not complete (an executor may be writing it) and was not counted')
  const notes = [...dropped].map(([field, n]) => `${n} event(s) carry ${DROPPED_PHRASE[field]} that this version does not read: it is shown as not stated`)
  return { available: true, problems, partial: problems.length > 0, notes, lines: Math.min(lines, maxLines) }
}
