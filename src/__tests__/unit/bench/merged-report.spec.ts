import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { main, type CliIo } from '../../../../tests/bench/cli'
import { loadCorpus, promptDigestFor } from '../../../../tests/bench/corpus'
import { appendRecord, writeTranscript } from '../../../../tests/bench/ledger'
import { candidateId, type LedgerRecord } from '../../../../tests/bench/types'

// #934 — `report <dir> <dir> --out <folder>`: the benches of one ticket in a single report, each cell measured once, the benches themselves never written.

const ROOT = resolve(__dirname, '..', '..', '..', '..')
const corpus = loadCorpus()

const run = (ticket: number, model: string, extra: Partial<LedgerRecord> = {}): LedgerRecord => {
  const candidate = { provider: 'claude-code', model, effort: 'medium', capUsd: '2.50' }
  return {
    schema: 1,
    benchId: 'b',
    runId: `r-${ticket}-${model}-${Math.random().toString(16).slice(2, 8)}`,
    sequence: 1,
    startedAt: '2026-12-24T10:00:00.000Z',
    ticket,
    kind: 'bug-fix',
    candidate: { ...candidate, id: candidateId(candidate) },
    status: 'graded',
    answeredModels: [model],
    helperModels: [],
    cost: { estimateUsd: '0.20', priceBasis: ['list'], capUsd: '2.50', overshootUsd: '0' },
    wallClockMs: 1000,
    apiDurationMs: 900,
    numTurns: 4,
    subtype: 'success',
    cliVersion: '2.1.357',
    apiKeySource: 'none',
    usage: {},
    grade: {
      passed: true,
      checks: { tests: 'pass', scope: 'pass', mirrors: 'skipped', typecheck: 'skipped', lint: 'skipped' },
      executed: 5,
      failedTests: 0,
      changedFiles: [],
      outOfScope: [],
      rejected: [],
      notCarried: [],
      notes: []
    },
    transcript: null,
    notes: [],
    ...extra
  }
}

