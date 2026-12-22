import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { resolveGitCommonDir } from '../harness/git-agent-scope'
import { isObject } from './config-issue'
import { printable } from './usage-text'
import { inPeriod, type UsagePeriod } from './usage-period'

/**
 * What an executor adds to `sf ci report` (#1424, FR-CIP-009, AC-2): the breaches of a machine's commitment, the jobs it suspended and the
 * incidents of a protected site, as it measured them while it ran the jobs.
 *
 * **No executor writes this yet.** The machine commitments and the executor that enforces them are FR-CIP-008 (#1423), which is not built, so the
 * way an executor reports is defined here as the smallest thing a reader needs, and it is the interface that ticket has to honor, or to change in
 * this one file. Until a journal exists the report says the measurements are *unavailable*: never zero, which would say that nothing crossed a
 * threshold when nobody was watching (NFR-CIP-004: what an executor adds is named, and its absence is a degradation, never an error).
 *
 * ## The journal
 *
 * `<git directory of the clone>/saasfoundry/ci-executor-events.jsonl`: the clone's own, never committed, in the place where DS-CIP-001 keeps what must
 * not reach the repository. One JSON object per line, nothing else on a line:
 *
 * ```json
 * {"v":1,"at":"2026-12-03T02:14:00Z","machine":"mac-mini","type":"breach","commitment":"maxCores","job":"unit","action":"suspended"}
 * ```
 *
 * | key          | |
 * | ------------ | --- |
 * | `v`          | `1`. A line of another version is not read, and is counted. |
 * | `at`         | When it happened, an ISO 8601 instant. |
 * | `machine`    | The label of a machine of `ci.resources.machines`. An event of another machine is not counted, and is counted as such. |
 * | `type`       | `breach` (the machine crossed a commitment), `suspension` (a job was suspended or sent elsewhere) or `incident` (a protected site crossed its threshold). |
 * | `commitment` | Optional. The commitment a breach crossed (`maxCores`, `window`, `load`...). |
 * | `site`       | Optional. The label of the protected site of an incident (its URL stays on the executor's computer). |
 * | `job`, `action` | Optional. Kept in the line for the person who reads it; the report counts and does not print them. |
 *
 * An empty journal is an executor that watched and saw nothing. A line that cannot be read is counted, and makes the totals a lower bound.
 */

export const EXECUTOR_JOURNAL_FILE = 'ci-executor-events.jsonl'
export const EXECUTOR_EVENT_VERSION = 1
export const EXECUTOR_EVENT_TYPES = ['breach', 'suspension', 'incident'] as const
export type ExecutorEventType = (typeof EXECUTOR_EVENT_TYPES)[number]

/** The most lines read, and the longest one: a journal that is not what it says must not hold the report. */
export const EXECUTOR_MAX_LINES = 500_000
const MAX_LINE_LENGTH = 16_384
/** The distinct commitments and sites a machine counts: the rest are `other`, so that a free-form key cannot flood the report. */
export const EXECUTOR_MAX_KEYS = 20
const KEY_LENGTH = 40

/** What the executor measured for one machine in the month. */
export interface ExecutorUsage {
  breaches: number
  suspensions: number
  /** Incidents of the protected sites: a site crossed its response-time threshold while the machine ran jobs. */
  incidents: number
  /** The breaches by the commitment they crossed. */
  byCommitment: Record<string, number>
  /** The incidents by the protected site. */
  bySite: Record<string, number>
}

export type ExecutorReading =
  | { available: false; reason: string }
  | {
      available: true
      /** One entry per machine label given, in that order. */
      machines: Map<string, ExecutorUsage>
      /** Lines that were not read, and what was not counted: the totals are a lower bound when this is not empty. */
      problems: string[]
      partial: boolean
    }

/** Where the journal of a clone is. */
export async function executorJournalPath(root: string): Promise<string | undefined> {
  const commonDir = await resolveGitCommonDir(root)
  return commonDir === undefined ? undefined : join(commonDir, 'saasfoundry', EXECUTOR_JOURNAL_FILE)
}

const emptyUsage = (): ExecutorUsage => ({ breaches: 0, suspensions: 0, incidents: 0, byCommitment: {}, bySite: {} })

function count(table: Record<string, number>, key: string): void {
  const name = Object.keys(table).length >= EXECUTOR_MAX_KEYS && !(key in table) ? 'other' : key
  table[name] = (table[name] ?? 0) + 1
}

