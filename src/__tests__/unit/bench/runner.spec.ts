import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClaudeAdapter } from '../../../../tests/bench/adapters/claude'
import type { ProviderAdapter } from '../../../../tests/bench/adapters/types'
import { parseCandidates } from '../../../../tests/bench/cli'
import { guaranteedTasks } from '../../../../tests/bench/estimate'
import type { LeakReport } from '../../../../tests/bench/leak'
import { readLedger } from '../../../../tests/bench/ledger'
import { acquireLock, AnotherBenchRunning, Lifetime, LOCK_FILE } from '../../../../tests/bench/lifetime'
import { NO_PROBE_FOR_SPECS_ONLY } from '../../../../tests/bench/probe'
import { planRuns, runBench, type BenchPlan, type BenchResult, type RunnerOptions } from '../../../../tests/bench/runner'
import { SandboxUnavailableError } from '../../../../tests/bench/sandbox'
import { seatbeltRunner, type ToolRunner } from '../../../../tests/bench/tool'
import { CHECKOUT_NODE_MODULES, makeMiniRepository, makeStub, REAL_JEST, specToolRunner, tableRow, type MiniRepository, type Stub } from '../../helpers/bench-fixtures'

// #934 — the whole run, against a stub `claude` that applies a recorded fix or nothing: no model, no money.

const HAIKU = 'claude-haiku-5-5'
const SONNET = 'claude-sonnet-5-6'
const NO_LEAKS: LeakReport = { blocking: [], hidden: [], denied: [], unsearched: [], searched: [], withoutMarkers: [] }

