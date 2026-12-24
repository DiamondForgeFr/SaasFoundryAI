import type { ProviderAdapter, ProviderRunOutcome } from './adapters/types'
import { BudgetGate } from './budget'
import { renderPrompt } from './corpus'
import { gradeRun, type GradeToolchain } from './grade'
import { appendRecord, writeTranscript } from './ledger'
import { describeLeaks, hasLeak, markersOf, readableRoots, scanForLeaks, type LeakReport } from './leak'
import { acquireLock, benchHome, Lifetime, recoverAbandoned, type Recovery } from './lifetime'
import { compare, text, usd } from './money'
import { checkReportedCost, unpricedModels } from './pricing'
import { assertSandbox, describeSelfTest, SandboxUnavailableError } from './sandbox'
import type { ToolRunner } from './tool'
import { candidateId, type BenchTask, type Candidate, type LedgerRecord, type RunStatus } from './types'
import { createWorkspace, repositoryRoots } from './workspace'

/**
 * The orchestration of a bench run (#934).
 *
 * - Order: one task on every candidate before the next task, so an early stop still gives rows that compare.
 * - Budget: `--budget` is a ceiling on EVERYTHING the bench ever spent on this computer for this ticket (the lifetime ledger),
 *   pilots included, and never above the hard ceiling written in `budget.ts`. Before each run the gate checks the run's own
 *   cap (plus its overshoot reserve) against what is left; the first refusal ends the bench and every run not made is recorded.
 * - No silent retry: a run is made once. A failed run is a failed row, its cost counted.
 * - A run that reaches its deadline, its cost cap or its turn limit is a FAILED ATTEMPT of the candidate (`cut-off`), with its
 *   cost. Only an infrastructure error leaves a task out of the rates, and the report counts them.
 * - Isolation that cannot be proven, a model that is not the one asked for, a sandbox that does not hold, a cost the host
 *   cannot price at list price: each ends the whole bench, because every later run would repeat it.
 * - An interruption (SIGINT, SIGTERM, SIGHUP, an uncaught error) ends the model's whole process group, charges the live run at
 *   its cap and removes its workspace. A run started and never closed (a SIGKILL, a power cut) is charged at its cap by the
 *   next bench, which also ends any process of it that is still alive.
 */

export interface BenchPlan {
  tasks: BenchTask[]
  candidates: Candidate[]
  /** USD, decimal string. A ceiling on the lifetime spend, never above the hard ceiling. */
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
  /** Where the grader finds jest, tsc and eslint. Defaults to the grading folder's own `node_modules`. */
  toolchain?: GradeToolchain
  /** How graded commands start. Defaults to the Seatbelt sandbox; only the specs pass another. */
  toolRunner?: ToolRunner
  /** The lifetime ledger and the lock. Defaults to `~/.saasfoundryai/bench/ticket-934`. */
  lifetimeDirectory?: string
  /** Proves the sandbox before the first run: returns the lines to show, throws when it does not hold. Defaults to the real self-test. */
  sandboxCheck?: () => Promise<string[]>
  /** Searches the places a model can read for the fixes. Defaults to the real search. */
  leakCheck?: (repoRoot: string, tasks: BenchTask[]) => Promise<LeakReport>
  /** Handle SIGINT, SIGTERM, SIGHUP and uncaught errors of the process. Defaults to true; the specs drive `signal` instead. */
  handleSignals?: boolean
  /** Aborting it interrupts the bench exactly as a signal does. */
  signal?: AbortSignal
  log?: (line: string) => void
}

export interface BenchResult {
  records: LedgerRecord[]
  stoppedReason: string | null
  /** What was spent on this computer for this ticket, this bench included: the figure the budget is checked against. */
  spentUsd: string
  /** What this bench spent. */
  spentThisBenchUsd: string
  budgetUsd: string
  /** Runs of an earlier bench that were started and never closed, charged at their cap. */
  recovered: Recovery[]
  /** Why the bench was interrupted, when it was. */
  interrupted: string | null
}

const CONSECUTIVE_ERROR_LIMIT = 3
const FAILSAFE_EXIT_MS = 120_000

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

export interface Charge {
  usd: string
  basis: 'reported' | 'assumed-at-cap' | 'none'
  notes: string[]
  /** The reported cost cannot be believed against the tokens that come with it. */
  implausible: boolean
}

/**
 * What a run is charged. The budget stands on the host's `total_cost_usd`, so a figure that cannot be believed (0 for a run that
 * used tokens or ended in error, a figure no price can produce from the reported tokens, none at all) is replaced by the run's
 * cap: the most it was allowed to spend. A credible figure above the cap is kept, since it is what the host says was spent.
 */