/**
 * The measurements of the month, from the journal of the executor. `labels` are the machines the project declares: an event is counted for one
 * of them only. A journal that is not there, or cannot be read, is `unavailable`, which the report shows as such and never as zero.
 */
export async function readExecutorJournal(
  path: string | undefined,
  period: Pick<UsagePeriod, 'from' | 'to'>,
  labels: readonly string[],
  options: { maxLines?: number } = {}
): Promise<ExecutorReading> {
  const maxLines = options.maxLines ?? EXECUTOR_MAX_LINES
  if (path === undefined) return { available: false, reason: 'this is not a Git checkout, so there is no journal of an executor' }
  try {
    if (!(await stat(path)).isFile()) return { available: false, reason: 'the journal of the executor is not a file' }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT'
      ? { available: false, reason: 'no executor has recorded anything in this clone (the journal is not there)' }
      : { available: false, reason: `the journal of the executor cannot be read (${printable(String(code ?? 'unknown error'), 20)})` }
  }

  const byLabel = new Map(labels.map((label) => [label.toLowerCase(), label]))
  const machines = new Map<string, ExecutorUsage>(labels.map((label) => [label, emptyUsage()]))
  let unreadable = 0
  let unknownMachine = 0
  let truncated = false

  // a file that cannot be opened, or a read that fails, ends the read: the error is heard on the stream (a version of Node that does not hand it on to the
  // reader of lines would otherwise leave it unhandled) and caught where the lines are read (one that does)
  const input = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  let failure = undefined as string | undefined
  input.on('error', (error: NodeJS.ErrnoException) => {
    failure = String(error.code ?? 'unknown error')
    lines.close()
  })
  try {
    let read = 0
    for await (const line of lines) {
      if (line.trim() === '') continue
      read += 1
      if (read > maxLines) {
        truncated = true
        lines.close()
        input.destroy()
        break
      }
      const event = parseEvent(line)
      if (event === undefined) {
        unreadable += 1
        continue
      }
      const label = byLabel.get(event.machine.toLowerCase())
      if (label === undefined) {
        unknownMachine += 1
        continue
      }
      if (!inPeriod(event.at, period)) continue
      const usage = machines.get(label) as ExecutorUsage
      if (event.type === 'breach') {
        usage.breaches += 1
        count(usage.byCommitment, event.commitment ?? 'not stated')
      } else if (event.type === 'suspension') usage.suspensions += 1
      else {
        usage.incidents += 1
        count(usage.bySite, event.site ?? 'not stated')
      }
    }
  } catch (error) {
    failure ??= String((error as NodeJS.ErrnoException).code ?? 'unknown error')
  }
  if (failure !== undefined) return { available: false, reason: `the journal of the executor cannot be read (${printable(failure, 20)})` }

  const problems: string[] = []
  if (unreadable > 0) problems.push(`${unreadable} line(s) of the journal of the executor are not events of version ${EXECUTOR_EVENT_VERSION} and were not counted`)
  if (unknownMachine > 0) problems.push(`${unknownMachine} event(s) of the journal name a machine that ci.resources.machines does not declare and were not counted`)
  if (truncated) problems.push(`the journal of the executor has more than ${maxLines} lines: the first ${maxLines} were read`)
  return { available: true, machines, problems, partial: problems.length > 0 }
}

interface ParsedEvent {
  at: number
  machine: string
  type: ExecutorEventType
  commitment?: string
  site?: string
}

function parseEvent(line: string): ParsedEvent | undefined {
  if (line.length > MAX_LINE_LENGTH) return undefined
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isObject(value) || value.v !== EXECUTOR_EVENT_VERSION) return undefined
  const at = typeof value.at === 'string' ? Date.parse(value.at) : Number.NaN
  if (Number.isNaN(at) || typeof value.machine !== 'string' || !(EXECUTOR_EVENT_TYPES as readonly unknown[]).includes(value.type)) return undefined
  const text = (key: unknown): string | undefined => (typeof key === 'string' && key.trim() !== '' ? printable(key.trim(), KEY_LENGTH) : undefined)
  return {
    at,
    machine: value.machine,
    type: value.type as ExecutorEventType,
    ...(text(value.commitment) !== undefined ? { commitment: text(value.commitment) as string } : {}),
    ...(text(value.site) !== undefined ? { site: text(value.site) as string } : {})
  }
}
