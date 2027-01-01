import grid from '../../../harness/routing-grid.json'
import { ROUTING_PROVIDERS, TASK_KINDS, TIER_LADDER, resolveRoute, validateRoutingGrid, type RoutingProvider, type TaskKind } from '../../../harness/routing-grid'
import { ladderRungs, nextRung } from '../../../harness/routing-adjust'
import { familyOf } from '../../../harness/model-versions'

type Fixture = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const clone = (): Fixture => JSON.parse(JSON.stringify(grid))

/** FR-AEX-020: the Claude Code family of each kind whose role the developer decided. */
const ROLE_FAMILY: [TaskKind, 'opus' | 'sonnet'][] = [
  ['planning', 'opus'],
  ['review', 'opus'],
  ['scoped-edit', 'sonnet'],
  ['multi-file-feature', 'sonnet'],
  ['tests', 'sonnet']
]

const modelOf = (data: Fixture, kind: TaskKind): string => data.tiers[data.kinds[kind].tier]['claude-code'].model

/** A Claude Code entry that carries a figure of the family the kind runs: the only thing that speaks for a candidate. */
const speaksFor = (data: Fixture, kind: TaskKind): boolean => {
  const evidence = data.kinds[kind].evidence['claude-code']
  return evidence.status === 'measured' && familyOf(evidence.measuredOn ?? '') === familyOf(modelOf(data, kind))
}

/**
 * The kinds that run outside the family of their role with nothing to justify it. One thing justifies a departure: a Claude Code evidence entry
 * of that kind that is `measured`, on a version of the family the kind now runs. A provisional entry, a note, or a measurement of another family
 * justify nothing.
 */
const unjustifiedDepartures = (data: Fixture): TaskKind[] => ROLE_FAMILY.filter(([kind, family]) => familyOf(modelOf(data, kind)) !== family && !speaksFor(data, kind)).map(([kind]) => kind)

const measurement = (model: string): Fixture => ({
  status: 'measured',
  source: 'Fixture benchmark',
  url: 'https://example.test/benchmark',
  date: '2027-01-01',
  score: 90,
  costPerTaskUsd: '1.00',
  note: 'Fixture.',
  measuredOn: model
})

const provisional = (note: string): Fixture => ({ status: 'provisional', source: 'Fixture', url: 'https://example.test/proxy', date: '2027-01-01', score: null, costPerTaskUsd: null, note })

/** A copy of the shipped grid with one change, which the loader accepts: the loader is not what holds the split. */
function mutated(change: (data: Fixture) => void): Fixture {
  const data = clone()
  change(data)
  expect(() => validateRoutingGrid(data)).not.toThrow()
  return data
}

const tierModel = (tier: string, model: string) => (data: Fixture) => (data.tiers[tier]['claude-code'].model = model)
const kindTier = (kind: TaskKind, tier: string) => (data: Fixture) => (data.kinds[kind].tier = tier)
const kindEvidence = (kind: TaskKind, evidence: Fixture) => (data: Fixture) => (data.kinds[kind].evidence['claude-code'] = evidence)

