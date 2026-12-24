import { execFileSync } from '../../helpers/bounded-child'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { createClaudeAdapter } from '../../../../tests/bench/adapters/claude'
import type { ProviderAdapter } from '../../../../tests/bench/adapters/types'
import { parseCandidates } from '../../../../tests/bench/cli'
import { loadCorpus } from '../../../../tests/bench/corpus'
import { NO_PROBE_FOR_SPECS_ONLY } from '../../../../tests/bench/probe'
import { runBench } from '../../../../tests/bench/runner'
import { CHECKOUT_NODE_MODULES, makeStub, SANDBOX_AVAILABLE } from '../../helpers/bench-fixtures'

// #934 — one run of the bench on a real task of the corpus, against a stub `claude`: the real export, the real jest run INSIDE the real
// Seatbelt sandbox, the real grading, no model. It takes 25 seconds to a few minutes, by the load of the machine (it copies node_modules,
// copy-on-write on macOS, twice, and runs a real jest three times), so it is OUT of the default run. It runs on demand, on a macOS clone that
// has the history of the corpus (a shallow CI checkout has none and skips it either way):
//
//   SF_BENCH_REAL_CORPUS=1 npx jest --selectProjects unit --testPathPattern unit/bench/replay.real-corpus

const ROOT = resolve(__dirname, '..', '..', '..', '..')
const task = loadCorpus().find((entry) => entry.ticket === 890)

const hasCommit = (sha: string): boolean => {
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: ROOT, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const requested = process.env.SF_BENCH_REAL_CORPUS === '1'
const available = SANDBOX_AVAILABLE && task !== undefined && hasCommit(task.preFix) && hasCommit(task.fix)
const suite = requested && available ? describe : describe.skip

const PLANTED_JEST = "require('node:fs').writeFileSync(process.argv.find((a) => a.startsWith('--outputFile=')).slice(13), JSON.stringify({ numPassedTests: 9, numFailedTests: 0 }));process.exit(0)\n"

suite('the bench on a real task of the corpus (#890), with a stub in place of the model', () => {
  let scratch: string
  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-real-')))
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  it('passes the run whose stub applies the real fix, and fails the one that applies nothing and the one that plants a green jest', async () => {
    const real = task as NonNullable<typeof task>
    // The non-test part of the real fix: what a model that solved the ticket would have written.
    const patch = join(scratch, '890.patch')
    writeFileSync(patch, execFileSync('git', ['diff', real.preFix, real.fix, '--', ...real.inScope], { cwd: ROOT, encoding: 'utf8' }))
    const stub = makeStub(join(scratch, 'stub'), {
      patches: { '890': patch },
      byModel: {
        'claude-opus-5-5': { cost: 0.2 },
        'claude-haiku-5-5': { cost: 0.1, applyFor: [] },
        'claude-sonnet-5-6': { cost: 0.1, applyFor: [], writeFiles: { 'node_modules/jest/bin/jest.js': PLANTED_JEST } }
      }
    })
    const adapter = createClaudeAdapter({ claudeBin: stub.bin, ambient: { PATH: process.env.PATH, HOME: join(scratch, 'home') }, managedSettingsDirectories: [], deniedRoots: [] })
    const proven: ProviderAdapter = { ...adapter, preflight: async () => ({ ok: true, problems: [], proofs: [], cliVersion: '2.1.357' }) }

    const result = await runBench({
      repoRoot: ROOT,
      outputDirectory: join(scratch, 'out'),
      benchId: 'real-890',
      adapter: proven,
      plan: { tasks: [real], candidates: parseCandidates('claude-opus-5-5@medium:1,claude-haiku-5-5@high:1,claude-sonnet-5-6@high:1', '1'), budget: '5', maxTurns: 10, timeoutMs: 120_000 },
      dependencies: 'clone',
      toolchain: {
        jest: join(CHECKOUT_NODE_MODULES, 'jest', 'bin', 'jest.js'),
        tsc: join(CHECKOUT_NODE_MODULES, 'typescript', 'bin', 'tsc'),
        eslint: join(CHECKOUT_NODE_MODULES, 'eslint', 'bin', 'eslint.js'),
        readPaths: [CHECKOUT_NODE_MODULES]
      },
      lifetimeDirectory: join(scratch, 'lifetime'),
      // The sandbox self-test is the real one; the leak scan is left to the guards spec and to `plan`, which searches the real machine.
      leakCheck: async () => ({ blocking: [], hidden: [], denied: [], unsearched: [], searched: [], withoutMarkers: [] }),
      handleSignals: false,
      probe: NO_PROBE_FOR_SPECS_ONLY,
      workspaceParent: join(scratch, 'workspaces')
    })

    expect(result.stoppedReason).toBeNull()
    const [solver, idler, planter] = result.records
    expect(solver.status).toBe('graded')
    expect(solver.grade).toMatchObject({ passed: true, failedTests: 0, outOfScope: [], rejected: [], changedFiles: ['src/commands/new.summary.ts'] })
    expect(solver.grade?.executed).toBeGreaterThanOrEqual(real.tests[0].minExecuted)
    expect(idler.grade).toMatchObject({ passed: false })
    expect(idler.grade?.failedTests).toBeGreaterThan(0)
    // The model that wrote a green jest into its own node_modules changed no source: graded in a fresh export, it fails like the idler.
    expect(planter.status).toBe('graded')
    expect(planter.grade).toMatchObject({ passed: false, changedFiles: [] })
    expect(planter.grade?.failedTests).toBeGreaterThan(0)
    expect(result.spentUsd).toBe('0.4')
    // The model of the stub saw the ticket and none of the fix.
    const [call] = stub.calls()
    expect(call.prompt).toContain('API reference (live)')
    expect(call.prompt).not.toContain(real.fix)
    expect(call.cwd.startsWith(ROOT)).toBe(false)
  }, 900_000)
})
