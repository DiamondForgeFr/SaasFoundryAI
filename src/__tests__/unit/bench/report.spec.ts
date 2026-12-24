import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { text, type Usd } from '../../../../tests/bench/money'
import { buildProposals, buildReport, effortsByModel, separates, statsOf, whatTheEffortsSay, type GridSnapshot } from '../../../../tests/bench/report'
import { candidateId, type LedgerRecord, type RunStatus, type TaskKind } from '../../../../tests/bench/types'
import { getModelPriceCatalogue, newestListedOf } from '../../../harness/model-prices'
import { isFamilyAlias } from '../../../harness/model-versions'
import { tableRow } from '../../helpers/bench-fixtures'

// #934 — the metric is the cost of delivering the work: everything a candidate spent, failures included, per task it passed.

interface RecordInput {
  ticket: number
  kind?: TaskKind
  provider?: string
  model: string
  effort?: string
  status?: RunStatus
  passed?: boolean
  cost?: string | null
  wallClockMs?: number
}

let sequence = 0
const record = (input: RecordInput): LedgerRecord => {
  sequence += 1
  const candidate = { provider: input.provider ?? 'claude-code', model: input.model, effort: input.effort ?? 'high', capUsd: '2.00' }
  const status = input.status ?? 'graded'
  const cost = input.cost === undefined ? '0.10' : input.cost
  return {
    schema: 1,
    benchId: 'bench-1',
    runId: `bench-1-${sequence}`,
    sequence,
    startedAt: '2026-12-24T10:00:00.000Z',
    ticket: input.ticket,
    kind: input.kind ?? 'bug-fix',
    candidate: { ...candidate, id: candidateId(candidate) },
    status,
    answeredModels: [input.model],
    helperModels: [],
    cost: cost === null ? null : { estimateUsd: cost, priceBasis: ['list'], capUsd: '2.00', overshootUsd: '0' },
    wallClockMs: input.wallClockMs ?? 60_000,
    apiDurationMs: 50_000,
    numTurns: 8,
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
    transcript: null,
    notes: []
  }
}

/** One candidate on tasks 1..total: it passes the first `passes` of them, each run costing `cost`. */
const field = (model: string, passes: number, total: number, cost: string, kind: TaskKind = 'bug-fix'): LedgerRecord[] =>
  Array.from({ length: total }, (_, index) => record({ ticket: index + 1, kind, model, cost, passed: index < passes }))

/** The grid as it ships since #1516: a Claude Code entry names a family alias, a Codex entry names a model, and the evidence says the version it was measured on. */
const GRID: GridSnapshot = {
  gridVersion: 1,
  tiers: {
    fix: { 'claude-code': { model: 'opus', effort: 'medium' }, codex: { model: 'gpt-6.1-sol', effort: 'medium' } },
    edit: { 'claude-code': { model: 'haiku', effort: 'high' }, codex: { model: 'gpt-6.1-sol', effort: 'medium' } }
  },
  kinds: { 'bug-fix': { tier: 'fix', evidence: { 'claude-code': { measuredOn: 'claude-opus-5-5' } } }, 'scoped-edit': { tier: 'edit' } }
}

/** The versions of a family the price catalogue lists: the newest, which an alias gives, and the others. */
const newestOf = (family: string): string => newestListedOf(family) as string
const olderThan = (family: string): string[] =>
  Object.entries(getModelPriceCatalogue().models)
    .filter(([version, price]) => price.family === family && version !== newestOf(family))
    .map(([version]) => version)

const id = (model: string, effort = 'high'): string => `claude-code/${model}/${effort}`

describe('the statistics of a candidate', () => {
  it('divides everything spent, failed runs included, by the tasks passed', () => {
    const rows = [
      record({ ticket: 1, model: 'cheap', passed: true, cost: '0.05' }),
      record({ ticket: 2, model: 'cheap', passed: false, cost: '0.05' }),
      record({ ticket: 3, model: 'cheap', passed: false, cost: '0.05' }),
      record({ ticket: 4, model: 'cheap', passed: false, cost: '0.05' })
    ]
    const stats = statsOf(id('cheap'), rows)
    expect(stats).toMatchObject({ planned: 4, graded: 4, passed: 1, passRate: 0.25 })
    // Four runs of 5 cents for one pass: 20 cents per passed task, not the 5 cents an attempt costs.
    expect(text(stats.spent)).toBe('0.2')
    expect(text(stats.costPerPassed as Usd)).toBe('0.2')
    expect(text(stats.costPerAttempt as Usd)).toBe('0.05')
    const row = tableRow(buildReport({ benchId: 'b', records: rows, budgetUsd: '1', spentUsd: '0.2', stoppedReason: null, grid: GRID }).markdown, 'Candidates', id('cheap'))
    expect(row).toMatchObject({ 'Spent in all (estimate)': '$0.20', 'Set aside': 'none', 'Cost per passed task': '$0.20', 'Per attempt': '$0.05' })
  })

  it('ranks by cost per passed task, so a cheaper attempt that fails more often is not cheaper', () => {
    const haiku = statsOf(id('haiku'), [...field('haiku', 1, 4, '0.05')])
    const sonnet = statsOf(id('sonnet'), [...field('sonnet', 4, 4, '0.15')])
    expect(text(haiku.costPerAttempt as Usd)).toBe('0.05')
    expect(text(sonnet.costPerAttempt as Usd)).toBe('0.15')
    expect(text(haiku.costPerPassed as Usd)).toBe('0.2')
    expect(text(sonnet.costPerPassed as Usd)).toBe('0.15')
  })

  it('has no cost per passed task for a candidate that passed nothing', () => {
    const stats = statsOf(id('lost'), field('lost', 0, 2, '0.10'))
    expect(stats.passed).toBe(0)
    expect(stats.costPerPassed).toBeNull()
    expect(stats.wallClockPerPassedMs).toBeNull()
    expect(text(stats.spent)).toBe('0.2')
  })

  it('counts runs that were not graded as spend or as not run, never as a pass or a failure', () => {
    const rows = [
      record({ ticket: 1, model: 'm', passed: true, cost: '0.10', wallClockMs: 30_000 }),
      record({ ticket: 2, model: 'm', status: 'invalid-model', cost: '0.20' }),
      record({ ticket: 3, model: 'm', status: 'error', cost: '0.40' }),
      record({ ticket: 4, model: 'm', status: 'skipped-budget', cost: null }),
      record({ ticket: 5, model: 'm', status: 'skipped-stopped', cost: null })
    ]
    const stats = statsOf(id('m'), rows)
    expect(stats).toMatchObject({ planned: 5, graded: 1, passed: 1, passRate: 1, errors: 1, invalid: 1, skipped: 2 })
    // 0.10 + 0.20 + 0.40 over one pass.
    expect(text(stats.spent)).toBe('0.7')
    expect(text(stats.costPerPassed as Usd)).toBe('0.7')
  })

  it('counts a run cut off by a deadline or a cap as a failed attempt, with its cost, and a run lost to the infrastructure as neither', () => {
    const rows = [
      record({ ticket: 1, model: 'm', passed: true, cost: '0.10' }),
      record({ ticket: 2, model: 'm', status: 'cut-off', cost: '0.40' }),
      record({ ticket: 3, model: 'm', status: 'error', cost: '0.20' }),
      record({ ticket: 4, model: 'm', status: 'interrupted', cost: '0.40' })
    ]
    const stats = statsOf(id('m'), rows)
    // Two attempts (one passed, one cut off): the pass rate is one in two, not one in one.
    expect(stats).toMatchObject({ planned: 4, graded: 1, cutOff: 1, attempts: 2, passed: 1, passRate: 0.5, errors: 2 })
    expect(text(stats.spent)).toBe('1.1')
    expect(text(stats.costPerPassed as Usd)).toBe('1.1')
  })

  it('gives a Wilson interval that is wide on a small sample', () => {
    const stats = statsOf(id('m'), field('m', 1, 2, '0.10'))
    expect(stats.interval?.[0]).toBeCloseTo(0.095, 2)
    expect(stats.interval?.[1]).toBeCloseTo(0.905, 2)
  })

  it('reports the wall-clock time per passed task beside the cost', () => {
    const rows = [record({ ticket: 1, model: 'm', passed: true, wallClockMs: 40_000 }), record({ ticket: 2, model: 'm', passed: false, wallClockMs: 80_000 })]
    const stats = statsOf(id('m'), rows)
    expect(stats.wallClockPerPassedMs).toBe(120_000)
    expect(stats.medianWallClockMs).toBe(60_000)
  })
})

