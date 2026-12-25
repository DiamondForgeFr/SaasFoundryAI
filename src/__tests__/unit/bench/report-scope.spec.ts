import { buildProposals, buildReport, statsOf, type GridSnapshot } from '../../../../tests/bench/report'
import { text, type Usd } from '../../../../tests/bench/money'
import { candidateId, type CheckVerdict, type LedgerRecord, type TaskKind } from '../../../../tests/bench/types'
import { tableRow } from '../../helpers/bench-fixtures'

// #934 — the scope rule in the report: documentation and tests outside the scope of a task are extra work and do not fail a run; any other file outside it does.
// The ledger is never rewritten, so the report keeps the verdict it holds beside the one it counts, and names each run the rule changed.

interface RecordInput {
  ticket: number
  model: string
  kind?: TaskKind
  effort?: string
  cost?: string
  /** What the ledger says: whether the grading passed the run. */
  passed: boolean
  outOfScope?: string[]
  /** The specs of its own the model wrote, which the grading never carries. */
  specs?: string[]
  tests?: CheckVerdict
  rejected?: string[]
  /** A run the budget never started: no cost, no grade. */
  skipped?: boolean
  /** An attempt that reported no cost. */
  noCost?: boolean
}

let sequence = 0
const record = (input: RecordInput): LedgerRecord => {
  sequence += 1
  const candidate = { provider: 'claude-code', model: input.model, effort: input.effort ?? 'high', capUsd: '2.00' }
  const outOfScope = input.outOfScope ?? []
  const rejected = input.rejected ?? []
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
    answeredModels: [input.model],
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
          passed: input.passed,
          checks: { tests: input.tests ?? 'pass', scope: outOfScope.length + rejected.length > 0 ? 'fail' : 'pass', mirrors: 'skipped', typecheck: 'pass', lint: 'pass' },
          executed: 5,
          failedTests: 0,
          changedFiles: [...outOfScope, ...(input.specs ?? [])],
          outOfScope,
          rejected,
          notCarried: (input.specs ?? []).map((path) => `${path} (a spec of the model's own: the graded ones are the fix's)`),
          notes: []
        },
    transcript: null,
    notes: []
  }
}

const GRID: GridSnapshot = { gridVersion: 1, tiers: { fix: { 'claude-code': { model: 'opus', effort: 'medium' } } }, kinds: { 'bug-fix': { tier: 'fix' } } }
const id = (model: string, effort = 'high'): string => `claude-code/${model}/${effort}`
const report = (records: LedgerRecord[]): string => buildReport({ benchId: 'bench-1', records, budgetUsd: '40', spentUsd: '2', stoppedReason: null, grid: GRID }).markdown

/** The case of the first runs of the hard tasks: a model updates the docs of the command it changes, and the grading holds it against the scope. */
const docsUpdated = (ticket: number, model = 'opus'): LedgerRecord =>
  record({ ticket, model, passed: false, outOfScope: ['docs/cli/sf-srs.md', 'docs/fr/cli/sf-srs.md'], specs: ['src/__tests__/unit/a.spec.ts'] })

