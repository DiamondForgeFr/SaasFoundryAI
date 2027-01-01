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

// The seam of #1416: a constraint is a predicate, and one search puts a kind where every constraint is satisfied; the reason shows
describe('resolvePlacement', () => {
  const wanted = CI_KINDS.map((kind) => placed(kind, 'local'))
  const machines = (...labels: string[]) => ({ github: {}, machines: labels.map((label) => ({ label, platform: 'macos' as const, trusted: true })), source: 'manifest' as const, issues: [] })
  /** `release` may not stay on this computer: only a resource named in `ok` satisfies it. */
  const only = (id: string, ok: string[], kinds: PlacedKind['kind'][] = ['release']): PlacementConstraint => ({
    id,
    check: (kind, resource) => (kinds.includes(kind) ? (ok.includes(resource) ? { ok: true } : { ok: false, reason: `${id} refuses ${resource}` }) : undefined)
  })

  it('returns the wanted placement untouched when there is no constraint', () => {
    expect(resolvePlacement(wanted)).toEqual(wanted)
    expect(resolvePlacement(wanted, {}, [])).toEqual(wanted)
  })

  it('moves the kind a constraint refuses to the first resource that satisfies it, and gives its reason; the others stay', () => {
    const resolved = resolvePlacement(wanted, { resources: machines('box') }, [only('on-box', ['box'])])
    expect(resolved.find((one) => one.kind === 'release')).toEqual({
      kind: 'release',
      label: 'release builds',
      resource: 'box',
      reason: { type: 'constraint', detail: 'on-box: on-box refuses local; moved from local' }
    })
    expect(resolved.filter((one) => one.kind !== 'release')).toEqual(wanted.filter((one) => one.kind !== 'release'))
  })

  it('looks at the declared machines in the order declared, then GitHub, and never at this computer', () => {
    const refuseLocal: PlacementConstraint = { id: 'not-here', check: (_kind, resource) => (resource === 'local' ? { ok: false, reason: 'not here' } : { ok: true }) }
    const resolve = (...labels: string[]) =>
      resolvePlacement([placed('release', 'github')], { resources: machines(...labels) }, [
        { id: 'not-github', check: (_k, resource) => (resource === 'github' ? { ok: false, reason: 'no' } : { ok: true }) },
        refuseLocal
      ])
    expect(resolve('b', 'a')[0].resource).toBe('b')
    expect(resolve('a', 'b')[0].resource).toBe('a')
    // with nothing declared, the only other candidate is GitHub, which the first constraint refuses: this computer is never one
    expect(resolve()[0]).toMatchObject({ resource: null, reason: { type: 'unplaced' } })
  })

  it('never moves a kind, for a constraint, onto a resource that breaks another one', () => {
    // the sequential seam of #1415 moved the kind for the first constraint to `a`, which the second constraint refuses
    const resolved = resolvePlacement([placed('release', 'local')], { resources: machines('a', 'b') }, [only('first', ['a', 'b']), only('second', ['b'])])
    expect(resolved[0].resource).toBe('b')
    expect(resolved[0].reason.detail).toBe('first: first refuses local; moved from local')
  })

  it('goes where the constraints that refused send it, the intersection of their targets', () => {
    const sendTo = (id: string, targets: string[]): PlacementConstraint => ({
      id,
      check: (_k, resource) => (resource === 'local' ? { ok: false, reason: `${id} says no` } : { ok: true }),
      targets: () => targets
    })
    const resolve = (...constraints: PlacementConstraint[]) => resolvePlacement([placed('prReady', 'local')], { resources: machines('box') }, constraints)[0]
    expect(resolve(sendTo('one', ['box', 'github']), sendTo('two', ['github', 'other']))).toMatchObject({ resource: 'github' })
    expect(resolve(sendTo('one', ['box']))).toMatchObject({ resource: 'box' })
    expect(resolve(sendTo('one', ['box']), sendTo('two', ['github']))).toMatchObject({ resource: null, reason: { type: 'unplaced' } })
  })

  it('says a kind is unplaced when no candidate satisfies every constraint, with the first reason and what a resource would have to be', () => {
    const none: PlacementConstraint = { id: 'none', check: () => ({ ok: false, reason: 'no resource is trusted' }), requires: () => 'trusted' }
    const other: PlacementConstraint = { id: 'other', check: () => ({ ok: true }), requires: () => 'macos' }
    const [one] = resolvePlacement(wanted.slice(0, 1), { resources: machines('box') }, [none, other])
    expect(one).toEqual({ ...wanted[0], resource: null, reason: { type: 'unplaced', detail: 'none: no resource is trusted; no declared resource is trusted and macos' } })
  })

  it('leaves a kind with no resource alone', () => {
    const [one] = resolvePlacement([placed('release', null)], {}, [only('x', [])])
    expect(one.resource).toBeNull()
  })

  it('hands the constraint the context, once for the wanted resource and once for each candidate', () => {
    const seen: unknown[] = []
    const spy: PlacementConstraint = {
      id: 'spy',
      check: (_kind, resource, context) => (seen.push([resource, context.visibility, context.isForkPr]), resource === 'local' ? { ok: false, reason: 'no' } : { ok: true })
    }
    resolvePlacement(wanted.slice(0, 1), { visibility: 'public', isForkPr: true, resources: machines('box') }, [spy])
    expect(seen).toEqual([
      ['local', 'public', true],
      ['box', 'public', true]
    ])
  })

  it('leaves a kind alone when the constraint says nothing about it, or confirms the resource it is on', () => {
    const silent: PlacementConstraint = { id: 'silent', check: () => undefined }
    const confirm: PlacementConstraint = { id: 'confirm', check: () => ({ ok: true }) }
    expect(resolvePlacement(wanted, {}, [silent, confirm])).toEqual(wanted)
  })

  it('applies to a policy: planFixedPolicy writes where the constraint put the kind, and shows why', () => {
    const plan = planFixedPolicy(readCiPlacement(manifest({ resources: { machines: [machine('box')] } })), 'local', {}, [only('on-box', ['box', 'github'], ['release', 'nightly'])])
    if (!plan.ok) throw new Error('unexpected')
    expect(plan.placement).toEqual({ agentTests: 'local', prReady: 'local', nightly: 'box', release: 'box' })
    expect(plan.kinds.filter((one) => one.reason.type === 'constraint').map((one) => one.kind)).toEqual(['nightly', 'release'])
    expect(plan.changes.find((change) => change.kind === 'release')).toMatchObject({ from: 'github', to: 'box', changed: true, reason: { type: 'constraint' } })
    expect(plan.changes.find((change) => change.kind === 'agentTests')).not.toHaveProperty('reason')
  })

  it('refuses a policy that leaves a kind no resource: nothing to write, and the kinds that cannot be placed are named', () => {
    const plan = planFixedPolicy(readCiPlacement(manifest()), 'local', {}, [only('on-box', ['box'], ['release'])])
    expect(plan.ok).toBe(false)
    if (plan.ok || plan.reason !== 'unplaced') throw new Error('unexpected')
    expect(plan.unplaced.map((one) => one.kind)).toEqual(['release'])
    expect(plan.changes.find((change) => change.kind === 'release')).toMatchObject({ to: null, changed: true, reason: { type: 'unplaced' } })
  })
})
