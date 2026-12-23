import { execFileSync } from '../../helpers/bounded-child'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { createClaudeAdapter } from '../../../../tests/bench/adapters/claude'
import type { ProviderAdapter } from '../../../../tests/bench/adapters/types'
import { parseCandidates } from '../../../../tests/bench/cli'
import { loadCorpus } from '../../../../tests/bench/corpus'
import { runBench } from '../../../../tests/bench/runner'
import { makeStub } from '../../helpers/bench-fixtures'

// #934 — one run of the bench on a real task of the corpus, against a stub `claude`: the real export, the real jest, the real
// grading, no model. It takes 25 seconds to a minute and a half, by the load of the machine (it copies node_modules, copy-on-write on macOS and a full copy on a file system
// without it, and runs a real jest twice), so it is OUT of the default run. It runs on demand, on a clone that has the history of
// the corpus (a shallow CI checkout has none and skips it either way):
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
const available = task !== undefined && hasCommit(task.preFix) && hasCommit(task.fix)
const suite = requested && available ? describe : describe.skip

suite('the bench on a real task of the corpus (#890), with a stub in place of the model', () => {
  let scratch: string
  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-real-')))
  })
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))

  it('passes the run whose stub applies the real fix and fails the one that applies nothing', async () => {
    const real = task as NonNullable<typeof task>
    // The non-test part of the real fix: what a model that solved the ticket would have written.
    const patch = join(scratch, '890.patch')
    writeFileSync(patch, execFileSync('git', ['diff', real.preFix, real.fix, '--', ...real.inScope], { cwd: ROOT, encoding: 'utf8' }))
    const stub = makeStub(join(scratch, 'stub'), { patches: { '890': patch }, byModel: { solver: { cost: 0.2 }, idler: { cost: 0.1, applyFor: [] } } })
    const adapter = createClaudeAdapter({ claudeBin: stub.bin, ambient: { PATH: process.env.PATH }, managedSettingsDirectories: [] })
    const proven: ProviderAdapter = { ...adapter, preflight: async () => ({ ok: true, problems: [], proofs: [], cliVersion: '2.1.357' }) }

    const result = await runBench({
      repoRoot: ROOT,
      outputDirectory: join(scratch, 'out'),
      benchId: 'real-890',
      adapter: proven,
      plan: { tasks: [real], candidates: parseCandidates('solver@high:1,idler@high:1', '1'), budget: '5', maxTurns: 10, timeoutMs: 120_000 },
      dependencies: 'clone'
    })

    expect(result.stoppedReason).toBeNull()
    const [solver, idler] = result.records
    expect(solver.status).toBe('graded')
    expect(solver.grade).toMatchObject({ passed: true, failedTests: 0, outOfScope: [], changedFiles: ['src/commands/new.summary.ts'] })
    expect(solver.grade?.executed).toBeGreaterThanOrEqual(real.tests[0].minExecuted)
    expect(idler.grade).toMatchObject({ passed: false })
    expect(idler.grade?.failedTests).toBeGreaterThan(0)
    expect(result.spentUsd).toBe('0.3')
    // The model of the stub saw the ticket and none of the fix.
    const [call] = stub.calls()
    expect(call.prompt).toContain('API reference (live)')
    expect(call.prompt).not.toContain(real.fix)
    expect(call.cwd.startsWith(ROOT)).toBe(false)
  }, 600_000)
})
