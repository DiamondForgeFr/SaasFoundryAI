import { writesOfTranscript } from './adapters/claude-stream'
import type { ShellMode } from './adapters/types'
import { promptDigestFor } from './corpus'
import { needsPath, protectedReason, refusalVerdict } from './protected'
import type { BenchTask, LedgerRecord, SetAsideKind } from './types'

/**
 * Several benches of one ticket, one report (#934).
 *
 * A calibration can lose runs for a reason that has nothing to do with the models (a refused edit, a prompt that did not say what the grading checks), and the
 * remedy is to replay only the tasks concerned and to read the old and the new runs together. The ledgers of the benches are never touched: this reads them and
 * says, for each run, whether it is a measurement of its candidate.
 *
 * - The benches are read in the order they were STARTED (the earliest `startedAt` of each), whatever the order they were named in, so that "the first valid run
 *   counts" does not depend on the command line. The same run twice (the same bench named twice, or two ledgers that share an id) is refused: it would double
 *   the spend and count a cell twice.
 * - A cell is one task on one candidate, and it is measured once: the FIRST valid attempt counts, a later run of the same cell is set aside (a replay is not a
 *   second draw to keep the better of).
 * - A run in which the host refused an edit of a file the task needs (`needed`, the files the real fix changed), and the model changed none of them, is not a
 *   measurement of the model. The runner says so in its ledger (`refusal`, read from the files of its workspace) and the merge keeps that verdict, graded or
 *   not: it never reads a transcript again to overturn it. Only a ledger written before has no `refusal`, and its transcript is the evidence, read with the same
 *   rule (`refusalVerdict`: only a path under the workspace the session reports, with no `..`, that the task needs; the write calls stand for the files); a
 *   ledger's own word (`refusedEdits`, status `edit-refused`) is believed only when there is no transcript to read either. A run that changed a needed file and
 *   was refused another is an ordinary run: an infrastructure error is never a way out of a failure. Every set-aside run that shows a refusal is listed with
 *   what became of its cell (`replayedBy`: the run that measured it later), so that a replay that follows a refusal can be read against the run it replaces.
 * - A run made with another prompt is not merged with a run made with the current one: the two answered different questions. A record carries a digest of the
 *   prompt it was given, and only the digest of the shell mode of ITS bench is the current prompt (a prompt with a shell and one without are two questions); a
 *   record from before the digest was recorded is the first prompt of its task, and is set aside for a task whose prompt has been revised since
 *   (`promptRevision` of the task file). Benches that ran in different shell modes are not merged at all.
 * - A run that was never made (the budget, a stop) stays in the merge: a task or a candidate that only exists there is still one the report has to name, and a
 *   cell no valid run measures is a cell to replay, not one that is measured.
 *
 * A run set aside keeps its cost: the money was spent, and the report counts it.
 */

export interface LedgerOfBench {
  /** The folder of the bench, for the report. */
  name: string
  records: LedgerRecord[]
  /** The transcript of a record, or null when it is not there. */
  transcriptOf: (record: LedgerRecord) => Promise<string | null>
  /** The shell mode the bench ran in (its summary): decides which prompt digest is the current one. Absent or null: unknown, and a digest cannot be checked. */
  shell?: ShellMode | null
  /** Why the bench stopped before its end (its summary), or null when it ran to its end. Absent when there is no summary to say. */
  stoppedReason?: string | null
}

export interface MergedBench {
  name: string
  shell: ShellMode | null
  stoppedReason: string | null
  /** False when the bench has no summary: nothing says whether it ran to its end. */
  summarised: boolean
}

export interface Merged {
  /** Every run of every bench, in the order the benches were started, the ones that are not measurements marked with `setAside`. Runs never made are in it. */
  records: LedgerRecord[]
  setAside: LedgerRecord[]
  /** Cells (a task on a candidate) that the benches did not run (a stop, the budget) and that no valid run measures: their runs stay in `records`. */
  notRun: number
  /** Runs a bench did not make for a cell that another bench measured: left out, the cell is measured. */
  superseded: number
  /** The benches, in the order they were started. */
  benches: MergedBench[]
  /** The shell mode of the benches, when they have one. */
  shell: ShellMode | null
}

const isNotRun = (record: LedgerRecord): boolean => record.status === 'skipped-budget' || record.status === 'skipped-stopped'
/** A run that is an attempt of its candidate when nothing sets it aside. */
const isAttempt = (record: LedgerRecord): boolean => record.status === 'graded' || record.status === 'cut-off'
const cellOf = (record: LedgerRecord): string => `${record.ticket} ${record.candidate.id}`

/** When a bench was started: its earliest run. A bench with no run starts nowhere (last). */
export const startOfBench = (records: readonly LedgerRecord[]): number => {
  const times = records.map((record) => Date.parse(record.startedAt)).filter((time) => Number.isFinite(time))
  return times.length > 0 ? Math.min(...times) : Number.POSITIVE_INFINITY
}