describe('a run that failed only for the documentation and the tests it wrote', () => {
  it('is counted as a pass, with the pass rate and the cost per passed task of a pass', () => {
    const rows = [docsUpdated(1), record({ ticket: 2, model: 'opus', passed: true })]
    const stats = statsOf(id('opus'), rows)
    expect(stats).toMatchObject({ attempts: 2, passed: 2, passRate: 1 })
    // $0.40 a run: $0.80 for two passed tasks, and not for one.
    expect(text(stats.costPerPassed as Usd)).toBe('0.4')
    expect(statsOf(id('opus'), [docsUpdated(1)])).toMatchObject({ passed: 1, regraded: 1 })
  })

  it('counts the extra work per candidate: the runs that updated docs, the runs that wrote specs, the verdicts the rule changed', () => {
    const rows = [
      docsUpdated(1),
      record({ ticket: 2, model: 'opus', passed: true, specs: ['src/__tests__/unit/b.spec.ts'] }),
      record({ ticket: 3, model: 'opus', passed: true }),
      record({ ticket: 1, model: 'haiku', passed: true })
    ]
    expect(statsOf(id('opus'), rows)).toMatchObject({ graded: 3, docsUpdated: 1, testsWritten: 2, regraded: 1 })
    expect(statsOf(id('haiku'), rows)).toMatchObject({ graded: 1, docsUpdated: 0, testsWritten: 0, regraded: 0 })
  })

  it('shows both verdicts in the report: the one the ledger holds and the one it counts, and names the run it changed', () => {
    const changed = docsUpdated(1)
    const markdown = report([changed, record({ ticket: 2, model: 'opus', passed: true })])
    expect(tableRow(markdown, 'Task by task', '#1')[id('opus')]).toBe('pass (regraded; the ledger says FAIL) $0.40')
    expect(tableRow(markdown, 'Task by task', '#2')[id('opus')]).toBe('pass $0.40')
    expect(markdown).toContain(`## Extra work and the scope rule`)
    expect(markdown).toContain(`#1 on ${id('opus')} (${changed.runId})`)
    expect(markdown).toContain('the ledger holds FAIL on the scope check')
    expect(markdown).toContain('`docs/cli/sf-srs.md`')
    expect(markdown).toContain('`docs/fr/cli/sf-srs.md`')
    expect(tableRow(markdown, 'Extra work and the scope rule', id('opus'))).toEqual({
      Candidate: id('opus'),
      'Graded runs': '2',
      'Docs updated': '1',
      'Specs or tests written': '1',
      'Verdicts changed by the rule': '1'
    })
    // It is a pass now: read with the passes, and out of the fails.
    expect(markdown).toContain(`### #1 on ${id('opus')} (regraded: the ledger holds a fail on the scope check)`)
    expect(markdown).not.toContain('Every fail, to read before it counts against a model')
  })

  it('says when the rule changed no verdict', () => {
    const markdown = report([record({ ticket: 1, model: 'opus', passed: true }), record({ ticket: 2, model: 'opus', passed: false, tests: 'fail' })])
    expect(markdown).toContain('The rule changed no verdict in this report.')
    expect(tableRow(markdown, 'Extra work and the scope rule', id('opus'))).toMatchObject({ 'Docs updated': '0', 'Verdicts changed by the rule': '0' })
  })

  it('states in the limits that the rule was changed after runs were seen, why, and that it applies to every candidate and task', () => {
    const limits = report([docsUpdated(1)]).split('## Limits')[1]
    expect(limits).toContain('**The scope rule was changed after runs were seen.**')
    expect(limits).toContain('docs/cli')
    expect(limits).toContain('every candidate and every task')
    expect(limits).toContain('the ledger is never rewritten')
    expect(limits).toContain('1 run(s) of this report changed verdict')
    expect(report([record({ ticket: 1, model: 'opus', passed: true })]).split('## Limits')[1]).toContain('0 run(s) of this report changed verdict')
  })

  it('feeds the proposals and the other tables the regraded verdict', () => {
    const rows = [
      docsUpdated(1, 'sonnet'),
      docsUpdated(2, 'sonnet'),
      record({ ticket: 1, model: 'haiku', passed: false, tests: 'fail', cost: '0.05' }),
      record({ ticket: 2, model: 'haiku', passed: false, tests: 'fail', cost: '0.05' })
    ]
    const [proposal] = buildProposals('bench-1', rows, GRID).proposals
    expect(proposal.proposed).toMatchObject({ model: 'sonnet' })
    expect(proposal.evidence.find((row) => row.candidate === id('sonnet'))).toMatchObject({ attempts: 2, passed: 2, passRate: 1 })
    const markdown = report(rows)
    expect(tableRow(markdown, 'Candidates', id('sonnet'))).toMatchObject({ Passed: '2 (2 regraded)', 'Cost per passed task': '$0.40' })
  })
})

describe('a run that changed something else outside the scope is still failed', () => {
  it.each(['src/other.ts', 'package.json', 'AGENTS.md', '.claude/skills/sf-workflow/SKILL.md', 'jest.config.js'])('%s, whatever else it did', (path) => {
    const failed = record({ ticket: 1, model: 'opus', passed: false, outOfScope: ['docs/cli/sf-srs.md', path] })
    const markdown = report([failed])
    expect(statsOf(id('opus'), [failed])).toMatchObject({ passed: 0, regraded: 0, docsUpdated: 1 })
    expect(tableRow(markdown, 'Task by task', '#1')[id('opus')]).toBe('FAIL $0.40')
    expect(markdown).toContain('Every fail, to read before it counts against a model')
    expect(markdown).toContain('The rule changed no verdict in this report.')
  })

  it('and so is a run whose other checks failed, or that carried a link', () => {
    expect(statsOf(id('opus'), [record({ ticket: 1, model: 'opus', passed: false, tests: 'fail', outOfScope: ['docs/cli/x.md'] })])).toMatchObject({ passed: 0, regraded: 0 })
    expect(statsOf(id('opus'), [record({ ticket: 1, model: 'opus', passed: false, outOfScope: ['docs/cli/x.md'], rejected: ['src/a.link is a symlink'] })])).toMatchObject({ passed: 0, regraded: 0 })
  })
})
