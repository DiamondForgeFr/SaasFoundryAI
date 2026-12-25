import { buildProposals, buildReport, statsOf, whatTheEffortsSay, type GridSnapshot } from '../../../../tests/bench/report'
import { candidateId, type LedgerRecord, type TaskKind } from '../../../../tests/bench/types'
import { tableRow } from '../../helpers/bench-fixtures'

// #934 — what the report says of the efforts of a model and of what it measured: only what was attempted, on the same tasks, with a cost that is known.

interface RunInput {
  ticket: number
  effort: string
  passed?: boolean
  cost?: string
  noCost?: boolean
  skipped?: boolean
  kind?: TaskKind
  outOfScope?: string[]
}

let sequence = 0
const run = (input: RunInput): LedgerRecord => {
  sequence += 1
  const candidate = { provider: 'claude-code', model: 'opus', effort: input.effort, capUsd: '2.00' }
  const outOfScope = input.outOfScope ?? []
  return {
    schema: 1,
    benchId: 'bench-1',
    runId: `bench-1-${sequence}`,
    sequence,
    startedAt: '2026-12-24T10:00:00.000Z',
    ticket: input.ticket,
    kind: input.kind ?? 'bug-fix',
    candidate: { ...candidate, id: candidateId(candidate) },
    status: input.skipped ? 'skipped-budget' : 'graded',
    answeredModels: ['opus'],
    helperModels: [],
    cost: input.skipped || input.noCost ? null : { estimateUsd: input.cost ?? '0.40', priceBasis: ['list'], capUsd: '2.00', overshootUsd: '0' },
    wallClockMs: 60_000,
    apiDurationMs: 50_000,
    numTurns: 8,
    subtype: 'success',
    cliVersion: '2.1.357',
    apiKeySource: 'none',
    usage: {},
    grade: input.skipped
      ? null
      : {
          passed: input.passed ?? true,
          checks: { tests: 'pass', scope: outOfScope.length > 0 ? 'fail' : 'pass', mirrors: 'skipped', typecheck: 'pass', lint: 'pass' },
          executed: 5,
          failedTests: 0,
          changedFiles: outOfScope,
          outOfScope,
          rejected: [],
          notCarried: [],
          notes: []
        },
    transcript: null,
    notes: []
  }
}

const GRID: GridSnapshot = { gridVersion: 1, tiers: { fix: { 'claude-code': { model: 'opus', effort: 'medium' } } }, kinds: { 'bug-fix': { tier: 'fix' } } }
const report = (records: LedgerRecord[]): string => buildReport({ benchId: 'bench-1', records, budgetUsd: '40', spentUsd: '2', stoppedReason: null, grid: GRID }).markdown
const say = (records: LedgerRecord[]): string => whatTheEffortsSay(['low', 'high'].map((effort) => statsOf(`claude-code/opus/${effort}`, records)))
const limits = (markdown: string): string => markdown.split('## Limits')[1]

describe('the Limits count what was measured, never what was planned', () => {
  it('does not say that the effort is measured when the second effort was skipped', () => {
    const markdown = report([run({ ticket: 1, effort: 'high' }), run({ ticket: 1, effort: 'low', skipped: true })])
    expect(markdown).not.toContain('## Efforts of one model, side by side')
    expect(limits(markdown)).not.toMatch(/effect of the effort setting is measured only for/)
    expect(limits(markdown)).toContain('and neither is the effect of the effort setting')
  })

  it('says it when two efforts were attempted', () => {
    const markdown = report([run({ ticket: 1, effort: 'high' }), run({ ticket: 1, effort: 'low' })])
    expect(markdown).toContain('## Efforts of one model, side by side')
    expect(limits(markdown)).toMatch(/effect of the effort setting is measured only for opus/)
  })

  it('does not say that build tasks are measured when every run of them was skipped', () => {
    const markdown = report([run({ ticket: 1, effort: 'high' }), run({ ticket: 2, effort: 'high', kind: 'multi-file-feature', skipped: true })])
    expect(limits(markdown)).not.toMatch(/Build tasks are measured by/)
    expect(limits(markdown)).toContain('Build tasks (multi-file features, tests) are not measured')
  })

  it('counts a build task that was attempted', () => {
    const markdown = report([run({ ticket: 1, effort: 'high' }), run({ ticket: 2, effort: 'high', kind: 'multi-file-feature' })])
    expect(limits(markdown)).toMatch(/Build tasks are measured by 1 multi-file feature task\(s\) only/)
  })
})