export function chargeFor(outcome: ProviderRunOutcome, cap: string): Charge {
  const capText = text(usd(cap))
  const atCap = (note: string, implausible = false): Charge => ({ usd: capText, basis: 'assumed-at-cap', notes: [note], implausible })
  if (outcome.aborted) return atCap('the bench was interrupted while this run was live: it is counted at its cap')
  if (outcome.totalCostUsd === null) {
    // An isolation failure is ended at the session report, before the first model request, unless a hook ran.
    if (outcome.status === 'isolation-failed' && !outcome.chargeAtCap) return { usd: '0', basis: 'none', notes: [], implausible: false }
    return atCap('the host reported no cost for this run: it is counted at its cap')
  }
  const reported = text(usd(outcome.totalCostUsd))
  const verdict = checkReportedCost(outcome.totalCostUsd, outcome.usage, outcome.isError)
  if (verdict.ok) return { usd: reported, basis: 'reported', notes: [], implausible: false }
  const higher = compare(usd(reported), usd(cap)) > 0 ? reported : capText
  return {
    usd: higher,
    basis: 'assumed-at-cap',
    notes: [`the reported cost ${reported} cannot be believed (${verdict.problems.join('; ')}): the run is counted at ${higher === capText ? 'its cap' : 'the higher reported figure'}`],
    implausible: true
  }
}

async function defaultSandboxCheck(): Promise<string[]> {
  return describeSelfTest(await assertSandbox())
}

async function defaultLeakCheck(repoRoot: string, tasks: BenchTask[]): Promise<LeakReport> {
  const markers = []
  for (const task of tasks) markers.push(await markersOf(repoRoot, task))
  return scanForLeaks({ roots: readableRoots({ checkoutRoot: repoRoot }), markers })
}

/** Installs the handlers of the process and returns what removes them. */
function installInterruptHandlers(interrupt: (reason: string) => void, killLive: () => void): () => void {
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
  const handlers = signals.map((name) => {
    const handler = (): void => interrupt(name)
    process.on(name, handler)
    return { name, handler }
  })
  const onError = (error: unknown): void => interrupt(`uncaught error: ${error instanceof Error ? error.message : String(error)}`)
  process.on('uncaughtException', onError)
  process.on('unhandledRejection', onError)
  // Whatever ends the process, the model it started does not outlive it.
  process.on('exit', killLive)
  return () => {
    for (const { name, handler } of handlers) process.off(name, handler)
    process.off('uncaughtException', onError)
    process.off('unhandledRejection', onError)
    process.off('exit', killLive)
  }
}

