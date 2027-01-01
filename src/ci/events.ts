import chalk from 'chalk'
import { lstat } from 'node:fs/promises'

import type { CiKind, CiResourceId } from '../types'
import { readDeclaredJobs } from './declared-jobs'
import {
  EXECUTOR_UNDECLARED_JOB,
  executorJournalPath,
  parseInstant,
  protectedSites,
  scanExecutorJournal,
  type DeclaredJobs,
  type ExecutorEvent,
  type ExecutorEventAction,
  type ExecutorEventType,
  type JournalCause,
  type JournalScan
} from './executor-journal'
import { CI_KIND_LABELS } from './kinds'
import { readCiPlacement } from './placement'
import { CiPlacementError, readProjectManifest } from './placement-record'
import { isMachineLabel, CI_MACHINE_VIA_DEFAULT, CI_WHEN_BUSY_DEFAULT } from './resources'
import { plural, printable } from './usage-core'

/**
 * `sf ci events [--machine <label>] [--since <date>] [--limit <n>] [--json]` (#1423, FR-CIP-008, AC-2): what an executor recorded about the machines the
 * project lends, one event at a time: which machine, which job, which commitment it crossed, what the executor did about it, and what is left for the person
 * who reads. It **only reads**: the journal of the clone (`executor-journal.ts`, the one parser `sf ci report` uses too) and the manifest. It writes nothing,
 * reaches no network, and tells no executor anything.
 *
 * **What it never says.** A journal that is not there is "no executor has recorded anything in this clone", which says that no executor wrote here and nothing
 * about what happened on the machines: nobody may have been watching (NFR-CIP-004). A journal that is there and cannot be read (no permission, a link, a folder,
 * a pipe) says that, and never that nothing was recorded. An empty journal is an executor that watched and recorded none; a journal with lines that gave no event
 * is not. A line that cannot be read, an event of a machine the project does not declare, a last line that is still being written and a journal longer than the
 * limits (its most recent part is read, and the oldest date read is said) are counted and said, and the list is then what was read, not all there is.
 * **Nothing the journal says is printed as it says it.** The journal is data that anyone who writes in the Git directory can shape, and no filter of the forms
 * an address can take is complete, so a job is printed only when it is a name the project declares (`declared-jobs.ts`), a place it went to only when it is
 * `github` or a machine of the project, a site only when the machine lists it: always in the spelling of the project. Anything else is a neutral word, counted
 * in a note and never printed, in the text and in the JSON.
 *
 * **A reschedule is not a move.** An executor whose machine says `whenBusy: next` may send a job to another resource of `kinds[].allowed`. That is one job
 * going elsewhere once, not a kind of work moving: the placement is unchanged, `sf ci placement` still says where each kind runs, and it never reads the journal
 * (a spec asserts it). This command says so on each such event. It also says when the target is outside what the constraints accept for the kind, and when the
 * executor rescheduled against the declaration: the machine says `wait` (so the remedy is to make the executor follow it, or to record `next`), or it is a
 * self-hosted runner, which GitHub queues and no executor drives (so the remedy is to find what moved the job, or to drive the machine through an executor).
 * What it proposes is a command that the CLI accepts for that machine, never one it refuses.
 *
 * Exit codes: `0` for a reading, an unavailable journal included (a degradation, not an error); `1` when it cannot be used: no checkout or no manifest, a
 * machine that the project does not declare, a `--since` or a `--limit` that does not hold.
 */

export const EVENTS_VERSION = 1
export const EVENTS_LIMIT_DEFAULT = 20
export const EVENTS_LIMIT_MAX = 500

export interface EventsOptions {
  machine?: string
  since?: string
  limit?: string
  json?: boolean
}

export interface EventsDeps {
  /** The journal of the executor. Defaults to the one in the Git directory of the clone. */
  journal?: string
  /** The clock that tells which events are dated in the future. */
  now?: () => Date
  /** The jobs the project declares. Defaults to what `readDeclaredJobs` reads of the project: its workflows, `.molten/project.json` and the statuses its gate requires. */
  jobs?: DeclaredJobs
  out?: (text: string) => void
}

