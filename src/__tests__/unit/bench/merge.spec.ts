import { currentPromptDigests, loadCorpus } from '../../../../tests/bench/corpus'
import { mergeBenches, replayCommand, type LedgerOfBench } from '../../../../tests/bench/merge'
import { candidateId, type LedgerRecord, type RunStatus } from '../../../../tests/bench/types'

// #934 — several benches of the ticket, one report: each cell (a task on a candidate) is measured once by its first valid run, the runs that are not
// measurements are set aside with their reason and keep their cost, and the ledgers of the benches are never written.

const corpus = loadCorpus()
const task = (ticket: number) => corpus.find((entry) => entry.ticket === ticket) as NonNullable<(typeof corpus)[number]>

interface Input {
  ticket: number
  model?: string
  status?: RunStatus
  passed?: boolean
  sequence?: number
  runId?: string
  cost?: string
  promptDigest?: string
  refusedEdits?: string[]
  transcript?: string | null
}

let counter = 0
const record = (input: Input): LedgerRecord => {
  counter += 1
  const candidate = { provider: 'claude-code', model: input.model ?? 'claude-opus-5-6', effort: 'medium', capUsd: '2.50' }
  const status = input.status ?? 'graded'
  return {
    schema: 1,
    benchId: 'b',
    runId: input.runId ?? `run-${counter}`,
    sequence: input.sequence ?? counter,
    startedAt: '2026-12-24T10:00:00.000Z',
    ticket: input.ticket,
    kind: 'bug-fix',
    candidate: { ...candidate, id: candidateId(candidate) },
    status,
    answeredModels: [candidate.model],
    helperModels: [],
    cost: status.startsWith('skipped') ? null : { estimateUsd: input.cost ?? '0.20', priceBasis: ['list'], capUsd: '2.50', overshootUsd: '0' },
    wallClockMs: 1000,
    apiDurationMs: 900,
    numTurns: 4,
    subtype: 'success',
    cliVersion: '2.1.357',
    apiKeySource: 'none',
    usage: {},
    grade:
      status === 'graded'
        ? {
            passed: input.passed ?? true,
            checks: { tests: 'pass', scope: 'pass', mirrors: 'skipped', typecheck: 'skipped', lint: 'skipped' },
            executed: 5,
            failedTests: 0,
            changedFiles: [],
            outOfScope: [],
            rejected: [],
            notCarried: [],
            notes: []
          }
        : null,
    transcript: input.transcript === undefined ? null : input.transcript,
    notes: [],
    ...(input.promptDigest ? { promptDigest: input.promptDigest } : {}),
    ...(input.refusedEdits ? { refusedEdits: input.refusedEdits } : {})
  }
}

/** A transcript whose `result` lists the writes the host refused, as the real stream does. */
const deniedTranscript = (...paths: string[]): string =>
  [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      permission_denials: paths.map((path, index) => ({ tool_name: 'Edit', tool_use_id: `t${index}`, tool_input: { file_path: path, old_string: 'a', new_string: 'b' } }))
    })
  ].join('\n')

const bench = (name: string, records: LedgerRecord[], transcripts: Record<string, string> = {}): LedgerOfBench => ({
  name,
  records,
  transcriptOf: async (entry) => (entry.transcript ? (transcripts[entry.transcript] ?? null) : null)
})