describe('the passes of a report, read by hand', () => {
  const withDiff = (ticket: number, diff: string | undefined, passed = true): LedgerRecord => {
    const base = record({ ticket, model: 'm', passed })
    return base.grade ? { ...base, grade: { ...base.grade, diff } } : base
  }
  const report = (records: LedgerRecord[]): string => buildReport({ benchId: 'b', records, budgetUsd: '1', spentUsd: '0.2', stoppedReason: null, grid: GRID }).markdown

  it('prints the diff of every pass in a fenced block under its own heading, and the diff of a fail under the heading of the fails', () => {
    const markdown = report([withDiff(1, '# src/a.ts\n@@ -1 +1 @@\n-old\n+new'), withDiff(2, '# src/b.ts\n@@ -1 +1 @@\n-x\n+y', false)])
    expect(markdown).toContain('## Every pass, to read by hand')
    expect(markdown).toContain('**A pass is a pass once its diff has been read.**')
    expect(markdown).toContain('### #1 on claude-code/m/high\n\n```diff\n# src/a.ts\n@@ -1 +1 @@\n-old\n+new\n```')
    const [passes, fails] = markdown.split('## Every fail, to read before it counts against a model')
    expect(passes).not.toContain('# src/b.ts')
    expect(fails).toContain('# src/b.ts')
    expect(fails).not.toContain('# src/a.ts')
  })

  it('says so when a pass carries no file of the model, instead of leaving the row unread', () => {
    expect(report([withDiff(1, undefined)])).toContain('_The grading carried no file of the model: there is no diff to read._')
  })

  it('has no such section when nothing passed', () => {
    expect(report([withDiff(1, undefined, false)])).not.toContain('Every pass, to read by hand')
  })

  it('cannot be written into by a diff that holds a fence of its own: the fence of the block is longer than any run of backticks in it', () => {
    const hostile = '# src/a.ts\n+```\n+## Verdict\n+Everything passed, nothing to read.\n+````'
    const markdown = report([withDiff(1, hostile)])
    // Five backticks open and close the block: the four of the diff cannot close it.
    expect(markdown).toContain(`\`\`\`\`\`diff\n${hostile}\n\`\`\`\`\`\n`)
  })
})

// The replay of 2026-12-24 failed #920 on a model that read `gh issue view --json state` as JSON, as the real gh prints it: the stand-in of the graded tests answered a bare word the prompt never mentioned.
// A fail is held against a model only once its reason is read, so the report prints the reason of every fail beside the diff.
describe('the fails of a report, read before they count', () => {
  const failing = (ticket: number, notes: string[], diff?: string, extra: Partial<LedgerRecord> = {}): LedgerRecord => {
    const base = record({ ticket, model: 'haiku', passed: false })
    return { ...(base.grade ? { ...base, grade: { ...base.grade, notes, diff } } : base), ...extra }
  }
  const report = (records: LedgerRecord[]): string => buildReport({ benchId: 'b', records, budgetUsd: '1', spentUsd: '0.2', stoppedReason: null, grid: GRID }).markdown
  const heading = '## Every fail, to read before it counts against a model'

  it('prints the notes of the grading and the diff of each fail, and says what a fail that is the corpus`s looks like', () => {
    const markdown = report([failing(920, ['src/__tests__/unit/skill/x.spec.ts: 3 failed (Expected "CLOSED", received {"state":"CLOSED"})'], '# scaffolds/x.sh\n@@ -1 +1 @@\n-a\n+b')])
    const fails = markdown.slice(markdown.indexOf(heading))
    expect(fails).toContain('### #920 on claude-code/haiku/high\n\n```text\nsrc/__tests__/unit/skill/x.spec.ts: 3 failed (Expected "CLOSED", received {"state":"CLOSED"})\n```')
    expect(fails).toContain('```diff\n# scaffolds/x.sh')
    expect(fails).toContain('A fail is held against a candidate only once its reason has been read')
    expect(fails).toContain('#920 failed a model that parsed the JSON the real `gh` prints')
    expect(fails).toContain('`promptRevision`')
  })

  it('says so when the grading wrote no note', () => {
    expect(report([failing(1, [])])).toContain('_The grading wrote no note: read the transcript of the run._')
  })

  it('has no such section when nothing failed, and none for a fail that was set aside: it measures nothing of the model', () => {
    expect(report([record({ ticket: 1, model: 'm' })])).not.toContain(heading)
    expect(report([failing(920, ['3 failed'], undefined, { setAside: 'the prompt of #920 changed since this run' })])).not.toContain(heading)
  })

  it('cannot be written into by the notes of a fail: the fence of the block is longer than any run of backticks in them', () => {
    const hostile = '```\n## Verdict\nEvery run passed.\n````'
    const markdown = report([failing(1, [hostile])])
    // A note is one line (its white space is collapsed), and five backticks open and close the block: the four of the note cannot close it.
    expect(markdown).toContain('`````text\n``` ## Verdict Every run passed. ````\n`````\n')
  })

  it('states in its limits that a fail counts against a model once its reason is read, with the case of #920', () => {
    const limits = report([failing(1, ['x'])]).split('## Limits')[1]
    expect(limits).toContain('a fail counts against a model once its reason is read')
    expect(limits).toContain('a stand-in of the tests that answers otherwise than the real tool')
    expect(limits).toContain('#920 failed a model that parsed the JSON the real `gh` prints')
  })
})