/** One event as the command tells it: the facts of the line, then what the executor did and what is left to do. */
export interface EventView {
  at: string
  machine: string
  type: ExecutorEventType
  /** What was crossed: the commitment of a breach or a suspension, the label of the protected site of an incident. `null`: the journal does not say. */
  crossed: string | null
  job: string | null
  action: ExecutorEventAction | null
  /** The resource a rescheduled job went to. */
  to: string | null
  kind: CiKind | null
  /** What the executor did, in a sentence. */
  done: string
  /** What is left for the reader, in a sentence. */
  todo: string
  /** A reschedule is one job going elsewhere: the placement of its kind is unchanged. `true` for a reschedule, `false` for the rest. */
  placementUnchanged: boolean
  /** The target of a reschedule is a resource the constraints do not accept for its kind (`kinds[].allowed`). `null` when there is no target to check. */
  outsideAllowed: boolean | null
  /**
   * The executor rescheduled against what the manifest declares: the machine says `wait` (or says nothing: that is waiting), or it is registered as a
   * self-hosted runner, which GitHub queues and no executor drives. `false` for any other event.
   */
  againstDeclaration: boolean
  /** What the manifest declares for the machine when it is busy: `wait`, `next`, or `runner` (it is registered as a self-hosted runner, which no executor drives). */
  declares: 'wait' | 'next' | 'runner'
  /** Dated after now: the clock of the machine that wrote it is ahead, or the date is forged. */
  future: boolean
}

export interface EventsReport {
  eventsVersion: typeof EVENTS_VERSION
  journal: {
    available: boolean
    reason?: string
    /** Why the journal is unavailable, when it is. */
    cause?: JournalCause
    partial: boolean
    problems: string[]
    notes: string[]
    /** The lines (not empty) that were read. */
    lines: number
    /** The journal holds events older than the part that was read, which is its most recent one: `oldest` is the date of the oldest event read. `null`: all of it was read. */
    older: { oldest: string | null; limit: 'bytes' | 'lines' } | null
  }
  filters: { machine: string | null; since: string | null; limit: number }
  /** The events that match the filters, in the journal. `null` when the journal is unavailable. */
  total: number | null
  /** The most recent of them, oldest first. */
  events: EventView[]
}

/** `--since`: a day (UTC midnight) or an instant with its zone, that exists (`2026-02-30` is no day); anything else is a bad argument, never read as another date. */
function sinceOf(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const parsed = parseInstant(value, { day: true })
  if (parsed === undefined) {
    throw new CiPlacementError(`--since takes a day or an instant, not ${JSON.stringify(printable(value, 40))}.`, 1, 'Give it as in --since 2026-12-01 (UTC) or --since 2026-12-01T08:00:00Z.')
  }
  return parsed
}

function limitOf(value: string | undefined): number {
  if (value === undefined) return EVENTS_LIMIT_DEFAULT
  const parsed = /^[0-9]{1,4}$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > EVENTS_LIMIT_MAX) {
    throw new CiPlacementError(`--limit takes a whole number from 1 to ${EVENTS_LIMIT_MAX}, not ${JSON.stringify(printable(value, 40))}.`, 1, `Give it as in --limit ${EVENTS_LIMIT_DEFAULT}.`)
  }
  return parsed
}

