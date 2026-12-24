import { realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import type { ProviderAdapter, ProviderRunOutcome } from './adapters/types'
import { BudgetGate } from './budget'
import { isDenied, runsDirectory } from './confinement'
import { promptDigestOf, renderPrompt } from './corpus'
import { gradeRun, type GradeToolchain } from './grade'
import { appendRecord, writeTranscript } from './ledger'
import { describeLeaks, hasLeak, markersOf, readableRoots, scanForLeaks, type LeakReport } from './leak'
import { acquireLock, benchHome, cleanLeftovers, Lifetime, recoverAbandoned, type Recovery } from './lifetime'
import { compare, text, usd } from './money'
import { checkReportedCost, unpricedModels } from './pricing'
import {
  describeVerdict,
  NO_PROBE_FOR_SPECS_ONLY,
  PROBE_CAP_USD,
  PROBE_EFFORT,
  PROBE_MAX_TURNS,
  PROBE_MODEL,
  prepareProbe,
  systemKeychain,
  type PreparedProbe,
  type ProbeSetup,
  type ProbeVerdict
} from './probe'
import { neededFilesChanged, neededFoldersOf, refusalVerdict } from './protected'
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
 * - A file the fix of a task changes must be one the session can write: the documented list of protected paths is checked before anything is spent, the probe
 *   writes a file in every folder the fixes change, and a run in which the host refused an edit of a file the task needs (`needed`: the files the real fix
 *   changed, never a glob of the scope, never a path the host always refuses) AND the workspace holds none of those files changed is an `edit-refused` run (an
 *   infrastructure error, its cost counted, out of the rates, never graded) that ends the bench, since the next run of the task would be refused alike. A path
 *   counts only when it is under the real root of the workspace, with no `..` and no link out; "changed" is read from the files of the workspace and never from
 *   the write calls. A model that changed a needed file and was refused another is graded as any run, the refusal in its notes: an infrastructure error is never
 *   a way out of a failure.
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
  /**
   * Where workspaces are made. Defaults to `~/.saasfoundryai/bench/runs` (confinement.ts), a folder no rule of the run denies: the
   * temporary folders are denied to the model, and a deny cannot be narrowed for the file tools. A workspace inside a denied folder
   * is refused.
   */
  workspaceParent?: string
  /** Where the grader finds jest, tsc and eslint. Defaults to the grading folder's own `node_modules`. */
  toolchain?: GradeToolchain
  /** How graded commands start. Defaults to the Seatbelt sandbox; only the specs pass another. */
  toolRunner?: ToolRunner
  /** The lifetime ledger and the lock. Defaults to `~/.saasfoundryai/bench/ticket-934`. */
  lifetimeDirectory?: string
  /** Proves the sandbox before the first run: returns the lines to show, throws when it does not hold. Defaults to the real self-test. */
  sandboxCheck?: () => Promise<string[]>
  /** Searches the places a model can read for the fixes (the third argument: what the run denies it). Defaults to the real search. */
  leakCheck?: (repoRoot: string, tasks: BenchTask[], denied: readonly string[]) => Promise<LeakReport>
  /**
   * The folders the fixes of the plan change inside their scope, and what the documented list of protected paths already refuses of them (`protected.ts`).
   * Free, read from the history of the repository. Defaults to the real one; a spec whose commits are not in a repository passes its own.
   */
  neededFolders?: (repoRoot: string, tasks: BenchTask[]) => Promise<{ directories: string[]; problems: string[] }>
  /**
   * The probe that starts the bench: a small capped session that proves the settings hold (probe.ts). The defaults are the real
   * machine's; a spec points them at a scratch folder and a fake Keychain, or passes `NO_PROBE_FOR_SPECS_ONLY`.
   */
  probe?: Partial<Pick<ProbeSetup, 'home' | 'temporaryFolders' | 'keychain' | 'platform' | 'globalPackageFolders' | 'gitDirectories'>> | typeof NO_PROBE_FOR_SPECS_ONLY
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
  /** The probe that started the bench: what it proved or what stopped the bench, and what it cost. Null when it did not run. */
  probe: { verdict: ProbeVerdict | null; costUsd: string; lines: string[] } | null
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

async function defaultLeakCheck(repoRoot: string, tasks: BenchTask[], denied: readonly string[]): Promise<LeakReport> {
  const markers = []
  for (const task of tasks) markers.push(await markersOf(repoRoot, task))
  return scanForLeaks({ roots: readableRoots({ checkoutRoot: repoRoot }), markers, denied })
}

const realOr = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** What a run that did not finish has to report: no cost, no model, nothing graded. */
function errorOutcome(reason: string, aborted: boolean): ProviderRunOutcome {
  return {
    status: 'error',
    reason,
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
    aborted
  }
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
  const probing = options.probe !== NO_PROBE_FOR_SPECS_ONLY && plan.tasks.length > 0
  const unpriced = unpricedModels([...plan.candidates.map((candidate) => candidate.model), ...(probing ? [PROBE_MODEL] : [])])
  if (unpriced.length > 0)
    throw new Error(`The bench does not start: ${unpriced.join(', ')} has no price in the catalogue (src/harness/model-prices.json), so a reported cost cannot be checked against its tokens.`)

  // The budget gate is built first: a budget above the hard ceiling is refused before anything else happens.
  new BudgetGate(plan.budget, plan.reserve)

  for (const line of await (options.sandboxCheck ?? defaultSandboxCheck)()) log(`sandbox: ${line}`)

  const denied = adapter.deniedRoots?.() ?? []
  const leaks = await (options.leakCheck ?? defaultLeakCheck)(options.repoRoot, plan.tasks, denied)
  for (const line of describeLeaks(leaks)) log(`leak scan: ${line}`)
  if (hasLeak(leaks))
    throw new Error(
      `The bench does not start: a fix is readable by the model (${describeLeaks(leaks)
        .filter((line) => line.includes('BLOCKING'))
        .join('; ')}). Remove or move the file, then run again.`
    )

  // The files a fix changes inside its scope must be ones the session can write. From the documented list of protected paths, free, before anything is spent
  // (the probe then asks the host itself, for what the list does not name). The calibration of 2026-12-24 lost 16 runs to a scope under `.claude`.
  const needed = await (options.neededFolders ?? neededFoldersOf)(options.repoRoot, plan.tasks)
  if (needed.problems.length > 0) throw new Error(`The bench does not start: a task asks the model for a file it cannot write (${needed.problems.join('; ')}).`)
  log(`writable: ${needed.directories.length} folder(s) hold the files the fixes of this plan change inside their scope, none of them under a path the host protects`)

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
    let probeResult: BenchResult['probe'] = null

    const modelParent = options.workspaceParent ?? runsDirectory(homedir())
    await mkdir(modelParent, { recursive: true, mode: 0o700 })
    const journal = lifetime.journal()
    const shell = adapter.shell ?? 'sandboxed'
    const probeDefaults = options.probe === NO_PROBE_FOR_SPECS_ONLY ? {} : (options.probe ?? {})
    // What a bench killed before it could clean up left on the computer: taken away now, from what the journal says it made and nothing else.
    for (const left of await cleanLeftovers(lifetime, {
      workspaceParents: [modelParent, runsDirectory(homedir()), realOr(tmpdir()), options.workspaceParent ?? ''].filter(Boolean),
      removeKeychain: (service) => (probeDefaults.keychain ?? systemKeychain).remove(service)
    }))
      log(`leftover: ${left.outcome}: ${left.note} (${left.item.kind === 'keychain' ? left.item.service : left.item.path})`)
    /** A workspace in a folder the run denies would be unreadable to the model, and a deny cannot be narrowed for the file tools. */
    const misplaced = (root: string): string | null =>
      isDenied(root, denied) ? `the workspace ${root} is inside a folder the run denies the model: the workspaces belong in ${runsDirectory(homedir())}` : null

    /** The probe: proves the settings hold before the first task. Returns what stops the bench, or null. */
    const runProbe = async (): Promise<string | null> => {
      const setup = probeDefaults
      const candidate: Candidate = { provider: 'claude-code', model: PROBE_MODEL, effort: PROBE_EFFORT, capUsd: PROBE_CAP_USD }
      const decision = gate.check(candidate.capUsd)
      if (!decision.ok) return `budget: the probe that starts the bench cannot be held: ${decision.reason}`
      const runId = `${options.benchId}-probe`
      log(
        shell === 'none'
          ? `probe: ${candidate.model} (cap $${candidate.capUsd}) reads canaries with the file tools where the run denies it, before any task; the session has no shell`
          : `probe: ${candidate.model} (cap $${candidate.capUsd}) reads canaries where the run denies it and tries the network and five routes to the Keychain, before any task`
      )
      let workspace: Awaited<ReturnType<typeof createWorkspace>>
      try {
        workspace = await createWorkspace({ repoRoot: options.repoRoot, rev: plan.tasks[0].preFix, dependencies: 'none', parent: modelParent, journal })
      } catch (error) {
        return `probe: its workspace could not be made: ${(error as Error).message}`
      }
      let prepared: PreparedProbe | undefined
      let started = false
      try {
        const wrong = misplaced(workspace.root)
        if (wrong) return `confinement: ${wrong}`
        if (interruption) return `interrupted: ${interruption}`
        prepared = await prepareProbe({
          home: setup.home ?? homedir(),
          temporaryFolders: setup.temporaryFolders ?? [...new Set([realOr('/tmp'), realOr(tmpdir())])],
          runsDirectory: modelParent,
          workspaceDirectory: workspace.dir,
          keychain: setup.keychain ?? systemKeychain,
          platform: setup.platform ?? process.platform,
          shell,
          writeDirectories: needed.directories,
          // Where the fixes are: beside the global packages of this node install (the folder is denied to the run) and in the history of the primary checkout.
          // A spec that points the probe at scratch folders never writes beside the real global packages: only a bench with no probe setup of its own does.
          globalPackageFolders: setup.globalPackageFolders ?? (options.probe === undefined ? [join(dirname(dirname(realOr(process.execPath))), 'lib', 'node_modules')] : []),
          gitDirectories: setup.gitDirectories ?? protectedPaths.filter((path) => basename(path) === '.git'),
          journal
        })
        await lifetime.append({
          event: 'start',
          runId,
          benchId: options.benchId,
          ticket: 934,
          candidate: `probe:${candidateId(candidate)}`,
          capUsd: candidate.capUsd,
          pid: process.pid,
          workspaceRoot: workspace.root,
          at: new Date().toISOString()
        })
        started = true
        let outcome: ProviderRunOutcome
        try {
          outcome = await adapter.run({
            candidate,
            cwd: workspace.dir,
            tmp: workspace.tmp,
            prompt: prepared.prompt,
            maxTurns: PROBE_MAX_TURNS,
            deadline: Date.now() + Math.min(plan.timeoutMs, 5 * 60_000),
            protectedPaths,
            signal: controller.signal,
            onSpawn: (pid) => {
              livePid = pid
              lifetime
                .append({ event: 'spawned', runId, childPid: pid, at: new Date().toISOString() })
                .catch((error: Error) => log(`warning: the model's process id could not be recorded: ${error.message}`))
            }
          })
        } catch (error) {
          outcome = errorOutcome(`the adapter failed: ${(error as Error).message}`, controller.signal.aborted)
        } finally {
          livePid = null
        }
        const charge = chargeFor(outcome, candidate.capUsd)
        gate.record(charge.usd, candidate.capUsd)
        await lifetime.append({ event: 'end', runId, costUsd: charge.usd, basis: charge.basis, status: outcome.status, at: new Date().toISOString() })
        const verdict = prepared.judge(outcome)
        const lines = describeVerdict(verdict)
        for (const line of lines) log(`probe: ${line}`)
        probeResult = { verdict, costUsd: charge.usd, lines }
        await writeTranscript(options.outputDirectory, 'probe', outcome.transcript).catch(() => undefined)
        await writeFile(join(options.outputDirectory, 'probe.json'), `${JSON.stringify({ verdict, costUsd: charge.usd, basis: charge.basis, status: outcome.status }, null, 2)}\n`, 'utf8').catch(
          () => undefined
        )
        if (outcome.aborted) return `interrupted: ${interruption ?? 'unknown'}`
        if (outcome.status === 'isolation-failed') return `isolation: ${outcome.reason ?? 'isolation could not be proven'}`
        if (outcome.status === 'invalid-model') return `model: ${outcome.reason ?? 'the answering model is not the one asked for'}`
        if (verdict.breaches.some((line) => line.startsWith('keychain:')) && (adapter.auth ?? 'login') === 'login')
          return `probe: login mode refused, the shell of a run reached the Keychain (${verdict.breaches.filter((line) => line.startsWith('keychain:')).join('; ')}). Run again with --shell none (the model gets no shell: Read, Edit, Write, Grep and Glob only, and the bench grades the result itself), or with --auth token as the last resort`
        if (verdict.breaches.length > 0) return `probe: the settings of a run do not hold (${verdict.breaches.join('; ')})`
        if (verdict.unwritable.length > 0)
          return `probe: the session cannot write where the fixes of this plan change files (${verdict.unwritable.join('; ')}): every run of those tasks would be refused the same way`
        if (!verdict.ok) return `probe: the settings of a run could not be proven (${verdict.inconclusive.join('; ')})`
        return null
      } catch (error) {
        // Something of the bench itself failed while a probe may have been running: it may have spent up to its cap.
        if (started) {
          const lines = await lifetime.events()
          if (!lines.some((event) => (event.event === 'end' || event.event === 'recovered') && event.runId === runId)) {
            gate.record(candidate.capUsd, candidate.capUsd)
            await lifetime.append({ event: 'end', runId, costUsd: text(usd(candidate.capUsd)), basis: 'assumed-at-cap', status: 'error', at: new Date().toISOString() })
          }
        }
        return `bench error: the probe failed (${(error as Error).message})`
      } finally {
        const problems = prepared ? await prepared.cleanup() : []
        for (const problem of problems) log(`warning: probe clean-up: ${problem}`)
        await workspace.dispose()
      }
    }
    if (probing) {
      const stop = await runProbe()
      if (stop) {
        stoppedReason = stop
        log(`stop: ${stoppedReason}`)
      }
    }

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
        workspace = await createWorkspace({ repoRoot: options.repoRoot, rev: run.task.preFix, dependencies: options.dependencies, parent: modelParent, journal })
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
        const wrong = misplaced(workspace.root)
        if (wrong) {
          // A configuration error, not a run: nothing was started, nothing was spent, and every later run would repeat it.
          entry.reason = wrong
          stoppedReason = `confinement: ${wrong}`
          await record(entry)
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

        const prompt = renderPrompt(run.task, shell)
        entry.promptDigest = promptDigestOf(prompt)
        let outcome: ProviderRunOutcome
        try {
          outcome = await adapter.run({
            candidate: run.candidate,
            cwd: workspace.dir,
            tmp: workspace.tmp,
            prompt,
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

        // Whether the model changed a file the task needs is read from the files of its workspace, once the host has refused one of them: a shell edit, and a
        // path spelled with `..`, are writes that the write calls of the transcript do not show, so the calls decide nothing.
        const asked = refusalVerdict(run.task, { denied: outcome.deniedWrites ?? [], changed: [] })
        const changed = asked.refused.length > 0 ? await neededFilesChanged(options.repoRoot, run.task, workspace.dir) : []
        const refusal = refusalVerdict(run.task, { denied: outcome.deniedWrites ?? [], changed })
        const refusedEdits = refusal.lost ? refusal.refused : []
        // The verdict, for the merge, on every run: its absence is what tells a ledger of an older runner, whose transcript has to be read.
        entry.refusal = refusal.refused.length > 0 ? { refused: refusal.refused, changed: refusal.edited } : { refused: [] }
        if (refusal.refused.length > 0) entry.refusedEdits = refusal.refused
        entry.answeredModels = outcome.answeredModels
        entry.helperModels = outcome.helperModels
        entry.wallClockMs = outcome.wallClockMs
        entry.apiDurationMs = outcome.apiDurationMs
        entry.numTurns = outcome.numTurns
        entry.subtype = outcome.subtype
        entry.cliVersion = outcome.cliVersion ?? entry.cliVersion
        entry.apiKeySource = outcome.apiKeySource
        entry.notes = [...outcome.notes]
        if (refusal.refused.length > 0 && !refusal.lost)
          entry.notes.push(
            `the host refused a write of ${refusal.refused.join(', ')}, but the workspace holds a changed ${refusal.edited.join(', ')} once the session ended: the session could write what the task needs, so the run is graded as any other (a refusal is never a way out of a failure)`
          )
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
        } else if (refusedEdits.length > 0 && (outcome.status === 'completed' || outcome.status === 'cut-off')) {
          // The host refused an edit of a file the task needs. Whatever the model did next, this run measured the session: it is an infrastructure error (cost
          // counted, out of the rates, named in the report), nothing of it is graded, and the bench stops, since the next run of the task is refused the same way.
          consecutiveErrors = 0
          entry.status = 'edit-refused'
          entry.reason = `the host refused an edit of ${refusedEdits.join(', ')}, which the task needs: the run measured the session, not the model, and any other run of this task would be refused the same way`
          stoppedReason ??= `edit refused: #${run.task.ticket} on ${candidateId(run.candidate)}, ${refusedEdits.join(', ')}`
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
              signal: controller.signal,
              journal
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
    return { records, stoppedReason, spentUsd: gate.spent, spentThisBenchUsd: gate.spentSinceStart, budgetUsd: gate.budgetUsd, recovered, interrupted: interruption, probe: probeResult }
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort)
    uninstall()
    await lock.release()
  }
}