describe('merging the benches of a ticket', () => {
  it('sets aside a run whose transcript shows a refused edit of a file the task needs, from a ledger that did not say so itself, and keeps its cost', async () => {
    const lost = record({ ticket: 562, transcript: 'transcripts/009.jsonl', cost: '0.30' })
    const merged = await mergeBenches([bench('old', [lost], { 'transcripts/009.jsonl': deniedTranscript('/private/tmp/x/sf-bench-ab12/work/.claude/skills/sf-workflow/workflow-cli.sh') })], corpus)
    expect(merged.setAside).toHaveLength(1)
    expect(merged.setAside[0].setAside).toContain('the host refused an edit of .claude/skills/sf-workflow/workflow-cli.sh (read from the transcript)')
    expect(merged.setAside[0].cost?.estimateUsd).toBe('0.30')
    expect(merged.records).toHaveLength(1)
  })

  it('does not mistake a refused write of a spec for a refused edit: the model may write its own specs wherever the host lets it', async () => {
    const old = record({ ticket: 913, transcript: 'transcripts/001.jsonl' })
    const merged = await mergeBenches([bench('old', [old], { 'transcripts/001.jsonl': deniedTranscript('src/__tests__/unit/x.spec.ts') })], corpus)
    expect(merged.setAside).toEqual([])
  })

  it('leaves the other runs of a ledger written before the prompt was revised as they are: valid, measured', async () => {
    // #913 has no promptRevision: its legacy records (no digest) are the current prompt.
    expect(task(913).promptRevision ?? 1).toBe(1)
    const merged = await mergeBenches([bench('old', [record({ ticket: 913, transcript: 'transcripts/002.jsonl' })], { 'transcripts/002.jsonl': deniedTranscript() })], corpus)
    expect(merged.setAside).toEqual([])
    expect(merged.records[0].setAside).toBeUndefined()
  })

  it('sets aside a legacy run of a task whose prompt was revised since (no digest: it is the first prompt), and one whose digest is not a current one', async () => {
    expect(task(914).promptRevision).toBe(2)
    const legacy = record({ ticket: 914 })
    const other = record({ ticket: 914, model: 'claude-haiku-5-5', promptDigest: 'deadbeefdeadbeef' })
    const current = record({ ticket: 914, model: 'claude-sonnet-5-6', promptDigest: currentPromptDigests(task(914))[0] })
    const merged = await mergeBenches([bench('old', [legacy, other, current])], corpus)
    expect(merged.records[0].setAside).toContain('the prompt of #914 was revised (revision 2) after this run')
    expect(merged.records[1].setAside).toContain('the prompt of #914 changed since this run')
    expect(merged.records[2].setAside).toBeUndefined()
    expect(merged.setAside).toHaveLength(2)
  })

  it('does not merge the runs of a prompt that changed with the runs of the new one, and reads a revised task as measured by the new runs only', async () => {
    const old = record({ ticket: 562, transcript: 'transcripts/001.jsonl', passed: false })
    const replayed = record({ ticket: 562, promptDigest: currentPromptDigests(task(562))[0], passed: true })
    const merged = await mergeBenches([bench('old', [old], { 'transcripts/001.jsonl': deniedTranscript() }), bench('new', [replayed])], corpus)
    expect(merged.records.map((entry) => entry.setAside === undefined)).toEqual([false, true])
    expect(merged.records[0].setAside).toContain('the prompt of #562 was revised (revision 2)')
  })

  it('counts a cell once, by its first valid run: a second run is set aside with its cost, never the better of the two', async () => {
    const first = record({ ticket: 913, runId: 'first', passed: false, cost: '0.20' })
    const again = record({ ticket: 913, runId: 'again', passed: true, cost: '0.25' })
    const merged = await mergeBenches([bench('one', [first]), bench('two', [again])], corpus)
    expect(merged.records.map((entry) => `${entry.runId}:${entry.setAside === undefined ? 'measured' : 'aside'}`)).toEqual(['first:measured', 'again:aside'])
    expect(merged.setAside[0].setAside).toContain('a second run of a cell that run first already measured')
    expect(merged.setAside[0].cost?.estimateUsd).toBe('0.25')
  })

  it('lets a valid run of a later bench measure the cell an earlier bench lost to a refused edit', async () => {
    const lost = record({ ticket: 562, status: 'edit-refused', refusedEdits: ['scaffolds/skills-templates/workflow/workflow-cli.sh'], runId: 'lost' })
    const replayed = record({ ticket: 562, runId: 'replayed', promptDigest: currentPromptDigests(task(562))[0] })
    const merged = await mergeBenches([bench('one', [lost]), bench('two', [replayed])], corpus)
    expect(merged.records.map((entry) => `${entry.runId}:${entry.setAside === undefined ? 'measured' : 'aside'}`)).toEqual(['lost:aside', 'replayed:measured'])
    expect(merged.setAside[0].setAside).toContain('the host refused an edit of scaffolds/skills-templates/workflow/workflow-cli.sh: it measured the session, not the model')
  })

  it('believes a ledger that records its refused edits, and drops the runs a bench did not make, counting them', async () => {
    const refused = record({ ticket: 913, refusedEdits: ['src/commands/new.ts'] })
    const skipped = record({ ticket: 913, model: 'claude-haiku-5-5', status: 'skipped-budget' })
    const merged = await mergeBenches([bench('one', [refused, skipped])], corpus)
    expect(merged.notRun).toBe(1)
    expect(merged.records).toHaveLength(1)
    expect(merged.records[0].setAside).toContain('the host refused an edit of src/commands/new.ts')
  })

  it('sets aside a run of a task that is no longer in the corpus, and never touches the ledgers it reads', async () => {
    const gone = record({ ticket: 99999 })
    const ledger = [gone]
    const before = JSON.stringify(ledger)
    const merged = await mergeBenches([bench('one', ledger)], corpus)
    expect(merged.setAside[0].setAside).toContain('task #99999 is no longer in the corpus')
    expect(JSON.stringify(ledger)).toBe(before)
    expect(ledger[0].setAside).toBeUndefined()
  })
})

describe('the command that replays what no valid run measures', () => {
  const measured = (ticket: number, model: string): LedgerRecord => record({ ticket, model })
  const aside = (ticket: number, model: string): LedgerRecord => ({ ...record({ ticket, model }), setAside: 'a reason' })

  it('names the tasks that lack a valid run, with the budget and the shell of the bench', () => {
    const rows = [measured(913, 'claude-opus-5-6'), aside(562, 'claude-opus-5-6'), aside(914, 'claude-opus-5-6')]
    expect(replayCommand(rows, { budgetUsd: '40', shell: 'none' })).toBe('npm run bench -- run --budget 40 --shell none --tasks 562,914')
  })

  it('names the candidates concerned when they are not all of them', () => {
    const rows = [measured(913, 'claude-opus-5-6'), measured(913, 'claude-haiku-5-5'), measured(562, 'claude-opus-5-6'), aside(562, 'claude-haiku-5-5')]
    expect(replayCommand(rows, { budgetUsd: '12' })).toBe('npm run bench -- run --budget 12 --tasks 562 --candidates claude-haiku-5-5@medium:2.50')
  })

  it('has no command when every cell has a valid run', () => {
    expect(replayCommand([measured(913, 'claude-opus-5-6'), measured(562, 'claude-opus-5-6')], { budgetUsd: '40' })).toBeNull()
  })

  it('counts a run that was refused an edit as a cell to replay, not as a measure', () => {
    const lost = record({ ticket: 562, status: 'edit-refused', refusedEdits: ['x'] })
    expect(replayCommand([lost], { budgetUsd: '40' })).toBe('npm run bench -- run --budget 40 --tasks 562')
  })
})
