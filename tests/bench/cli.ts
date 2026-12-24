import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { createClaudeAdapter } from './adapters/claude'
import type { ProviderAdapter, ShellMode } from './adapters/types'
import { DEFAULT_RESERVE, HARD_CEILING_USD, MINIMUM_RESERVE } from './budget'
import { loadCorpus, selectTasks, TASKS_DIRECTORY } from './corpus'
import { estimatePlan, guaranteedTasks } from './estimate'
import { describeLeaks, markersOf, readableRoots, scanForLeaks } from './leak'
import { readLedger } from './ledger'
import { describeInit } from './adapters/claude-stream'
import { readInitReport } from './initreport'
import { benchHome, Lifetime } from './lifetime'
import { add, compare, display, positiveDifference, scale, text, usd, zero } from './money'
import { unpricedModels } from './pricing'
import { PROBE_CAP_USD, PROBE_MODEL } from './probe'
import { buildReport, type GridSnapshot } from './report'
import { planRuns, runBench, type BenchPlan } from './runner'
import { describeSelfTest, selfTest } from './sandbox'
import type { Candidate } from './types'
import { verifyTask } from './verify'

/**
 * `npm run bench -- <command>`: the replay bench of #934, a maintainer tool that is never shipped.
 *
 *   list                      the corpus
 *   selftest                  free: proves the OS sandbox of the grading (a canary it must not read, a write it must refuse...)
 *   verify [--tasks 890,903]  free: the graded tests fail before each fix and pass after it, inside the grading sandbox
 *   init-report [--shell ...] starts the real host once and ends it at its session report, before any request ($0.01 in the ledger)
 *   plan   <run flags>        free: preflight, sandbox self-test, leak scan, the runs in order and what they can cost; no model is called
 *   run    <run flags>        spends the subscription: runs the plan, writes the ledger, the report and the proposals
 *   report <directory>        rebuilds the report and the proposals from a ledger
 *
 * There is no `apply`: the bench writes proposals to a file and nothing applies them.
 */

export const REPOSITORY_ROOT = resolve(__dirname, '..', '..')

const DEFAULTS = { runCap: '2.00', maxTurns: 40, timeoutMinutes: 20 }

/**
 * The first calibration: the present tier of fixes (the reference) against its successor and two cheaper models, one effort
 * each, with a cap that holds the typical run of its price class. The cheapest candidates come last in each row.
 */
export const DEFAULT_CANDIDATES = 'claude-opus-5-5@medium:2.50,claude-opus-5-6@medium:2.50,claude-sonnet-5-6@high:1.50,claude-haiku-5-5@high:0.75'

const EXIT_CODE_OF_SIGNAL: Record<string, number> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }

export interface CliIo {
  out: (line: string) => void
  err: (line: string) => void
  cwd: string
  env: NodeJS.ProcessEnv
  /** Specs only, and for `plan` only: replaces the free sandbox and leak checks it prints. `run` never reads it and always makes its own. */
  safetyChecks?: (plan: BenchPlan, io: CliIo) => Promise<boolean>
}

const FLAGS_WITH_VALUE = ['--candidates', '--tasks', '--budget', '--run-cap', '--reserve', '--max-turns', '--timeout-min', '--auth', '--shell', '--claude', '--out', '--provider']
const BOOLEAN_FLAGS = ['--no-deps', '--write']

interface Parsed {
  command: string
  positional: string[]
  flags: Map<string, string>
  switches: Set<string>
}

