import { deniedWritesOfTranscript } from './adapters/claude-stream'
import { currentPromptDigests } from './corpus'
import type { BenchTask, LedgerRecord } from './types'

/**
 * Several benches of one ticket, one report (#934).
 *
 * A calibration can lose runs for a reason that has nothing to do with the models (a refused edit, a prompt that did not say what the grading checks), and the
 * remedy is to replay only the tasks concerned and to read the old and the new runs together. The ledgers of the benches are never touched: this reads them and
 * says, for each run, whether it is a measurement of its candidate.
 *
 * - A cell is one task on one candidate, and it is measured once: the FIRST valid attempt counts, a later run of the same cell is set aside (a replay is not a
 *   second draw to keep the better of).
 * - A run in which the host refused an edit of a file of the task is not a measurement of the model. A ledger that says so itself (`refusedEdits`, status
 *   `edit-refused`) is believed; a ledger written before it did is read from its transcripts, where the host listed every denial.
 * - A run made with another prompt is not merged with a run made with the current one: the two answered different questions. A record carries a digest of the
 *   prompt it was given; a record from before the digest was recorded is the first prompt of its task, and is set aside for a task whose prompt has been revised
 *   since (`promptRevision` of the task file).
 *
 * A run set aside keeps its cost: the money was spent, and the report counts it.
 */

export interface LedgerOfBench {
  /** The folder of the bench, for the report. */
  name: string
  records: LedgerRecord[]
  /** The transcript of a record, or null when it is not there. Only read for a ledger that does not record its refused edits itself. */
  transcriptOf: (record: LedgerRecord) => Promise<string | null>
}

export interface Merged {
  /** Every run of every bench that was actually made, in bench order, the ones that are not measurements marked with `setAside`. */
  records: LedgerRecord[]
  setAside: LedgerRecord[]
  /** Runs the benches did not make (a stop, the budget): not part of any table. */
  notRun: number
}

const isNotRun = (record: LedgerRecord): boolean => record.status === 'skipped-budget' || record.status === 'skipped-stopped'
/** A run that is an attempt of its candidate when nothing sets it aside. */
const isAttempt = (record: LedgerRecord): boolean => record.status === 'graded' || record.status === 'cut-off'

const isSpec = (path: string): boolean => path.startsWith('src/__tests__/')

export async function mergeBenches(benches: readonly LedgerOfBench[], tasks: readonly BenchTask[]): Promise<Merged> {
  const records: LedgerRecord[] = []
  const measured = new Map<string, string>()
  let notRun = 0
  for (const bench of benches) {
    for (const record of [...bench.records].sort((a, b) => a.sequence - b.sequence)) {
      if (isNotRun(record)) {
        notRun += 1
        continue
      }
      const reason = await reasonToSetAside(
        record,
        tasks.find((task) => task.ticket === record.ticket),
        bench
      )
      const cell = `${record.ticket} ${record.candidate.id}`
      if (reason === null && isAttempt(record)) {
        const first = measured.get(cell)
        if (first) {
          records.push({ ...record, setAside: `a second run of a cell that run ${first} already measured: the first valid run is the one that counts, a replay is not a draw to choose from` })
          continue
        }
        measured.set(cell, record.runId)
      }
      records.push(reason === null ? { ...record } : { ...record, setAside: reason })
    }
  }
  return { records, setAside: records.filter((record) => record.setAside !== undefined), notRun }
}

/** Why this run is not a measurement of its candidate, or null when it is. */
async function reasonToSetAside(record: LedgerRecord, task: BenchTask | undefined, bench: LedgerOfBench): Promise<string | null> {
  if (record.status === 'edit-refused') return `the host refused an edit of ${(record.refusedEdits ?? []).join(', ') || 'a file of the task'}: it measured the session, not the model`
  if (!isAttempt(record)) return null
  if (record.refusedEdits === undefined && record.transcript) {
    // A ledger from before the run said so itself: the host listed every refused write in the `result` of the transcript.
    const text = await bench.transcriptOf(record)
    const refused = text ? deniedWritesOfTranscript(text).filter((path) => !isSpec(path)) : []
    if (refused.length > 0) return `the host refused an edit of ${refused.join(', ')} (read from the transcript): the run measured the session, not the model`
  } else if ((record.refusedEdits ?? []).length > 0) return `the host refused an edit of ${(record.refusedEdits ?? []).join(', ')}: the run measured the session, not the model`
  if (!task) return `task #${record.ticket} is no longer in the corpus`
  if (record.promptDigest !== undefined) {
    if (!currentPromptDigests(task).includes(record.promptDigest)) return `the prompt of #${record.ticket} changed since this run: it was asked another question than the current runs`
  } else if ((task.promptRevision ?? 1) > 1) return `the prompt of #${record.ticket} was revised (revision ${task.promptRevision}) after this run: it was asked another question than the current runs`
  return null
}

/**
 * The command that replays what the merged benches still lack: the tasks that have a candidate with no valid attempt, and the candidates concerned when they
 * are not all of them. Nothing here runs it.
 */
export function replayCommand(records: readonly LedgerRecord[], options: { budgetUsd: string; shell?: string }): string | null {
  const candidates = [...new Map(records.map((record) => [record.candidate.id, record.candidate])).values()]
  const tickets = [...new Set(records.map((record) => record.ticket))].sort((a, b) => a - b)
  const missing = new Set<string>()
  const missingCandidates = new Set<string>()
  const missingTickets = new Set<number>()
  for (const ticket of tickets) {
    for (const candidate of candidates) {
      const measured = records.some((record) => record.ticket === ticket && record.candidate.id === candidate.id && record.setAside === undefined && isAttempt(record))
      if (!measured) {
        missing.add(`${ticket} ${candidate.id}`)
        missingCandidates.add(candidate.id)
        missingTickets.add(ticket)
      }
    }
  }
  if (missing.size === 0) return null
  const flags = [`--budget ${options.budgetUsd}`, ...(options.shell ? [`--shell ${options.shell}`] : []), `--tasks ${[...missingTickets].sort((a, b) => a - b).join(',')}`]
  if (missingCandidates.size < candidates.length)
    flags.push(
      `--candidates ${candidates
        .filter((candidate) => missingCandidates.has(candidate.id))
        .map((candidate) => `${candidate.model}@${candidate.effort}:${candidate.capUsd}`)
        .join(',')}`
    )
  return `npm run bench -- run ${flags.join(' ')}`
}
