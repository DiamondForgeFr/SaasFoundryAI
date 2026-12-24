import grid from '../../../harness/routing-grid.json'
import { REPLAY_BENCH, TASK_KINDS, resolveRoute, validateRoutingGrid, type TaskKind } from '../../../harness/routing-grid'
import { familyOf } from '../../../harness/model-versions'

type Fixture = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const clone = (): Fixture => JSON.parse(JSON.stringify(grid))

/** FR-AEX-020: Opus thinks, Sonnet executes. The Claude Code family of each kind whose role the developer decided. */
const ROLE_FAMILY: [TaskKind, 'opus' | 'sonnet'][] = [
  ['planning', 'opus'],
  ['review', 'opus'],
  ['scoped-edit', 'sonnet'],
  ['multi-file-feature', 'sonnet'],
  ['tests', 'sonnet']
]

/**
 * The kinds that run outside the family of their role with nothing to justify it. One thing justifies a departure: a Claude Code evidence entry
 * of that kind that the replay bench measured (`measuredBy`), on a version of the family the kind now runs. A note that mentions the bench, an
 * external benchmark, a developer decision or a measurement of another family justify nothing.
 */
function unjustifiedDepartures(data: Fixture): TaskKind[] {
  return ROLE_FAMILY.flatMap(([kind, family]) => {
    const entry = data.kinds[kind]
    const model: string = data.tiers[entry.tier]['claude-code'].model
    if (familyOf(model) === family) return []
    const evidence = entry.evidence['claude-code']
    const justified = evidence.status === 'measured' && evidence.measuredBy === REPLAY_BENCH && familyOf(evidence.measuredOn) === familyOf(model)
    return justified ? [] : [kind]
  })
}

/** What the replay bench would write on a kind it measured on `model`: its effort is then measured too. */
const benchMeasurement = (model: string): Fixture => ({
  status: 'measured',
  source: 'Replay bench',
  url: 'https://example.test/bench',
  date: '2027-01-01',
  score: 90,
  costPerTaskUsd: '1.00',
  note: 'Fixture.',
  measuredOn: model,
  measuredBy: REPLAY_BENCH
})

/** A copy of the shipped grid with one change, which the loader accepts: the loader is not what holds the split. */
function mutated(change: (data: Fixture) => void): Fixture {
  const data = clone()
  change(data)
  expect(() => validateRoutingGrid(data)).not.toThrow()
  return data
}

const tierModel = (tier: string, model: string) => (data: Fixture) => (data.tiers[tier]['claude-code'].model = model)
const kindTier = (kind: TaskKind, tier: string) => (data: Fixture) => (data.kinds[kind].tier = tier)

describe('the shipped allocation: Opus thinks, Sonnet executes (FR-AEX-020, #1520)', () => {
  it('keeps every thinking kind on opus and every executing kind on sonnet, unless the replay bench measured otherwise', () => {
    expect(unjustifiedDepartures(grid as Fixture)).toEqual([])
  })

  it('routes each kind to the family shipped today, the open ones to the family they had', () => {
    expect(Object.fromEntries(TASK_KINDS.map((kind) => [kind, resolveRoute(kind, 'claude-code').candidate.model]))).toEqual({
      exploration: 'haiku',
      'scoped-edit': 'sonnet',
      'bug-fix': 'opus',
      'multi-file-feature': 'sonnet',
      tests: 'sonnet',
      review: 'opus',
      planning: 'opus',
      'terminal-ci': 'opus',
      prose: 'haiku'
    })
  })

  it.each<[string, (data: Fixture) => void, TaskKind[]]>([
    ['planning moves to the build tier', kindTier('planning', 'build'), ['planning']],
    ['review moves to the build tier', kindTier('review', 'build'), ['review']],
    ['the plan tier names sonnet', tierModel('plan', 'sonnet'), ['planning']],
    ['the fix tier names sonnet', tierModel('fix', 'sonnet'), ['review']],
    ['scoped-edit moves to the light tier, on haiku', kindTier('scoped-edit', 'light'), ['scoped-edit']],
    ['the edit tier goes back to haiku, the seed of before', tierModel('edit', 'haiku'), ['scoped-edit']],
    ['the edit tier pins a haiku version', tierModel('edit', 'claude-haiku-5-5'), ['scoped-edit']],
    ['multi-file-feature moves to the fix tier', kindTier('multi-file-feature', 'fix'), ['multi-file-feature']],
    ['tests moves to the light tier', kindTier('tests', 'light'), ['tests']],
    ['the build tier names opus', tierModel('build', 'opus'), ['multi-file-feature', 'tests']]
  ])('fails when %s', (_, change, kinds) => {
    expect(unjustifiedDepartures(mutated(change))).toEqual(kinds)
  })

  // The departure used below: scoped-edit back on haiku, with another evidence on the kind
  const onHaiku = (evidence: (current: Fixture) => Fixture) =>
    mutated((data) => {
      tierModel('edit', 'haiku')(data)
      data.kinds['scoped-edit'].evidence['claude-code'] = evidence(data.kinds['scoped-edit'].evidence['claude-code'])
    })

  it.each<[string, (current: Fixture) => Fixture]>([
    ['the developer decision it shipped with', (current) => current],
    ['a note that says the replay bench agrees', (current) => ({ ...current, status: 'provisional', note: 'The replay bench (#934) found Haiku good enough.' })],
    ['an external benchmark of the new family', () => ({ ...benchMeasurement('claude-haiku-5-5'), measuredBy: undefined })],
    ['a bench measurement of another family', () => benchMeasurement('claude-sonnet-5-5')]
  ])('is not justified by %s', (_, evidence) => {
    const data = onHaiku((current) => JSON.parse(JSON.stringify(evidence(current))))
    expect(unjustifiedDepartures(data)).toEqual(['scoped-edit'])
  })

  it('is justified by a replay bench measurement of the family the kind moves to, for that kind alone', () => {
    expect(unjustifiedDepartures(onHaiku(() => benchMeasurement('claude-haiku-5-5')))).toEqual([])
    // build serves two kinds: measuring one does not move the other
    const build = mutated((data) => {
      tierModel('build', 'opus')(data)
      data.kinds['multi-file-feature'].evidence['claude-code'] = benchMeasurement('claude-opus-5-5')
    })
    expect(unjustifiedDepartures(build)).toEqual(['tests'])
  })
})
