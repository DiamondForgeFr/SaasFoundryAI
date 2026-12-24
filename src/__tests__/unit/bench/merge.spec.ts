import { loadCorpus, promptDigestFor } from '../../../../tests/bench/corpus'
import { inStartOrder, mergeBenches, missingCells, replayCommand, type LedgerOfBench } from '../../../../tests/bench/merge'
import { candidateId, type LedgerRecord, type RunStatus } from '../../../../tests/bench/types'
import type { ShellMode } from '../../../../tests/bench/adapters/types'

// #934 — several benches of the ticket, one report: each cell (a task on a candidate) is measured once by its first valid run, the runs that are not
// measurements are set aside with their reason and keep their cost, and the ledgers of the benches are never written.

const corpus = loadCorpus()
const task = (ticket: number) => corpus.find((entry) => entry.ticket === ticket) as NonNullable<(typeof corpus)[number]>
/** The digest of the prompt a bench of this shell mode gives the task today. */
const current = (ticket: number, shell: ShellMode = 'none'): string => promptDigestFor(task(ticket), shell)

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
  /** The verdict a runner writes since #1544 was reviewed: absent in the ledgers written before. */
  refusal?: { refused: string[]; changed?: string[] }
  transcript?: string | null
  startedAt?: string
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
    startedAt: input.startedAt ?? '2026-12-24T10:00:00.000Z',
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
    ...(input.refusedEdits ? { refusedEdits: input.refusedEdits } : {}),
    ...(input.refusal ? { refusal: input.refusal } : {})
  }
}

const WORKSPACE = '/private/tmp/x/sf-bench-ab12/work'

/**
 * A transcript as the host writes it: the `init` that says where the session worked, the write calls and what answered them, the `result` that lists the
 * refusals. `written` are carried out, `denied` are refused. A path is the one the model gave.
 */
const stream = (options: { cwd?: string | null; denied?: string[]; written?: string[] }): string => {
  const lines: Record<string, unknown>[] = [{ type: 'system', subtype: 'init', ...(options.cwd === null ? {} : { cwd: options.cwd ?? WORKSPACE }) }]
  ;(options.written ?? []).forEach((path, index) => {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `w${index}`, name: 'Edit', input: { file_path: path } }] } })
    lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `w${index}`, content: 'ok' }] } })
  })
  ;(options.denied ?? []).forEach((path, index) => {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `d${index}`, name: 'Edit', input: { file_path: path } }] } })
    lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `d${index}`, content: 'denied', is_error: true }] } })
  })
  lines.push({
    type: 'result',
    subtype: 'success',
    permission_denials: (options.denied ?? []).map((path, index) => ({ tool_name: 'Edit', tool_use_id: `d${index}`, tool_input: { file_path: path } }))
  })
  return lines.map((line) => JSON.stringify(line)).join('\n')
}

const bench = (name: string, records: LedgerRecord[], transcripts: Record<string, string> = {}, extra: Partial<LedgerOfBench> = {}): LedgerOfBench => ({
  name,
  records,
  transcriptOf: async (entry) => (entry.transcript ? (transcripts[entry.transcript] ?? null) : null),
  ...extra
})

const verdicts = (records: LedgerRecord[]): string[] => records.map((entry) => `${entry.runId}:${entry.setAside === undefined ? 'measured' : 'aside'}`)