describe('the sentences under the efforts of a model', () => {
  it('compares the sets of tasks, not their number', () => {
    const sentence = say([run({ ticket: 1, effort: 'high' }), run({ ticket: 2, effort: 'high' }), run({ ticket: 3, effort: 'low' }), run({ ticket: 4, effort: 'low' })])
    expect(sentence).toContain('did not attempt the same tasks')
    expect(sentence).toContain('0 in common')
    expect(say([run({ ticket: 1, effort: 'high' }), run({ ticket: 2, effort: 'high' }), run({ ticket: 1, effort: 'low' }), run({ ticket: 2, effort: 'low' })])).not.toContain(
      'did not attempt the same tasks'
    )
  })

  it('names every effort on a tie of the cost per passed task', () => {
    const sentence = say([run({ ticket: 1, effort: 'high', cost: '0.40' }), run({ ticket: 1, effort: 'low', cost: '0.40' })])
    expect(sentence).toContain("The lowest cost per passed task is low's and high's, $0.40 (a tie).")
  })

  it('says nothing of the cheapest effort when nothing passed', () => {
    const sentence = say([run({ ticket: 1, effort: 'high', passed: false }), run({ ticket: 1, effort: 'low', passed: false })])
    expect(sentence).toContain('No effort passed a task, so none has a cost per passed task.')
    expect(sentence).not.toContain('cheapest')
  })

  it('treats a missing cost as unknown, never as $0', () => {
    const sentence = say([run({ ticket: 1, effort: 'high', noCost: true }), run({ ticket: 1, effort: 'low', cost: '0.40' })])
    expect(sentence).toContain('The cost of high is unknown (an attempt reported none), and it is not counted as $0.')
    expect(sentence).toContain("The lowest cost per passed task is low's, $0.40.")
    expect(sentence).not.toContain('$0.00')
  })
})

describe('a cost that is unknown', () => {
  it('gives no cost per passed task, prints unknown in the tables and proposes nothing on its cost', () => {
    const rows = [
      run({ ticket: 1, effort: 'high', noCost: true }),
      run({ ticket: 2, effort: 'high' }),
      run({ ticket: 1, effort: 'low', cost: '0.40' }),
      run({ ticket: 2, effort: 'low', cost: '0.40' })
    ]
    expect(statsOf('claude-code/opus/high', rows).costPerPassed).toBeNull()
    expect(statsOf('claude-code/opus/low', rows).costPerPassed).not.toBeNull()
    const markdown = report(rows)
    expect(tableRow(markdown, 'Candidates', 'claude-code/opus/high')['Cost per passed task']).toBe('unknown')
    expect(tableRow(markdown, 'Candidates', 'claude-code/opus/low')['Cost per passed task']).toBe('$0.40')
    const proposal = buildProposals('bench-1', rows, GRID).proposals[0]
    expect(proposal.proposed?.effort).toBe('low')
    expect(proposal.evidence.find((row) => row.candidate === 'claude-code/opus/high')?.costPerPassedUsd).toBeNull()
  })
})

describe('a count of passes that includes a regraded one says so', () => {
  const regraded = (ticket: number, effort: string): LedgerRecord => run({ ticket, effort, passed: false, outOfScope: ['docs/cli/a.md'] })

  it('in the table of the candidates, of each kind, of the efforts and in the evidence of the proposals', () => {
    const rows = [regraded(1, 'high'), run({ ticket: 2, effort: 'high' }), run({ ticket: 1, effort: 'low' }), run({ ticket: 2, effort: 'low' })]
    const markdown = report(rows)
    expect(tableRow(markdown, 'Candidates', 'claude-code/opus/high').Passed).toBe('2 (1 regraded)')
    expect(tableRow(markdown, 'Candidates', 'claude-code/opus/low').Passed).toBe('2')
    expect(
      markdown
        .split('### bug-fix')[1]
        .split('\n')
        .find((line) => line.startsWith('| claude-code/opus/high |'))
    ).toContain('| 2 (1 regraded) |')
    expect(
      markdown
        .split('### claude-code / opus')[1]
        .split('\n')
        .find((line) => line.startsWith('| high |'))
    ).toContain('| 2 (1 regraded) |')
    const evidence = buildProposals('bench-1', rows, GRID).proposals[0].evidence
    expect(evidence.find((row) => row.candidate === 'claude-code/opus/high')).toMatchObject({ passed: 2, regraded: 1 })
    expect(evidence.find((row) => row.candidate === 'claude-code/opus/low')).toMatchObject({ passed: 2, regraded: 0 })
  })
})