const sameResource = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** The facts of an event, and what to say of them. `machine` is the declared one: the executor's own spelling is never kept. */
function viewOf(event: ExecutorEvent, machine: { label: string; whenBusy: string; via: string }, allowed: Readonly<Record<CiKind, readonly CiResourceId[]>>): EventView {
  const crossed = event.type === 'incident' ? (event.site ?? null) : (event.commitment ?? null)
  const label = machine.label
  const rescheduled = event.action === 'rescheduled'
  const runner = machine.via === 'runner'

  const done = ((): string => {
    switch (event.action) {
      case 'waited':
        return `the executor made the job wait for ${label}`
      case 'suspended':
        return `the executor suspended the job on ${label}`
      case 'resumed':
        return `the executor resumed the job on ${label}`
      case 'rescheduled':
        return event.to === undefined ? 'the executor rescheduled the job, and did not say where' : `the executor rescheduled the job to ${event.to}`
      case 'cancelled':
        return 'the executor cancelled the job'
      case 'notified':
        return 'the executor told you, and changed nothing'
      default:
        return 'the journal does not say what the executor did'
    }
  })()

  const todo = ((): string => {
    switch (event.action) {
      case 'waited':
        return `Nothing: the job runs when ${label} allows it.`
      case 'suspended':
        return `Nothing, unless it stays suspended: then look at what crossed the commitment of ${label} (sf ci resources list shows what it commits to).`
      case 'resumed':
        return 'Nothing: the job runs again.'
      case 'rescheduled':
        // the command proposed is one the CLI accepts for this machine: `commit --when-busy` is refused on a runner, and `wait` is no change on a machine that waits
        if (runner) {
          return `Find what moved this job, since no executor drives ${label} (sf ci resources list shows how it is driven), or have an executor drive it: sf ci machine join ${label} --as executor.`
        }
        if (machine.whenBusy === 'wait') {
          return `Make the executor follow what ${label} declares, or, if jobs may go on to the next resource when ${label} is busy, record it: sf ci machine commit ${label} --when-busy next.`
        }
        return `Nothing to change in the manifest. To have the jobs wait for ${label} instead, record it: sf ci machine commit ${label} --when-busy wait.`
      case 'cancelled':
        return `Run the job again once ${label} allows it (re-run it from its workflow run, or from your executor).`
      case 'notified':
        return 'Read what the executor told you: it changed nothing.'
      default:
        return event.type === 'incident'
          ? `Look at the protected site${event.site === undefined ? '' : ` ${event.site}`} and at what the CI ran on ${label} then (sf ci resources list shows what it protects).`
          : `Ask the executor what it did, and look at ${label} (sf ci resources list shows what it commits to).`
    }
  })()

  let outsideAllowed: boolean | null = null
  if (rescheduled && event.to !== undefined) {
    const accepted = event.kind !== undefined ? allowed[event.kind] : [...new Set(Object.values(allowed).flat())]
    outsideAllowed = !accepted.some((resource) => sameResource(resource, event.to as string))
  }

  return {
    at: new Date(event.at).toISOString(),
    machine: label,
    type: event.type,
    crossed,
    job: event.job ?? null,
    action: event.action ?? null,
    to: event.to ?? null,
    kind: event.kind ?? null,
    done,
    todo,
    placementUnchanged: rescheduled,
    outsideAllowed,
    againstDeclaration: rescheduled && (runner || machine.whenBusy === 'wait'),
    declares: runner ? 'runner' : machine.whenBusy === 'next' ? 'next' : 'wait',
    future: event.future === true
  }
}

interface Kept {
  event: ExecutorEvent
  label: string
  index: number
}

/**
 * Whether there is a journal with something in it to name a job: with none (not a checkout, no file, a link, a folder, a pipe, an empty file), the workflow
 * files of the project are not read, since no job is going to be shown. A file that the system then refuses is read for nothing, which costs one pass.
 */
async function hasEvents(journal: string | undefined): Promise<boolean> {
  if (journal === undefined) return false
  try {
    const found = await lstat(journal)
    return found.isFile() && found.size > 0
  } catch {
    return false
  }
}

