import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClaudeAdapter } from '../../../../tests/bench/adapters/claude'
import type { ProviderAdapter } from '../../../../tests/bench/adapters/types'
import { parseCandidates } from '../../../../tests/bench/cli'
import { readLedger } from '../../../../tests/bench/ledger'
import { planRuns, runBench, type BenchPlan, type BenchResult } from '../../../../tests/bench/runner'
import { makeMiniRepository, makeStub, REAL_JEST, type MiniRepository, type Stub } from '../../helpers/bench-fixtures'

// #934 — the whole run, against a stub `claude` that applies a recorded fix or nothing: no model, no money.

const HAIKU = 'claude-haiku-5-5'
const SONNET = 'claude-sonnet-5-6'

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
    const adapter = createClaudeAdapter({ claudeBin: stub.bin, ambient: { PATH: process.env.PATH }, managedSettingsDirectories: [] })
    return { ...adapter, preflight: async () => ({ ok: true, problems: [], proofs: [], cliVersion: '2.1.357' }) }
  }

  const bench = async (
    spec: string,
    options: { budget: string; scenario?: Record<string, unknown>; tasks?: number[]; adapter?: ProviderAdapter }
  ): Promise<{ result: BenchResult; stub: Stub; directory: string }> => {
    output += 1
    const directory = join(scratch, `out-${output}`)
    const stub = makeStub(join(scratch, `stub-${output}`), options.scenario ?? scenario())
    const plan: BenchPlan = {
      tasks: mini.tasks.filter((task) => !options.tasks || options.tasks.includes(task.ticket)),
      candidates: parseCandidates(spec, '0.50'),
      budget: options.budget,
      maxTurns: 10,
      timeoutMs: 60_000
    }
    const result = await runBench({
      repoRoot: mini.root,
      outputDirectory: directory,
      benchId: `test-${output}`,
      adapter: options.adapter ?? adapterFor(stub),
      plan,
      dependencies: 'none',
      toolchain: { jest: REAL_JEST, tsc: 'unused', eslint: 'unused' }
    })
    return { result, stub, directory }
  }

  it('plans one task on every candidate before the next task', () => {
    const plan = { tasks: mini.tasks, candidates: parseCandidates(`${HAIKU}@high,${SONNET}@high`, '1') }
    expect(planRuns(plan).map((run) => `${run.sequence}:#${run.task.ticket}:${run.candidate.model}`)).toEqual([`1:#1:${HAIKU}`, `2:#1:${SONNET}`, `3:#2:${HAIKU}`, `4:#2:${SONNET}`])
  })

  it('runs every planned run once, grades it, and counts what it cost', async () => {
    const { result, stub, directory } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5' })
    expect(result.stoppedReason).toBeNull()
    expect(result.records.map((record) => `${record.ticket}:${record.candidate.model}:${record.status}:${record.grade?.passed}`)).toEqual([
      `1:${HAIKU}:graded:false`,
      `1:${SONNET}:graded:true`,
      `2:${HAIKU}:graded:false`,
      `2:${SONNET}:graded:true`
    ])
    expect(result.spentUsd).toBe('0.7')
    // No silent retry: a failed run is a failed row, and the host was called once per planned run.
    expect(stub.calls()).toHaveLength(4)
    const ledger = await readLedger(directory)
    expect(ledger).toHaveLength(4)
    expect(ledger[1]).toMatchObject({ schema: 1, benchId: 'test-' + output, sequence: 2, answeredModels: [SONNET], cliVersion: '2.1.357', apiKeySource: 'none' })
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

  it('ends the whole bench when isolation cannot be proven, and says why in every row it skips', async () => {
    const hostile = scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { cost: 0.3, hang: true, init: { mcp_servers: [{ name: 'github', status: 'connected' }] } } } })
    const { result, stub } = await bench(`${HAIKU}@high:0.10,${SONNET}@high:0.40`, { budget: '5', scenario: hostile })
    expect(result.records.map((record) => record.status)).toEqual(['graded', 'isolation-failed', 'skipped-stopped', 'skipped-stopped'])
    expect(result.records[1].reason).toContain('MCP servers loaded: github')
    expect(result.stoppedReason).toMatch(/^isolation: /)
    expect(result.records[2].reason).toBe(result.stoppedReason)
    expect(result.records[1].grade).toBeNull()
    expect(stub.calls()).toHaveLength(2)
  })

  it('keeps a run answered by another model out of the grades and stops', async () => {
    const swapped = scenario({ byModel: { [HAIKU]: { cost: 0.05, applyFor: [] }, [SONNET]: { cost: 0.3, answeredBy: ['claude-opus-5-5'] } } })
    const { result } = await bench(`${SONNET}@high:0.40,${HAIKU}@high:0.10`, { budget: '5', scenario: swapped })
    expect(result.records[0]).toMatchObject({ status: 'invalid-model', answeredModels: ['claude-opus-5-5'], grade: null })
    expect(result.records[0].cost?.estimateUsd).toBe('0.3')
    expect(result.stoppedReason).toMatch(/^model: /)
    expect(result.records.slice(1).every((record) => record.status === 'skipped-stopped')).toBe(true)
  })

  it('stops when the host reports no cost, because the budget could not be enforced', async () => {
    const { result } = await bench(`${SONNET}@high:0.40`, { budget: '5', scenario: scenario({ omitCost: true }) })
    expect(result.stoppedReason).toMatch(/^cost: the host reported no total_cost_usd/)
    expect(result.records[0].cost).toBeNull()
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
})