/** The benches in the order they were started, whatever the order they were named in. */
export const inStartOrder = <T extends { name: string; records: readonly LedgerRecord[] }>(benches: readonly T[]): T[] =>
  [...benches].sort((a, b) => startOfBench(a.records) - startOfBench(b.records) || a.name.localeCompare(b.name))

export async function mergeBenches(given: readonly LedgerOfBench[], tasks: readonly BenchTask[]): Promise<Merged> {
  const benches = inStartOrder(given)
  const owners = new Map<string, string>()
  for (const bench of benches)
    for (const record of bench.records) {
      const owner = owners.get(record.runId)
      if (owner !== undefined)
        throw new Error(`the run ${record.runId} is in two ledgers (${owner} and ${bench.name}): the same bench named twice, or ledgers that share an id. Each run counts once, so nothing is merged`)
      owners.set(record.runId, bench.name)
    }
  const shells = [...new Set(benches.map((bench) => bench.shell).filter((shell): shell is ShellMode => shell === 'sandboxed' || shell === 'none'))]
  if (shells.length > 1)
    throw new Error(`the benches ran in different shell modes (${shells.join(' and ')}): a prompt with a shell and one without are two questions, so they are not merged into one table`)

  const records: LedgerRecord[] = []
  const measured = new Map<string, string>()
  for (const bench of benches) {
    for (const record of [...bench.records].sort((a, b) => a.sequence - b.sequence)) {
      if (isNotRun(record)) {
        records.push({ ...record, fromBench: bench.name })
        continue
      }
      const task = tasks.find((entry) => entry.ticket === record.ticket)
      const verdict = await judge(record, task, bench)
      const cell = cellOf(record)
      const seen = verdict.refusalSeen.length > 0 ? { refusalSeen: verdict.refusalSeen } : {}
      if (verdict.reason === null && isAttempt(record)) {
        const first = measured.get(cell)
        if (first) {
          records.push({
            ...record,
            fromBench: bench.name,
            ...seen,
            setAside: `a second run of a cell that run ${first} already measured: the first valid run is the one that counts, a replay is not a draw to choose from`,
            setAsideKind: 'duplicate'
          })
          continue
        }
        measured.set(cell, record.runId)
      }
      records.push({ ...record, fromBench: bench.name, ...seen, ...(verdict.reason === null ? {} : { setAside: verdict.reason, setAsideKind: verdict.kind }) })
    }
  }
  // What became of a cell whose run was set aside after the host refused a write there: the run that measured it LATER. A run set aside as a second run of a
  // cell was not set aside for the refusal (an earlier run measured the cell), and a run that came before is not a replay of anything.
  records.forEach((record, index) => {
    if (record.setAside === undefined || record.setAsideKind === 'duplicate' || (record.refusalSeen?.length ?? 0) === 0) return
    const replay = records.slice(index + 1).find((other) => other.setAside === undefined && isAttempt(other) && cellOf(other) === cellOf(record))
    if (replay) record.replayedBy = replay.runId
  })
  // A run a bench never made stays in the merge unless another bench measured its cell: a cell nobody measured is a cell to replay, not one that is measured.
  const measuredCells = new Set(records.filter((record) => record.setAside === undefined && isAttempt(record)).map(cellOf))
  const kept = records.filter((record) => !isNotRun(record) || !measuredCells.has(cellOf(record)))
  return {
    records: kept,
    setAside: kept.filter((record) => record.setAside !== undefined),
    // Cells, not runs: two benches that both skipped a cell leave one cell to run.
    notRun: new Set(kept.filter(isNotRun).map(cellOf)).size,
    superseded: records.length - kept.length,
    benches: benches.map((bench) => ({ name: bench.name, shell: bench.shell ?? null, stoppedReason: bench.stoppedReason ?? null, summarised: bench.stoppedReason !== undefined })),
    shell: shells[0] ?? null
  }
}

interface Judgement {
  reason: string | null
  kind?: SetAsideKind
  /** The refused writes its transcript shows that a refusal could explain: the files the task needs, and the protected paths it asked for. */
  refusalSeen: string[]
}

