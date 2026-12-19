import { CI_KIND_LABELS, CI_KINDS, diffPlacement, nextCiBlock, planFixedPolicy, readCiPlacement, resolvePlacement, type PlacedKind, type PlacementConstraint } from '../../../ci/placement'

// #1415 (FR-CIP-001, AC-2) — the placement a policy gives, the difference with the placement before it, and the seam the hard constraints of #1416
// plug into: one function resolves where a kind runs and why.

const manifest = (ci?: unknown) => ({ version: '1.6.0', structure: 'cli', projectName: 'p', ...(ci === undefined ? {} : { ci }) })
const machine = (label: string) => ({ label, platform: 'macos', trusted: true })
const placed = (kind: PlacedKind['kind'], resource: string | null): PlacedKind => ({ kind, label: CI_KIND_LABELS[kind], resource, reason: { type: 'policy', detail: 'fixed on x' } })

describe('planFixedPolicy', () => {
  const reading = readCiPlacement(manifest({ resources: { machines: [machine('mac-mini')] } }))

  it.each(['github', 'local', 'mac-mini'])('puts every kind on %s, as a policy that names it', (resource) => {
    const plan = planFixedPolicy(reading, resource)
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.policy).toEqual({ mode: 'fixed', resource })
    expect(plan.placement).toEqual({ agentTests: resource, prReady: resource, nightly: resource, release: resource })
    expect(plan.kinds.map((one) => [one.kind, one.resource, one.reason])).toEqual(CI_KINDS.map((kind) => [kind, resource, { type: 'policy', detail: `fixed on ${resource}` }]))
  })

  it('says which kinds move and which stay, against the placement before', () => {
    const plan = planFixedPolicy(reading, 'github')
    if (!plan.ok) throw new Error('unexpected')
    expect(plan.changes).toEqual([
      { kind: 'agentTests', label: 'agent tests while coding', from: 'local', to: 'github', changed: true },
      { kind: 'prReady', label: 'pull-request-ready check', from: 'local', to: 'github', changed: true },
      { kind: 'nightly', label: 'nightly full suites', from: 'github', to: 'github', changed: false },
      { kind: 'release', label: 'release builds', from: 'github', to: 'github', changed: false }
    ])
  })

  it('moves nothing when the placement already is the policy', () => {
    const onGithub = readCiPlacement(manifest({ policy: { mode: 'fixed', resource: 'github' }, placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' } }))
    const plan = planFixedPolicy(onGithub, 'github')
    if (!plan.ok) throw new Error('unexpected')
    expect(plan.changes.every((change) => !change.changed)).toBe(true)
  })

  it.each(['gpu-box', 'GitHub', 'Local', '', 'github ', 'mac-mini2'])('refuses %p: it is not a declared resource, and lists the declared ones', (resource) => {
    expect(planFixedPolicy(reading, resource)).toEqual({ ok: false, reason: 'undeclared', declared: ['github', 'local', 'mac-mini'] })
  })

  it('refuses a machine the manifest does not declare, even when the overflow names it', () => {
    const plan = planFixedPolicy(readCiPlacement(manifest({ overflow: { to: 'mac-mini', when: 'loaded' } })), 'mac-mini')
    expect(plan).toEqual({ ok: false, reason: 'undeclared', declared: ['github', 'local'] })
  })
})

describe('nextCiBlock', () => {
  const planOn = (ci: unknown, resource: string) => {
    const plan = planFixedPolicy(readCiPlacement(manifest(ci)), resource)
    if (!plan.ok) throw new Error('unexpected')
    return plan
  }

  it('adds the default resources, the policy and the placement to a project that has no ci block', () => {
    expect(nextCiBlock(undefined, planOn(undefined, 'github'))).toEqual({
      resources: { github: {}, local: {} },
      policy: { mode: 'fixed', resource: 'github' },
      placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' }
    })
  })

  it('keeps the resources as recorded, the overflow, and every key of the block that a later release adds', () => {
    const ci = { resources: { github: { plan: 'free' }, machines: [machine('mac-mini')] }, overflow: { to: 'mac-mini', when: 'loaded' }, futureKey: { a: 1 } }
    const next = nextCiBlock(ci, planOn(ci, 'mac-mini'))
    expect(next.resources).toEqual(ci.resources)
    expect(next.overflow).toEqual(ci.overflow)
    expect(next.futureKey).toEqual({ a: 1 })
    expect(next.policy).toEqual({ mode: 'fixed', resource: 'mac-mini' })
  })

  it('replaces the policy and the placement that were recorded, and keeps the order of the keys', () => {
    const ci = { resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: { agentTests: 'local' }, overflow: { to: 'github', when: 'loaded' } }
    const next = nextCiBlock(ci, planOn(ci, 'local'))
    expect(Object.keys(next)).toEqual(['resources', 'policy', 'placement', 'overflow'])
    expect(next.placement).toEqual({ agentTests: 'local', prReady: 'local', nightly: 'local', release: 'local' })
  })

  it('does not change the block it was given', () => {
    const ci = { policy: { mode: 'fixed' } }
    const before = JSON.stringify(ci)
    nextCiBlock(ci, planOn(ci, 'github'))
    expect(JSON.stringify(ci)).toBe(before)
  })
})

describe('diffPlacement', () => {
  it('compares kind by kind, in order, whatever the order of the two lists', () => {
    const before = [placed('release', 'github'), placed('agentTests', 'local')]
    const after = [placed('agentTests', 'github'), placed('release', 'github')]
    expect(diffPlacement(before, after).map((change) => [change.kind, change.from, change.to, change.changed])).toEqual([
      ['agentTests', 'local', 'github', true],
      ['prReady', null, null, false],
      ['nightly', null, null, false],
      ['release', 'github', 'github', false]
    ])
  })

  it('counts a kind that no resource can take as a change from where it ran', () => {
    expect(diffPlacement([placed('prReady', 'local')], [placed('prReady', null)]).find((change) => change.kind === 'prReady')).toEqual({
      kind: 'prReady',
      label: 'pull-request-ready check',
      from: 'local',
      to: null,
      changed: true
    })
  })
})

// The seam of #1416: a constraint moves a kind, and its reason shows
describe('resolvePlacement', () => {
  const wanted = CI_KINDS.map((kind) => placed(kind, 'local'))
  const toGithub = (kinds: PlacedKind['kind'][]): PlacementConstraint => ({
    id: 'secrets-stay-on-trusted',
    apply: (kind, resource) => (kinds.includes(kind) && resource === 'local' ? { resource: 'github', reason: 'a release needs secrets' } : undefined)
  })

  it('returns the wanted placement untouched when there is no constraint', () => {
    expect(resolvePlacement(wanted)).toEqual(wanted)
    expect(resolvePlacement(wanted, {}, [])).toEqual(wanted)
  })

  it('moves the kind a constraint concerns, and gives its reason; the others stay', () => {
    const resolved = resolvePlacement(wanted, {}, [toGithub(['release'])])
    expect(resolved.find((one) => one.kind === 'release')).toEqual({ kind: 'release', label: 'release builds', resource: 'github', reason: { type: 'constraint', detail: 'a release needs secrets' } })
    expect(resolved.filter((one) => one.kind !== 'release')).toEqual(wanted.filter((one) => one.kind !== 'release'))
  })

  it('says a kind is unplaced when a constraint leaves it no resource, and stops asking the constraints after it', () => {
    const none: PlacementConstraint = { id: 'none', apply: () => ({ resource: null, reason: 'no resource is trusted' }) }
    const never = jest.fn()
    const resolved = resolvePlacement(wanted.slice(0, 1), {}, [none, { id: 'after', apply: never }])
    expect(resolved[0]).toEqual({ ...wanted[0], resource: null, reason: { type: 'unplaced', detail: 'no resource is trusted' } })
    expect(never).not.toHaveBeenCalled()
  })

  it('hands the constraint the context, and applies the constraints in order', () => {
    const seen: unknown[] = []
    const first: PlacementConstraint = { id: 'first', apply: (kind, resource, context) => (seen.push(context), { resource: 'github', reason: 'first' }) }
    const second: PlacementConstraint = { id: 'second', apply: (_kind, resource) => (seen.push(resource), undefined) }
    const [one] = resolvePlacement(wanted.slice(0, 1), { visibility: 'public', isForkPr: true }, [first, second])
    expect(seen).toEqual([{ visibility: 'public', isForkPr: true }, 'github'])
    expect(one.reason).toEqual({ type: 'constraint', detail: 'first' })
  })

  it('leaves a kind alone when the constraint confirms the resource it is on', () => {
    const confirm: PlacementConstraint = { id: 'confirm', apply: (_kind, resource) => ({ resource, reason: 'fine' }) }
    expect(resolvePlacement(wanted, {}, [confirm])).toEqual(wanted)
  })

  it('applies to a policy: planFixedPolicy writes where the constraint put the kind, and shows why', () => {
    const plan = planFixedPolicy(readCiPlacement(manifest()), 'local', {}, [toGithub(['release', 'nightly'])])
    if (!plan.ok) throw new Error('unexpected')
    expect(plan.placement).toEqual({ agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' })
    expect(plan.kinds.filter((one) => one.reason.type === 'constraint').map((one) => one.kind)).toEqual(['nightly', 'release'])
  })
})