function parse(argv: string[]): Parsed {
  const [command = 'help', ...rest] = argv
  const flags = new Map<string, string>()
  const switches = new Set<string>()
  const positional: string[] = []
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (FLAGS_WITH_VALUE.includes(arg)) {
      const value = rest[index + 1]
      if (value === undefined) throw new Error(`${arg} needs a value`)
      flags.set(arg, value)
      index += 1
    } else if (BOOLEAN_FLAGS.includes(arg)) switches.add(arg)
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`)
    else positional.push(arg)
  }
  return { command, positional, flags, switches }
}

/** `model@effort` or `model@effort:cap`, comma separated. */
export function parseCandidates(spec: string, defaultCap: string): Candidate[] {
  const candidates = spec
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): Candidate => {
      const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)@(low|medium|high|xhigh|max)(?::(\d+(?:\.\d+)?))?$/.exec(part)
      if (!match) throw new Error(`Not a candidate: ${JSON.stringify(part)}. Write model@effort or model@effort:cap, for example claude-sonnet-5-6@high:1.50`)
      return { provider: 'claude-code', model: match[1], effort: match[2], capUsd: match[3] ?? defaultCap }
    })
  if (candidates.length === 0) throw new Error('--candidates names no candidate')
  const ids = candidates.map((candidate) => `${candidate.model}@${candidate.effort}`)
  if (new Set(ids).size !== ids.length) throw new Error('--candidates names the same candidate twice')
  return candidates
}

const tickets = (value: string | undefined): number[] | undefined =>
  value
    ? value
        .split(',')
        .map((part) => Number.parseInt(part.replace(/^#/, ''), 10))
        .filter((ticket) => Number.isInteger(ticket))
    : undefined

async function readGrid(): Promise<GridSnapshot | null> {
  try {
    return JSON.parse(await readFile(join(REPOSITORY_ROOT, 'src', 'harness', 'routing-grid.json'), 'utf8')) as GridSnapshot
  } catch {
    return null
  }
}

function planFromFlags(parsed: Parsed): BenchPlan {
  const budget = parsed.flags.get('--budget')
  if (!budget) throw new Error(`--budget <usd> is required: it is a ceiling on everything the bench ever spent on this computer for this ticket, pilots included, and never above ${HARD_CEILING_USD}`)
  if (compare(usd(budget), usd(HARD_CEILING_USD)) > 0)
    throw new Error(`--budget ${budget} is above the hard ceiling of ${HARD_CEILING_USD} written in tests/bench/budget.ts: the flag can lower it, never raise it`)
  const reserve = parsed.flags.get('--reserve') ?? DEFAULT_RESERVE
  if (compare(usd(reserve), usd(MINIMUM_RESERVE)) < 0)
    throw new Error(`--reserve ${reserve} is below the floor of ${MINIMUM_RESERVE} written in tests/bench/budget.ts: the flag can raise the overshoot reserve, never lower it under that`)
  const runCap = parsed.flags.get('--run-cap') ?? DEFAULTS.runCap
  const candidates = parseCandidates(parsed.flags.get('--candidates') ?? DEFAULT_CANDIDATES, runCap)
  const unpriced = unpricedModels(candidates.map((candidate) => candidate.model))
  if (unpriced.length > 0) throw new Error(`No price in the catalogue (src/harness/model-prices.json) for ${unpriced.join(', ')}: a reported cost could not be checked against its tokens`)
  const corpus = loadCorpus()
  return {
    tasks: selectTasks(corpus, tickets(parsed.flags.get('--tasks'))),
    candidates,
    budget,
    reserve,
    maxTurns: Number.parseInt(parsed.flags.get('--max-turns') ?? String(DEFAULTS.maxTurns), 10),
    timeoutMs: Number(parsed.flags.get('--timeout-min') ?? DEFAULTS.timeoutMinutes) * 60_000
  }
}

function makeAdapter(parsed: Parsed, env: NodeJS.ProcessEnv): ProviderAdapter {
  const provider = parsed.flags.get('--provider') ?? 'claude-code'
  if (provider !== 'claude-code') throw new Error(`No adapter for ${provider}: the bench has the claude-code adapter only`)
  const auth = parsed.flags.get('--auth') ?? 'login'
  if (auth !== 'login' && auth !== 'token') throw new Error('--auth is login or token')
  const shell = parsed.flags.get('--shell') ?? 'sandboxed'
  if (shell !== 'sandboxed' && shell !== 'none') throw new Error('--shell is sandboxed or none')
  return createClaudeAdapter({ claudeBin: parsed.flags.get('--claude'), auth, shell, ambient: env })
}

async function printPlan(plan: BenchPlan, io: CliIo, command: string, usedDefaultCandidates: boolean, shell: ShellMode = 'sandboxed'): Promise<void> {
  const runs = planRuns(plan)
  io.out(`Plan: ${plan.tasks.length} task(s) x ${plan.candidates.length} candidate(s) = ${runs.length} run(s), one trial per task and candidate, one task on every candidate before the next.`)
  if (usedDefaultCandidates) io.out('Candidates: the default calibration set (--candidates names others).')
  for (const run of runs) io.out(`  ${String(run.sequence).padStart(3)}  #${run.task.ticket} (${run.task.kind})  ${run.candidate.model} at ${run.candidate.effort}  cap $${run.candidate.capUsd}`)
  const reserve = plan.reserve ?? DEFAULT_RESERVE
  const caps = runs.reduce((sum, run) => add(sum, usd(run.candidate.capUsd)), zero())
  const worst = add(caps, scale(caps, reserve))
  const lifetime = new Lifetime(benchHome(io.env))
  const spent = await lifetime.spent()
  io.out(
    `Budget: ${display(usd(plan.budget))} is a ceiling on everything the bench ever spent on this computer for this ticket (hard ceiling ${HARD_CEILING_USD}); ${display(usd(spent))} is already spent, ${display(positiveDifference(usd(plan.budget), usd(spent)))} is left.`
  )
  io.out(`Every cap added: ${display(caps)}; with the ${reserve} overshoot reserve each run holds back: ${display(worst)}.`)
  io.out(
    compare(add(usd(spent), worst), usd(plan.budget)) > 0
      ? 'The caps added exceed what is left of the budget: the bench stops at the first run it cannot hold and records what it did not run. Because the order is one task on every candidate before the next, what it stops after is a set of complete rows.'
      : 'Every run fits in what is left of the budget.'
  )
  const guarantee = guaranteedTasks({ candidates: plan.candidates, tasks: plan.tasks.length, budget: plan.budget, reserve, alreadySpent: spent, probeCapUsd: PROBE_CAP_USD })
  io.out(`The run starts with a probe (${PROBE_MODEL}, cap $${PROBE_CAP_USD}, counted in the ledger): it proves the confinement of a run before any task, and any success of it stops the bench.`)
  io.out(
    shell === 'none'
      ? 'Shell: none (--shell none). The model gets Read, Edit, Write, Grep and Glob only: it cannot run a test, a command, the network or the Keychain, and the bench grades the result itself, in its own sandbox. The probe asks the file tools only.'
      : 'Shell: sandboxed (the default). The model has the shell of Claude Code under its sandbox, which the probe has to prove with five routes to a dummy Keychain item; if the shell reaches the Keychain, or no route was refused by the system, the bench refuses and names --shell none and --auth token as the alternatives.'
  )
  io.out(
    guarantee.holdsAll
      ? `At the caps the budget is sure to pay all ${guarantee.tasks} task(s), every candidate on each (${guarantee.spentAtCapsUsd} USD spent at the caps, probe included).`
      : `At the caps the budget is sure to pay ${guarantee.completeTasks} complete task(s) of ${guarantee.tasks}, every candidate on each (${guarantee.spentAtCapsUsd} USD spent at the caps, probe included)${guarantee.partialRuns > 0 ? `; the next task would get ${guarantee.partialRuns} of its ${plan.candidates.length} run(s) before the bench stops` : ''}. The order is kept, so a stop leaves complete rows; real costs under the caps pay for more.`
  )
  for (const line of estimatePlan(plan.candidates, plan.tasks.length, await lifetime.realCosts()).lines) io.out(line)
  io.out(`Amounts are Claude Code's estimate at list price (total_cost_usd), not a bill: the runs use your subscription login.`)
  if (command === 'plan') io.out('Nothing was run: `plan` calls no model. Use `run` with the same flags to start.')
}