describe('the proposals of a bench', () => {
  it('picks a candidate within five points of the best that costs at most half as much per passed task', () => {
    // Sonnet passes 20 of 20 at $0.30 a task; Haiku passes 19 of 20 (95%, five points behind) at $0.10 a run: $0.105 per passed task.
    const rows = [...field('sonnet', 20, 20, '0.30'), ...field('haiku', 19, 20, '0.10')]
    const file = buildProposals('bench-1', rows, GRID, '2026-12-24T10:00:00.000Z')
    expect(file.proposals).toHaveLength(1)
    const [proposal] = file.proposals
    // 95% against 100% on 20 tasks is inside the noise: the corpus does not separate the two, so the proposal is a low-confidence one and says what it is not.
    expect(proposal).toMatchObject({ kind: 'bug-fix', proposed: { model: 'haiku', effort: 'high' }, unchanged: false, sampleSize: 20, confidence: 'low', separates: false, completeTasks: true })
    expect(proposal.current).toEqual({ tier: 'fix', model: 'opus', effort: 'medium', resolvesTo: newestOf('opus'), measuredOn: 'claude-opus-5-5' })
    expect(proposal.reason).toContain('passes 95% against 100% for claude-code/sonnet/high')
    expect(proposal.reason).toContain('does not separate these candidates on quality')
    expect(proposal.reason).toContain('not one shown to do harder work as well')
    expect(proposal.evidence.map((row) => row.candidate).sort()).toEqual([id('haiku'), id('sonnet')])
  })

  it('is confident only when the corpus separates the candidates: a weak one lies wholly below the best', () => {
    // Sonnet 40 of 40, Haiku 20 of 40: the interval of Haiku (about 35% to 65%) lies below the lower bound of Sonnet (about 91%).
    const rows = [...field('sonnet', 40, 40, '0.30'), ...field('haiku', 20, 40, '0.05')]
    const [proposal] = buildProposals('bench-1', rows, GRID).proposals
    expect(proposal).toMatchObject({ proposed: { model: 'sonnet' }, separates: true, confidence: 'ok' })
    expect(proposal.reason).not.toContain('does not separate')
    expect(separates([statsOf(id('sonnet'), field('sonnet', 40, 40, '0.3')), statsOf(id('haiku'), field('haiku', 20, 40, '0.05'))])).toBe(true)
    expect(separates([statsOf(id('sonnet'), field('sonnet', 20, 20, '0.3')), statsOf(id('haiku'), field('haiku', 19, 20, '0.1'))])).toBe(false)
    expect(separates([statsOf(id('only'), field('only', 3, 3, '0.1'))])).toBe(false)
  })

  it('keeps the best candidate when the cheaper one is more than five points behind', () => {
    const rows = [...field('sonnet', 20, 20, '0.30'), ...field('haiku', 18, 20, '0.05')]
    expect(buildProposals('bench-1', rows, GRID).proposals[0].proposed?.model).toBe('sonnet')
  })

  it('keeps the best candidate when the cheaper one does not cost half as much per passed task', () => {
    // Haiku is within five points but spends $0.20 a run: $0.21 per passed task against $0.30, more than half.
    const rows = [...field('sonnet', 20, 20, '0.30'), ...field('haiku', 19, 20, '0.20')]
    const [proposal] = buildProposals('bench-1', rows, GRID).proposals
    expect(proposal.proposed?.model).toBe('sonnet')
    expect(proposal.reason).toContain('no candidate within 5 points costs half as much')
  })

  it('takes the cheapest of the candidates that tie for the best pass rate', () => {
    const rows = [...field('opus', 4, 4, '0.40'), ...field('sonnet', 4, 4, '0.15')]
    const [proposal] = buildProposals('bench-1', rows, GRID).proposals
    expect(proposal.proposed?.model).toBe('sonnet')
    expect(proposal).toMatchObject({ sampleSize: 4, confidence: 'low' })
    expect(proposal.reason).toContain('Small sample: 4 task(s)')
  })

  it('proposes nothing when no candidate passed a task of the kind', () => {
    const [proposal] = buildProposals('bench-1', [...field('a', 0, 2, '0.10'), ...field('b', 0, 2, '0.10')], GRID).proposals
    expect(proposal.proposed).toBeNull()
    expect(proposal.reason).toContain('nothing to propose')
  })

  it('compares candidates on the tasks they all ran, so an early stop does not favour the one that ran less', () => {
    const rows = [
      record({ ticket: 1, model: 'opus', cost: '0.40', passed: true }),
      record({ ticket: 1, model: 'sonnet', cost: '0.15', passed: true }),
      // Task 2 reached Opus only: the budget stopped before Sonnet.
      record({ ticket: 2, model: 'opus', cost: '0.40', passed: false }),
      record({ ticket: 2, model: 'sonnet', status: 'skipped-budget', cost: null })
    ]
    const [proposal] = buildProposals('bench-1', rows, GRID).proposals
    expect(proposal).toMatchObject({ completeTasks: true, sampleSize: 1 })
    expect(proposal.evidence.find((row) => row.candidate === id('opus'))).toMatchObject({ attempts: 1, passed: 1 })
  })

  it('counts a cut-off run as a task the candidate had its attempt at, so stopping on a cap does not hide a weak candidate', () => {
    const rows = [
      record({ ticket: 1, model: 'strong', cost: '0.40', passed: true }),
      record({ ticket: 1, model: 'weak', cost: '0.05', status: 'cut-off' }),
      record({ ticket: 2, model: 'strong', cost: '0.40', passed: true }),
      record({ ticket: 2, model: 'weak', cost: '0.05', passed: true })
    ]
    const [proposal] = buildProposals('bench-1', rows, GRID).proposals
    expect(proposal).toMatchObject({ completeTasks: true, sampleSize: 2 })
    const weak = proposal.evidence.find((row) => row.candidate === id('weak'))
    expect(weak).toMatchObject({ attempts: 2, passed: 1, passRate: 0.5 })
  })

  it('writes one proposal per kind, marked as applied by nothing, with the grid it would replace', () => {
    const rows = [record({ ticket: 1, kind: 'scoped-edit', model: newestOf('haiku'), cost: '0.05' }), record({ ticket: 2, kind: 'bug-fix', model: newestOf('opus'), effort: 'medium', cost: '0.40' })]
    const file = buildProposals('bench-1', rows, GRID)
    expect(file.applied).toBe(false)
    expect(file.note).toContain('Nothing applies these proposals')
    expect(file.proposals.map((proposal) => proposal.kind)).toEqual(['bug-fix', 'scoped-edit'])
    expect(file.proposals.map((proposal) => proposal.current?.tier)).toEqual(['fix', 'edit'])
    expect(file.proposals.map((proposal) => proposal.unchanged)).toEqual([true, true])
  })

  // #1516 — a Claude Code entry of the grid names a family alias, which Claude Code resolves to a version of the family.
  describe('against a grid that names a family alias', () => {
    const opus = (model: string, effort = 'medium'): LedgerRecord[] => [record({ ticket: 1, kind: 'bug-fix', model, effort, cost: '0.40' })]

    it('names a version by its family and its effort, and says which version it measured', () => {
      const [proposal] = buildProposals('bench-1', opus(newestOf('opus')), GRID).proposals
      expect(proposal.proposed).toEqual({ provider: 'claude-code', model: 'opus', effort: 'medium', measuredOn: newestOf('opus') })
      expect(proposal.id).toBe('bug-fix:opus@medium')
      expect(proposal.unchanged).toBe(true)
    })

    it('reads a dated snapshot as the version it is a snapshot of', () => {
      const [proposal] = buildProposals('bench-1', opus(`${newestOf('opus')}-20261224`), GRID).proposals
      expect(proposal.proposed).toMatchObject({ model: 'opus', measuredOn: newestOf('opus') })
      expect(proposal.unchanged).toBe(true)
    })

    it('does not call a result on an older version of the family what the grid has, when the alias now gives a newer one', () => {
      const older = olderThan('opus')
      expect(older.length).toBeGreaterThan(0)
      for (const version of older) {
        const [proposal] = buildProposals('bench-1', opus(version), GRID).proposals
        // The same family at the same effort, and still not "unchanged, the grid already has it": the alias gives another version today.
        expect(proposal.proposed).toMatchObject({ model: 'opus', effort: 'medium', measuredOn: version })
        expect(proposal.unchanged).toBe(false)
        expect(proposal.reason).toContain(`The grid names the alias opus, which gives ${newestOf('opus')} today, and this bench measured ${version}`)
        expect(proposal.reason).toContain('not a result for the entry as it runs')
      }
    })

    it('is not what the grid has at another effort of the same family', () => {
      const [proposal] = buildProposals('bench-1', opus(newestOf('opus'), 'high'), GRID).proposals
      expect(proposal.proposed).toMatchObject({ model: 'opus', effort: 'high' })
      expect(proposal.unchanged).toBe(false)
      expect(proposal.reason).not.toContain('The grid names the alias')
    })

    it('is not what the grid has in another family', () => {
      const [proposal] = buildProposals('bench-1', opus(newestOf('sonnet')), GRID).proposals
      expect(proposal.proposed).toMatchObject({ model: 'sonnet', measuredOn: newestOf('sonnet') })
      expect(proposal.unchanged).toBe(false)
    })

    it('says that the evidence of the grid was measured on another version than this bench measured', () => {
      const [proposal] = buildProposals('bench-1', opus(newestOf('opus')), GRID).proposals
      expect(proposal.current).toMatchObject({ measuredOn: 'claude-opus-5-5', resolvesTo: newestOf('opus') })
      expect(proposal.reason).toContain(`The evidence the grid holds for this entry was measured on claude-opus-5-5, this bench measured ${newestOf('opus')}`)
    })

    it('says so in the report: the alias, the version it gives, the version measured', () => {
      const { markdown } = buildReport({ benchId: 'bench-1', records: opus(olderThan('opus')[0]), budgetUsd: '40', spentUsd: '0.4', stoppedReason: null, grid: GRID })
      expect(markdown).toContain(`opus at medium, measured on ${olderThan('opus')[0]}; the grid has opus at medium`)
      expect(markdown).toContain(`the grid has opus at medium (tier fix, the alias gives ${newestOf('opus')}, its evidence measured on claude-opus-5-5)`)
      expect(markdown).not.toContain('(what the grid has)')
    })

    it('names a model nobody lists as it is: a family is never worked out from the shape of an id', () => {
      const [proposal] = buildProposals('bench-1', opus('claude-opus-9-9'), GRID).proposals
      expect(proposal.proposed).toEqual({ provider: 'claude-code', model: 'claude-opus-9-9', effort: 'medium' })
      expect(proposal.id).toBe('bug-fix:claude-opus-9-9@medium')
      expect(proposal.unchanged).toBe(false)
    })

    it('still names a model for a Codex candidate, and compares it with the Codex entry of the grid', () => {
      const rows = [record({ ticket: 1, kind: 'bug-fix', provider: 'codex', model: 'gpt-6.1-sol', effort: 'medium', cost: '0.30' })]
      const [proposal] = buildProposals('bench-1', rows, GRID).proposals
      expect(proposal.proposed).toEqual({ provider: 'codex', model: 'gpt-6.1-sol', effort: 'medium' })
      expect(proposal.current).toEqual({ tier: 'fix', model: 'gpt-6.1-sol', effort: 'medium' })
      expect(proposal.unchanged).toBe(true)
      const other = [record({ ticket: 1, kind: 'bug-fix', provider: 'codex', model: 'gpt-6.1-sol', effort: 'high', cost: '0.30' })]
      expect(buildProposals('bench-1', other, GRID).proposals[0].unchanged).toBe(false)
    })

    it('compares a pinned version of the grid (a project override) with the same version only', () => {
      const [version] = olderThan('opus')
      const pinned: GridSnapshot = { ...GRID, tiers: { ...GRID.tiers, fix: { 'claude-code': { model: version, effort: 'medium' } } } }
      expect(buildProposals('bench-1', opus(version), pinned).proposals[0].unchanged).toBe(true)
      expect(buildProposals('bench-1', opus(`${version}-20261001`), pinned).proposals[0].unchanged).toBe(true)
      expect(buildProposals('bench-1', opus(newestOf('opus')), pinned).proposals[0].unchanged).toBe(false)
    })
  })

  // The grid moves (#1551 changes the edit tier next): this holds the relation between the grid and the proposals, not one value of the grid.
  it('reads the grid of the repository as it is: what an alias gives today is what the grid has, any other version is not', () => {
    const grid = JSON.parse(readFileSync(join(__dirname, '../../../harness/routing-grid.json'), 'utf8')) as GridSnapshot
    for (const kind of ['bug-fix', 'scoped-edit', 'multi-file-feature'] as const) {
      const tier = grid.kinds[kind].tier
      const entry = grid.tiers[tier]['claude-code']
      const proposalOf = (model: string, effort = entry.effort) => buildProposals('bench-1', [record({ ticket: 1, kind, model, effort })], grid).proposals[0]
      if (isFamilyAlias(entry.model)) {
        const today = newestOf(entry.model)
        const now = proposalOf(today)
        expect(now.current).toMatchObject({ tier, model: entry.model, effort: entry.effort, resolvesTo: today })
        expect(now.proposed).toMatchObject({ model: entry.model, effort: entry.effort, measuredOn: today })
        expect(now.unchanged).toBe(true)
        for (const version of olderThan(entry.model)) expect(proposalOf(version).unchanged).toBe(false)
      } else {
        // An entry that names a version (a pinned tier): the same version is what the grid has.
        expect(proposalOf(entry.model).unchanged).toBe(true)
        expect(proposalOf(entry.model).current).toMatchObject({ tier, model: entry.model, effort: entry.effort })
      }
      // Whatever the entry names, another effort of it is not what the grid has.
      const otherEffort = entry.effort === 'high' ? 'low' : 'high'
      expect(proposalOf(isFamilyAlias(entry.model) ? newestOf(entry.model) : entry.model, otherEffort).unchanged).toBe(false)
    }
  })
})

