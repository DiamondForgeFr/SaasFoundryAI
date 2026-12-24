import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { main, type CliIo } from '../../../../tests/bench/cli'
import { currentPromptDigests, loadCorpus } from '../../../../tests/bench/corpus'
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
  const lostTranscript = JSON.stringify({
    type: 'result',
    permission_denials: [{ tool_name: 'Edit', tool_use_id: 't1', tool_input: { file_path: '/private/tmp/x/sf-bench-aa/work/.claude/skills/sf-workflow/workflow-cli.sh' } }]
  })

  it('writes one report for the benches, sets aside the lost runs and the stale prompt, and prints the command that replays what is missing', async () => {
    const lost = run(562, 'claude-opus-5-6')
    const fine = run(913, 'claude-opus-5-6')
    const first = await makeBench('first', [lost, fine], { [lost.runId]: lostTranscript })
    const target = join(scratch, 'merged')
    expect(await main(['report', first, '--out', target], io())).toBe(0)
    const markdown = readFileSync(join(target, 'report.md'), 'utf8')
    expect(markdown).toContain('**Merged from 1 bench(es)**: first')
    expect(markdown).toContain('## Runs set aside')
    expect(markdown).toContain('the host refused an edit of .claude/skills/sf-workflow/workflow-cli.sh (read from the transcript)')
    expect(markdown).toContain('## To replay')
    expect(markdown).toContain('npm run bench -- run --budget 40 --shell none --tasks 562')
    expect(JSON.parse(readFileSync(join(target, 'proposals.json'), 'utf8')).applied).toBe(false)
    expect(out.join('\n')).toContain('Merged 2 run(s) of 1 bench(es), 1 set aside, 0 not run')
    expect(out.join('\n')).toContain('To replay what is missing:\n  npm run bench -- run --budget 40 --shell none --tasks 562')
  })

  it('reads the old and the new runs together: the replay measures the cell the first bench lost, and nothing is left to replay', async () => {
    const lost = run(562, 'claude-opus-5-6')
    const first = await makeBench('first', [lost, run(913, 'claude-opus-5-6')], { [lost.runId]: lostTranscript })
    const replayed = run(562, 'claude-opus-5-6', { promptDigest: currentPromptDigests(corpus.find((task) => task.ticket === 562) as (typeof corpus)[number])[0] })
    const second = await makeBench('second', [replayed])
    const target = join(scratch, 'merged')
    expect(await main(['report', first, second, '--out', target], io())).toBe(0)
    const markdown = readFileSync(join(target, 'report.md'), 'utf8')
    expect(markdown).toContain('**Merged from 2 bench(es)**: first, second')
    expect(markdown).toContain('| #562 | pass $0.20 |')
    expect(markdown).not.toContain('## To replay')
    expect(out.join('\n')).toContain('Every cell is measured by a valid run.')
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
    expect(err.join('\n')).toContain('--out is one of the benches')
  })
})