/** Why this run is not a measurement of its candidate, or null when it is. */
async function judge(record: LedgerRecord, task: BenchTask | undefined, bench: LedgerOfBench): Promise<Judgement> {
  const attempt = isAttempt(record)
  const refusedRecord = record.status === 'edit-refused'
  if (!attempt && !refusedRecord) return { reason: null, refusalSeen: [] }
  if (!task) return { reason: `task #${record.ticket} is no longer in the corpus: it cannot be replayed`, kind: 'task-gone', refusalSeen: [] }

  // A ledger the runner wrote since it records its own verdict (`refusal`) is believed: the runner read the files of the workspace, which a transcript cannot
  // show (a shell edit, a path spelled with `..`, a link out of the workspace), and a merge that read the transcript again could overturn it. Only a ledger
  // written before has to be judged from its transcript, and one that has none to read (none kept, or one with no `result` in it) is believed, and says so.
  let refusalSeen: string[] = []
  let lost = false
  let refused: string[] = []
  let source = ''
  if (record.refusal !== undefined) {
    refused = record.refusal.refused
    lost = refusedRecord
    refusalSeen = [...refused]
    source = ' (the verdict the runner recorded, read from the files of the workspace)'
  } else {
    const text = record.transcript ? await bench.transcriptOf(record) : null
    if (text !== null && /"type"\s*:\s*"result"/.test(text)) {
      const session = writesOfTranscript(text)
      const verdict = refusalVerdict(task, { denied: session.denied, changed: session.written })
      refusalSeen = [...new Set(session.denied.filter((path) => needsPath(task, path) || protectedReason(path) !== null))].sort()
      lost = verdict.lost
      refused = verdict.refused
      source = ' (read from the transcript)'
    } else if (record.refusedEdits !== undefined || refusedRecord) {
      refused = record.refusedEdits ?? []
      lost = refusedRecord
      refusalSeen = [...refused]
      source = ' (the ledger says so: there is no transcript to read)'
    }
  }

  // A refusal is what it is whatever the prompt: the run measured the session, not the model.
  if (lost)
    return {
      reason: `the host refused an edit of ${refused.join(', ') || 'a file of the task'}${source}: the model changed none of the files the task needs, so the run measured the session, not the model`,
      kind: 'refused-edit',
      refusalSeen
    }

  // The prompt: only the digest of this bench's own shell mode is the current prompt.
  if (record.promptDigest !== undefined) {
    if (bench.shell !== 'sandboxed' && bench.shell !== 'none')
      return {
        reason: `the shell mode of the bench of this run is unknown, so the prompt it was given cannot be checked against the current prompt of #${record.ticket}`,
        kind: 'unverified',
        refusalSeen
      }
    if (record.promptDigest !== promptDigestFor(task, bench.shell))
      return {
        reason: `the prompt of #${record.ticket} changed since this run (or it was given in another shell mode than its bench's): it was asked another question than the current runs`,
        kind: 'prompt',
        refusalSeen
      }
  } else if ((task.promptRevision ?? 1) > 1) {
    const evidence = refusalSeen.length > 0 ? `; its transcript also shows the host refusing a write of ${refusalSeen.join(', ')}` : ''
    return {
      reason: `the prompt of #${record.ticket} was revised (revision ${task.promptRevision}) after this run: it was asked another question than the current runs${evidence}`,
      kind: 'prompt',
      refusalSeen
    }
  }

  if (refusedRecord)
    return {
      reason: `recorded as a refused edit, but its transcript shows no refused write of a file the task needs that the model did not make up for: the run was never graded, so it measures nothing and the cell has to be replayed`,
      kind: 'unverified',
      refusalSeen
    }
  return { reason: null, refusalSeen }
}

/**
 * The cells (a task on a candidate) that some bench planned and that no valid run measures: a run that was set aside, never made, or lost to an error. A cell
 * no bench planned (a candidate that only ran some of the tasks) is not lost, and is not here.
 */
export function missingCells(records: readonly LedgerRecord[]): { ticket: number; candidate: string }[] {
  const planned = new Map<string, { ticket: number; candidate: string }>()
  const measured = new Set<string>()
  for (const record of records) {
    planned.set(cellOf(record), { ticket: record.ticket, candidate: record.candidate.id })
    if (record.setAside === undefined && isAttempt(record)) measured.add(cellOf(record))
  }
  return [...planned.entries()]
    .filter(([cell]) => !measured.has(cell))
    .map(([, cell]) => cell)
    .sort((a, b) => a.ticket - b.ticket || a.candidate.localeCompare(b.candidate))
}

/**
 * The command that replays what the merged benches still lack: the tasks that have a candidate with no valid attempt, and the candidates concerned, always
 * named: the default candidates of the bench are not the ones that ran (a bench of other models, other efforts), and a command without `--candidates` would
 * replay the wrong ones. A task that left the corpus (`known`) is not one to replay. Nothing here runs it.
 */
export function replayCommand(records: readonly LedgerRecord[], options: { budgetUsd: string; shell?: string; known?: ReadonlySet<number> }): string | null {
  const candidates = [...new Map(records.map((record) => [record.candidate.id, record.candidate])).values()]
  const missing = missingCells(records).filter((cell) => options.known === undefined || options.known.has(cell.ticket))
  const missingCandidates = new Set(missing.map((cell) => cell.candidate))
  const missingTickets = new Set(missing.map((cell) => cell.ticket))
  if (missingTickets.size === 0) return null
  const flags = [
    `--budget ${options.budgetUsd}`,
    ...(options.shell ? [`--shell ${options.shell}`] : []),
    `--tasks ${[...missingTickets].sort((a, b) => a - b).join(',')}`,
    `--candidates ${candidates
      .filter((candidate) => missingCandidates.has(candidate.id))
      .map((candidate) => `${candidate.model}@${candidate.effort}:${candidate.capUsd}`)
      .join(',')}`
  ]
  return `npm run bench -- run ${flags.join(' ')}`
}