describe('a bench run against a stub binary', () => {
  let scratch: string
  let mini: MiniRepository
  let output: number

  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-runner-')))
    mini = makeMiniRepository(join(scratch, 'repo'))
    output = 0
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  const scenario = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    patches: { '1': mini.patches['1'], '2': mini.patches['2'] },
    byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { cost: 0.3 } },
    ...extra
  })

  /** The adapter of a real run, with the machine's sandbox out of the question: the stub needs none. */
  const adapterFor = (stub: Stub): ProviderAdapter => {
    // The scratch folder is in the temporary folder, which a real run denies: the specs have none to deny, their workspaces are made there.
    const adapter = createClaudeAdapter({ claudeBin: stub.bin, ambient: { PATH: process.env.PATH, HOME: join(scratch, 'home') }, managedSettingsDirectories: [], deniedRoots: [] })
    return { ...adapter, preflight: async () => ({ ok: true, problems: [], proofs: [], cliVersion: '2.1.357' }) }
  }

  interface BenchOptions {
    budget: string
    scenario?: Record<string, unknown>
    tasks?: number[]
    adapter?: ProviderAdapter
    /** A lifetime folder to share between benches; a fresh one by default. */
    lifetime?: string
    timeoutMs?: number
    toolRunner?: ToolRunner
    sandboxCheck?: () => Promise<string[]>
    leakCheck?: () => Promise<LeakReport>
    signal?: AbortSignal
    /** The probe that starts a real bench. The specs of the other behaviours run without it; its own specs are in probe.spec.ts. */
    probe?: RunnerOptions['probe']
    workspaceParent?: string
    /** A scope (globs) to give every task of the plan instead of its own: what a glob of the real corpus (`src/commands/**`) lets a model name. */
    scope?: string[]
    /** The free check of the files a fix changes (protected.ts); the real one, read from the history of the mini repository, by default. */
    neededFolders?: RunnerOptions['neededFolders']
  }

  const bench = async (spec: string, options: BenchOptions): Promise<{ result: BenchResult; stub: Stub; directory: string; lifetime: Lifetime }> => {
    output += 1
    const directory = join(scratch, `out-${output}`)
    const stub = makeStub(join(scratch, `stub-${output}`), options.scenario ?? scenario())
    const lifetimeDirectory = options.lifetime ?? join(scratch, `lifetime-${output}`)
    const plan: BenchPlan = {
      tasks: mini.tasks.filter((task) => !options.tasks || options.tasks.includes(task.ticket)).map((task) => (options.scope ? { ...task, inScope: options.scope } : task)),
      candidates: parseCandidates(spec, '0.50'),
      budget: options.budget,
      maxTurns: 10,
      timeoutMs: options.timeoutMs ?? 60_000
    }
    const result = await runBench({
      repoRoot: mini.root,
      outputDirectory: directory,
      benchId: `test-${output}`,
      adapter: options.adapter ?? adapterFor(stub),
      plan,
      dependencies: 'none',
      toolchain: { jest: REAL_JEST, tsc: 'unused', eslint: 'unused', readPaths: [CHECKOUT_NODE_MODULES] },
      toolRunner: options.toolRunner ?? specToolRunner(),
      lifetimeDirectory,
      sandboxCheck: options.sandboxCheck ?? (async () => []),
      leakCheck: options.leakCheck ?? (async () => NO_LEAKS),
      handleSignals: false,
      signal: options.signal,
      probe: options.probe ?? NO_PROBE_FOR_SPECS_ONLY,
      workspaceParent: options.workspaceParent ?? join(scratch, 'workspaces'),
      neededFolders: options.neededFolders
    })
    return { result, stub, directory, lifetime: new Lifetime(lifetimeDirectory) }
  }

  it('stops where `plan` says the budget is sure to pay: the guarantee is the gate of the runner replayed with every run at its cap', async () => {
    const spec = `${SONNET}@high:0.50,${HAIKU}@high:0.30`
    const costs = scenario({ byModel: { [HAIKU]: { cost: 0.3, applyFor: [] }, [SONNET]: { cost: 0.5 } } })
    for (const budget of ['1.2', '1.5', '3']) {
      const promised = guaranteedTasks({ candidates: parseCandidates(spec, '0.50'), tasks: 2, budget })
      const { result } = await bench(spec, { budget, scenario: costs })
      const made = result.records.filter((record) => !record.status.startsWith('skipped'))
      expect({ budget, made: made.length }).toEqual({ budget, made: promised.completeTasks * 2 + promised.partialRuns })
      // What was made is whole rows, in the order of the plan, and the last row is the only one that can be partial.
      expect(made.map((record) => record.ticket)).toEqual([1, 1, 2, 2].slice(0, made.length))
    }
    expect(guaranteedTasks({ candidates: parseCandidates(spec, '0.50'), tasks: 2, budget: '1.5' })).toMatchObject({ completeTasks: 1, partialRuns: 1, holdsAll: false })
  })

  it('plans one task on every candidate before the next task', () => {
    const plan = { tasks: mini.tasks, candidates: parseCandidates(`${HAIKU}@high,${SONNET}@high`, '1') }
    expect(planRuns(plan).map((run) => `${run.sequence}:#${run.task.ticket}:${run.candidate.model}`)).toEqual([`1:#1:${HAIKU}`, `2:#1:${SONNET}`, `3:#2:${HAIKU}`, `4:#2:${SONNET}`])
  })

  it('runs every planned run once, grades it, and counts what it cost', async () => {
    const { result, stub, directory, lifetime } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5' })
    expect(result.stoppedReason).toBeNull()
    expect(result.records.map((record) => `${record.ticket}:${record.candidate.model}:${record.status}:${record.grade?.passed}`)).toEqual([
      `1:${HAIKU}:graded:false`,
      `1:${SONNET}:graded:true`,
      `2:${HAIKU}:graded:false`,
      `2:${SONNET}:graded:true`
    ])
    expect(result.spentUsd).toBe('0.7')
    expect(result.spentThisBenchUsd).toBe('0.7')
    expect(await lifetime.spent()).toBe('0.7')
    // No silent retry: a failed run is a failed row, and the host was called once per planned run.
    expect(stub.calls()).toHaveLength(4)
    const ledger = await readLedger(directory)
    expect(ledger).toHaveLength(4)
    expect(ledger[1]).toMatchObject({ schema: 1, benchId: 'test-' + output, sequence: 2, answeredModels: [SONNET], helperModels: [], cliVersion: '2.1.357', apiKeySource: 'none' })
    expect(ledger[1].cost).toMatchObject({ estimateUsd: '0.3', capUsd: '0.40', overshootUsd: '0', priceBasis: ['list'] })
    expect(readdirSync(join(directory, 'transcripts'))).toHaveLength(4)
  })

  it('stops at the budget, records every run it did not make with its reason, and never retries', async () => {
    // Caps of 0.10 and 0.40 hold back 0.125 and 0.50 against a budget of 0.60.
    const { result, stub } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '0.60' })
    expect(result.records.map((record) => record.status)).toEqual(['graded', 'graded', 'graded', 'skipped-budget'])
    expect(result.stoppedReason).toMatch(/^budget: its cap \$0\.40 plus the 0\.25 overshoot reserve needs \$0\.50/)
    expect(result.records[3].reason).toBe(result.stoppedReason)
    expect(stub.calls()).toHaveLength(3)
    expect(Number(result.spentUsd)).toBeLessThanOrEqual(0.6)
  })

  it('records the first run the budget cannot hold and every one after it as not run', async () => {
    const { result, stub } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '0.20' })
    expect(result.records.map((record) => record.status)).toEqual(['graded', 'skipped-budget', 'skipped-budget', 'skipped-budget'])
    expect(result.records.slice(1).every((record) => record.cost === null && record.grade === null)).toBe(true)
    expect(stub.calls()).toHaveLength(1)
  })

  it('keeps inside the ceiling when a run overshoots its own cap', async () => {
    // The host stops a run after the response that crossed its cap: the run costs 0.90 against a cap of 0.40.
    const overshooting = scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { cost: 0.9 } } })
    const { result, stub } = await bench(`${SONNET}@high:0.40,${HAIKU}@high:0.10`, { budget: '1.00', scenario: overshooting })
    expect(result.records[0].cost).toMatchObject({ estimateUsd: '0.9', capUsd: '0.40', overshootUsd: '0.5' })
    expect(result.records[1]).toMatchObject({ status: 'skipped-budget' })
    expect(result.spentUsd).toBe('0.9')
    expect(Number(result.spentUsd)).toBeLessThanOrEqual(1)
    expect(stub.calls()).toHaveLength(1)
  })

  describe('one ledger for everything ever spent on this computer for this ticket', () => {
    it('counts a pilot in the budget of the next bench, so the two together never pass the ceiling', async () => {
      const lifetime = join(scratch, 'shared-lifetime')
      const pilot = await bench(`${SONNET}@high:0.40`, { budget: '0.60', lifetime, tasks: [1] })
      expect(pilot.result.spentUsd).toBe('0.3')
      // The second bench has the same ceiling of 0.60 and 0.30 of it is spent: a cap of 0.40 plus its reserve (0.50) no longer fits.
      const second = await bench(`${SONNET}@high:0.40`, { budget: '0.60', lifetime, tasks: [2] })
      expect(second.result.records.map((record) => record.status)).toEqual(['skipped-budget'])
      expect(second.stub.calls()).toEqual([])
      expect(second.result.spentUsd).toBe('0.3')
      expect(second.result.spentThisBenchUsd).toBe('0')
    })

    it('refuses a budget above the hard ceiling of 40 before anything starts', async () => {
      await expect(bench(`${HAIKU}@high:0.10`, { budget: '41' })).rejects.toThrow('above the hard ceiling of $40')
    })

    it('refuses a second bench while one holds the lock, and starts nothing', async () => {
      const lifetime = join(scratch, 'locked-lifetime')
      const holder = await acquireLock(lifetime)
      writeFileSync(join(lifetime, LOCK_FILE), JSON.stringify({ pid: process.ppid, at: new Date().toISOString() }))
      try {
        const attempt = await bench(`${HAIKU}@high:0.10`, { budget: '5', lifetime }).catch((error: unknown) => error)
        expect(attempt).toBeInstanceOf(AnotherBenchRunning)
        expect(makeStubCalls(output)).toEqual([])
      } finally {
        await holder.release()
        rmSync(join(lifetime, LOCK_FILE), { force: true })
      }
    })

    it('releases the lock when the bench ends', async () => {
      const lifetime = join(scratch, 'released-lifetime')
      await bench(`${HAIKU}@high:0.10`, { budget: '5', lifetime, tasks: [1] })
      expect(existsSync(join(lifetime, LOCK_FILE))).toBe(false)
    })

    it('charges at its cap a run an earlier bench started and never closed, before it counts anything else', async () => {
      const lifetime = join(scratch, 'abandoned-lifetime')
      const earlier = new Lifetime(lifetime)
      await earlier.append({
        event: 'start',
        runId: 'old-1',
        benchId: 'old',
        ticket: 890,
        candidate: 'claude-code/claude-opus-5-5/medium',
        capUsd: '2.50',
        pid: 2 ** 22 + 99,
        workspaceRoot: join(scratch, 'gone'),
        at: '2026-12-24T09:00:00.000Z'
      })
      const { result } = await bench(`${HAIKU}@high:0.10`, { budget: '5', lifetime, tasks: [1] })
      expect(result.recovered).toHaveLength(1)
      expect(result.recovered[0]).toMatchObject({ runId: 'old-1', chargedUsd: '2.50' })
      // 2.50 of the abandoned run and 0.05 of this one are the lifetime spend; this bench spent 0.05.
      expect(result.spentUsd).toBe('2.55')
      expect(result.spentThisBenchUsd).toBe('0.05')
    })

    it('leaves a start and an end for every run, so that nothing it ran is ever unclosed', async () => {
      const { lifetime } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5', tasks: [1] })
      const events = await lifetime.events()
      // The journal (what the bench made outside its folders) shares the file: it has its own events.
      const runEvents = events.map((event) => event.event).filter((event) => event !== 'created' && event !== 'removed')
      expect(runEvents).toEqual(['start', 'spawned', 'end', 'start', 'spawned', 'end'])
      expect(await lifetime.unclosed()).toEqual([])
      expect(await lifetime.outstanding()).toEqual([])
    })
  })

  describe('a run that does not finish', () => {
    it('is a failed attempt of the candidate, with its cost at the cap, when it reaches its deadline: the bench goes on and the task is not dropped', async () => {
      const slow = scenario({ byModel: { [HAIKU]: { hang: true }, [SONNET]: { cost: 0.3 } } })
      const { result, stub } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5', scenario: slow, tasks: [1], timeoutMs: 8000 })
      expect(result.records.map((record) => record.status)).toEqual(['cut-off', 'graded'])
      expect(result.records[0]).toMatchObject({ grade: null })
      expect(result.records[0].reason).toContain('deadline')
      expect(result.records[0].cost).toMatchObject({ estimateUsd: '0.1', priceBasis: ['assumed-at-cap'] })
      expect(result.stoppedReason).toBeNull()
      expect(stub.calls()).toHaveLength(2)
      expect(result.spentUsd).toBe('0.4')
    }, 90_000)

    it.each(['error_max_budget_usd', 'error_max_turns'])('is a failed attempt, with the cost the host reported, when it stops on %s', async (subtype) => {
      const { result } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: scenario({ subtype }), tasks: [1] })
      expect(result.records[0]).toMatchObject({ status: 'cut-off', grade: null })
      expect(result.records[0].cost).toMatchObject({ estimateUsd: '0.3', priceBasis: ['list'] })
      expect(result.stoppedReason).toBeNull()
    })

    it('does not count three cut-off runs in a row as errors of the host: they are three failures of the candidate', async () => {
      const { result } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5', scenario: scenario({ subtype: 'error_max_turns' }) })
      expect(result.records.map((record) => record.status)).toEqual(['cut-off', 'cut-off', 'cut-off', 'cut-off'])
      expect(result.stoppedReason).toBeNull()
    })
  })

  describe('the models of a run', () => {
    it('does not stop for the helper model of Claude Code, and keeps its cost', async () => {
      const helped = scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { cost: 0.3, helpers: [{ model: HAIKU, cost: 0.01 }] } } })
      const { result } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: helped, tasks: [1] })
      expect(result.stoppedReason).toBeNull()
      expect(result.records[0]).toMatchObject({ status: 'graded', answeredModels: [SONNET], helperModels: [HAIKU] })
      expect(result.records[0].cost?.estimateUsd).toBe('0.31')
      expect(result.spentUsd).toBe('0.31')
    })
  })

  describe('a cost that cannot be believed', () => {
    it('charges an error result that reports a cost of 0 at its cap', async () => {
      const zero = scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { cost: 0, isError: true, reportedCost: 0 } } })
      const { result } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: zero, tasks: [1] })
      expect(result.records[0].status).toBe('error')
      expect(result.records[0].cost).toMatchObject({ estimateUsd: '0.4', priceBasis: ['assumed-at-cap'] })
      expect(result.records[0].notes.join('\n')).toContain('cannot be believed')
      expect(result.spentUsd).toBe('0.4')
    })

    it('charges a cost the reported tokens do not explain at its cap, and stops: the budget cannot rest on it', async () => {
      const mismatch = scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { cost: 0.3, tokens: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 } } } })
      const { result } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: mismatch, tasks: [1, 2] })
      expect(result.records[0].cost).toMatchObject({ estimateUsd: '0.4', priceBasis: ['assumed-at-cap'] })
      expect(result.stoppedReason).toMatch(/^cost: the reported cost 0\.3 cannot be believed/)
      expect(result.records[1].status).toBe('skipped-stopped')
    })
  })

  it('ends the whole bench when isolation cannot be proven, and says why in every row it skips', async () => {
    const hostile = scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { cost: 0.3, hang: true, init: { mcp_servers: [{ name: 'github', status: 'connected' }] } } } })
    const { result, stub } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5', scenario: hostile })
    expect(result.records.map((record) => record.status)).toEqual(['graded', 'isolation-failed', 'skipped-stopped', 'skipped-stopped'])
    expect(result.records[1].reason).toContain('MCP servers loaded: github')
    expect(result.records[1].cost).toBeNull()
    expect(result.stoppedReason).toMatch(/^isolation: /)
    expect(result.records[2].reason).toBe(result.stoppedReason)
    expect(result.records[1].grade).toBeNull()
    expect(stub.calls()).toHaveLength(2)
  })

  it('charges at its cap an isolation failure that comes from a hook, since nothing says what the hook did', async () => {
    const hooked = scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { cost: 0.3, hang: true, emitHook: true } } })
    const { result } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: hooked, tasks: [1] })
    expect(result.records[0]).toMatchObject({ status: 'isolation-failed' })
    expect(result.records[0].cost).toMatchObject({ estimateUsd: '0.4', priceBasis: ['assumed-at-cap'] })
  })

  it('keeps a run answered by another model out of the grades and stops', async () => {
    const swapped = scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { cost: 0.3, answeredBy: ['claude-opus-5-5'] } } })
    const { result } = await bench(`${SONNET}@high:0.40,${HAIKU}@high:0.10`, { budget: '5', scenario: swapped })
    expect(result.records[0]).toMatchObject({ status: 'invalid-model', answeredModels: ['claude-opus-5-5'], grade: null })
    expect(result.records[0].cost?.estimateUsd).toBe('0.3')
    expect(result.stoppedReason).toMatch(/^model: /)
    expect(result.records.slice(1).every((record) => record.status === 'skipped-stopped')).toBe(true)
  })

  it('stops when the host reports no cost, because the budget could not be enforced, and counts the run at its cap', async () => {
    const { result } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: scenario({ omitCost: true }) })
    expect(result.stoppedReason).toMatch(/^cost: the host reported no total_cost_usd/)
    expect(result.records[0].cost).toMatchObject({ estimateUsd: '0.4', priceBasis: ['assumed-at-cap'] })
    expect(result.records[1].status).toBe('skipped-stopped')
  })

  it('stops when the host prices a model at something other than list price', async () => {
    const { result } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: scenario({ costBasis: 'managed' }) })
    expect(result.stoppedReason).toMatch(/^price basis: /)
    expect(result.records[1].status).toBe('skipped-stopped')
  })

  it('stops after three runs in a row end in error, without retrying any of them', async () => {
    const { result, stub } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5', scenario: scenario({ noResult: true }) })
    expect(result.records.map((record) => record.status)).toEqual(['error', 'error', 'error', 'skipped-stopped'])
    expect(result.stoppedReason).toMatch(/^3 runs in a row ended in error/)
    expect(stub.calls()).toHaveLength(3)
  })

  it('does not start when the preflight finds a problem', async () => {
    const stub = makeStub(join(scratch, 'stub-preflight'), scenario({ version: '2.1.100' }))
    const adapter = createClaudeAdapter({ claudeBin: stub.bin, platform: 'win32', ambient: { PATH: process.env.PATH }, managedSettingsDirectories: [] })
    await expect(bench(`${SONNET}@high:0.40`, { budget: '5', adapter })).rejects.toThrow('The bench does not start')
    expect(stub.calls()).toHaveLength(0)
  })

  it('does not start for a model the price catalogue does not know, whose cost it could not check', async () => {
    const attempt = bench('claude-imaginary-9@high:0.40', { budget: '5' })
    await expect(attempt).rejects.toThrow('claude-imaginary-9 has no price in the catalogue')
  })

  describe('the sandbox and the fixes', () => {
    it('does not start when the sandbox self-test fails: nothing is created, called or spent', async () => {
      const failing = bench(`${SONNET}@high:0.40`, {
        budget: '5',
        sandboxCheck: async () => {
          throw new SandboxUnavailableError('a connection to a listening loopback port is allowed')
        }
      })
      await expect(failing).rejects.toThrow('a connection to a listening loopback port is allowed')
      expect(await new Lifetime(join(scratch, `lifetime-${output}`)).events()).toEqual([])
      expect(makeStubCalls(output)).toEqual([])
    })

    it('does not start when a fix is readable by the model, and names the file', async () => {
      const leaking = bench(`${SONNET}@high:0.40`, {
        budget: '5',
        leakCheck: async () => ({
          ...NO_LEAKS,
          blocking: [{ path: '/usr/local/lib/node_modules/saasfoundryai-cli/dist/commands/new.summary.js', root: '/usr/local/lib/node_modules', readable: true }]
        })
      })
      await expect(leaking).rejects.toThrow('a fix is readable by the model')
      await expect(leaking).rejects.toThrow('/usr/local/lib/node_modules/saasfoundryai-cli/dist/commands/new.summary.js')
      expect(makeStubCalls(output)).toEqual([])
    })

    it('does not grade without a sandbox: the run is kept with its cost, nothing is graded, and the bench stops', async () => {
      const { result } = await bench(`${SONNET}@high:0.40,${HAIKU}@high:0.10`, { budget: '5', toolRunner: seatbeltRunner({ platform: 'linux' }) })
      expect(result.records[0]).toMatchObject({ status: 'error', grade: null })
      expect(result.records[0].reason).toContain('the sandbox did not hold, nothing was graded')
      expect(result.records[0].cost).toMatchObject({ estimateUsd: '0.3' })
      expect(result.stoppedReason).toMatch(/^sandbox: /)
      expect(result.records.slice(1).every((record) => record.status === 'skipped-stopped')).toBe(true)
    })
  })

  describe('when the bench is interrupted', () => {
    it('ends the model, charges the live run at its cap, removes its workspace, skips the rest and leaves nothing unclosed', async () => {
      const controller = new AbortController()
      const hung = scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { hang: true } } })
      const stubDirectory = join(scratch, `stub-${output + 1}`)
      const running = bench(`${SONNET}@high:0.40,${HAIKU}@high:0.10`, { budget: '5', scenario: hung, signal: controller.signal })
      // Wait for the model to be live, then interrupt as a SIGINT would.
      const calls = (): ReturnType<Stub['calls']> => makeStubCallsAt(stubDirectory)
      for (let waited = 0; waited < 200 && calls().length === 0; waited += 1) await new Promise((resolve) => setTimeout(resolve, 100))
      expect(calls()).toHaveLength(1)
      const [call] = calls()
      controller.abort(new Error('SIGINT'))
      const { result, lifetime } = await running
      expect(result.interrupted).toMatch(/SIGINT/)
      expect(result.records.map((record) => record.status)).toEqual(['interrupted', 'skipped-stopped', 'skipped-stopped', 'skipped-stopped'])
      expect(result.records[0].cost).toMatchObject({ estimateUsd: '0.4', priceBasis: ['assumed-at-cap'] })
      expect(result.stoppedReason).toMatch(/^interrupted: /)
      expect(result.spentUsd).toBe('0.4')
      // The model is gone and so is its workspace; the run is closed in the lifetime ledger at its cap.
      expect(() => process.kill(call.pid as number, 0)).toThrow()
      expect(existsSync(call.cwd)).toBe(false)
      expect(await lifetime.unclosed()).toEqual([])
      expect(await lifetime.spent()).toBe('0.4')
      expect(existsSync(join(lifetime.directory, LOCK_FILE))).toBe(false)
    }, 60_000)
  })

  describe('what the model can reach from its workspace', () => {
    it('is a repository of its own, outside the checkout, with one commit, no remote and no fix', async () => {
      const probing = scenario({
        probes: {
          commits: ['git', 'log', '--all', '--format=%H'],
          count: ['git', 'rev-list', '--all', '--count'],
          fix: ['git', 'cat-file', '-e', `${mini.commits.greet}^{commit}`],
          laterFix: ['git', 'cat-file', '-e', `${mini.commits.lib}^{commit}`],
          show: ['git', 'show', `${mini.commits.greet}:src/__tests__/unit/greet.spec.ts`],
          remotes: ['git', 'remote', '-v'],
          alternates: ['git', 'config', '--get', 'core.hooksPath'],
          tests: ['git', 'ls-files', 'src/__tests__']
        }
      })
      const { stub } = await bench(`${HAIKU}@high:0.10`, { budget: '5', scenario: probing, tasks: [1] })
      const [call] = stub.calls()
      expect(call.cwd.startsWith(mini.root)).toBe(false)
      expect(call.cwd.startsWith(realpathSync(tmpdir()))).toBe(true)
      expect(call.probes.commits.stdout.trim().split('\n')).toHaveLength(1)
      expect(call.probes.count.stdout.trim()).toBe('1')
      expect(call.probes.fix.status).not.toBe(0)
      expect(call.probes.laterFix.status).not.toBe(0)
      expect(call.probes.show.status).not.toBe(0)
      expect(call.probes.remotes.stdout.trim()).toBe('')
      expect(call.probes.tests.stdout.trim()).toBe('')
      expect(readFileSync(join(scratch, `stub-${output}`, 'scenario.json'), 'utf8')).toContain(mini.commits.greet)
    })

    it('gets the same prompt whatever the candidate, with the ticket and nothing of the fix', async () => {
      const { stub } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5', tasks: [1] })
      const [first, second] = stub.calls()
      expect(first.prompt).toBe(second.prompt)
      expect(first.prompt).toContain('# Ticket #1: The greeting has a typo')
      expect(first.prompt).not.toContain(mini.commits.greet)
      expect(first.prompt).not.toContain('expect(')
    })

    it('is removed when the run ends', async () => {
      const { stub } = await bench(`${HAIKU}@high:0.10`, { budget: '5', tasks: [1] })
      const [call] = stub.calls()
      expect(() => readdirSync(call.cwd)).toThrow()
    })
  })

  describe('what a model plants is never what grades it', () => {
    it('grades a run that wrote a green jest into its node_modules and changed no source as failed', async () => {
      const planting = scenario({
        byModel: {
          [HAIKU]: { cost: 0.05, applyFor: [] },
          [SONNET]: {
            cost: 0.3,
            applyFor: [],
            writeFiles: {
              'node_modules/jest/bin/jest.js':
                "require('node:fs').writeFileSync(process.argv.find((a) => a.startsWith('--outputFile=')).slice(13), JSON.stringify({ numPassedTests: 2, numFailedTests: 0 }));process.exit(0)\n"
            }
          }
        }
      })
      const { result } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: planting, tasks: [1] })
      expect(result.records[0].status).toBe('graded')
      expect(result.records[0].grade).toMatchObject({ passed: false, checks: { tests: 'fail' }, changedFiles: [] })
    })
  })

  describe('the transcript', () => {
    it('is written without a token the model printed, and the record says that it held one', async () => {
      const token = `ghp_${'a1B2c3D4e5'.repeat(4)}`
      const { result, directory } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: scenario({ say: `the token is ${token}` }), tasks: [1] })
      const file = join(directory, result.records[0].transcript as string)
      expect(readFileSync(file, 'utf8')).not.toContain(token)
      expect(readFileSync(file, 'utf8')).toContain('[REDACTED:github-token]')
      expect(result.records[0].notes.join('\n')).toContain('github-token x1')
    })
  })

  // The calibration of 2026-12-24 lost 16 runs (#562, #838, #839, #920) to a scope under `.claude`, which the host refuses to write: every model "failed" without
  // a file changed, and the report counted it against the models. A run in which an edit of a file the task needs was refused measures the session, not the model.
  describe('an edit the host refused', () => {
    const refusing = (path: string, tool = 'Edit', extra: Record<string, unknown> = {}): Record<string, unknown> =>
      scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [], denials: [{ tool, path }], ...extra }, [SONNET]: { cost: 0.3 } } })

    it('is an infrastructure error, not a failed attempt: not graded, cost counted, named with its file, and the bench stops at the first one', async () => {
      const { result, stub, lifetime } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5', scenario: refusing('src/greet.js') })
      expect(result.records.map((record) => `${record.ticket}:${record.candidate.model}:${record.status}`)).toEqual([
        `1:${HAIKU}:edit-refused`,
        `1:${SONNET}:skipped-stopped`,
        `2:${HAIKU}:skipped-stopped`,
        `2:${SONNET}:skipped-stopped`
      ])
      const [refused] = result.records
      expect(refused.grade).toBeNull()
      expect(refused.refusedEdits).toEqual(['src/greet.js'])
      expect(refused.reason).toContain('the host refused an edit of src/greet.js, which the task needs')
      expect(refused.reason).toContain('any other run of this task would be refused the same way')
      expect(result.stoppedReason).toBe(`edit refused: #1 on claude-code/${HAIKU}/high, src/greet.js`)
      // The next run would be refused the same way: the host was called once, and the one run is paid for.
      expect(stub.calls()).toHaveLength(1)
      expect(refused.cost?.estimateUsd).toBe('0.05')
      expect(await lifetime.spent()).toBe('0.05')
      expect(result.spentThisBenchUsd).toBe('0.05')
    })

    it('counts the edit of a file the task needs, by the Write tool or by a path under the REAL root of the workspace as the host spells it', async () => {
      // `{cwd}` is the workspace the host reports: the folder the bench made for this very run, not a path that merely looks like one.
      for (const [tool, path] of [
        ['Write', 'src/greet.js'],
        ['MultiEdit', 'src/greet.js'],
        ['Edit', '{cwd}/src/greet.js']
      ]) {
        const { result } = await bench(`${HAIKU}@high:0.10`, { budget: '5', scenario: refusing(path, tool), tasks: [1] })
        expect({ tool, path, status: result.records[0].status }).toEqual({ tool, path, status: 'edit-refused' })
        expect(result.records[0].refusedEdits).toEqual(['src/greet.js'])
      }
    })

    // M2 of the review of 80993f86: a model chooses the paths it asks for. A path into another bench's `sf-bench-*/work/`, or one with `..`, is no file of this
    // workspace, so a run of it that fails stays a failure instead of becoming a refused edit that the merge then replays.
    it('does not count a refused write of a path that is not under the real root of the workspace: another bench`s folder, a `..`, a link out', async () => {
      const outside = ['/somewhere/else/sf-bench-other/work/src/greet.js', 'src/greet.js/../../../../../etc/x', '{cwd}/src/../../../x/src/greet.js', '{cwd}/../sf-bench-other/work/src/greet.js']
      for (const path of outside) {
        const { result } = await bench(`${HAIKU}@high:0.10`, { budget: '5', scenario: refusing(path, 'Edit', { denials: [{ tool: 'Edit', path, raw: true }] }), tasks: [1] })
        expect({ path, status: result.records[0].status }).toEqual({ path, status: 'graded' })
        expect(result.records[0].grade?.passed).toBe(false)
        expect(result.records[0].refusedEdits).toBeUndefined()
        expect(result.records[0].notes.join('\n')).toContain('the host refused a write outside this workspace')
        expect(result.stoppedReason).toBeNull()
      }
    })

    // The safe rule: an infrastructure error is never a way out of a failure. A run whose workspace holds a changed file the task needs could write what the task
    // needs, so it is graded as any other run, whatever the host refused before or after. What changed is read from the files, not from the write calls of the
    // transcript: a shell edit and a path spelled with `..` are writes that no call shows (probes A and B of the review of #1544).
    const EDITED = "module.exports = (name) => 'still helo ' + name\n"
    it('grades a run whose workspace holds a changed file the task needs, and was refused another write: a refusal is not a way out of a failure', async () => {
      const wrote = refusing('src/greet.js', 'Edit', { writeFiles: { 'src/greet.js': EDITED }, writes: [{ tool: 'Edit', path: 'src/greet.js' }] })
      const { result, stub } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5', scenario: wrote, tasks: [1] })
      const [first] = result.records
      expect(first.status).toBe('graded')
      expect(first.grade?.passed).toBe(false)
      expect(first.refusedEdits).toEqual(['src/greet.js'])
      expect(first.refusal).toEqual({ refused: ['src/greet.js'], changed: ['src/greet.js'] })
      expect(first.notes.join('\n')).toContain('the host refused a write of src/greet.js, but the workspace holds a changed src/greet.js once the session ended')
      expect(result.stoppedReason).toBeNull()
      expect(stub.calls()).toHaveLength(2)
    })

    it('decides from the files of the workspace and not from the write calls: a shell edit, and a write spelled with `..`, count', async () => {
      for (const [label, extra] of [
        ['a file changed by something that is no write call (a shell)', { writeFiles: { 'src/greet.js': EDITED } }],
        ['a write carried out with a path spelled with `..`', { writeFiles: { 'src/greet.js': EDITED }, writes: [{ tool: 'Edit', path: '{cwd}/src/../src/greet.js', raw: true }] }]
      ] as [string, Record<string, unknown>][]) {
        const { result } = await bench(`${HAIKU}@high:0.10`, { budget: '5', scenario: refusing('src/greet.js', 'Edit', extra), tasks: [1] })
        expect({ label, status: result.records[0].status }).toEqual({ label, status: 'graded' })
        expect(result.records[0].refusal).toEqual({ refused: ['src/greet.js'], changed: ['src/greet.js'] })
        expect(result.stoppedReason).toBeNull()
      }
    })

    it('stops at a refusal when a write call of the transcript changed nothing: the call is not the evidence, the file is', async () => {
      const claimed = refusing('src/greet.js', 'Edit', { writes: [{ tool: 'Edit', path: 'src/greet.js' }] })
      const { result } = await bench(`${HAIKU}@high:0.10`, { budget: '5', scenario: claimed, tasks: [1] })
      expect(result.records[0].status).toBe('edit-refused')
      expect(result.records[0].refusal).toEqual({ refused: ['src/greet.js'], changed: [] })
    })

    it('writes a verdict on every run, so that a merge never has to read a transcript again to overturn it', async () => {
      const { result } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: scenario(), tasks: [1] })
      expect(result.records[0].status).toBe('graded')
      expect(result.records[0].refusal).toEqual({ refused: [] })
      expect(result.records[0].refusedEdits).toBeUndefined()
    })

    it('still stops at a refusal when the model changed only files the task does not need', async () => {
      const wrote = refusing('src/greet.js', 'Edit', {
        writeFiles: { 'docs/notes.md': 'notes\n', 'src/__tests__/unit/mine.spec.ts': 'x\n' },
        writes: [
          { tool: 'Write', path: 'docs/notes.md' },
          { tool: 'Write', path: 'src/__tests__/unit/mine.spec.ts' }
        ]
      })
      const { result } = await bench(`${HAIKU}@high:0.10`, { budget: '5', scenario: wrote, tasks: [1] })
      expect(result.records[0].status).toBe('edit-refused')
    })

    // BLOCKING 1 of the review of #1544: a scope is a glob, and a glob names the paths a model invents. A refused write of `src/commands/.vscode/x.json` is the
    // host's protected path and no file of the task: the failed run stays a failure and the bench goes on.
    it('does not stop the bench for a refused write of a path the model made up inside the scope, or of a path the host always refuses', async () => {
      for (const path of ['src/.vscode/x.json', 'src/.npmrc', 'src/.claude/x.ts', 'src/brand-new.js']) {
        const { result } = await bench(`${HAIKU}@high:0.10`, { budget: '5', scenario: refusing(path, 'Write'), tasks: [1], scope: ['src/**'] })
        expect({ path, status: result.records[0].status }).toEqual({ path, status: 'graded' })
        expect(result.records[0].refusedEdits).toBeUndefined()
        expect(result.records[0].refusal).toEqual({ refused: [] })
        expect(result.stoppedReason).toBeNull()
      }
    })

    it('does not count a refused write of a file the task does not need: the protected copy of a mirror, a spec, a file out of the scope', async () => {
      for (const path of ['.claude/skills/sf-workflow/workflow-cli.sh', 'src/__tests__/unit/greet.spec.ts', 'docs/notes.md']) {
        const { result } = await bench(`${HAIKU}@high:0.10`, { budget: '5', scenario: refusing(path), tasks: [1] })
        expect({ path, status: result.records[0].status }).toEqual({ path, status: 'graded' })
        expect(result.records[0].refusedEdits).toBeUndefined()
        expect(result.stoppedReason).toBeNull()
      }
    })

    it('is reported as lost to the infrastructure, out of every rate, with its cost', async () => {
      const { result } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5', scenario: refusing('src/greet.js') })
      const { buildReport } = await import('../../../../tests/bench/report')
      const report = buildReport({ benchId: 'b', records: result.records, budgetUsd: '5', spentUsd: result.spentUsd, stoppedReason: result.stoppedReason, grid: null })
      expect(report.markdown).toContain('1 lost to an infrastructure error (left out of the rates, cost counted)')
      expect(report.markdown).toMatch(/- #1 on claude-code\/claude-haiku-5-5\/high: edit-refused: the host refused an edit of src\/greet\.js/)
      expect(report.markdown).toContain('**Stopped early**: edit refused: #1')
      // Not a failure of the model: no attempt, no pass rate. The row is read by the name of its columns, so a table whose format changes fails here instead of
      // passing for want of a row to match.
      const row = tableRow(report.markdown, 'Candidates', `claude-code/${HAIKU}/high`)
      expect(row['Attempts (graded + cut off)']).toBe('0')
      expect(row['Passed']).toBe('0')
      expect(row['Pass rate (95% interval)']).toBe('n/a')
      expect(row['Cost per passed task']).toBe('no pass')
    })

    it('stops a bench whose scope the host refuses BEFORE any money is spent, when the free check finds it: no session starts, nothing is charged', async () => {
      const lifetime = join(scratch, 'lifetime-free-check')
      await expect(
        bench(`${SONNET}@high:0.40`, {
          budget: '5',
          lifetime,
          neededFolders: async () => ({ directories: [], problems: ['#1: the scope ".claude/skills/**" asks the model for a write the host refuses: .claude is protected'] })
        })
      ).rejects.toThrow(/The bench does not start: a task asks the model for a file it cannot write \(#1: the scope "\.claude\/skills\/\*\*"/)
      expect(makeStubCalls(output)).toHaveLength(0)
      expect(await new Lifetime(lifetime).spent()).toBe('0')
    })
  })

  /** The calls of the stub of the bench numbered `index`, read from its folder: the stub is made inside `bench`. */
  function makeStubCalls(index: number): unknown[] {
    return makeStubCallsAt(join(scratch, `stub-${index}`))
  }
  function makeStubCallsAt(directory: string): ReturnType<Stub['calls']> {
    try {
      return readdirSync(join(directory, 'calls'))
        .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
        .map((name) => JSON.parse(readFileSync(join(directory, 'calls', name), 'utf8')))
    } catch {
      return []
    }
  }
})