/** Free checks that a run repeats before it spends anything: the sandbox self-test, then the search for fixes a model could read. */
async function printSafetyChecks(plan: BenchPlan, io: CliIo, denied: readonly string[]): Promise<boolean> {
  const sandbox = await selfTest()
  for (const line of describeSelfTest(sandbox)) io.out(`sandbox: ${line}`)
  const markers = []
  for (const task of plan.tasks) markers.push(await markersOf(REPOSITORY_ROOT, task))
  const leaks = await scanForLeaks({ roots: readableRoots({ checkoutRoot: REPOSITORY_ROOT }), markers, denied })
  for (const line of describeLeaks(leaks)) io.out(`leak scan: ${line}`)
  const leaking = leaks.blocking.length > 0 || leaks.unsearched.some((entry) => entry.blocking)
  if (!sandbox.ok) io.err('The sandbox self-test failed: the bench would refuse to run.')
  if (leaking) io.err('A fix is readable by the model: the bench would refuse to run.')
  return sandbox.ok && !leaking
}

export async function main(argv: string[], io: CliIo = { out: console.log, err: console.error, cwd: process.cwd(), env: process.env }): Promise<number> {
  let parsed: Parsed
  try {
    parsed = parse(argv)
  } catch (error) {
    io.err((error as Error).message)
    return 2
  }
  try {
    switch (parsed.command) {
      case 'list': {
        for (const task of loadCorpus()) io.out(`#${task.ticket}  ${task.kind}  ${task.title}${task.verification ? `  (verified ${task.verification.date})` : '  (not verified)'}`)
        return 0
      }
      case 'selftest': {
        const report = await selfTest()
        for (const line of describeSelfTest(report)) io.out(line)
        io.out(report.ok ? 'The sandbox holds: every probe came out as expected.' : 'The sandbox does NOT hold: the bench would refuse to grade or to run.')
        return report.ok ? 0 : 1
      }
      case 'verify': {
        const tasks = selectTasks(loadCorpus(), tickets(parsed.flags.get('--tasks')))
        const sandbox = await selfTest()
        if (!sandbox.ok) {
          for (const line of describeSelfTest(sandbox)) io.err(line)
          io.err('verify grades inside the sandbox and the sandbox does not hold: nothing was verified.')
          return 1
        }
        let failed = 0
        for (const task of tasks) {
          const result = await verifyTask(REPOSITORY_ROOT, task, { log: io.out })
          if (result.ok) {
            io.out(
              `#${task.ticket}: ok (before: ${result.verification?.before.failed} failed of ${result.verification?.before.executed}; after: ${result.verification?.after.failed} failed of ${result.verification?.after.executed})`
            )
            if (parsed.switches.has('--write') && result.verification) {
              const path = join(TASKS_DIRECTORY, `${task.ticket}.json`)
              await writeFile(path, `${JSON.stringify({ ...task, verification: result.verification }, null, 2)}\n`, 'utf8')
            }
          } else {
            failed += 1
            io.err(`#${task.ticket}: NOT verified\n  - ${result.problems.join('\n  - ')}`)
          }
        }
        return failed === 0 ? 0 : 1
      }
      case 'init-report': {
        // Starts the real host once and ends it at its session report, before any request: $0.01 in the ledger, never a model call.
        const adapter = makeAdapter(parsed, io.env)
        const task = loadCorpus()[0]
        const benchId = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomBytes(2).toString('hex')}`
        const outputDirectory = resolve(io.cwd, parsed.flags.get('--out') ?? join(REPOSITORY_ROOT, '.bench', `${benchId}-init`))
        const result = await readInitReport({ adapter, repoRoot: REPOSITORY_ROOT, rev: task.preFix, benchId, outputDirectory, log: io.out })
        io.out(`Session report (${result.status}, charged $${result.costUsd}): ${join(outputDirectory, 'init.json')}`)
        for (const line of describeInit(result.init)) io.out(`  ${line}`)
        for (const problem of result.problems) io.err(`  PROBLEM: ${problem}`)
        return result.init && result.problems.length === 0 ? 0 : 1
      }
      case 'plan':
      case 'run': {
        const adapter = makeAdapter(parsed, io.env)
        const plan = planFromFlags(parsed)
        await printPlan(plan, io, parsed.command, !parsed.flags.has('--candidates'), adapter.shell ?? 'sandboxed')
        if (parsed.command === 'plan') {
          const preflight = await adapter.preflight()
          for (const proof of preflight.proofs) io.out(`preflight ok: ${proof}`)
          for (const problem of preflight.problems) io.err(`preflight FAILED: ${problem}`)
          const safe = await (io.safetyChecks ?? ((checked, out) => printSafetyChecks(checked, out, adapter.deniedRoots?.() ?? [])))(plan, io)
          return preflight.ok && safe ? 0 : 1
        }
        const benchId = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomBytes(2).toString('hex')}`
        const outputDirectory = resolve(io.cwd, parsed.flags.get('--out') ?? join(REPOSITORY_ROOT, '.bench', benchId))
        await mkdir(outputDirectory, { recursive: true })
        io.out(`Bench ${benchId}: ledger and report in ${outputDirectory}`)
        const result = await runBench({ repoRoot: REPOSITORY_ROOT, outputDirectory, benchId, adapter, plan, dependencies: parsed.switches.has('--no-deps') ? 'none' : 'clone', log: io.out })
        const summary = {
          benchId,
          budgetUsd: result.budgetUsd,
          spentUsd: result.spentUsd,
          spentThisBenchUsd: result.spentThisBenchUsd,
          stoppedReason: result.stoppedReason,
          interrupted: result.interrupted,
          recovered: result.recovered,
          probe: result.probe
        }
        const report = buildReport({
          benchId,
          records: result.records,
          budgetUsd: result.budgetUsd,
          spentUsd: result.spentUsd,
          spentThisBenchUsd: result.spentThisBenchUsd,
          stoppedReason: result.stoppedReason,
          grid: await readGrid()
        })
        await writeFile(join(outputDirectory, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
        await writeFile(join(outputDirectory, 'report.md'), report.markdown, 'utf8')
        await writeFile(join(outputDirectory, 'proposals.json'), `${JSON.stringify(report.proposals, null, 2)}\n`, 'utf8')
        io.out(
          `Spent $${result.spentThisBenchUsd} in this bench, $${result.spentUsd} of $${result.budgetUsd} in all on this computer for this ticket (estimate at list price).${result.stoppedReason ? ` Stopped: ${result.stoppedReason}` : ''}`
        )
        io.out(`Report: ${join(outputDirectory, 'report.md')}\nProposals (applied by nothing): ${join(outputDirectory, 'proposals.json')}`)
        if (result.interrupted) return EXIT_CODE_OF_SIGNAL[result.interrupted] ?? 1
        return result.stoppedReason && !result.stoppedReason.startsWith('budget') ? 1 : 0
      }
      case 'report': {
        const directory = parsed.positional[0]
        if (!directory) throw new Error('report needs the bench directory')
        const dir = resolve(io.cwd, directory)
        const records = await readLedger(dir)
        const spent = text(records.reduce((sum, record) => (record.cost ? add(sum, usd(record.cost.estimateUsd)) : sum), zero()))
        const summary = await readFile(join(dir, 'summary.json'), 'utf8').then(
          (content) => JSON.parse(content) as { budgetUsd: string; spentUsd: string; spentThisBenchUsd?: string; stoppedReason: string | null },
          () => null
        )
        const report = buildReport({
          benchId: records[0]?.benchId ?? 'unknown',
          records,
          budgetUsd: summary?.budgetUsd ?? spent,
          spentUsd: summary?.spentUsd ?? spent,
          spentThisBenchUsd: summary?.spentThisBenchUsd ?? spent,
          stoppedReason: summary?.stoppedReason ?? null,
          grid: await readGrid()
        })
        await writeFile(join(dir, 'report.md'), report.markdown, 'utf8')
        await writeFile(join(dir, 'proposals.json'), `${JSON.stringify(report.proposals, null, 2)}\n`, 'utf8')
        io.out(`Rebuilt ${join(dir, 'report.md')} and proposals.json`)
        return 0
      }
      default:
        io.out('Usage: npm run bench -- <list | selftest | verify | init-report | plan | run | report>. See docs/contributing/model-bench.md.')
        return parsed.command === 'help' ? 0 : 2
    }
  } catch (error) {
    io.err((error as Error).message)
    return 1
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error)
      process.exit(1)
    }
  )
}