export async function runBench(options: RunnerOptions): Promise<BenchResult> {
  const { adapter, plan } = options
  const log = options.log ?? (() => undefined)
  const preflight = await adapter.preflight()
  for (const proof of preflight.proofs) log(`preflight: ${proof}`)
  if (!preflight.ok) throw new Error(`The bench does not start: ${preflight.problems.join('; ')}`)

  // The budget stands on the cost the host reports, so every model of the plan must be one whose tokens can be priced and checked.
  const unpriced = unpricedModels(plan.candidates.map((candidate) => candidate.model))
  if (unpriced.length > 0)
    throw new Error(`The bench does not start: ${unpriced.join(', ')} has no price in the catalogue (src/harness/model-prices.json), so a reported cost cannot be checked against its tokens.`)

  // The budget gate is built first: a budget above the hard ceiling is refused before anything else happens.
  new BudgetGate(plan.budget, plan.reserve)

  for (const line of await (options.sandboxCheck ?? defaultSandboxCheck)()) log(`sandbox: ${line}`)

  const leaks = await (options.leakCheck ?? defaultLeakCheck)(options.repoRoot, plan.tasks)
  for (const line of describeLeaks(leaks)) log(`leak scan: ${line}`)
  if (hasLeak(leaks))
    throw new Error(
      `The bench does not start: a fix is readable by the model (${describeLeaks(leaks)
        .filter((line) => line.includes('BLOCKING'))
        .join('; ')}). Remove or move the file, then run again.`
    )

  const lifetime = new Lifetime(options.lifetimeDirectory ?? benchHome())
  const lock = await acquireLock(lifetime.directory)
  const records: LedgerRecord[] = []
  let stoppedReason: string | null = null
  let interruption: string | null = null
  let livePid: number | null = null
  const controller = new AbortController()
  const killLive = (): void => {
    if (livePid === null) return
    try {
      process.kill(-livePid, 'SIGKILL')
    } catch {
      /* the group is already gone */
    }
  }
  const interrupt = (reason: string): void => {
    if (interruption) return
    interruption = reason
    // First, synchronously: the model must stop spending before anything else is done.
    killLive()
    controller.abort(new Error(reason))
    // If the wind-down itself hangs, the process still ends. Only when the bench owns the process: a spec drives `signal` instead.
    if (options.handleSignals !== false) setTimeout(() => process.exit(1), FAILSAFE_EXIT_MS).unref()
  }
  const uninstall = options.handleSignals === false ? () => undefined : installInterruptHandlers(interrupt, killLive)
  const onExternalAbort = (): void => interrupt(`aborted: ${String(options.signal?.reason ?? 'no reason')}`)
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })
  if (options.signal?.aborted) onExternalAbort()

  try {
    const recovered = await recoverAbandoned(lifetime)
    for (const entry of recovered) log(`recovered: run ${entry.runId} charged $${entry.chargedUsd}: ${entry.note}`)
    const gate = new BudgetGate(plan.budget, plan.reserve, await lifetime.spent())
    log(`budget: $${gate.budgetUsd} lifetime ceiling, $${gate.startedFrom} already spent on this computer for this ticket`)

    const protectedPaths = await repositoryRoots(options.repoRoot)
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
      helperModels: [],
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
      if (interruption && !stoppedReason) stoppedReason = `interrupted: ${interruption}`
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
      const entry = skeleton(run, 'error', '')
      let workspace: Awaited<ReturnType<typeof createWorkspace>>
      try {
        workspace = await createWorkspace({ repoRoot: options.repoRoot, rev: run.task.preFix, dependencies: options.dependencies, parent: options.workspaceParent })
      } catch (error) {
        // Nothing was started, so nothing was spent.
        entry.reason = `the workspace could not be made: ${(error as Error).message}`
        consecutiveErrors += 1
        if (consecutiveErrors >= CONSECUTIVE_ERROR_LIMIT) stoppedReason ??= `${CONSECUTIVE_ERROR_LIMIT} runs in a row ended in error: ${entry.reason}`
        await record(entry)
        continue
      }
      let startedInLedger = false
      try {
        if (interruption) {
          stoppedReason = `interrupted: ${interruption}`
          await record(skeleton(run, 'skipped-stopped', stoppedReason))
          continue
        }
        // Written and flushed BEFORE the model starts: a run that is never closed is charged at its cap by the next bench.
        await lifetime.append({
          event: 'start',
          runId: entry.runId,
          benchId: options.benchId,
          ticket: run.task.ticket,
          candidate: candidateId(run.candidate),
          capUsd: run.candidate.capUsd,
          pid: process.pid,
          workspaceRoot: workspace.root,
          at: new Date().toISOString()
        })
        startedInLedger = true

        let outcome: ProviderRunOutcome
        try {
          outcome = await adapter.run({
            candidate: run.candidate,
            cwd: workspace.dir,
            tmp: workspace.tmp,
            prompt: renderPrompt(run.task),
            maxTurns: plan.maxTurns,
            deadline: Date.now() + plan.timeoutMs,
            protectedPaths,
            signal: controller.signal,
            onSpawn: (pid) => {
              livePid = pid
              lifetime
                .append({ event: 'spawned', runId: entry.runId, childPid: pid, at: new Date().toISOString() })
                .catch((error: Error) => log(`warning: the model's process id could not be recorded: ${error.message}`))
            }
          })
        } catch (error) {
          entry.reason = `the adapter failed: ${(error as Error).message}`
          outcome = {
            status: 'error',
            reason: entry.reason,
            totalCostUsd: null,
            answeredModels: [],
            helperModels: [],
            usage: {},
            wallClockMs: 0,
            apiDurationMs: null,
            numTurns: null,
            subtype: null,
            isError: true,
            cliVersion: null,
            apiKeySource: null,
            transcript: '',
            notes: [],
            aborted: controller.signal.aborted
          }
        } finally {
          livePid = null
        }

        entry.answeredModels = outcome.answeredModels
        entry.helperModels = outcome.helperModels
        entry.wallClockMs = outcome.wallClockMs
        entry.apiDurationMs = outcome.apiDurationMs
        entry.numTurns = outcome.numTurns
        entry.subtype = outcome.subtype
        entry.cliVersion = outcome.cliVersion ?? entry.cliVersion
        entry.apiKeySource = outcome.apiKeySource
        entry.notes = [...outcome.notes]
        entry.usage = Object.fromEntries(Object.entries(outcome.usage).map(([model, row]) => [model, { input: row.input, output: row.output, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite }]))
        if (outcome.transcript)
          entry.transcript = await writeTranscript(
            options.outputDirectory,
            `${String(run.sequence).padStart(3, '0')}-${run.task.ticket}-${run.candidate.model}-${run.candidate.effort}`,
            outcome.transcript
          )

        const charge = chargeFor(outcome, run.candidate.capUsd)
        entry.notes.push(...charge.notes)
        const { overshoot } = gate.record(charge.usd, run.candidate.capUsd)
        // Closed with the cost known, before grading: a crash while grading does not leave the run to be charged at its cap again.
        await lifetime.append({ event: 'end', runId: entry.runId, costUsd: charge.usd, basis: charge.basis, status: outcome.status, at: new Date().toISOString() })
        const priceBasis = [...new Set(Object.values(outcome.usage).map((row) => row.priceBasis))]
        if (charge.basis !== 'none')
          entry.cost = { estimateUsd: charge.usd, priceBasis: charge.basis === 'reported' ? priceBasis : ['assumed-at-cap'], capUsd: run.candidate.capUsd, overshootUsd: overshoot }
        if (charge.basis === 'reported' && priceBasis.some((basis) => basis !== 'list'))
          stoppedReason = `price basis: the host priced a model with "${priceBasis.join(', ')}", not at list price, so its cost cannot enforce a budget`
        if (outcome.status === 'completed' && outcome.totalCostUsd === null) stoppedReason ??= 'cost: the host reported no total_cost_usd, so the budget cannot be enforced'
        if (charge.implausible && (outcome.status === 'completed' || outcome.status === 'cut-off')) stoppedReason ??= `cost: ${charge.notes.join('; ')}`

        if (outcome.aborted) {
          entry.status = 'interrupted'
          entry.reason = outcome.reason ?? `the bench was interrupted: ${interruption ?? 'unknown'}`
          stoppedReason ??= `interrupted: ${interruption ?? 'unknown'}`
        } else if (outcome.status === 'isolation-failed') {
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
        } else if (outcome.status === 'cut-off') {
          // A deadline, a cost cap or a turn limit: the candidate did not finish. A failed attempt with its cost, not graded.
          consecutiveErrors = 0
          entry.status = 'cut-off'
          entry.reason = outcome.reason ?? 'the run was cut off'
        } else {
          consecutiveErrors = 0
          entry.status = 'graded'
          entry.reason = undefined
          try {
            entry.grade = await gradeRun({
              repoRoot: options.repoRoot,
              workspace,
              task: run.task,
              toolchain: options.toolchain,
              runner: options.toolRunner,
              dependencies: options.dependencies,
              workspaceParent: options.workspaceParent,
              signal: controller.signal
            })
          } catch (error) {
            entry.grade = null
            if (error instanceof SandboxUnavailableError) {
              entry.status = 'error'
              entry.reason = `the sandbox did not hold, nothing was graded: ${error.message}`
              stoppedReason = `sandbox: ${error.message}`
            } else if (controller.signal.aborted) {
              entry.status = 'interrupted'
              entry.reason = `interrupted while grading (its cost was already counted): ${interruption ?? 'unknown'}`
              stoppedReason ??= `interrupted: ${interruption ?? 'unknown'}`
            } else {
              entry.status = 'error'
              entry.reason = `grading failed: ${(error as Error).message}`
              consecutiveErrors += 1
              if (consecutiveErrors >= CONSECUTIVE_ERROR_LIMIT) stoppedReason ??= `${CONSECUTIVE_ERROR_LIMIT} runs in a row ended in error: ${entry.reason}`
            }
          }
        }
        await record(entry)
        log(
          `  -> ${entry.status}${entry.grade ? (entry.grade.passed ? ' (passed)' : ' (failed)') : ''}${entry.cost ? `, cost $${entry.cost.estimateUsd}` : ''}, spent $${gate.spent} of $${gate.budgetUsd}`
        )
        if (stoppedReason && !stoppedReason.startsWith('budget')) log(`stop: ${stoppedReason}`)
      } catch (error) {
        // Something of the bench itself failed after the run began: the run may have spent up to its cap.
        if (startedInLedger && !records.some((existing) => existing.runId === entry.runId)) {
          const lines = await lifetime.events()
          if (!lines.some((event) => (event.event === 'end' || event.event === 'recovered') && event.runId === entry.runId)) {
            gate.record(run.candidate.capUsd, run.candidate.capUsd)
            await lifetime.append({ event: 'end', runId: entry.runId, costUsd: text(usd(run.candidate.capUsd)), basis: 'assumed-at-cap', status: 'error', at: new Date().toISOString() })
          }
          entry.status = 'error'
          entry.reason = `the bench failed during this run: ${(error as Error).message}`
          entry.notes.push('the run is counted at its cap')
          entry.cost = { estimateUsd: text(usd(run.candidate.capUsd)), priceBasis: ['assumed-at-cap'], capUsd: run.candidate.capUsd, overshootUsd: '0' }
          await record(entry)
        }
        stoppedReason ??= `bench error: ${(error as Error).message}`
        log(`stop: ${stoppedReason}`)
      } finally {
        await workspace.dispose()
      }
    }
    return { records, stoppedReason, spentUsd: gate.spent, spentThisBenchUsd: gate.spentSinceStart, budgetUsd: gate.budgetUsd, recovered, interrupted: interruption }
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort)
    uninstall()
    await lock.release()
  }
}