describe('merging the benches of a ticket', () => {
  // The scope of #913 is src/prompts/workflow.board-view.ts and src/prompts/workflow.prompts.ts.
  it('sets aside a run whose transcript shows a refused edit of a file the task needs, from a ledger that did not say so itself, and keeps its cost', async () => {
    const lost = record({ ticket: 913, transcript: 'transcripts/009.jsonl', cost: '0.30' })
    const merged = await mergeBenches([bench('old', [lost], { 'transcripts/009.jsonl': stream({ denied: [`${WORKSPACE}/src/prompts/workflow.prompts.ts`] }) })], corpus)
    expect(merged.setAside).toHaveLength(1)
    expect(merged.setAside[0].setAside).toContain('the host refused an edit of src/prompts/workflow.prompts.ts (read from the transcript)')
    expect(merged.setAside[0].setAsideKind).toBe('refused-edit')
    expect(merged.setAside[0].cost?.estimateUsd).toBe('0.30')
    expect(merged.records).toHaveLength(1)
  })

  // M1 of the review of 80993f86: the old rule set a failed run aside for ANY refused write that was not a spec.
  it('does not set a failed run aside for a refused write of a file the task does not need: a settings file, a spec, a file of another task', async () => {
    const failed = record({ ticket: 913, transcript: 'transcripts/001.jsonl', passed: false })
    const denied = [`${WORKSPACE}/.claude/settings.json`, `${WORKSPACE}/src/__tests__/unit/x.spec.ts`, `${WORKSPACE}/src/commands/new.ts`, `${WORKSPACE}/docs/notes.md`]
    const merged = await mergeBenches([bench('old', [failed], { 'transcripts/001.jsonl': stream({ denied }) })], corpus)
    expect(merged.setAside).toEqual([])
    expect(merged.records[0].setAside).toBeUndefined()
    // What the transcript shows is kept for the reader: the protected settings file was asked for and refused.
    expect(merged.records[0].refusalSeen).toEqual(['.claude/settings.json'])
  })

  it('reads the task before the transcript: a run of a task that left the corpus is set aside for that, whatever its transcript shows', async () => {
    const gone = record({ ticket: 99999, transcript: 'transcripts/001.jsonl' })
    const merged = await mergeBenches([bench('old', [gone], { 'transcripts/001.jsonl': stream({ denied: [`${WORKSPACE}/src/anything.ts`] }) })], corpus)
    expect(merged.setAside[0].setAside).toContain('task #99999 is no longer in the corpus')
    expect(merged.setAside[0].setAsideKind).toBe('task-gone')
  })

  // M2: a model chooses the paths it asks for.
  it('does not read a refused write of another bench`s folder, or of a path with `..`, as a refused edit of a file the task needs', async () => {
    const failed = record({ ticket: 913, transcript: 'transcripts/001.jsonl', passed: false })
    const denied = [
      '/private/tmp/y/sf-bench-zz99/work/src/prompts/workflow.prompts.ts',
      `${WORKSPACE}/src/../../../../etc/x`,
      'src/prompts/../../../x/src/prompts/workflow.prompts.ts',
      '../src/prompts/workflow.prompts.ts'
    ]
    const merged = await mergeBenches([bench('old', [failed], { 'transcripts/001.jsonl': stream({ denied }) })], corpus)
    expect(merged.setAside).toEqual([])
  })

  it('grades a run that wrote the file the task needs and was refused a write of it too: the refusal is no way out of a failure', async () => {
    const failed = record({ ticket: 913, transcript: 'transcripts/001.jsonl', passed: false })
    const path = `${WORKSPACE}/src/prompts/workflow.prompts.ts`
    const merged = await mergeBenches([bench('old', [failed], { 'transcripts/001.jsonl': stream({ written: [path], denied: [path] }) })], corpus)
    expect(merged.setAside).toEqual([])
    expect(merged.records[0].grade?.passed).toBe(false)
  })

  it('does not believe a ledger that calls a run refused when its transcript shows the model wrote what the task needs: it was never graded, so the cell is replayed', async () => {
    const path = `${WORKSPACE}/src/prompts/workflow.prompts.ts`
    const odd = record({ ticket: 913, status: 'edit-refused', refusedEdits: ['src/prompts/workflow.prompts.ts'], transcript: 'transcripts/001.jsonl' })
    const merged = await mergeBenches([bench('one', [odd], { 'transcripts/001.jsonl': stream({ written: [path], denied: [path] }) })], corpus)
    expect(merged.setAside[0].setAsideKind).toBe('unverified')
    expect(merged.setAside[0].setAside).toContain('never graded')
    expect(missingCells(merged.records)).toEqual([{ ticket: 913, candidate: odd.candidate.id }])
  })

  it('leaves the other runs of a ledger written before the prompt was revised as they are: valid, measured', async () => {
    // #913 has no promptRevision: its legacy records (no digest) are the current prompt.
    expect(task(913).promptRevision ?? 1).toBe(1)
    const merged = await mergeBenches([bench('old', [record({ ticket: 913, transcript: 'transcripts/002.jsonl' })], { 'transcripts/002.jsonl': stream({}) })], corpus)
    expect(merged.setAside).toEqual([])
    expect(merged.records[0].setAside).toBeUndefined()
  })

  it('sets aside a legacy run of a task whose prompt was revised since (no digest: it is the first prompt), and one whose digest is not a current one', async () => {
    expect(task(914).promptRevision).toBe(2)
    const legacy = record({ ticket: 914 })
    const other = record({ ticket: 914, model: 'claude-haiku-5-5', promptDigest: 'deadbeefdeadbeef' })
    const fresh = record({ ticket: 914, model: 'claude-sonnet-5-6', promptDigest: current(914) })
    const merged = await mergeBenches([bench('old', [legacy, other, fresh], {}, { shell: 'none' })], corpus)
    expect(merged.records[0].setAside).toContain('the prompt of #914 was revised (revision 2) after this run')
    expect(merged.records[1].setAside).toContain('the prompt of #914 changed since this run')
    expect(merged.records[2].setAside).toBeUndefined()
    expect(merged.setAside).toHaveLength(2)
  })

  // L1: a prompt with a shell and one without are two questions.
  it('accepts only the prompt digest of the shell mode of the bench of the run', async () => {
    expect(current(914, 'none')).not.toBe(current(914, 'sandboxed'))
    const own = record({ ticket: 914, model: 'claude-haiku-5-5', promptDigest: current(914, 'none') })
    const other = record({ ticket: 914, model: 'claude-sonnet-5-6', promptDigest: current(914, 'sandboxed') })
    const merged = await mergeBenches([bench('none-bench', [own, other], {}, { shell: 'none' })], corpus)
    expect(verdicts(merged.records)).toEqual([`${own.runId}:measured`, `${other.runId}:aside`])
    expect(merged.records[1].setAside).toContain('the prompt of #914 changed since this run')
    expect(merged.records[1].setAsideKind).toBe('prompt')
    const sandboxed = await mergeBenches([bench('sandboxed-bench', [{ ...other, runId: 'again' }], {}, { shell: 'sandboxed' })], corpus)
    expect(sandboxed.records[0].setAside).toBeUndefined()
  })

  it('does not check a digest against a shell mode it does not know: the run is set aside as not verified, never counted', async () => {
    const unknown = record({ ticket: 914, promptDigest: current(914, 'none') })
    const merged = await mergeBenches([bench('no-summary', [unknown])], corpus)
    expect(merged.records[0].setAsideKind).toBe('unverified')
    expect(merged.records[0].setAside).toContain('the shell mode of the bench of this run is unknown')
  })

  it('does not merge benches of two shell modes into one table', async () => {
    const one = record({ ticket: 913, startedAt: '2026-12-24T10:00:00.000Z' })
    const two = record({ ticket: 913, model: 'claude-haiku-5-5', startedAt: '2026-12-24T11:00:00.000Z' })
    await expect(mergeBenches([bench('a', [one], {}, { shell: 'none' }), bench('b', [two], {}, { shell: 'sandboxed' })], corpus)).rejects.toThrow(/different shell modes \(none and sandboxed\)/)
  })

  it('does not merge the runs of a prompt that changed with the runs of the new one, and reads a revised task as measured by the new runs only', async () => {
    const old = record({ ticket: 562, transcript: 'transcripts/001.jsonl', passed: false })
    const replayed = record({ ticket: 562, promptDigest: current(562), passed: true, startedAt: '2026-12-24T12:00:00.000Z' })
    const merged = await mergeBenches([bench('old', [old], { 'transcripts/001.jsonl': stream({}) }), bench('new', [replayed], {}, { shell: 'none' })], corpus)
    expect(merged.records.map((entry) => entry.setAside === undefined)).toEqual([false, true])
    expect(merged.records[0].setAside).toContain('the prompt of #562 was revised (revision 3)')
  })

  // The replay of 2026-12-24: #920 failed one candidate because the prompt never said how the stand-in of the tests answers. That failure is the corpus's, so once the prompt is revised the run is set aside and the next bench measures the cell.
  it('takes the first bench for its valid runs, the replay for what it lost, and the next bench for a task whose prompt was revised after the replay', async () => {
    const stale = 'deadbeefdeadbeef'
    const calibration = bench(
      'calibration',
      [
        record({ ticket: 913, runId: 'cal-913', startedAt: '2026-12-24T08:00:00.000Z' }),
        record({ ticket: 562, runId: 'cal-562', startedAt: '2026-12-24T08:01:00.000Z' }),
        record({ ticket: 838, runId: 'cal-838', startedAt: '2026-12-24T08:02:00.000Z' }),
        record({ ticket: 920, runId: 'cal-920', startedAt: '2026-12-24T08:03:00.000Z' })
      ],
      {},
      { shell: 'none' }
    )
    const replay = bench(
      'replay',
      [
        record({ ticket: 838, runId: 'replay-838', promptDigest: current(838), startedAt: '2026-12-24T10:00:00.000Z' }),
        record({ ticket: 562, runId: 'replay-562', promptDigest: stale, startedAt: '2026-12-24T10:01:00.000Z' }),
        record({ ticket: 920, runId: 'replay-920', promptDigest: stale, passed: false, startedAt: '2026-12-24T10:02:00.000Z', cost: '0.31' })
      ],
      {},
      { shell: 'none' }
    )
    const next = bench(
      'next',
      [
        record({ ticket: 562, runId: 'next-562', promptDigest: current(562), startedAt: '2026-12-24T12:00:00.000Z' }),
        record({ ticket: 920, runId: 'next-920', promptDigest: current(920), startedAt: '2026-12-24T12:01:00.000Z' })
      ],
      {},
      { shell: 'none' }
    )

    const two = await mergeBenches([replay, calibration], corpus)
    expect(verdicts(two.records)).toEqual(['cal-913:measured', 'cal-562:aside', 'cal-838:aside', 'cal-920:aside', 'replay-838:measured', 'replay-562:aside', 'replay-920:aside'])
    // The candidates are always named: the default ones are not necessarily the ones that ran.
    expect(replayCommand(two.records, { budgetUsd: '40', shell: 'none' })).toBe('npm run bench -- run --budget 40 --shell none --tasks 562,920 --candidates claude-opus-5-6@medium:2.50')

    const three = await mergeBenches([next, replay, calibration], corpus)
    expect(verdicts(three.records)).toEqual([
      'cal-913:measured',
      'cal-562:aside',
      'cal-838:aside',
      'cal-920:aside',
      'replay-838:measured',
      'replay-562:aside',
      'replay-920:aside',
      'next-562:measured',
      'next-920:measured'
    ])
    const failure = three.records.find((entry) => entry.runId === 'replay-920') as LedgerRecord
    // A failure the prompt caused counts against nobody, and still counts in the spend.
    expect(failure.setAsideKind).toBe('prompt')
    expect(failure.setAside).toContain('the prompt of #920 changed since this run')
    expect(failure.cost?.estimateUsd).toBe('0.31')
    expect(missingCells(three.records)).toEqual([])
    expect(replayCommand(three.records, { budgetUsd: '40', shell: 'none' })).toBeNull()
  })

  it('counts a cell once, by its first valid run: a second run is set aside with its cost, never the better of the two', async () => {
    const first = record({ ticket: 913, runId: 'first', passed: false, cost: '0.20' })
    const again = record({ ticket: 913, runId: 'again', passed: true, cost: '0.25', startedAt: '2026-12-24T11:00:00.000Z' })
    const merged = await mergeBenches([bench('one', [first]), bench('two', [again])], corpus)
    expect(verdicts(merged.records)).toEqual(['first:measured', 'again:aside'])
    expect(merged.setAside[0].setAside).toContain('a second run of a cell that run first already measured')
    expect(merged.setAside[0].cost?.estimateUsd).toBe('0.25')
  })

  it('lets a valid run of a later bench measure the cell an earlier bench lost to a refused edit, and says which run replaced which', async () => {
    const lost = record({ ticket: 562, status: 'edit-refused', refusedEdits: ['scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh'], runId: 'lost' })
    const replayed = record({ ticket: 562, runId: 'replayed', promptDigest: current(562), startedAt: '2026-12-24T11:00:00.000Z' })
    const merged = await mergeBenches([bench('one', [lost]), bench('two', [replayed], {}, { shell: 'none' })], corpus)
    expect(verdicts(merged.records)).toEqual(['lost:aside', 'replayed:measured'])
    expect(merged.setAside[0].setAside).toContain('the host refused an edit of scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh')
    expect(merged.setAside[0].setAside).toContain('the ledger says so: there is no transcript to read')
    // M2: the merge shows the replayed cell whose first run was set aside for a refusal, with the run that replaced it.
    expect(merged.setAside[0].replayedBy).toBe('replayed')
    expect(merged.setAside[0].refusalSeen).toEqual(['scaffolds/skills-templates/tools/github-projects/github-projects-cli.sh'])
    expect(merged.setAside[0].fromBench).toBe('one')
  })

  it('shows a replayed cell whose first run was set aside for another reason when its transcript shows the host refusing a write', async () => {
    // A ledger of 2026-12-24: the scope was under `.claude`, the prompt was revised since, and the transcript is what tells that the host refused the edit.
    const first = record({ ticket: 562, runId: 'first', transcript: 'transcripts/001.jsonl', passed: false })
    const replay = record({ ticket: 562, runId: 'replay', promptDigest: current(562), startedAt: '2026-12-24T11:00:00.000Z' })
    const merged = await mergeBenches(
      [
        bench('old', [first], { 'transcripts/001.jsonl': stream({ denied: [`${WORKSPACE}/.claude/skills/sf-tool-github-projects/github-projects-cli.sh`] }) }),
        bench('new', [replay], {}, { shell: 'none' })
      ],
      corpus
    )
    expect(merged.setAside[0].setAsideKind).toBe('prompt')
    expect(merged.setAside[0].refusalSeen).toEqual(['.claude/skills/sf-tool-github-projects/github-projects-cli.sh'])
    expect(merged.setAside[0].setAside).toContain('its transcript also shows the host refusing a write of .claude/skills/sf-tool-github-projects/github-projects-cli.sh')
    expect(merged.setAside[0].replayedBy).toBe('replay')
  })

  it('believes a ledger that records its refused edits when there is no transcript to read', async () => {
    const refused = record({ ticket: 913, status: 'edit-refused', refusedEdits: ['src/prompts/workflow.prompts.ts'] })
    const merged = await mergeBenches([bench('one', [refused])], corpus)
    expect(merged.records[0].setAside).toContain('the host refused an edit of src/prompts/workflow.prompts.ts')
  })

  // MEDIUM 3 of the review of #1544: the runner read the files of its workspace, and a transcript cannot show what it saw (a link that leads out of the workspace, a
  // shell edit). A ledger that carries the runner's verdict is believed, and no transcript is read to overturn it.
  describe('a ledger that carries the verdict of its runner', () => {
    const needed = 'src/prompts/workflow.prompts.ts'
    const path = `${WORKSPACE}/${needed}`

    it('keeps a graded run as graded whatever its transcript shows: the runner confined the path (a link out of the workspace) and saw no refusal of a file of the task', async () => {
      const graded = record({ ticket: 913, transcript: 'transcripts/001.jsonl', passed: false, refusal: { refused: [] } })
      const merged = await mergeBenches([bench('new', [graded], { 'transcripts/001.jsonl': stream({ denied: [path] }) })], corpus)
      expect(merged.setAside).toEqual([])
      expect(merged.records[0].grade?.passed).toBe(false)
    })

    it('keeps a run the runner called refused as refused, even when its transcript shows a write call of the file: the file did not change', async () => {
      const lost = record({
        ticket: 913,
        status: 'edit-refused',
        refusedEdits: [needed],
        refusal: { refused: [needed], changed: [] },
        transcript: 'transcripts/001.jsonl'
      })
      const merged = await mergeBenches([bench('new', [lost], { 'transcripts/001.jsonl': stream({ written: [path], denied: [path] }) })], corpus)
      expect(merged.setAside[0].setAsideKind).toBe('refused-edit')
      expect(merged.setAside[0].setAside).toContain(`the host refused an edit of ${needed} (the verdict the runner recorded, read from the files of the workspace)`)
    })

    it('keeps a graded run the runner graded after a refusal, and shows the refusal', async () => {
      const graded = record({ ticket: 913, passed: false, refusal: { refused: [needed], changed: [needed] }, refusedEdits: [needed], transcript: 'transcripts/001.jsonl' })
      const merged = await mergeBenches([bench('new', [graded], { 'transcripts/001.jsonl': stream({ denied: [path] }) })], corpus)
      expect(merged.setAside).toEqual([])
      expect(merged.records[0].refusalSeen).toEqual([needed])
    })

    it('still reads the transcript of a ledger written before the runner recorded its verdict', async () => {
      const old = record({ ticket: 913, transcript: 'transcripts/001.jsonl' })
      const merged = await mergeBenches([bench('old', [old], { 'transcripts/001.jsonl': stream({ denied: [path] }) })], corpus)
      expect(merged.setAside[0].setAsideKind).toBe('refused-edit')
    })
  })

  // LOW 7: the replay of a cell is the run that measured it AFTER, never a run that came before, and a run set aside as a second run was not set aside for a refusal.
  it('names as the replay of a cell only a run that measured it later, and not for a second run of a cell: a run is never its own predecessor`s replay', async () => {
    const mirror = `${WORKSPACE}/.claude/skills/sf-workflow/workflow-cli.sh`
    const own = `${WORKSPACE}/scaffolds/skills-templates/workflow/workflow-cli.sh`
    const merged = await mergeBenches(
      [
        bench('one', [record({ ticket: 838, runId: 'first', passed: false, promptDigest: current(838), startedAt: '2026-12-24T01:00:00Z' })], {}, { shell: 'none' }),
        bench(
          'two',
          [record({ ticket: 838, runId: 'later', passed: true, promptDigest: current(838), transcript: 't', startedAt: '2026-12-24T02:00:00Z' })],
          { t: stream({ denied: [mirror], written: [own] }) },
          { shell: 'none' }
        )
      ],
      corpus
    )
    expect(verdicts(merged.records)).toEqual(['first:measured', 'later:aside'])
    expect(merged.records[1].setAsideKind).toBe('duplicate')
    expect(merged.records.map((entry) => entry.replayedBy)).toEqual([undefined, undefined])
  })

  // LOW 10: a cell is one task on one candidate, however many benches skipped it.
  it('counts the cells that were not run, not the runs: two benches that skipped the same cell leave one cell to run', async () => {
    const merged = await mergeBenches(
      [
        bench('one', [record({ ticket: 890, status: 'skipped-budget', startedAt: '2026-12-24T01:00:00Z' })], {}, { shell: 'none' }),
        bench('two', [record({ ticket: 890, status: 'skipped-budget', startedAt: '2026-12-24T02:00:00Z' })], {}, { shell: 'none' })
      ],
      corpus
    )
    expect(merged.records).toHaveLength(2)
    expect(merged.notRun).toBe(1)
  })

  // M3: a run no bench made is not a cell that is measured.
  it('keeps the runs a bench did not make: the task and the candidate are still in the merge, and the cell is still to replay', async () => {
    const measured = record({ ticket: 913 })
    const skipped = record({ ticket: 562, status: 'skipped-stopped', runId: 'skipped' })
    const merged = await mergeBenches([bench('one', [measured, skipped])], corpus)
    expect(merged.records.map((entry) => entry.runId)).toEqual([measured.runId, 'skipped'])
    expect(merged.notRun).toBe(1)
    expect(missingCells(merged.records)).toEqual([{ ticket: 562, candidate: skipped.candidate.id }])
    expect(replayCommand(merged.records, { budgetUsd: '40', shell: 'none' })).toBe('npm run bench -- run --budget 40 --shell none --tasks 562 --candidates claude-opus-5-6@medium:2.50')
  })

  it('builds the replay of a task and a candidate that only exist as runs nobody made', async () => {
    const only = record({ ticket: 914, status: 'skipped-budget', model: 'claude-haiku-5-5' })
    const merged = await mergeBenches([bench('one', [record({ ticket: 913 }), only])], corpus)
    expect(replayCommand(merged.records, { budgetUsd: '40' })).toBe('npm run bench -- run --budget 40 --tasks 914 --candidates claude-haiku-5-5@medium:2.50')
  })

  it('leaves out a run a bench did not make for a cell that another bench measured', async () => {
    const skipped = record({ ticket: 913, status: 'skipped-stopped', runId: 'skipped' })
    const made = record({ ticket: 913, runId: 'made', startedAt: '2026-12-24T11:00:00.000Z' })
    const merged = await mergeBenches([bench('one', [skipped]), bench('two', [made])], corpus)
    expect(merged.records.map((entry) => entry.runId)).toEqual(['made'])
    expect(merged.superseded).toBe(1)
    expect(merged.notRun).toBe(0)
    expect(missingCells(merged.records)).toEqual([])
  })

  it('says how each bench ended, in the order they were started', async () => {
    const a = bench('first', [record({ ticket: 913, startedAt: '2026-12-24T09:00:00.000Z' })], {}, { shell: 'none', stoppedReason: 'edit refused: #562 on claude-code/x' })
    const b = bench('second', [record({ ticket: 913, model: 'claude-haiku-5-5', startedAt: '2026-12-24T10:00:00.000Z' })], {}, { shell: 'none', stoppedReason: null })
    const c = bench('third', [record({ ticket: 913, model: 'claude-sonnet-5-6', startedAt: '2026-12-24T11:00:00.000Z' })])
    const merged = await mergeBenches([c, a, b], corpus)
    expect(merged.benches).toEqual([
      { name: 'first', shell: 'none', stoppedReason: 'edit refused: #562 on claude-code/x', summarised: true },
      { name: 'second', shell: 'none', stoppedReason: null, summarised: true },
      { name: 'third', shell: null, stoppedReason: null, summarised: false }
    ])
  })

  // L2: the first valid run counts, and the first is the first STARTED, not the first named.
  it('reads the benches in the order they were started, whatever the order they were named in', async () => {
    const early = record({ ticket: 913, runId: 'early', passed: false, startedAt: '2026-12-24T08:00:00.000Z' })
    const late = record({ ticket: 913, runId: 'late', passed: true, startedAt: '2026-12-24T12:00:00.000Z' })
    for (const order of [
      [bench('early', [early]), bench('late', [late])],
      [bench('late', [late]), bench('early', [early])]
    ]) {
      const merged = await mergeBenches(order, corpus)
      expect(verdicts(merged.records)).toEqual(['early:measured', 'late:aside'])
      expect(merged.benches.map((entry) => entry.name)).toEqual(['early', 'late'])
    }
    expect(inStartOrder([bench('b', [late]), bench('a', [early])]).map((entry) => entry.name)).toEqual(['a', 'b'])
  })

  // L3
  it('refuses a run that is in two ledgers: the same bench named twice would double its spend and count a cell twice', async () => {
    const run = record({ ticket: 913, runId: 'twice' })
    await expect(mergeBenches([bench('one', [run]), bench('one-again', [run])], corpus)).rejects.toThrow(/the run twice is in two ledgers \(one and one-again\)/)
    const same = bench('same', [run])
    await expect(mergeBenches([same, same], corpus)).rejects.toThrow(/in two ledgers/)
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

  // The ledgers of 80993f86 must still merge: the fields it wrote (a digest, `refusedEdits`, the status `edit-refused`) are read as before.
  it('merges the ledger of 80993f86: a digest of its shell mode, refused edits and the status it wrote', async () => {
    const lost = record({ ticket: 920, status: 'edit-refused', refusedEdits: ['scaffolds/skills-templates/workflow/workflow-cli.sh'], promptDigest: current(920), runId: 'lost' })
    const fine = record({ ticket: 914, promptDigest: current(914), runId: 'fine' })
    const merged = await mergeBenches([bench('replay', [lost, fine], {}, { shell: 'none' })], corpus)
    expect(verdicts(merged.records)).toEqual(['lost:aside', 'fine:measured'])
  })
})

describe('the command that replays what no valid run measures', () => {
  const measured = (ticket: number, model: string): LedgerRecord => record({ ticket, model })
  const aside = (ticket: number, model: string): LedgerRecord => ({ ...record({ ticket, model }), setAside: 'a reason' })

  it('names the tasks that lack a valid run, with the budget and the shell of the bench', () => {
    const rows = [measured(913, 'claude-opus-5-6'), aside(562, 'claude-opus-5-6'), aside(914, 'claude-opus-5-6')]
    expect(replayCommand(rows, { budgetUsd: '40', shell: 'none' })).toBe('npm run bench -- run --budget 40 --shell none --tasks 562,914 --candidates claude-opus-5-6@medium:2.50')
  })

  it('names the candidates concerned when they are not all of them', () => {
    const rows = [measured(913, 'claude-opus-5-6'), measured(913, 'claude-haiku-5-5'), measured(562, 'claude-opus-5-6'), aside(562, 'claude-haiku-5-5')]
    expect(replayCommand(rows, { budgetUsd: '12' })).toBe('npm run bench -- run --budget 12 --tasks 562 --candidates claude-haiku-5-5@medium:2.50')
  })

  // MEDIUM 5 of the review of #1544: a command with no `--candidates` replays the DEFAULT candidates, and the ones that ran may be other models or other efforts.
  it('names the candidates even when all of them lack a valid run, with their own effort and cap: a replay of the default candidates would measure other models', () => {
    const other = record({ ticket: 562, model: 'claude-fable-9', status: 'skipped-budget' })
    const candidate = { ...other.candidate, effort: 'low', capUsd: '1.25', id: 'claude-code/claude-fable-9/low' }
    const rows: LedgerRecord[] = [{ ...other, candidate }, aside(562, 'claude-haiku-5-5')]
    expect(replayCommand(rows, { budgetUsd: '40', shell: 'none' })).toBe('npm run bench -- run --budget 40 --shell none --tasks 562 --candidates claude-fable-9@low:1.25,claude-haiku-5-5@medium:2.50')
  })

  it('has no command when every cell has a valid run', () => {
    expect(replayCommand([measured(913, 'claude-opus-5-6'), measured(562, 'claude-opus-5-6')], { budgetUsd: '40' })).toBeNull()
  })

  it('counts a run that was refused an edit as a cell to replay, not as a measure', () => {
    const lost = record({ ticket: 562, status: 'edit-refused', refusedEdits: ['x'] })
    expect(replayCommand([lost], { budgetUsd: '40' })).toBe('npm run bench -- run --budget 40 --tasks 562 --candidates claude-opus-5-6@medium:2.50')
  })

  // L4
  it('has no command for a task that left the corpus: it cannot be replayed, and the command would be refused', () => {
    const rows = [aside(562, 'claude-opus-5-6'), aside(99999, 'claude-opus-5-6')]
    expect(replayCommand(rows, { budgetUsd: '40' })).toBe('npm run bench -- run --budget 40 --tasks 562,99999 --candidates claude-opus-5-6@medium:2.50')
    expect(replayCommand(rows, { budgetUsd: '40', known: new Set([562, 913]) })).toBe('npm run bench -- run --budget 40 --tasks 562 --candidates claude-opus-5-6@medium:2.50')
    expect(replayCommand([aside(99999, 'claude-opus-5-6')], { budgetUsd: '40', known: new Set([562]) })).toBeNull()
    // The cell is still lost: the report says so, it is only not offered for a replay.
    expect(missingCells([aside(99999, 'claude-opus-5-6')])).toEqual([{ ticket: 99999, candidate: aside(99999, 'claude-opus-5-6').candidate.id }])
  })

  it('does not call a cell lost that no bench planned: a candidate that only ran some of the tasks', () => {
    const rows = [measured(913, 'claude-opus-5-6'), measured(562, 'claude-opus-5-6'), measured(913, 'claude-haiku-5-5')]
    expect(missingCells(rows)).toEqual([])
    expect(replayCommand(rows, { budgetUsd: '40' })).toBeNull()
  })
})
