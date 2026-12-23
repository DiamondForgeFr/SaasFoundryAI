import type { ProviderAdapter, ProviderRunOutcome } from './adapters/types'
import { BudgetGate } from './budget'
import { renderPrompt } from './corpus'
import { gradeRun, type GradeToolchain } from './grade'
import { appendRecord, writeTranscript } from './ledger'
import { text, usd } from './money'
import { candidateId, type BenchTask, type Candidate, type LedgerRecord, type RunStatus } from './types'
import { createWorkspace, repositoryRoots } from './workspace'

/**
 * The orchestration of a bench run (#934).
 *
 * - Order: one task on every candidate before the next task, so an early stop still gives rows that compare.
 * - Budget: `--budget` is a hard ceiling. Before each run the gate checks the run's own cap (plus its overshoot reserve)
 *   against what is left; the first refusal ends the bench and every run not made is recorded with its reason.
 * - No silent retry: a run is made once. A failed run is a failed row, its cost counted.
 * - Isolation that cannot be proven, a model that is not the one asked for, a cost the host cannot price at list price:
 *   each ends the whole bench, because every later run would repeat it.
 */

export interface BenchPlan {
  tasks: BenchTask[]
  candidates: Candidate[]
  /** USD, decimal string. */
  budget: string
  reserve?: string
  maxTurns: number
  /** Wall-clock limit of one run, in milliseconds. */
  timeoutMs: number
}

export interface RunnerOptions {
  repoRoot: string
  /** The bench directory: `ledger.jsonl` and `transcripts/` go here. */
  outputDirectory: string
  benchId: string
  adapter: ProviderAdapter
  plan: BenchPlan
  dependencies: 'clone' | 'none'
  /** Where workspaces are made. Defaults to the system temporary directory. */
  workspaceParent?: string
  /** Where the grader finds jest, tsc and eslint. Defaults to the workspace's own `node_modules`. */
  toolchain?: GradeToolchain
  log?: (line: string) => void
}

export interface BenchResult {
  records: LedgerRecord[]
  stoppedReason: string | null
  spentUsd: string
  budgetUsd: string
}

const CONSECUTIVE_ERROR_LIMIT = 3

export interface PlannedRun {
  sequence: number
  task: BenchTask
  candidate: Candidate
}

/** The runs of a plan in the order they are made. */
export function planRuns(plan: Pick<BenchPlan, 'tasks' | 'candidates'>): PlannedRun[] {
  const runs: PlannedRun[] = []
  for (const task of plan.tasks) for (const candidate of plan.candidates) runs.push({ sequence: runs.length + 1, task, candidate })
  return runs
}