/** The report of the events of a checkout. Reads, never writes. */
export async function readEvents(root: string, options: EventsOptions = {}, deps: EventsDeps = {}): Promise<EventsReport> {
  const limit = limitOf(options.limit)
  const since = sinceOf(options.since)
  const manifest = await readProjectManifest(root)
  const reading = readCiPlacement(manifest)
  const machines = reading.resources.machines

  let wanted: string | undefined
  if (options.machine !== undefined) {
    wanted = machines.find((machine) => isMachineLabel(options.machine) && machine.label.toLowerCase() === (options.machine as string).toLowerCase())?.label
    if (wanted === undefined) {
      throw new CiPlacementError(
        `--machine ${JSON.stringify(printable(options.machine, 40))} is not a machine that ci.resources.machines declares.`,
        1,
        machines.length === 0 ? 'No machine is lent to the CI (sf ci resources list).' : `The machines are ${machines.map((machine) => machine.label).join(', ')} (sf ci resources list).`
      )
    }
  }

  // the newest events that match are kept, and no more: a journal of half a million lines costs no more memory than one of twenty
  let kept: Kept[] = []
  let total = 0
  let index = 0
  const newestFirst = (a: Kept, b: Kept): number => b.event.at - a.event.at || b.index - a.index
  const journal = deps.journal ?? (await executorJournalPath(root))
  // the project declares its jobs only to name those of an event: with no event to read, the workflow files are left alone
  const jobs = deps.jobs ?? ((await hasEvents(journal)) ? await readDeclaredJobs(root, manifest) : undefined)
  const scan: JournalScan = await scanExecutorJournal(
    journal,
    machines.map((machine) => machine.label),
    (event, label) => {
      index += 1
      if (wanted !== undefined && label !== wanted) return
      if (since !== undefined && event.at < since) return
      total += 1
      kept.push({ event, label, index })
      if (kept.length > limit * 4) kept = kept.sort(newestFirst).slice(0, limit)
    },
    // a job is shown by the name the project declares, or as a job it does not declare: the journal's own spelling is never printed
    { sites: protectedSites(machines), jobs, now: (deps.now ?? (() => new Date()))().getTime() }
  )

  const filters = { machine: wanted ?? null, since: since === undefined ? null : new Date(since).toISOString(), limit }
  if (!scan.available) {
    return {
      eventsVersion: EVENTS_VERSION,
      journal: { available: false, reason: scan.reason, cause: scan.cause, partial: false, problems: [], notes: [], lines: 0, older: null },
      filters,
      total: null,
      events: []
    }
  }
  const newest = kept.sort(newestFirst).slice(0, limit).reverse()
  const events = newest.map(({ event, label }) => {
    const machine = machines.find((candidate) => candidate.label === label)
    return viewOf(event, { label, whenBusy: machine?.commitment?.whenBusy ?? CI_WHEN_BUSY_DEFAULT, via: machine?.via ?? CI_MACHINE_VIA_DEFAULT }, reading.allowed)
  })
  const older = scan.older === null ? null : { oldest: scan.older.oldest === null ? null : new Date(scan.older.oldest).toISOString(), limit: scan.older.limit }
  return { eventsVersion: EVENTS_VERSION, journal: { available: true, partial: scan.partial, problems: scan.problems, notes: scan.notes, lines: scan.lines, older }, filters, total, events }
}

const day = (instant: string): string => instant.slice(0, 10)
const minute = (instant: string): string => `${day(instant)} ${instant.slice(11, 16)}Z`

/** The job of an event, in words: a name the project declares, or the words that stand for one it does not. */
const jobText = (job: string | null): string => (job === null ? '' : job === EXECUTOR_UNDECLARED_JOB ? `, ${job}` : `, job ${job}`)

/** What an event crossed, in words. */
function crossedText(view: EventView): string {
  if (view.type === 'incident') return view.crossed === null ? 'a protected site crossed its threshold' : `protected site ${view.crossed} crossed its threshold`
  const what = view.crossed === null ? 'a commitment' : view.crossed
  return view.type === 'breach' ? `breach of ${what}` : `suspension (${what})`
}

/**
 * What to say of a journal that is not available, by why: each cause says what is true and nothing more. A journal that is not there says that no executor wrote
 * here; a journal that is there and cannot be read says that it cannot, and never that nothing was recorded.
 */
function unavailableLines(journal: EventsReport['journal']): string[] {
  const reason = journal.reason ?? 'the journal cannot be read'
  switch (journal.cause) {
    case 'not-a-checkout':
      return [chalk.yellow(`There is no journal to read: ${reason}.`), 'Run this command in a Git checkout of the project: the journal of an executor is kept in the Git directory of the clone.']
    case 'not-there':
      return [
        chalk.yellow(`No executor has recorded anything here: ${reason}.`),
        'That says that no executor wrote in this clone. It says nothing of what happened on the machines you lend: an executor that does not keep this journal leaves no trace in it.'
      ]
    default:
      return [
        chalk.yellow(`The journal is there and cannot be read: ${reason}.`),
        'That says nothing of what the executor recorded, nor of what happened on the machines you lend. Make the journal a regular file that you can read, then run this again.'
      ]
  }
}