describe('the shipped allocation and the role of each kind (FR-AEX-020, #1520)', () => {
  it('ships each kind on its candidate, with the figures that candidate was measured with', () => {
    const shipped = TASK_KINDS.map((kind) => {
      const { candidate, evidence } = resolveRoute(kind, 'claude-code')
      const figures = evidence!.status === 'measured' ? `${evidence!.measuredOn} ${evidence!.score} $${evidence!.costPerTaskUsd}` : 'provisional'
      return [kind, `${candidate.model} ${candidate.effort}`, figures]
    })
    expect(shipped).toEqual([
      ['exploration', 'haiku medium', 'provisional'],
      ['scoped-edit', 'sonnet medium', 'claude-sonnet-5-6 51.1 $0.92'],
      ['bug-fix', 'opus medium', 'claude-opus-5-5 54.6 $0.80'],
      ['multi-file-feature', 'opus low', 'claude-opus-5-6 58.9 $2.27'],
      ['tests', 'opus low', 'claude-opus-5-6 58.9 $2.27'],
      ['review', 'opus medium', 'provisional'],
      ['planning', 'opus high', 'claude-opus-5-5 54 $1.82'],
      ['terminal-ci', 'opus high', 'provisional'],
      ['prose', 'haiku medium', 'provisional']
    ])
  })

  // The source has no task of these two kinds: their figure is a general one, and every place that shows the source says so
  it('names a figure an approximation where the source has no task of the kind, and the rule says it', () => {
    const source = (kind: TaskKind) => resolveRoute(kind, 'claude-code').evidence!.source
    expect([source('scoped-edit'), source('tests')]).toEqual(Array(2).fill('CursorBench 4.1 (general coding tasks, an approximation)'))
    expect(source('multi-file-feature')).toBe('CursorBench 4.1 (multi-file tasks)')
    expect(grid.rule).toContain('the figure is one of general coding tasks, used as an approximation')
  })

  it('lets a measured Claude Code figure speak only for the family its kind runs', () => {
    const measured = TASK_KINDS.filter((kind) => resolveRoute(kind, 'claude-code').evidence!.status === 'measured')
    expect(measured.filter((kind) => !speaksFor(grid as Fixture, kind))).toEqual([])
  })

  it('keeps every thinking and executing kind on the family of its role, unless a measurement of the kind justifies another', () => {
    expect(unjustifiedDepartures(grid as Fixture)).toEqual([])
  })

  it('ships two departures, each resting on its own measurement: features and tests run on opus', () => {
    expect(ROLE_FAMILY.filter(([kind, family]) => familyOf(modelOf(grid as Fixture, kind)) !== family).map(([kind]) => kind)).toEqual(['multi-file-feature', 'tests'])
  })

  it.each<[string, (data: Fixture) => void, TaskKind[]]>([
    ['planning moves to the edit tier, on sonnet', kindTier('planning', 'edit'), ['planning']],
    ['review moves to the light tier, on haiku', kindTier('review', 'light'), ['review']],
    ['the plan tier names sonnet', tierModel('plan', 'sonnet'), ['planning']],
    ['the fix tier names sonnet', tierModel('fix', 'sonnet'), ['review']],
    ['scoped-edit moves to the light tier, on haiku', kindTier('scoped-edit', 'light'), ['scoped-edit']],
    ['scoped-edit moves to the build tier, on opus, with a figure of sonnet', kindTier('scoped-edit', 'build'), ['scoped-edit']],
    ['the edit tier goes back to haiku, the seed of before', tierModel('edit', 'haiku'), ['scoped-edit']],
    ['the edit tier pins a haiku version', tierModel('edit', 'claude-haiku-5-5'), ['scoped-edit']],
    ['tests moves to the light tier', kindTier('tests', 'light'), ['tests']],
    ['multi-file-feature loses its measurement', kindEvidence('multi-file-feature', provisional('Opus was chosen.')), ['multi-file-feature']],
    ['the figure of tests is one of sonnet', kindEvidence('tests', measurement('claude-sonnet-5-6')), ['tests']]
  ])('fails when %s', (_, change, kinds) => {
    expect(unjustifiedDepartures(mutated(change))).toEqual(kinds)
  })

  // The departure used below: scoped-edit back on haiku, with another evidence on the kind
  const onHaiku = (evidence?: Fixture) =>
    mutated((data) => {
      tierModel('edit', 'haiku')(data)
      if (evidence) kindEvidence('scoped-edit', evidence)(data)
    })

  it.each<[string, Fixture | undefined]>([
    ['the measurement of sonnet it shipped with', undefined],
    ['a provisional entry that argues for haiku', provisional('Haiku is good enough for small edits.')],
    ['a measurement of opus', measurement('claude-opus-5-6')]
  ])('is not justified by %s', (_, evidence) => {
    expect(unjustifiedDepartures(onHaiku(evidence))).toEqual(['scoped-edit'])
  })

  it('is justified by a measured entry of the family the kind moves to', () => {
    expect(unjustifiedDepartures(onHaiku(measurement('claude-haiku-5-5')))).toEqual([])
  })
})

/** How strong a shipped candidate is: the model first, the effort of one model second. */
const MODEL_RANK: Record<string, number> = { haiku: 0, sonnet: 1, opus: 2, 'gpt-6.1-sol': 0, k3: 0, 'k3.1-pro': 1 }
const EFFORT_RANK = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const strength = (provider: RoutingProvider, tier: string): number => {
  const { model, effort } = grid.tiers[tier as keyof typeof grid.tiers][provider]
  return MODEL_RANK[model] * 10 + EFFORT_RANK.indexOf(effort)
}

// An escalation goes one rung up the ladder, so the order the grid declares its tiers in has to be an order of strength
describe('the shipped ladder (FR-AEX-014, #1520)', () => {
  it.each(ROUTING_PROVIDERS)('never orders a weaker %s candidate above a stronger one', (provider) => {
    const strengths = TIER_LADDER.map((tier) => strength(provider, tier))
    expect(strengths).toEqual([...strengths].sort((left, right) => left - right))
  })

  it.each(ROUTING_PROVIDERS)('escalates every %s route to a strictly stronger candidate, or nowhere', (provider) => {
    for (const kind of TASK_KINDS)
      for (const tier of TIER_LADDER) {
        const up = nextRung('up', tier, kind, provider, undefined)
        if (up) expect({ kind, tier, stronger: strength(provider, up.tier) > strength(provider, tier) }).toEqual({ kind, tier, stronger: true })
      }
  })

  it('climbs Claude Code from haiku to opus high, the terminal tier being the candidate of the plan tier', () => {
    expect(ladderRungs('exploration', 'claude-code', undefined).map((rung) => `${rung.tier} ${rung.id}`)).toEqual([
      'light haiku/medium',
      'edit sonnet/medium',
      'build opus/low',
      'fix opus/medium',
      'plan opus/high'
    ])
    // One candidate under two names: nothing is above it, from either, and a descent from terminal work goes to the fix tier
    expect(nextRung('up', 'plan', 'planning', 'claude-code', undefined)).toBeUndefined()
    expect(nextRung('up', 'terminal', 'terminal-ci', 'claude-code', undefined)).toBeUndefined()
    expect(nextRung('down', 'terminal', 'terminal-ci', 'claude-code', undefined)).toMatchObject({ tier: 'fix' })
  })
})