export async function runBench(options: RunnerOptions): Promise<BenchResult> {
  const { adapter, plan } = options
  const log = options.log ?? (() => undefined)
  const preflight = await adapter.preflight()
  for (const proof of preflight.proofs) log(`preflight: ${proof}`)
  if (!preflight.ok) throw new Error(`The bench does not start: ${preflight.problems.join('; ')}`)

  const gate = new BudgetGate(plan.budget, plan.reserve)
  const protectedPaths = await repositoryRoots(options.repoRoot)
  const records: LedgerRecord[] = []
  let stoppedReason: string | null = null
  let consecutiveErrors = 0

  const record = async (entry: LedgerRecord): Promise<void> => {
    records.push(entry)
    await appendRecord(options.outputDirectory, entry)
  }
  const skeleton = (run: PlannedRun, status: RunStatus, reason: string): LedgerRecord => ({
    schema: 1,
    benchId: options.benchId,
    runId: `${options.benchId}-${String(run.sequence).padStart(3, '0')}`,
    sequence: run.sequence,
    startedAt: new Date().toISOString(),
    ticket: run.task.ticket,
    kind: run.task.kind,
    candidate: { ...run.candidate, id: candidateId(run.candidate) },
    status,
    reason,
    answeredModels: [],
    cost: null,
    wallClockMs: null,
    apiDurationMs: null,
    numTurns: null,
    subtype: null,
    cliVersion: preflight.cliVersion,
    apiKeySource: null,
    usage: {},
    grade: null,
    transcript: null,
    notes: []
  })

  for (const run of planRuns(plan)) {
    if (stoppedReason) {
      await record(skeleton(run, stoppedReason.startsWith('budget') ? 'skipped-budget' : 'skipped-stopped', stoppedReason))
      continue
    }
    const decision = gate.check(run.candidate.capUsd)
    if (!decision.ok) {
      stoppedReason = `budget: ${decision.reason}`
      log(`stop: ${stoppedReason}`)
      await record(skeleton(run, 'skipped-budget', stoppedReason))
      continue
    }

    log(`run ${run.sequence}: #${run.task.ticket} on ${candidateId(run.candidate)} (cap $${run.candidate.capUsd}, ${decision.remaining} left)`)
    const workspace = await createWorkspace({ repoRoot: options.repoRoot, rev: run.task.preFix, dependencies: options.dependencies, parent: options.workspaceParent })
    const entry = skeleton(run, 'error', '')
    try {
      let outcome: ProviderRunOutcome
      try {
        outcome = await adapter.run({
          candidate: run.candidate,
          cwd: workspace.dir,
          tmp: workspace.tmp,
          prompt: renderPrompt(run.task),
          maxTurns: plan.maxTurns,
          deadline: Date.now() + plan.timeoutMs,
          protectedPaths
        })
      } catch (error) {
        entry.reason = `the adapter failed: ${(error as Error).message}`
        outcome = {
          status: 'error',
          reason: entry.reason,
          totalCostUsd: null,
          answeredModels: [],
          usage: {},
          wallClockMs: 0,
          apiDurationMs: null,
          numTurns: null,
          subtype: null,
          isError: true,
          cliVersion: null,
          apiKeySource: null,
          transcript: '',
          notes: []
        }
      }

      entry.answeredModels = outcome.answeredModels
      entry.wallClockMs = outcome.wallClockMs
      entry.apiDurationMs = outcome.apiDurationMs
      entry.numTurns = outcome.numTurns
      entry.subtype = outcome.subtype
      entry.cliVersion = outcome.cliVersion ?? entry.cliVersion
      entry.apiKeySource = outcome.apiKeySource
      entry.notes = outcome.notes
      entry.usage = Object.fromEntries(Object.entries(outcome.usage).map(([model, row]) => [model, { input: row.input, output: row.output, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite }]))
      if (outcome.transcript)
        entry.transcript = await writeTranscript(
          options.outputDirectory,
          `${String(run.sequence).padStart(3, '0')}-${run.task.ticket}-${run.candidate.model}-${run.candidate.effort}`,
          outcome.transcript
        )

      if (outcome.totalCostUsd !== null) {
        const estimate = text(usd(outcome.totalCostUsd))
        const { overshoot } = gate.record(estimate, run.candidate.capUsd)
        const priceBasis = [...new Set(Object.values(outcome.usage).map((row) => row.priceBasis))]
        entry.cost = { estimateUsd: estimate, priceBasis, capUsd: run.candidate.capUsd, overshootUsd: overshoot }
        if (priceBasis.some((basis) => basis !== 'list')) stoppedReason = `price basis: the host priced a model with "${priceBasis.join(', ')}", not at list price, so its cost cannot enforce a budget`
      } else if (outcome.status === 'completed') {
        // A run that ended normally and reports no cost breaks the contract the budget stands on.
        stoppedReason = 'cost: the host reported no total_cost_usd, so the budget cannot be enforced'
      } else if (outcome.status !== 'isolation-failed') {
        // A run killed at its deadline or cut off reports nothing: it may have spent up to its cap, so it is counted at its cap.
        gate.record(run.candidate.capUsd, run.candidate.capUsd)
        entry.cost = { estimateUsd: text(usd(run.candidate.capUsd)), priceBasis: ['assumed-at-cap'], capUsd: run.candidate.capUsd, overshootUsd: '0' }
        entry.notes = [...entry.notes, 'the host reported no cost for this run: it is counted at its cap']
      }
      // An isolation failure is ended at the session report, before the first model request: nothing was spent.

      if (outcome.status === 'isolation-failed') {
        entry.status = 'isolation-failed'
        entry.reason = outcome.reason ?? 'isolation could not be proven'
        stoppedReason = `isolation: ${entry.reason}`
      } else if (outcome.status === 'invalid-model') {
        entry.status = 'invalid-model'
        entry.reason = outcome.reason ?? 'the answering model is not the one asked for'
        stoppedReason ??= `model: ${entry.reason}`
      } else if (outcome.status === 'error') {
        entry.status = 'error'
        entry.reason = outcome.reason ?? 'the run failed'
        consecutiveErrors += 1
        if (consecutiveErrors >= CONSECUTIVE_ERROR_LIMIT) stoppedReason ??= `${CONSECUTIVE_ERROR_LIMIT} runs in a row ended in error: ${entry.reason}`
      } else {
        consecutiveErrors = 0
        entry.status = 'graded'
        entry.reason = undefined
        entry.grade = await gradeRun({ repoRoot: options.repoRoot, workspace, task: run.task, toolchain: options.toolchain })
      }
      await record(entry)
      log(
        `  -> ${entry.status}${entry.grade ? (entry.grade.passed ? ' (passed)' : ' (failed)') : ''}${entry.cost ? `, estimate $${entry.cost.estimateUsd}` : ''}, spent $${gate.spent} of $${gate.budgetUsd}`
      )
      if (stoppedReason && !stoppedReason.startsWith('budget')) log(`stop: ${stoppedReason}`)
    } finally {
      await workspace.dispose()
    }
  }
  return { records, stoppedReason, spentUsd: gate.spent, budgetUsd: gate.budgetUsd }
}
