import grid from '../../../harness/routing-grid.json'
import {
  ROUTING_PROVIDERS,
  TASK_KINDS,
  describeEvidence,
  getRoutingGrid,
  isRoutingProvider,
  listTierAssignments,
  parseTaskKind,
  resolveRoute,
  routingOverrideIssues,
  shipsFamilyAliases,
  validateRoutingGrid,
  type RoutingOverrides,
  type RoutingProvider,
  type TaskKind
} from '../../../harness/routing-grid'
import { isFamilyAlias } from '../../../harness/model-versions'

type Fixture = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const clone = (): Fixture => JSON.parse(JSON.stringify(grid))

describe('shipped task-kind allocation grid (#930)', () => {
  it('covers the nine task kinds for every routed provider (AC-1)', () => {
    expect(() => validateRoutingGrid(grid)).not.toThrow()
    expect(Object.keys(grid.kinds)).toEqual([...TASK_KINDS])
    expect(TASK_KINDS).toEqual(['exploration', 'scoped-edit', 'bug-fix', 'multi-file-feature', 'tests', 'review', 'planning', 'terminal-ci', 'prose'])
    for (const kind of TASK_KINDS) for (const provider of ROUTING_PROVIDERS) expect(resolveRoute(kind, provider).source).toBe('shipped')
  })

  it('cites evidence for every entry: measured ones with score and cost, provisional ones without (AC-2)', () => {
    for (const kind of TASK_KINDS) {
      for (const provider of ROUTING_PROVIDERS) {
        const evidence = resolveRoute(kind, provider).evidence!
        expect(evidence.url).toMatch(/^https:\/\//)
        expect(evidence.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
        expect(evidence.source).not.toBe('')
        if (evidence.status === 'measured') {
          expect(typeof evidence.score).toBe('number')
          expect(evidence.costPerTaskUsd).toMatch(/^\d+\.\d+$/)
        } else {
          expect(evidence).toMatchObject({ score: null, costPerTaskUsd: null })
        }
      }
    }
    const measured = TASK_KINDS.filter((kind) => resolveRoute(kind, 'claude-code').evidence!.status === 'measured')
    expect(measured).toEqual(['bug-fix', 'multi-file-feature', 'planning', 'terminal-ci'])
  })

  // FR-AEX-020 AC-2: Sonnet for small edits is the developer's decision, and the entry never passes for a measurement
  it('says that the scoped-edit seed of Claude Code is the developer decision, against NFR-AEX-004, and not a measurement', () => {
    const route = resolveRoute('scoped-edit', 'claude-code')
    expect(route.candidate).toEqual({ id: 'anthropic/claude-code/sonnet/high', model: 'sonnet', effort: 'high' })
    expect(route.evidence).toMatchObject({ status: 'developer-decision', score: null, costPerTaskUsd: null })
    expect(route.evidence).not.toHaveProperty('measuredOn')
    expect(route.evidence!.source).toContain('developer')
    expect(route.evidence!.note).toContain('NFR-AEX-004')
    expect(route.evidence!.note).toContain('until measured')
    expect(describeEvidence(route.evidence!)).toMatch(/^developer decision, not measured: /)
    // It is the only one: every other entry is measured or provisional
    const decided = TASK_KINDS.flatMap((kind) =>
      ROUTING_PROVIDERS.filter((provider) => resolveRoute(kind, provider).evidence!.status === 'developer-decision').map((provider) => `${kind}/${provider}`)
    )
    expect(decided).toEqual(['scoped-edit/claude-code'])
  })

  // FR-AEX-020 AC-3: every Claude Code effort waits for the replay bench, and a measured family keeps its measurement
  it('marks every Claude Code effort provisional with a pointer to the bench, and keeps the measurements', () => {
    for (const kind of TASK_KINDS) expect({ kind, effortProvisional: resolveRoute(kind, 'claude-code').evidence!.effortProvisional }).toEqual({ kind, effortProvisional: '#934' })
    for (const kind of TASK_KINDS) for (const provider of ['codex', 'kimi'] as const) expect(resolveRoute(kind, provider).evidence).not.toHaveProperty('effortProvisional')
    expect(resolveRoute('multi-file-feature', 'claude-code').evidence).toMatchObject({
      status: 'measured',
      score: 53.1,
      costPerTaskUsd: '2.81',
      measuredOn: 'claude-sonnet-5-5',
      effortProvisional: '#934'
    })
  })

  it('words the evidence of a route: a measurement, the bench, a proxy', () => {
    const measured = resolveRoute('multi-file-feature', 'claude-code').evidence!
    expect(describeEvidence(measured)).toBe('measured on claude-sonnet-5-5: CursorBench 4.0, score 53.1, $2.81 per task')
    expect(describeEvidence({ ...measured, measuredBy: 'replay-bench' })).toBe('measured by the replay bench on claude-sonnet-5-5: CursorBench 4.0, score 53.1, $2.81 per task')
    expect(describeEvidence(resolveRoute('prose', 'claude-code').evidence!)).toMatch(/^provisional: /)
  })

  it('accepts a bench measurement only as a measurement of a named version, whose effort is no longer provisional', () => {
    const withEvidence = (change: (evidence: Fixture) => void): Fixture => {
      const data = clone()
      change(data.kinds['bug-fix'].evidence['claude-code'])
      return data
    }
    const benched = (evidence: Fixture) => {
      evidence.measuredBy = 'replay-bench'
      delete evidence.effortProvisional
    }
    expect(() => validateRoutingGrid(withEvidence(benched))).not.toThrow()
    expect(() => validateRoutingGrid(withEvidence((evidence) => (evidence.measuredBy = 'replay-bench')))).toThrow(/no longer provisional/)
    expect(() => validateRoutingGrid(withEvidence((evidence) => (benched(evidence), (evidence.measuredBy = 'a note about the bench'))))).toThrow(/measuredBy/)
    expect(() => validateRoutingGrid(withEvidence((evidence) => (benched(evidence), delete evidence.measuredOn)))).toThrow(/measuredBy/)
    expect(() =>
      validateRoutingGrid(withEvidence((evidence) => (benched(evidence), Object.assign(evidence, { status: 'provisional', score: null, costPerTaskUsd: null }), delete evidence.measuredOn)))
    ).toThrow(/measuredBy/)
    for (const reference of ['934', '#', 'the bench', 934]) expect(() => validateRoutingGrid(withEvidence((evidence) => (evidence.effortProvisional = reference)))).toThrow(/effortProvisional/)
  })

  it('refuses a developer decision that claims a score, a cost or a measured version', () => {
    const decision = (change: (evidence: Fixture) => void): Fixture => {
      const data = clone()
      change(data.kinds['scoped-edit'].evidence['claude-code'])
      return data
    }
    expect(() => validateRoutingGrid(decision((evidence) => (evidence.score = 50)))).toThrow(/developer-decision entry has no score and no cost/)
    expect(() => validateRoutingGrid(decision((evidence) => (evidence.costPerTaskUsd = '0.32')))).toThrow(/developer-decision entry has no score and no cost/)
    expect(() => validateRoutingGrid(decision((evidence) => (evidence.measuredOn = 'claude-sonnet-5-5')))).toThrow(/measuredOn/)
    expect(() => validateRoutingGrid(decision((evidence) => (evidence.status = 'guessed')))).toThrow(/status must be one of/)
  })

  it('seeds the benchmark-backed candidates and never Haiku for terminal work', () => {
    expect(resolveRoute('bug-fix', 'claude-code').candidate).toEqual({ id: 'anthropic/claude-code/opus/medium', model: 'opus', effort: 'medium' })
    expect(resolveRoute('multi-file-feature', 'claude-code').candidate.model).toBe('sonnet')
    expect(resolveRoute('terminal-ci', 'claude-code').candidate).toMatchObject({ model: 'opus', effort: 'xhigh' })
    expect(resolveRoute('planning', 'codex').candidate.id).toBe('openai/codex/gpt-6.1-sol/medium')
    expect(resolveRoute('terminal-ci', 'claude-code', { tiers: { terminal: { 'claude-code': { model: 'claude-haiku-5-5', effort: 'max' } } } }).excluded).toBe(true)
  })

  // #1516 AC-1: a Claude Code candidate names a family, which Claude Code resolves to a version of the family
  describe('Claude Code names a family, never a version (#1516, FR-AEX-016)', () => {
    it('names opus, sonnet or haiku for every tier, and no catalogued version', () => {
      expect(Object.entries(grid.tiers).map(([tier, candidates]) => [tier, candidates['claude-code'].model, candidates['claude-code'].effort])).toEqual([
        ['light', 'haiku', 'medium'],
        ['edit', 'sonnet', 'high'],
        ['build', 'sonnet', 'xhigh'],
        ['fix', 'opus', 'medium'],
        ['plan', 'opus', 'high'],
        ['terminal', 'opus', 'xhigh']
      ])
      for (const candidates of Object.values(grid.tiers)) expect(isFamilyAlias(candidates['claude-code'].model)).toBe(true)
      expect(shipsFamilyAliases('claude-code')).toBe(true)
    })

    it('resolves every task kind to the alias of its tier, with an id that names no version', () => {
      for (const kind of TASK_KINDS) {
        const { candidate } = resolveRoute(kind, 'claude-code')
        expect(isFamilyAlias(candidate.model)).toBe(true)
        expect(candidate.id).toBe(`anthropic/claude-code/${candidate.model}/${candidate.effort}`)
        expect(candidate.id).not.toMatch(/claude-(opus|sonnet|haiku)-\d/)
      }
    })

    it('leaves Codex and Kimi Code on the models they named, byte for byte (AC-2)', () => {
      expect(Object.entries(grid.tiers).map(([tier, candidates]) => [tier, candidates.codex, candidates.kimi])).toEqual([
        ['light', { model: 'gpt-6.1-sol', effort: 'low' }, { model: 'k3', effort: 'low' }],
        ['edit', { model: 'gpt-6.1-sol', effort: 'medium' }, { model: 'k3', effort: 'high' }],
        ['build', { model: 'gpt-6.1-sol', effort: 'medium' }, { model: 'k3.1-pro', effort: 'high' }],
        ['fix', { model: 'gpt-6.1-sol', effort: 'medium' }, { model: 'k3.1-pro', effort: 'high' }],
        ['plan', { model: 'gpt-6.1-sol', effort: 'medium' }, { model: 'k3.1-pro', effort: 'high' }],
        ['terminal', { model: 'gpt-6.1-sol', effort: 'high' }, { model: 'k3.1-pro', effort: 'max' }]
      ])
      expect(shipsFamilyAliases('codex')).toBe(false)
      expect(shipsFamilyAliases('kimi')).toBe(false)
    })

    it('names the family in every exclusion for Claude Code, with the efforts it kept (AC-3)', () => {
      const rules = Object.entries(grid.kinds).flatMap(([kind, entry]) =>
        (entry.excluded as Array<{ provider: string; model: string; efforts?: string[] }>).filter((rule) => rule.provider === 'claude-code').map((rule) => [kind, rule.model, rule.efforts ?? null])
      )
      expect(rules).toEqual([
        ['bug-fix', 'haiku', ['low']],
        ['multi-file-feature', 'haiku', ['low', 'medium']],
        ['terminal-ci', 'haiku', null]
      ])
    })

    it('keeps Haiku off terminal-ci in every form: the alias, a version, a cloud id, a dated snapshot, any case and the older generations of ids', () => {
      for (const model of [
        'haiku',
        'claude-haiku-5-5',
        'claude-haiku-5-6',
        'claude-haiku-9-9',
        'us.anthropic.claude-haiku-5-6-v1:0',
        'claude-haiku-5-5-20261001',
        'HAIKU',
        'Haiku',
        'CLAUDE-HAIKU-5-5',
        'claude-3-5-haiku-20241022',
        'claude-3-haiku-20240307'
      ]) {
        for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
          expect({ model, effort, excluded: resolveRoute('terminal-ci', 'claude-code', { tiers: { terminal: { 'claude-code': { model, effort } } } }).excluded }).toEqual({
            model,
            effort,
            excluded: true
          })
        }
      }
      // Sonnet and Opus are not excluded for it, in any form, nor is the Haiku of another host
      for (const model of ['sonnet', 'SONNET', 'opus', 'claude-sonnet-5-5', 'CLAUDE-OPUS-5-5', 'claude-3-5-sonnet-20241022', 'claude-3-opus-20240229']) {
        expect({ model, excluded: resolveRoute('terminal-ci', 'claude-code', { tiers: { terminal: { 'claude-code': { model, effort: 'xhigh' } } } }).excluded }).toEqual({ model, excluded: false })
      }
      expect(resolveRoute('terminal-ci', 'claude-code').excluded).toBe(false)
    })

    // #1516 point 7: a family alias runs whichever version Claude Code resolves, so the evidence says the version it was measured on and claims no other
    it('says on which version each measured Claude Code entry was measured, and none of a later one', () => {
      const measured = TASK_KINDS.map((kind) => [kind, resolveRoute(kind, 'claude-code').evidence!] as const).filter(([, evidence]) => evidence.status === 'measured')
      expect(measured.map(([kind, evidence]) => [kind, evidence.measuredOn])).toEqual([
        ['bug-fix', 'claude-opus-5-5'],
        ['multi-file-feature', 'claude-sonnet-5-5'],
        ['planning', 'claude-opus-5-5'],
        ['terminal-ci', 'claude-opus-5-5']
      ])
      for (const [, evidence] of measured) expect(JSON.stringify(evidence)).not.toMatch(/5[.-]6/)
      // Nothing is claimed for Codex and Kimi Code: their evidence is exactly what it was
      for (const kind of TASK_KINDS) for (const provider of ['codex', 'kimi'] as const) expect(resolveRoute(kind, provider).evidence).not.toHaveProperty('measuredOn')
    })

    it('refuses a measuredOn that is not a model, or that sits on an entry nothing was measured for', () => {
      const withEvidence = (change: (evidence: Fixture) => void): Fixture => {
        const data = clone()
        change(data.kinds['bug-fix'].evidence['claude-code'])
        return data
      }
      expect(() => validateRoutingGrid(withEvidence((evidence) => (evidence.measuredOn = 'claude-opus-5-5')))).not.toThrow()
      expect(() => validateRoutingGrid(withEvidence((evidence) => (evidence.measuredOn = 'not a model')))).toThrow(/measuredOn/)
      expect(() => validateRoutingGrid(withEvidence((evidence) => (evidence.measuredOn = 5)))).toThrow(/measuredOn/)
      expect(() =>
        validateRoutingGrid(
          withEvidence((evidence) => {
            Object.assign(evidence, { status: 'provisional', score: null, costPerTaskUsd: null })
          })
        )
      ).toThrow(/measuredOn/)
    })

    it('applies the exclusion of a kind to the efforts it names, whatever the version of the family', () => {
      const at = (kind: TaskKind, model: string, effort: 'low' | 'medium' | 'high') =>
        resolveRoute(kind, 'claude-code', { tiers: { light: { 'claude-code': { model, effort } } }, kinds: { [kind]: { tier: 'light' } } }).excluded
      for (const model of ['haiku', 'claude-haiku-5-5', 'claude-haiku-5-6']) {
        expect([at('bug-fix', model, 'low'), at('bug-fix', model, 'medium')]).toEqual([true, false])
        expect([at('multi-file-feature', model, 'low'), at('multi-file-feature', model, 'medium'), at('multi-file-feature', model, 'high')]).toEqual([true, true, false])
      }
    })
  })

  it('returns a copy that cannot change routing', () => {
    const copy = getRoutingGrid()
    copy.tiers.fix['claude-code'].model = 'tampered'
    expect(resolveRoute('bug-fix', 'claude-code').candidate.model).toBe('opus')
  })

  it.each<[string, (data: Fixture) => void]>([
    ['version', (data) => (data.gridVersion = 2)],
    ['unknown root key', (data) => (data.loader = 'https://example.test/grid.json')],
    ['missing kind', (data) => delete data.kinds.prose],
    ['unknown kind', (data) => (data.kinds.deploy = data.kinds.prose)],
    ['undeclared tier', (data) => (data.kinds.prose.tier = 'nowhere')],
    ['tier missing a provider', (data) => delete data.tiers.light.codex],
    ['unknown effort', (data) => (data.tiers.light['claude-code'].effort = 'turbo')],
    ['unsafe model id', (data) => (data.tiers.light['claude-code'].model = '../haiku')],
    ['provisional entry claiming a score', (data) => (data.kinds.prose.evidence['claude-code'].score = 80)],
    ['measured entry without a cost', (data) => (data.kinds['bug-fix'].evidence['claude-code'].costPerTaskUsd = null)],
    ['cost as a float', (data) => (data.kinds['bug-fix'].evidence['claude-code'].costPerTaskUsd = 0.8)],
    ['non-https source', (data) => (data.kinds['bug-fix'].evidence.codex.url = 'http://example.test')],
    ['credential source', (data) => (data.kinds['bug-fix'].evidence.codex.url = 'https://user:secret@example.test')],
    ['bad date', (data) => (data.kinds['bug-fix'].evidence.codex.date = '14/10/2026')],
    ['seed on its own exclusion list', (data) => (data.kinds['terminal-ci'].tier = 'light')],
    ['malformed exclusion', (data) => data.kinds['terminal-ci'].excluded.push({ provider: 'gemini-cli', model: 'x' })]
  ])('rejects a malformed grid: %s', (_, change) => {
    const data = clone()
    change(data)
    expect(() => validateRoutingGrid(data)).toThrow('Invalid routing grid')
  })
})

describe('project routing overrides (#930 AC-3, TC-AEX-008)', () => {
  it('a project override wins for its kind, every other kind still resolves from the shipped grid', () => {
    const overrides: RoutingOverrides = { kinds: { 'scoped-edit': { tier: 'build' } } }
    expect(resolveRoute('scoped-edit', 'claude-code', overrides)).toMatchObject({ tier: 'build', source: 'project', candidate: { model: 'sonnet' }, evidence: null })
    for (const kind of TASK_KINDS.filter((kind) => kind !== 'scoped-edit')) expect(resolveRoute(kind, 'claude-code', overrides).source).toBe('shipped')
  })

  it('lets a project replace one provider of a tier or add its own tier', () => {
    const overrides: RoutingOverrides = {
      kinds: { prose: { tier: 'docs' } },
      tiers: { light: { codex: { model: 'gpt-6-luna', effort: 'max' } }, docs: { 'claude-code': { model: 'claude-sonnet-5-5', effort: 'low' } } }
    }
    expect(resolveRoute('exploration', 'codex', overrides)).toMatchObject({ source: 'project', candidate: { model: 'gpt-6-luna' } })
    expect(resolveRoute('exploration', 'claude-code', overrides)).toMatchObject({ source: 'shipped', candidate: { model: 'haiku' } })
    expect(resolveRoute('prose', 'claude-code', overrides)).toMatchObject({ tier: 'docs', source: 'project' })
    expect(() => resolveRoute('prose', 'codex', overrides)).toThrow("Tier 'docs' has no codex candidate")
  })

  it.each<[unknown, string]>([
    [[], 'routing must be an object'],
    [{ kinds: { deploy: { tier: 'light' } } }, 'is not a task kind'],
    [{ kinds: { prose: { tier: 'nowhere' } } }, 'is neither shipped nor declared'],
    [{ kinds: { prose: 'light' } }, 'must be { tier }'],
    [{ tiers: { light: { gemini: { model: 'x', effort: 'low' } } } }, 'must name candidates'],
    [{ tiers: { light: { codex: { model: 'gpt-6-luna', effort: 'turbo' } } } }, 'effort must be one of'],
    [{ tiers: { Light: { codex: { model: 'gpt-6-luna', effort: 'low' } } } }, 'lowercase identifier'],
    [{ budget: 5 }, 'optional kinds, tiers and adjust']
  ])('reports an invalid override %j', (value, message) => {
    expect(routingOverrideIssues(value).join('\n')).toContain(message)
    expect(() => resolveRoute('prose', 'claude-code', value as RoutingOverrides)).toThrow('Invalid modules.harness.routing')
  })

  it.each<[RoutingProvider, string, boolean]>([
    ['claude-code', 'minimal', false],
    ['claude-code', 'ultra', false],
    ['claude-code', 'max', true],
    ['codex', 'minimal', false],
    ['codex', 'ultra', true]
  ])('accepts a %s override effort %s only when the host can express it: %s (#929)', (provider, effort, ok) => {
    const issues = routingOverrideIssues({ tiers: { light: { [provider]: { model: 'some-model', effort } } } })
    expect(issues.length === 0).toBe(ok)
    if (!ok) expect(issues[0]).toContain(`cannot be expressed by ${provider}`)
  })

  it('groups the resolved kinds by tier, with the kinds each tier does not serve (#929)', () => {
    const tiers = listTierAssignments('claude-code')
    expect(tiers.map((entry) => [entry.tier, entry.kinds])).toEqual([
      ['light', ['exploration', 'prose']],
      ['edit', ['scoped-edit']],
      ['build', ['multi-file-feature', 'tests']],
      ['fix', ['bug-fix', 'review']],
      ['plan', ['planning']],
      ['terminal', ['terminal-ci']]
    ])
    expect(tiers[3]).toMatchObject({ provider: 'claude-code', source: 'shipped', candidate: { model: 'opus', effort: 'medium' }, excludedFor: [] })
    expect(tiers[3].elsewhere).toContainEqual({ kind: 'scoped-edit', tier: 'edit' })
    expect(tiers[3].elsewhere.map((entry) => entry.kind)).not.toContain('bug-fix')
  })

  it('reflects overrides: an emptied tier disappears, a project tier and a replaced candidate are project (#929)', () => {
    const overrides: RoutingOverrides = {
      kinds: { 'terminal-ci': { tier: 'plan' }, prose: { tier: 'docs' } },
      tiers: { light: { codex: { model: 'gpt-6-luna', effort: 'max' } }, docs: { codex: { model: 'gpt-6-luna', effort: 'low' } } }
    }
    const tiers = listTierAssignments('codex', overrides)
    expect(tiers.map((entry) => entry.tier)).toEqual(['light', 'edit', 'build', 'fix', 'plan', 'docs'])
    expect(tiers.find((entry) => entry.tier === 'light')).toMatchObject({ source: 'project', kinds: ['exploration'] })
    expect(tiers.find((entry) => entry.tier === 'plan')).toMatchObject({ source: 'shipped', kinds: ['planning', 'terminal-ci'] })
    expect(tiers.find((entry) => entry.tier === 'docs')).toMatchObject({ source: 'project', kinds: ['prose'] })
    expect(() => listTierAssignments('claude-code', overrides)).toThrow("Tier 'docs' has no claude-code candidate")
  })

  it('names the task kinds when one is unknown', () => {
    expect(parseTaskKind('bug-fix')).toBe('bug-fix')
    expect(() => parseTaskKind('deploy')).toThrow('Task kinds: exploration, scoped-edit')
  })
})

// FR-MAH-021: Kimi Code joins the grid as data, through its profile, and every one of its routes waits for a measurement
describe('Kimi Code in the shipped grid (FR-MAH-021)', () => {
  const SEEDS: [TaskKind, string, string, string][] = [
    ['exploration', 'light', 'k3', 'low'],
    ['scoped-edit', 'edit', 'k3', 'high'],
    ['bug-fix', 'fix', 'k3.1-pro', 'high'],
    ['multi-file-feature', 'build', 'k3.1-pro', 'high'],
    ['tests', 'build', 'k3.1-pro', 'high'],
    ['review', 'fix', 'k3.1-pro', 'high'],
    ['planning', 'plan', 'k3.1-pro', 'high'],
    ['terminal-ci', 'terminal', 'k3.1-pro', 'max'],
    ['prose', 'light', 'k3', 'low']
  ]

  it('is a routed provider that the grid is validated against', () => {
    expect(ROUTING_PROVIDERS).toContain('kimi')
    expect(isRoutingProvider('kimi')).toBe(true)
    expect(Object.keys(grid.tiers.light)).toEqual(['claude-code', 'codex', 'kimi'])
    const data = clone()
    delete data.tiers.light.kimi
    expect(() => validateRoutingGrid(data)).toThrow('Invalid routing grid')
    const withoutEvidence = clone()
    delete withoutEvidence.kinds.prose.evidence.kimi
    expect(() => validateRoutingGrid(withoutEvidence)).toThrow('Invalid routing grid')
  })

  it.each(SEEDS)('routes %s to the %s tier: %s at %s effort, a moonshot/kimi candidate', (kind, tier, model, effort) => {
    expect(resolveRoute(kind, 'kimi')).toMatchObject({
      kind,
      provider: 'kimi',
      tier,
      source: 'shipped',
      excluded: false,
      candidate: { id: `moonshot/kimi/${model}/${effort}`, model, effort }
    })
  })

  it('has no measurement for any kind: every route is provisional, with no score and no cost, and says so', () => {
    for (const kind of TASK_KINDS) {
      const evidence = resolveRoute(kind, 'kimi').evidence!
      expect(evidence).toMatchObject({ status: 'provisional', score: null, costPerTaskUsd: null })
      expect(evidence.note).toContain('No Kimi measurement exists yet')
      expect(evidence.note).toContain('highspeed aliases are not used: they bill twice')
      expect(evidence.url).toMatch(/^https:\/\//)
    }
  })

  it('never seeds a highspeed alias, whatever the tier', () => {
    for (const candidates of Object.values(grid.tiers)) expect(candidates.kimi.model).not.toMatch(/highspeed/i)
  })

  it('leaves the routes of Claude Code and Codex where they were', () => {
    // Claude Code names the family of the model it named (#1516): the evidence of the route is the one it was
    expect(resolveRoute('bug-fix', 'claude-code').candidate.id).toBe('anthropic/claude-code/opus/medium')
    expect(resolveRoute('bug-fix', 'codex').candidate.id).toBe('openai/codex/gpt-6.1-sol/medium')
    expect(resolveRoute('bug-fix', 'claude-code').evidence!.status).toBe('measured')
  })

  it.each(['low', 'high', 'max'])('accepts a project override of a Kimi tier at the effort %s, the three it can express', (effort) => {
    expect(routingOverrideIssues({ tiers: { light: { kimi: { model: 'k3', effort } } } })).toEqual([])
  })

  it.each(['minimal', 'medium', 'xhigh', 'ultra'])('refuses a project override of a Kimi tier at the effort %s, which Kimi cannot express', (effort) => {
    const issues = routingOverrideIssues({ tiers: { light: { kimi: { model: 'k3', effort } } } })
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain(`routing.tiers.light.kimi.effort '${effort}' cannot be expressed by kimi (low, high, max)`)
    expect(() => resolveRoute('prose', 'kimi', { tiers: { light: { kimi: { model: 'k3', effort } } } } as RoutingOverrides)).toThrow('Invalid modules.harness.routing')
  })

  it('lets a project replace a Kimi tier, and then no longer claims the shipped evidence', () => {
    const overrides: RoutingOverrides = { tiers: { light: { kimi: { model: 'k3.1-pro', effort: 'max' } } } }
    expect(resolveRoute('exploration', 'kimi', overrides)).toMatchObject({ source: 'project', candidate: { id: 'moonshot/kimi/k3.1-pro/max' }, evidence: null })
    expect(resolveRoute('exploration', 'codex', overrides).source).toBe('shipped')
  })

  it('groups the kinds Kimi serves by tier, as it does for the other hosts', () => {
    expect(listTierAssignments('kimi').map((entry) => [entry.tier, entry.candidate.model, entry.candidate.effort, entry.kinds])).toEqual([
      ['light', 'k3', 'low', ['exploration', 'prose']],
      ['edit', 'k3', 'high', ['scoped-edit']],
      ['build', 'k3.1-pro', 'high', ['multi-file-feature', 'tests']],
      ['fix', 'k3.1-pro', 'high', ['bug-fix', 'review']],
      ['plan', 'k3.1-pro', 'high', ['planning']],
      ['terminal', 'k3.1-pro', 'max', ['terminal-ci']]
    ])
  })
})