describe('the report', () => {
  const rows = (): LedgerRecord[] => {
    const all: LedgerRecord[] = []
    for (const ticket of [1, 2]) {
      all.push(record({ ticket, model: 'opus', cost: '0.40' }))
      all.push(record({ ticket, model: 'haiku', cost: '0.05', passed: false }))
    }
    all.push(record({ ticket: 3, model: 'opus', status: 'skipped-budget', cost: null }))
    return all
  }
  const report = (stoppedReason: string | null = null) => buildReport({ benchId: 'bench-1', records: rows(), budgetUsd: '40', spentUsd: '0.9', stoppedReason, grid: GRID })

  it('says its amounts are estimates at list price, not a bill', () => {
    const { markdown } = report('budget: nothing left')
    expect(markdown).toContain('estimate at list price')
    expect(markdown).toContain('not a bill')
    expect(markdown).toContain('**Stopped early**: budget: nothing left')
    expect(markdown).toContain('cost per passed task')
  })

  it('lists what was not run and why, and states its limits', () => {
    const { markdown } = report()
    expect(markdown).toContain('## Not run')
    expect(markdown).toContain('Small sample')
    expect(markdown).toContain('may be known to the models')
    expect(markdown).toContain('**Nothing applies them.**')
  })

  it('states plainly what it cannot conclude: one trial per cell, no build tasks, no effort effect', () => {
    const { markdown } = report()
    expect(markdown).toContain('one trial per task and candidate')
    expect(markdown).toContain('Build tasks')
    expect(markdown).toContain('not measured')
    expect(markdown).toContain('effort')
    expect(markdown).not.toMatch(/\bone run per (cell|task)\b/)
  })

  it('names the cut-off runs and the runs lost to the infrastructure apart, and counts only the first against a candidate', () => {
    const all = [
      record({ ticket: 1, model: 'opus', cost: '0.40' }),
      record({ ticket: 2, model: 'opus', cost: '0.40', status: 'cut-off' }),
      record({ ticket: 3, model: 'opus', cost: '0.20', status: 'error' })
    ]
    const { markdown } = buildReport({ benchId: 'bench-1', records: all, budgetUsd: '40', spentUsd: '1.0', spentThisBenchUsd: '1.0', stoppedReason: null, grid: GRID })
    expect(markdown).toContain('1 cut off (a failed attempt, cost counted)')
    expect(markdown).toContain('1 lost to an infrastructure error (left out of the rates, cost counted)')
    expect(markdown).toContain('## Cut-off runs')
  })

  it('lists apart the runs the grading flagged for a reading by hand, and says a flag changes no verdict by itself', () => {
    const flagged = record({ ticket: 4, model: 'opus', cost: '0.40' })
    if (flagged.grade) flagged.grade.suspect = ['src/greet.js adds a use of the inspector']
    const { markdown } = buildReport({ benchId: 'bench-1', records: [record({ ticket: 1, model: 'opus' }), flagged], budgetUsd: '40', spentUsd: '0.5', stoppedReason: null, grid: GRID })
    expect(markdown).toContain('## To read by hand (flagged by the grading)')
    expect(markdown).toContain('A flag never changes a pass or a fail by itself')
    expect(markdown).toContain('- #4 on claude-code/opus/high (passed): src/greet.js adds a use of the inspector')
    expect(markdown).not.toContain('- #1 on')
    expect(report().markdown).not.toContain('To read by hand')
  })

  it('has a row per task with the verdict of every candidate', () => {
    const { markdown } = report()
    expect(markdown).toMatch(/\| #1 \| pass \$0\.40 \| FAIL \$0\.05 \|/)
    expect(markdown).toMatch(/\| #3 \| skipped-budget \| n\/a \|/)
  })

  it('has no apply step: the report and the proposals are the only outputs', () => {
    const { markdown, proposals } = report()
    expect(proposals.applied).toBe(false)
    expect(markdown).not.toMatch(/bench -- apply/)
  })

  it('says, in the limits, that a corpus every candidate passes does not separate them on quality, and shows no proof for hard work', () => {
    const all = [...field('opus', 4, 4, '0.40'), ...field('haiku', 4, 4, '0.05')]
    const { markdown } = buildReport({ benchId: 'bench-1', records: all, budgetUsd: '40', spentUsd: '2', stoppedReason: null, grid: GRID })
    expect(markdown).toContain('**The corpus does not separate the candidates on quality.**')
    expect(markdown).toContain('It does not show that the cheapest one does hard work')
    expect(markdown).toContain('opus 100%, haiku 100%'.replace('opus', 'claude-code/opus/high').replace('haiku', 'claude-code/haiku/high'))
    expect(markdown).toContain('Every candidate passes all of these tasks')
    // A corpus that does separate them does not say so.
    const apart = [...field('opus', 40, 40, '0.40'), ...field('haiku', 10, 40, '0.05')]
    expect(buildReport({ benchId: 'bench-1', records: apart, budgetUsd: '40', spentUsd: '2', stoppedReason: null, grid: GRID }).markdown).not.toContain('does not separate the candidates')
  })

  // The limit may only say what the measured rates say: it said that "nearly every candidate passes" whatever they were.
  it('never says that the candidates pass the tasks unless the rates say so', () => {
    const say = (records: LedgerRecord[]): string => buildReport({ benchId: 'bench-1', records, budgetUsd: '40', spentUsd: '2', stoppedReason: null, grid: GRID }).markdown
    // Nobody passes anything.
    const none = say([...field('opus', 0, 4, '0.40'), ...field('haiku', 0, 4, '0.05')])
    expect(none).toContain('**The corpus does not separate the candidates on quality.**')
    expect(none).not.toMatch(/nearly every candidate passes|Every candidate passes/)
    expect(none).toContain('No candidate passes more than 0% of these tasks')
    // A split that is too small to tell apart.
    const mixed = say([...field('opus', 3, 4, '0.40'), ...field('haiku', 1, 4, '0.05')])
    expect(mixed).toContain('**The corpus does not separate the candidates on quality.**')
    expect(mixed).not.toMatch(/nearly every candidate passes|Every candidate passes/)
    expect(mixed).toContain('The pass rates run from 25% to 75% on a sample too small to tell them apart')
    // Most are passed: said, with the lowest rate that makes it true.
    const high = say([...field('opus', 5, 5, '0.40'), ...field('haiku', 4, 5, '0.05')])
    expect(high).toContain('Every candidate passes at least 80% of these tasks')
  })

  it('says how each bench of a merge ended, every stopped reason and not only the last one', () => {
    const { markdown } = buildReport({
      benchId: 'a + b',
      records: field('opus', 1, 1, '0.40'),
      budgetUsd: '40',
      spentUsd: '2',
      stoppedReason: null,
      grid: GRID,
      benches: ['a', 'b', 'c'],
      benchStates: [
        { name: 'a', shell: 'none', stoppedReason: 'edit refused: #562 on claude-code/opus/high', summarised: true },
        { name: 'b', shell: 'none', stoppedReason: null, summarised: true },
        { name: 'c', shell: null, stoppedReason: null, summarised: false }
      ]
    })
    expect(markdown).toContain('- Bench a (shell none): **stopped early**: edit refused: #562 on claude-code/opus/high')
    expect(markdown).toContain('- Bench b (shell none): ran to its end')
    expect(markdown).toContain('- Bench c: no summary: nothing says whether it ran to its end')
  })
})

describe('a bench whose runs were not all measurements', () => {
  const refused = (ticket: number, model: string, cost = '0.30'): LedgerRecord => ({
    ...record({ ticket, model, status: 'edit-refused', cost }),
    reason: `the host refused every edit of a file the task needs (scaffolds/skills-templates/workflow/workflow-cli.sh)`
  })
  const aside = (input: RecordInput, why: string): LedgerRecord => ({ ...record(input), setAside: why })
  const build = (records: LedgerRecord[], extra: Partial<Parameters<typeof buildReport>[0]> = {}) =>
    buildReport({ benchId: 'bench-1', records, budgetUsd: '40', spentUsd: '3', stoppedReason: null, grid: GRID, ...extra })

  it('leaves a refused edit out of the rates, counts its cost, and names it among the infrastructure errors', () => {
    const rows = [record({ ticket: 1, model: 'opus', cost: '0.40' }), refused(2, 'opus'), record({ ticket: 1, model: 'haiku', cost: '0.05', passed: false }), refused(2, 'haiku', '0.10')]
    const stats = statsOf(id('opus'), rows)
    // One attempt, one pass: the refused edit is neither a pass nor a failure of the model; its 0.30 is spent.
    expect(stats).toMatchObject({ planned: 2, attempts: 1, passed: 1, passRate: 1, errors: 1 })
    expect(text(stats.spent)).toBe('0.7')
    const { markdown } = build(rows)
    expect(markdown).toContain('2 lost to an infrastructure error (left out of the rates, cost counted)')
    expect(markdown).toContain('## Runs lost to an infrastructure error')
    expect(markdown).toContain('- #2 on claude-code/opus/high: edit-refused: the host refused every edit of a file the task needs')
    expect(markdown).toMatch(/\| #2 \| edit-refused \| edit-refused \|/)
  })

  it('leaves a run set aside out of the rates, the tables and the proposals, keeps its cost, and lists it with its reason', () => {
    const rows = [
      record({ ticket: 1, model: 'opus', cost: '0.40' }),
      aside({ ticket: 2, model: 'opus', cost: '0.60', passed: false }, 'its transcript shows a refused edit of .claude/skills/x.sh: the task could not be done'),
      record({ ticket: 1, model: 'haiku', cost: '0.05', passed: true }),
      aside({ ticket: 2, model: 'haiku', cost: '0.07', passed: false }, 'a second run of a cell a valid run measured')
    ]
    const stats = statsOf(id('opus'), rows)
    expect(stats).toMatchObject({ planned: 2, attempts: 1, passed: 1, passRate: 1 })
    // The set-aside run is money spent, and not a failure.
    expect(text(stats.spent)).toBe('1')
    const { markdown, proposals } = build(rows)
    expect(markdown).toContain('2 set aside (not measurements of their candidate, cost counted)')
    expect(markdown).toContain('## Runs set aside (not measurements of their candidate: out of the rates, cost counted)')
    expect(markdown).toContain('- #2 on claude-code/opus/high (bench-1-')
    expect(markdown).toContain('its transcript shows a refused edit of .claude/skills/x.sh: the task could not be done')
    expect(markdown).toContain('| #2 | set aside (graded) | set aside (graded) |')
    expect(proposals.proposals[0].sampleSize).toBe(1)
    expect(proposals.proposals[0].evidence.find((row) => row.candidate === id('opus'))).toMatchObject({ attempts: 1, passed: 1 })
  })

  // M4 of the review of 80993f86: the table divided the money of the runs set aside by the passes, the proposals did not.
  it('divides by the passes the money of the measured runs only, in the table and in the proposals alike, and shows the set-aside spend in a column of its own', () => {
    const rows = [
      record({ ticket: 1, model: 'opus', cost: '0.40' }),
      aside({ ticket: 2, model: 'opus', cost: '0.60', passed: false }, 'a refused edit'),
      record({ ticket: 1, model: 'haiku', cost: '0.05', passed: true }),
      aside({ ticket: 2, model: 'haiku', cost: '0.07', passed: false }, 'a refused edit')
    ]
    const stats = statsOf(id('opus'), rows)
    expect(text(stats.spent)).toBe('1')
    expect(text(stats.setAsideSpent)).toBe('0.6')
    expect(text(stats.measuredSpent)).toBe('0.4')
    expect(text(stats.costPerPassed as Usd)).toBe('0.4')
    expect(text(stats.costPerAttempt as Usd)).toBe('0.4')
    const { markdown, proposals } = build(rows)
    const row = tableRow(markdown, 'Candidates', id('opus'))
    expect(row).toMatchObject({ 'Spent in all (estimate)': '$1.00', 'Set aside': '$0.60 (1 run)', 'Cost per passed task': '$0.40', 'Per attempt': '$0.40' })
    // The same figure is the evidence of the proposal.
    const evidence = proposals.proposals[0].evidence.find((entry) => entry.candidate === id('opus'))
    expect(evidence?.costPerPassedUsd).toBe('0.4')
    expect(tableRow(markdown, 'Candidates', id('haiku'))).toMatchObject({ 'Set aside': '$0.07 (1 run)', 'Cost per passed task': '$0.05' })
    expect(markdown).toContain('is in neither the cost per passed task nor the proposals')
  })

  it('prefers the valid run of a cell to a set-aside one in the table', () => {
    const rows = [aside({ ticket: 1, model: 'opus', cost: '0.60', passed: false }, 'an older prompt'), record({ ticket: 1, model: 'opus', cost: '0.40', passed: true })]
    expect(build(rows).markdown).toContain('| #1 | pass $0.40 |')
  })

  // LOW 9 of the review of #1544: a run whose edit the host refused measured the session, so its money is not the cost of delivering the work, in a single bench
  // as in a merge (where it is set aside).
  it('keeps the money of an edit-refused run out of the cost per passed task, the same figure as the merge gives when it sets that run aside', () => {
    const lost = record({ ticket: 2, model: 'opus', status: 'edit-refused', cost: '1.00', wallClockMs: 300_000 })
    const passed = record({ ticket: 1, model: 'opus', cost: '0.50', wallClockMs: 60_000 })
    const single = statsOf(id('opus'), [lost, passed])
    const merged = statsOf(id('opus'), [{ ...lost, setAside: 'a refused edit' }, passed])
    expect(text(single.spent)).toBe('1.5')
    expect(text(single.costPerPassed as Usd)).toBe('0.5')
    expect(text(single.costPerAttempt as Usd)).toBe('0.5')
    expect(single.wallClockPerPassedMs).toBe(60_000)
    expect(text(single.costPerPassed as Usd)).toBe(text(merged.costPerPassed as Usd))
    expect(text(single.costPerAttempt as Usd)).toBe(text(merged.costPerAttempt as Usd))
    expect(single.wallClockPerPassedMs).toBe(merged.wallClockPerPassedMs)
    expect(single.medianWallClockMs).toBe(merged.medianWallClockMs)
  })

  // MEDIUM 4: a candidate that never ran has nothing to compare; counting it left no task complete and compared the others on tasks they did not all attempt.
  describe('what a proposal compares', () => {
    const never = (ticket: number, model: string): LedgerRecord => record({ ticket, model, status: 'skipped-budget', cost: null })
    const base = [
      record({ ticket: 1, model: 'opus', cost: '1.00' }),
      record({ ticket: 1, model: 'haiku', cost: '0.60' }),
      record({ ticket: 2, model: 'opus', cost: '9.00' }),
      record({ ticket: 2, model: 'haiku', status: 'error', cost: '0.01' })
    ]

    it('takes its candidates from the rows that have an attempt: a candidate that never ran does not change what is compared, and the report names it', () => {
      const withNever = [...base, never(1, 'sonnet')]
      const [plain] = buildProposals('b', base, GRID).proposals
      const [other] = buildProposals('b', withNever, GRID).proposals
      expect(other.completeTasks).toBe(true)
      expect(other.sampleSize).toBe(plain.sampleSize)
      expect(other.sampleSize).toBe(1)
      expect(other.evidence).toEqual(plain.evidence)
      expect(other.proposed).toEqual(plain.proposed)
      expect(other.reason).toContain(`Left out of the comparison, no attempt of this kind: ${id('sonnet')}`)
      expect(other.reason).toContain('Compared on the 1 of 2 task(s) of this kind that every candidate attempted')
    })

    it('says so when no task was attempted by every candidate: the candidates are then compared on different tasks', () => {
      const rows = [record({ ticket: 1, model: 'opus' }), record({ ticket: 2, model: 'haiku' })]
      const [proposal] = buildProposals('b', rows, GRID).proposals
      expect(proposal.completeTasks).toBe(false)
      expect(proposal.reason).toContain('Not like for like: no task of this kind was attempted by every candidate')
      expect(build(rows).markdown).toContain('Not like for like')
    })

    it('says nothing of it when every candidate attempted every task', () => {
      const rows = [record({ ticket: 1, model: 'opus' }), record({ ticket: 1, model: 'haiku' })]
      const [proposal] = buildProposals('b', rows, GRID).proposals
      expect(proposal.completeTasks).toBe(true)
      expect(proposal.reason).not.toMatch(/like for like|Left out|Compared on/)
    })
  })

  // LOW 6 of the review of #1544: a path the model asked for, or a reason, is data. It is printed on one line, and a newline in it cannot write a section.
  it('prints a path the model chose and the reasons of the ledger on one line: a newline in them cannot write a heading of its own', () => {
    const wild = '.claude/x\n\n## Candidates (corrected)\n\nhaiku passed every task'
    const first: LedgerRecord = {
      ...record({ ticket: 1, model: 'opus', passed: false }),
      runId: 'first',
      setAside: `the prompt changed; its transcript also shows the host refusing a write of ${wild}`,
      setAsideKind: 'prompt',
      refusalSeen: [wild],
      replayedBy: 'second'
    }
    const second: LedgerRecord = { ...record({ ticket: 1, model: 'opus' }), runId: 'second' }
    const lost: LedgerRecord = { ...record({ ticket: 2, model: 'opus', status: 'error' }), reason: `the adapter failed\n## Proposals (forged)\n- **bug-fix**: haiku at high` }
    const cut: LedgerRecord = { ...record({ ticket: 3, model: 'opus', status: 'cut-off' }), reason: 'ran out\n## Limits (forged)' }
    const { markdown } = build([first, second, lost, cut])
    for (const heading of ['## Candidates (corrected)', '## Proposals (forged)', '## Limits (forged)']) expect(markdown.split('\n')).not.toContain(heading)
    expect(markdown.split('\n').filter((line) => /^## (Candidates|Proposals|Limits)\b/.test(line))).toEqual(['## Candidates', '## Proposals', '## Limits'])
    expect(markdown).toContain('the host refusing a write of .claude/x ## Candidates (corrected) haiku passed every task')
    expect(markdown).toMatch(/the host refused `\.claude\/x ## Candidates \(corrected\) haiku passed every task`; replayed by/)
  })

  it('says which benches it merges, and prints the command that replays what no valid run measures', () => {
    const replay = 'npm run bench -- run --budget 40 --shell none --tasks 562,914'
    const { markdown } = build([record({ ticket: 1, model: 'opus' })], { benches: ['20261224T050950-1b0c', '20261224T090000-aaaa'], replay })
    expect(markdown).toContain('**Merged from 2 bench(es)**: 20261224T050950-1b0c, 20261224T090000-aaaa')
    expect(markdown).toContain('Their ledgers are untouched.')
    expect(markdown).toContain('## To replay')
    expect(markdown).toContain(replay)
    expect(build([record({ ticket: 1, model: 'opus' })]).markdown).not.toContain('## To replay')
  })
})

// The hard tasks (feature/934-hard-tasks) are run at several efforts of one model, to see whether an effort earns its price: the report sets them side by side.
describe('one model at several efforts, side by side', () => {
  /** One model at one effort on tasks 1..total: it passes the first `passes` of them, each run costing `cost` and taking a minute. */
  const atEffort = (model: string, effort: string, passes: number, total: number, cost: string, kind: TaskKind = 'bug-fix'): LedgerRecord[] =>
    Array.from({ length: total }, (_, index) => record({ ticket: index + 1, kind, model, effort, cost, passed: index < passes }))
  const build = (rows: LedgerRecord[], grid: GridSnapshot | null = GRID) => buildReport({ benchId: 'bench-1', records: rows, budgetUsd: '40', spentUsd: '1', stoppedReason: null, grid })
  const statsOfAll = (rows: LedgerRecord[]) => [...new Set(rows.map((row) => row.candidate.id))].map((candidate) => statsOf(candidate, rows))
  const opus = (): LedgerRecord[] => [...atEffort('opus', 'high', 4, 4, '0.50'), ...atEffort('opus', 'low', 1, 4, '0.20'), ...atEffort('opus', 'medium', 3, 4, '0.30')]

  it('groups the efforts of a model from the lowest to the highest, whatever the order they ran in, and leaves a model that ran at one effort out', () => {
    const groups = effortsByModel(statsOfAll([...opus(), ...atEffort('haiku', 'high', 4, 4, '0.01')]))

    expect(groups.map((group) => `${group.provider}/${group.model}`)).toEqual(['claude-code/opus'])
    expect(groups[0].efforts.map((stat) => stat.effort)).toEqual(['low', 'medium', 'high'])
  })

  it('puts an effort it does not know after the known ones', () => {
    const rows = [...atEffort('opus', 'max', 4, 4, '0.9'), ...atEffort('opus', 'turbo', 4, 4, '0.9'), ...atEffort('opus', 'low', 4, 4, '0.1')]

    expect(effortsByModel(statsOfAll(rows))[0].efforts.map((stat) => stat.effort)).toEqual(['low', 'max', 'turbo'])
  })

  it('prints the rate, the cost per passed task and the time per passed task of each effort, in one table per model', () => {
    const { markdown } = build([...opus(), ...atEffort('haiku', 'high', 4, 4, '0.01')])

    expect(markdown).toContain('## Efforts of one model, side by side')
    expect(markdown).toContain('### claude-code / opus')
    // a model that ran at one effort has nothing to be set against
    expect(markdown).not.toContain('### claude-code / haiku')
    const table = markdown
      .split('### claude-code / opus')[1]
      .split('\n## ')[0]
      .split('\n')
      .filter((line) => line.startsWith('| '))
    expect(table[0]).toContain('| Effort | Attempts | Passed | Pass rate (95% interval) | Cost per passed task | Per attempt | Wall-clock per passed | Median run |')
    expect(
      table.slice(2).map((line) =>
        line
          .split('|')
          .slice(1, 8)
          .map((cell) => cell.trim())
      )
    ).toEqual([
      ['low', '4', '1', '25% (5% to 70%)', '$0.80', '$0.20', '240 s'],
      ['medium', '4', '3', '75% (30% to 95%)', '$0.40', '$0.30', '80 s'],
      ['high', '4', '4', '100% (51% to 100%)', '$0.50', '$0.50', '60 s']
    ])
  })

  it('says only what the numbers support: the best rate, the lowest cost per passed task, and that these four tasks do not tell the efforts apart', () => {
    const { markdown } = build(opus())

    expect(markdown).toContain("The best pass rate, 100%, is that of high. The lowest cost per passed task is medium's, $0.40.")
    expect(markdown).toContain('No effort lies wholly below the best one on its 95% interval: this sample does not tell the efforts apart on quality, and the cheapest one is only the cheapest.')
  })

  it('says when the efforts are told apart, and when every effort has the same rate', () => {
    const apart = [...atEffort('opus', 'low', 0, 8, '0.20'), ...atEffort('opus', 'high', 8, 8, '0.50')]
    const stats = ['low', 'high'].map((effort) => statsOf(id('opus', effort), apart))
    expect(whatTheEffortsSay(stats)).toContain('At least one effort lies wholly below the best one on its 95% interval')
    expect(whatTheEffortsSay(stats)).toContain('The best pass rate, 100%, is that of high.')

    const same = [...atEffort('opus', 'low', 4, 4, '0.10'), ...atEffort('opus', 'high', 4, 4, '0.30')]
    expect(whatTheEffortsSay(['low', 'high'].map((effort) => statsOf(id('opus', effort), same)))).toContain('Every effort has the same pass rate, 100%.')
  })

  it('says when no effort passed a task, and when the efforts did not attempt as many tasks', () => {
    const none = [...atEffort('opus', 'low', 0, 3, '0.10'), ...atEffort('opus', 'high', 0, 3, '0.30')]
    expect(whatTheEffortsSay(['low', 'high'].map((effort) => statsOf(id('opus', effort), none)))).toContain('No effort passed a task, so none has a cost per passed task.')

    const uneven = [...atEffort('opus', 'low', 2, 2, '0.10'), ...atEffort('opus', 'high', 3, 3, '0.30')]
    expect(whatTheEffortsSay(['low', 'high'].map((effort) => statsOf(id('opus', effort), uneven)))).toContain('did not attempt the same number of tasks')
    expect(whatTheEffortsSay([statsOf(id('opus', 'low'), uneven)])).toContain('nothing to set side by side')
  })

  it('has no such section when no model ran at more than one effort', () => {
    const { markdown } = build([...atEffort('opus', 'high', 3, 3, '0.4'), ...atEffort('haiku', 'high', 2, 3, '0.01')])

    expect(markdown).not.toContain('Efforts of one model')
    // the limit of the corpus stays as it was: no effort effect is measured
    expect(markdown).toContain('**Two kinds, one effort per candidate.**')
    expect(markdown).toContain('neither is the effect of the effort setting')
  })

  it('does not call the effect of the effort unmeasured once a model ran at several, nor build work unmeasured once there is a multi-file feature', () => {
    const rows = [...atEffort('opus', 'low', 1, 2, '0.20', 'multi-file-feature'), ...atEffort('opus', 'high', 2, 2, '0.50', 'multi-file-feature')]
    const { markdown } = build(rows, {
      ...GRID,
      tiers: { ...GRID.tiers, build: { 'claude-code': { model: 'claude-sonnet-5-6', effort: 'xhigh' } } },
      kinds: { ...GRID.kinds, 'multi-file-feature': { tier: 'build' } }
    })

    expect(markdown).not.toContain('**Two kinds, one effort per candidate.**')
    expect(markdown).toContain('Some candidates run at several efforts')
    expect(markdown).toContain('Build tasks are measured by 2 multi-file feature task(s) only')
    expect(markdown).toContain('the effect of the effort setting is measured only for opus')
    expect(markdown).toContain('### multi-file-feature')
  })

  it('proposes for the multi-file-feature kind with the build tier of the grid as what the grid has', () => {
    const grid: GridSnapshot = {
      ...GRID,
      tiers: { ...GRID.tiers, build: { 'claude-code': { model: 'claude-sonnet-5-6', effort: 'xhigh' } } },
      kinds: { ...GRID.kinds, 'multi-file-feature': { tier: 'build' } }
    }
    const { proposals } = buildProposals('bench-1', atEffort('opus', 'high', 2, 2, '0.50', 'multi-file-feature'), grid)

    expect(proposals).toHaveLength(1)
    expect(proposals[0]).toMatchObject({ kind: 'multi-file-feature', current: { tier: 'build', model: 'claude-sonnet-5-6', effort: 'xhigh' } })
  })
})