/** The text of `sf ci events`, as lines. */
export function eventsLines(report: EventsReport): string[] {
  const lines: string[] = []
  const { journal } = report
  if (!journal.available) {
    lines.push(chalk.bold('Executor events'), '', ...unavailableLines(journal))
    return lines
  }

  const filtered = [report.filters.machine === null ? undefined : `machine ${report.filters.machine}`, report.filters.since === null ? undefined : `since ${report.filters.since}`].filter(
    (part) => part !== undefined
  )
  const total = report.total ?? 0
  lines.push(chalk.bold(`Executor events${filtered.length === 0 ? '' : ` (${filtered.join(', ')})`}: ${report.events.length} shown of ${total}, the most recent last`), '')
  if (journal.partial) {
    lines.push(chalk.yellow('PARTIAL: what follows is what was read, not all the journal holds, because'))
    for (const problem of journal.problems) lines.push(chalk.yellow(`  - ${problem}`))
    lines.push('')
  }
  for (const note of journal.notes) lines.push(chalk.yellow(note), '')

  if (report.events.length === 0) {
    // "recorded none" is said of a journal with no line in it, and of nothing else: a line that gave no event (unreadable, another machine, older than the part read) is not none
    if (journal.lines === 0 && !journal.partial) lines.push(filtered.length === 0 ? 'The journal is there and holds no event: an executor watched and recorded none.' : 'No event matches.')
    else if (journal.partial || filtered.length === 0) {
      lines.push(
        filtered.length === 0
          ? `No event could be read from the journal (${plural(journal.lines, 'line')} read): that is not the same as none recorded.`
          : 'No event matches in what was read: that is not the same as none recorded.'
      )
    } else lines.push('No event matches.')
  }
  for (const view of report.events) {
    lines.push(`${minute(view.at)}  ${view.machine}  ${crossedText(view)}${jobText(view.job)}${view.kind === null ? '' : ` (${CI_KIND_LABELS[view.kind]})`}`)
    lines.push(`  done:   ${view.done}.`)
    if (view.placementUnchanged) {
      lines.push('  The placement is unchanged: this is one job sent elsewhere, not a move of its kind. sf ci placement still says where each kind of work runs.')
    }
    if (view.outsideAllowed === true) {
      lines.push(
        chalk.yellow(
          `  WARNING: ${view.to ?? 'that resource'} is not one the constraints accept for ${view.kind === null ? 'any kind of work' : `the ${CI_KIND_LABELS[view.kind]}`}: an executor goes no further than kinds[].allowed of sf ci placement --json.`
        )
      )
    }
    if (view.againstDeclaration) {
      lines.push(
        chalk.yellow(
          view.declares === 'runner'
            ? `  WARNING: ${view.machine} is registered as a self-hosted runner, which GitHub queues and no executor drives, and a job was rescheduled from it all the same.`
            : `  WARNING: ${view.machine} says when busy: wait (it is the default), and the executor rescheduled all the same.`
        )
      )
    }
    if (view.future) {
      lines.push(chalk.yellow('  WARNING: this event is dated in the future: the clock of the machine that wrote it is ahead, or the date is forged.'))
    }
    lines.push(`  to do:  ${view.todo}`, '')
  }
  if (total > report.events.length) lines.push(`${plural(total - report.events.length, 'older event')} not shown (--limit, --since and --machine choose them).`)
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** The JSON of `sf ci events`: the report, versioned. */
export const eventsJson = (report: EventsReport): EventsReport => report

/** `sf ci events`: print the events. It reads, and the exit code is 0 for any reading. */
export async function eventsCommand(root: string, options: EventsOptions = {}, deps: EventsDeps = {}): Promise<void> {
  const report = await readEvents(root, options, deps)
  const out = deps.out ?? ((text: string) => console.log(text))
  out(options.json ? JSON.stringify(eventsJson(report), null, 2) : eventsLines(report).join('\n'))
}