describe('the merged report of several benches', () => {
  let scratch: string
  let out: string[]
  let err: string[]
  const io = (): CliIo => ({
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    cwd: ROOT,
    env: { PATH: process.env.PATH, SF_BENCH_HOME: join(scratch, 'no-lifetime') },
    safetyChecks: async () => true
  })

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-merged-')))
    out = []
    err = []
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  /** A bench folder: its ledger, the transcript of the runs that have one, and the summary the runner writes. */
  const makeBench = async (name: string, records: LedgerRecord[], transcripts: Record<string, string> = {}, summary: Record<string, unknown> = { shell: 'none' }): Promise<string> => {
    const directory = join(scratch, name)
    mkdirSync(directory, { recursive: true })
    for (const record of records) {
      const transcript = transcripts[record.runId]
      await appendRecord(directory, transcript ? { ...record, transcript: await writeTranscript(directory, record.runId, transcript) } : record)
    }
    writeFileSync(join(directory, 'summary.json'), JSON.stringify({ budgetUsd: '40', spentUsd: '1.0', stoppedReason: null, ...summary }))
    return directory
  }
  /** What the host wrote for a session of the old calibration: where it worked, and the edit of a protected skill it refused. */
  const lostTranscript = [
    JSON.stringify({ type: 'system', subtype: 'init', cwd: '/private/tmp/x/sf-bench-aa/work' }),
    JSON.stringify({
      type: 'result',
      permission_denials: [{ tool_name: 'Edit', tool_use_id: 't1', tool_input: { file_path: '/private/tmp/x/sf-bench-aa/work/.claude/skills/sf-workflow/workflow-cli.sh' } }]
    })
  ].join('\n')
  const digest = (ticket: number) => promptDigestFor(corpus.find((task) => task.ticket === ticket) as (typeof corpus)[number], 'none')

  it('writes one report for the benches, sets aside the lost runs and the stale prompt, and prints the command that replays what is missing', async () => {
    const lost = run(562, 'claude-opus-5-6')
    const fine = run(913, 'claude-opus-5-6')
    const first = await makeBench('first', [lost, fine], { [lost.runId]: lostTranscript })
    const target = join(scratch, 'merged')
    expect(await main(['report', first, '--out', target], io())).toBe(0)
    const markdown = readFileSync(join(target, 'report.md'), 'utf8')
    expect(markdown).toContain('**Merged from 1 bench(es)**: first')
    expect(markdown).toContain('## Runs set aside')
    // The task was revised since (its scope moved out of `.claude`): that is why the run is out, and the refusal its transcript shows is said beside it.
    expect(markdown).toContain('the prompt of #562 was revised (revision 3) after this run')
    expect(markdown).toContain('its transcript also shows the host refusing a write of .claude/skills/sf-workflow/workflow-cli.sh')
    expect(markdown).toContain('## To replay')
    expect(markdown).toContain('npm run bench -- run --budget 40 --shell none --tasks 562')
    expect(JSON.parse(readFileSync(join(target, 'proposals.json'), 'utf8')).applied).toBe(false)
    expect(out.join('\n')).toContain('Merged 2 run(s) of 1 bench(es), 1 set aside, 0 not run')
    expect(out.join('\n')).toContain('To replay what is missing:\n  npm run bench -- run --budget 40 --shell none --tasks 562')
  })

  it('reads the old and the new runs together: the replay measures the cell the first bench lost, and nothing is left to replay', async () => {
    const lost = run(562, 'claude-opus-5-6')
    const first = await makeBench('first', [lost, run(913, 'claude-opus-5-6')], { [lost.runId]: lostTranscript })
    const replayed = run(562, 'claude-opus-5-6', { promptDigest: digest(562), startedAt: '2026-12-24T12:00:00.000Z' })
    const second = await makeBench('second', [replayed])
    const target = join(scratch, 'merged')
    expect(await main(['report', first, second, '--out', target], io())).toBe(0)
    const markdown = readFileSync(join(target, 'report.md'), 'utf8')
    expect(markdown).toContain('**Merged from 2 bench(es)**: first, second')
    expect(markdown).toContain('| #562 | pass $0.20 |')
    expect(markdown).not.toContain('## To replay')
    expect(out.join('\n')).toContain('Every cell is measured by a valid run.')
  })

  // M2: a cell whose first run was set aside after the host refused a write, and that a replay measured since, is shown with both runs.
  it('shows the cells replayed after a refused write, the first run and its replacement side by side', async () => {
    const lost = run(562, 'claude-opus-5-6', { runId: 'first-run' })
    const first = await makeBench('first', [lost], { [lost.runId]: lostTranscript })
    const replayed = run(562, 'claude-opus-5-6', { runId: 'replay-run', promptDigest: digest(562), startedAt: '2026-12-24T12:00:00.000Z' })
    const second = await makeBench('second', [replayed])
    expect(await main(['report', first, second, '--out', join(scratch, 'merged')], io())).toBe(0)
    const markdown = readFileSync(join(scratch, 'merged', 'report.md'), 'utf8')
    expect(markdown).toContain('## Cells replayed after a refused write')
    expect(markdown).toMatch(
      /- #562 on claude-code\/claude-opus-5-6\/medium: first run first-run of first, graded as passed, \$0\.20, the host refused `\.claude\/skills\/sf-workflow\/workflow-cli\.sh`; replayed by replay-run of second, graded as passed, \$0\.20\./
    )
    expect(out.join('\n')).toContain('replayed after a refused write: #562')
  })

  // M3: a run no bench made is still a cell no valid run measures, and every bench says how it ended.
  it('keeps the runs no bench made, prints why each bench stopped, and does not say that every cell is measured', async () => {
    const done = run(913, 'claude-opus-5-6')
    const never = run(914, 'claude-opus-5-6', { status: 'skipped-stopped', cost: null, grade: null, reason: 'the bench stopped before this run' })
    const first = await makeBench('first', [done, never], {}, { shell: 'none', stoppedReason: 'edit refused: #562 on claude-code/claude-opus-5-6/medium, scaffolds/x.sh' })
    const later = await makeBench('later', [run(913, 'claude-haiku-5-5', { startedAt: '2026-12-24T12:00:00.000Z' })], {}, { shell: 'none', stoppedReason: null })
    expect(await main(['report', first, later, '--out', join(scratch, 'merged')], io())).toBe(0)
    const markdown = readFileSync(join(scratch, 'merged', 'report.md'), 'utf8')
    expect(markdown).toContain('| #914 |')
    expect(markdown).toContain('## Not run')
    expect(markdown).toContain('- Bench first (shell none): **stopped early**: edit refused: #562 on claude-code/claude-opus-5-6/medium, scaffolds/x.sh')
    expect(markdown).toContain('- Bench later (shell none): ran to its end')
    expect(markdown).toContain('## To replay')
    expect(markdown).toContain('--tasks 914')
    expect(out.join('\n')).not.toContain('Every cell is measured by a valid run.')
    expect(out.join('\n')).toContain('bench first (shell none): stopped early: edit refused: #562')
    expect(out.join('\n')).toContain('To replay what is missing:')
  })

  // L2
  it('reads the benches in the order they were started, whatever the order of the arguments', async () => {
    const early = run(913, 'claude-opus-5-6', { runId: 'early', startedAt: '2026-12-24T08:00:00.000Z', grade: { ...run(913, 'x').grade!, passed: false } })
    const late = run(913, 'claude-opus-5-6', { runId: 'late', startedAt: '2026-12-24T12:00:00.000Z' })
    const a = await makeBench('a-late', [late])
    const b = await makeBench('b-early', [early])
    for (const [index, order] of [
      [a, b],
      [b, a]
    ].entries()) {
      out.length = 0
      expect(await main(['report', ...order, '--out', join(scratch, `merged-${index}`)], io())).toBe(0)
      const markdown = readFileSync(join(scratch, `merged-${index}`, 'report.md'), 'utf8')
      expect(markdown).toContain('**Merged from 2 bench(es)**: b-early, a-late')
      expect(markdown).toContain('| #913 | FAIL $0.20 |')
      expect(out.join('\n')).toContain('set aside: #913 on claude-code/claude-opus-5-6/medium (late)')
    }
  })

  // L3
  it('refuses the same bench twice: nothing is merged and no folder is made', async () => {
    const first = await makeBench('first', [run(913, 'claude-opus-5-6')])
    const target = join(scratch, 'merged')
    expect(await main(['report', first, first, '--out', target], io())).toBe(1)
    expect(err.join('\n')).toMatch(/is in two ledgers/)
    expect(() => readFileSync(join(target, 'report.md'), 'utf8')).toThrow()
  })

  // L4
  it('refuses an --out that exists, whatever it holds, and leaves it as it was', async () => {
    const first = await makeBench('first', [run(913, 'claude-opus-5-6')])
    const target = join(scratch, 'merged')
    mkdirSync(target)
    writeFileSync(join(target, 'report.md'), 'an earlier report')
    expect(await main(['report', first, '--out', target], io())).toBe(1)
    expect(err.join('\n')).toContain('exists: a merged report goes to a folder that does not exist yet')
    expect(readFileSync(join(target, 'report.md'), 'utf8')).toBe('an earlier report')
  })

  it('offers no replay of a task that left the corpus, and says so', async () => {
    const first = await makeBench('first', [run(99999, 'claude-opus-5-6'), run(562, 'claude-opus-5-6', { status: 'skipped-stopped', cost: null, grade: null })])
    expect(await main(['report', first, '--out', join(scratch, 'merged')], io())).toBe(0)
    const markdown = readFileSync(join(scratch, 'merged', 'report.md'), 'utf8')
    expect(out.join('\n')).toContain('no replay for #99999: the task left the corpus')
    expect(markdown).not.toContain('99999,')
    expect(markdown).toContain('--tasks 562')
    expect(markdown).not.toMatch(/--tasks [0-9,]*99999/)
  })

  it('reads the shell of a bench whose summary does not name it from its probe, so that the replay runs in the same mode', async () => {
    const lost = run(562, 'claude-opus-5-6')
    const probe = { verdict: { passed: ['control: the Read tool reads the run workspace', 'shell: none exists in this session (the init report lists the file tools only)'] } }
    const first = await makeBench('first', [lost], { [lost.runId]: lostTranscript }, { probe })
    expect(await main(['report', first, '--out', join(scratch, 'merged')], io())).toBe(0)
    expect(out.join('\n')).toContain('npm run bench -- run --budget 40 --shell none --tasks 562')
    out.length = 0
    // A bench that had the shell says nothing: the default is the sandboxed shell.
    const shelled = await makeBench('shelled', [lost], { [lost.runId]: lostTranscript }, { probe: { verdict: { passed: ['keychain: not readable'] } } })
    expect(await main(['report', shelled, '--out', join(scratch, 'merged-2')], io())).toBe(0)
    expect(out.join('\n')).toContain('npm run bench -- run --budget 40 --tasks 562')
    expect(out.join('\n')).not.toContain('--shell')
  })

  // LOW 8 of the review of #1544: the probe that starts a bench is paid for too, and no ledger carries it.
  it('counts the probes of the benches in what they spent, and says so', async () => {
    const first = await makeBench('first', [run(913, 'claude-opus-5-6')], {}, { shell: 'none', probe: { verdict: null, costUsd: '0.30' } })
    const second = await makeBench('second', [run(914, 'claude-opus-5-6', { startedAt: '2026-12-24T12:00:00.000Z' })], {}, { shell: 'none', probe: { verdict: null, costUsd: '0.15' } })
    expect(await main(['report', first, second, '--out', join(scratch, 'merged')], io())).toBe(0)
    const markdown = readFileSync(join(scratch, 'merged', 'report.md'), 'utf8')
    // Two runs of $0.20 and two probes of $0.30 and $0.15.
    expect(markdown).toContain('**$0.85** in these benches (the runs set aside and the probes included)')
  })

  // LOW 10: the report counts cells, as the command does.
  it('counts the cells that no bench ran, not the runs: two benches that skipped one cell leave one to run', async () => {
    const skipped = (startedAt: string): LedgerRecord => run(914, 'claude-opus-5-6', { status: 'skipped-budget', cost: null, grade: null, startedAt, reason: 'the budget did not leave room' })
    const first = await makeBench('first', [run(913, 'claude-opus-5-6'), skipped('2026-12-24T10:00:00.000Z')])
    const second = await makeBench('second', [skipped('2026-12-24T12:00:00.000Z')])
    expect(await main(['report', first, second, '--out', join(scratch, 'merged')], io())).toBe(0)
    const markdown = readFileSync(join(scratch, 'merged', 'report.md'), 'utf8')
    expect(markdown).toContain('1 not run (cells that no bench ran, and that no run measures)')
    expect(markdown).toContain('1 made')
    expect(out.join('\n')).toContain('1 not run')
    // One line for the cell, with both benches named.
    expect(markdown.split('\n').filter((line) => line.startsWith('- #914 on'))).toEqual([expect.stringContaining('(first, second)')])
  })

  it('never writes a bench it reads', async () => {
    const lost = run(562, 'claude-opus-5-6')
    const first = await makeBench('first', [lost], { [lost.runId]: lostTranscript })
    const before = readFileSync(join(first, 'ledger.jsonl'), 'utf8')
    expect(await main(['report', first, '--out', join(scratch, 'merged')], io())).toBe(0)
    expect(readFileSync(join(first, 'ledger.jsonl'), 'utf8')).toBe(before)
    expect(() => readFileSync(join(first, 'report.md'), 'utf8')).toThrow()
  })

  it('refuses several benches without --out, and an --out that is one of the benches', async () => {
    const first = await makeBench('first', [run(913, 'claude-opus-5-6')])
    const second = await makeBench('second', [run(913, 'claude-haiku-5-5')])
    expect(await main(['report', first, second], io())).toBe(1)
    expect(err.join('\n')).toContain('report with several benches needs --out <folder>')
    err.length = 0
    expect(await main(['report', first, second, '--out', first], io())).toBe(1)
    expect(err.join('\n')).toContain('exists: a merged report goes to a folder that does not exist yet')
  })
})
