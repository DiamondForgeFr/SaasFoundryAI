import { CI_KIND_LABELS, CI_KINDS, DEFAULT_CI_PLACEMENT, defaultCiBlock, readCiPlacement } from '../../../ci/placement'

// #1415 (FR-CIP-001, AC-1, AC-3) — where each kind of work runs. A manifest without the block reads as today's behaviour: the agent's tests and
// the pull-request-ready check on this computer, the nightly suites and the release builds on GitHub. A value that does not hold is reported and
// read as the default of its kind, which keeps the pull-request-ready check on this computer.

const manifest = (ci?: unknown) => ({ version: '1.6.0', structure: 'cli', projectName: 'p', ...(ci === undefined ? {} : { ci }) })
const machine = (label: string) => ({ label, platform: 'macos', trusted: true })
const where = (reading: ReturnType<typeof readCiPlacement>) => Object.fromEntries(reading.kinds.map((placed) => [placed.kind, placed.resource]))
const reasons = (reading: ReturnType<typeof readCiPlacement>) => Object.fromEntries(reading.kinds.map((placed) => [placed.kind, placed.reason.type]))

describe('the default is what held before the placement existed', () => {
  it('puts the agent tests and the pull-request-ready check on this computer, the nightly suites and the release builds on GitHub', () => {
    expect(DEFAULT_CI_PLACEMENT).toEqual({ agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' })
  })

  it('names four kinds of work, in the order they are shown', () => {
    expect(CI_KINDS).toEqual(['agentTests', 'prReady', 'nightly', 'release'])
    expect(CI_KIND_LABELS).toEqual({ agentTests: 'agent tests while coding', prReady: 'pull-request-ready check', nightly: 'nightly full suites', release: 'release builds' })
  })

  it('is the one block that migration 005, sf new and legacy adoption record: GitHub, this computer, a fixed policy with no resource, the default placement', () => {
    expect(defaultCiBlock()).toEqual({ resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: DEFAULT_CI_PLACEMENT })
    expect(Object.keys(defaultCiBlock())).toEqual(['resources', 'policy', 'placement'])
  })

  it('hands a copy each time: nobody changes the default through a manifest built from it', () => {
    defaultCiBlock().placement.prReady = 'github'
    expect(defaultCiBlock().placement.prReady).toBe('local')
    expect(DEFAULT_CI_PLACEMENT.prReady).toBe('local')
  })
})

describe('readCiPlacement — a manifest that records nothing', () => {
  it.each([
    ['no ci block', manifest()],
    ['an empty ci block', manifest({})],
    ['a ci block that records only an overflow', manifest({ overflow: { to: 'github', when: 'loaded' } })],
    ['a manifest that is not an object', 'cli'],
    ['a manifest that is null', null]
  ])('reads %s as the default, with no issue, and says so', (_name, value) => {
    const reading = readCiPlacement(value)
    expect(reading.source).toBe('default')
    expect(reading.issues).toEqual([])
    expect(reading.policy).toEqual({ mode: 'fixed' })
    expect(where(reading)).toEqual(DEFAULT_CI_PLACEMENT)
    expect(reading.placement).toEqual(DEFAULT_CI_PLACEMENT)
    expect(reading.resources.source).toBe('default')
    for (const placed of reading.kinds) expect(placed.reason).toEqual({ type: 'default', detail: 'as before the placement existed' })
  })

  it('gives every kind its label, in order', () => {
    expect(readCiPlacement(manifest()).kinds.map((placed) => [placed.kind, placed.label])).toEqual(CI_KINDS.map((kind) => [kind, CI_KIND_LABELS[kind]]))
  })

  it('reads the default block that the migration records as the same placement, and as recorded', () => {
    const reading = readCiPlacement(manifest(defaultCiBlock()))
    expect(reading.source).toBe('manifest')
    expect(where(reading)).toEqual(DEFAULT_CI_PLACEMENT)
    expect(Object.values(reasons(reading))).toEqual(['default', 'default', 'default', 'default'])
    expect(reading.issues).toEqual([])
  })

  it('leaves the manifest as it was', () => {
    const value = manifest({ policy: { mode: 'fixed', resource: 'github' }, placement: { prReady: 'github' } })
    const before = JSON.stringify(value)
    readCiPlacement(value)
    expect(JSON.stringify(value)).toBe(before)
  })
})

describe('readCiPlacement — what a manifest records', () => {
  it('reads a fixed policy on one resource: every kind there, because of the policy', () => {
    const reading = readCiPlacement(manifest({ policy: { mode: 'fixed', resource: 'github' }, placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' } }))
    expect(reading.source).toBe('manifest')
    expect(reading.policy).toEqual({ mode: 'fixed', resource: 'github' })
    expect(where(reading)).toEqual({ agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' })
    for (const placed of reading.kinds) expect(placed.reason).toEqual({ type: 'policy', detail: 'fixed on github' })
  })

  it('reads a key that is missing from a recorded placement as its default', () => {
    const reading = readCiPlacement(manifest({ placement: { prReady: 'github' } }))
    expect(where(reading)).toEqual({ agentTests: 'local', prReady: 'github', nightly: 'github', release: 'github' })
    expect(reasons(reading)).toEqual({ agentTests: 'default', prReady: 'policy', nightly: 'default', release: 'default' })
    expect(reading.kinds.find((placed) => placed.kind === 'prReady')?.reason.detail).toBe('recorded in ci.placement')
  })

  it('reads a placement that differs from the fixed policy as recorded, and says so', () => {
    const reading = readCiPlacement(manifest({ policy: { mode: 'fixed', resource: 'local' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'local' } }))
    expect(reading.kinds.map((placed) => placed.reason.detail)).toEqual(['fixed on local', 'fixed on local', 'recorded in ci.placement', 'fixed on local'])
  })

  it('reads a placement on a declared machine', () => {
    const reading = readCiPlacement(manifest({ resources: { machines: [machine('mac-mini')] }, policy: { mode: 'fixed', resource: 'mac-mini' }, placement: { nightly: 'mac-mini' } }))
    expect(reading.issues).toEqual([])
    expect(reading.policy).toEqual({ mode: 'fixed', resource: 'mac-mini' })
    expect(where(reading).nightly).toBe('mac-mini')
  })

  it('reads the resources and the overflow of the same manifest, and returns the placement as a plain map of the four kinds', () => {
    const reading = readCiPlacement(manifest({ resources: { github: { plan: 'pro' }, machines: [machine('mac-mini')] }, overflow: { to: 'mac-mini', when: 'loaded' } }))
    expect(reading.resources.github).toEqual({ plan: 'pro' })
    expect(reading.resources.machines.map((one) => one.label)).toEqual(['mac-mini'])
    expect(reading.overflow).toEqual({ to: 'mac-mini', when: 'loaded' })
    expect(reading.placement).toEqual(DEFAULT_CI_PLACEMENT)
  })
})

describe('readCiPlacement — a value that does not hold', () => {
  it('reports a resource that is not declared, and reads that kind as its default', () => {
    const reading = readCiPlacement(manifest({ placement: { prReady: 'mac-mini', nightly: 'local' } }))
    expect(where(reading)).toEqual({ agentTests: 'local', prReady: 'local', nightly: 'local', release: 'github' })
    expect(reading.issues).toEqual([
      expect.objectContaining({
        path: 'ci.placement.prReady',
        issue: expect.stringContaining(
          'ci.placement.prReady is "mac-mini", which is not a declared resource (github, local): the pull-request-ready check runs on local, as before the placement existed.'
        )
      })
    ])
    expect(reading.issues[0].remediation).toBe('Set ci.placement.prReady to github or local in .saasfoundry.json (a machine is declared in ci.resources.machines), or remove the key.')
  })

  it('reports a machine whose declaration does not hold as not declared', () => {
    const reading = readCiPlacement(manifest({ resources: { machines: [{ label: 'mac-mini', trusted: true }] }, placement: { nightly: 'mac-mini' } }))
    expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.resources.machines[0].platform', 'ci.placement.nightly'])
    expect(where(reading).nightly).toBe('github')
  })

  it.each([
    ['a number', 7],
    ['null', null],
    ['a list', ['local']],
    ['an object', { to: 'local' }]
  ])('reports a placement value that is %s', (_name, value) => {
    const reading = readCiPlacement(manifest({ placement: { agentTests: value } }))
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.placement.agentTests' })])
    expect(reading.placement.agentTests).toBe('local')
  })

  it('reports a kind that is not one, and ignores it', () => {
    const reading = readCiPlacement(manifest({ placement: { prReady: 'github', nightlyy: 'github' } }))
    expect(reading.issues).toEqual([
      expect.objectContaining({ path: 'ci.placement.nightlyy', issue: expect.stringContaining('is not a kind of work (agentTests, prReady, nightly, release): it is ignored.') })
    ])
    expect(where(reading).nightly).toBe('github')
    expect(where(reading).prReady).toBe('github')
  })

  it.each([
    ['a string', 'github'],
    ['a list', []],
    ['null', null]
  ])('reports a placement that is %s, and reads the default', (_name, placement) => {
    const reading = readCiPlacement(manifest({ placement }))
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.placement', issue: expect.stringContaining('which is not an object') })])
    expect(where(reading)).toEqual(DEFAULT_CI_PLACEMENT)
  })

  it.each([
    ['a string', 'fixed'],
    ['a list', []],
    ['null', null]
  ])('reports a policy that is %s, and reads no policy chosen', (_name, policy) => {
    const reading = readCiPlacement(manifest({ policy }))
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.policy', issue: expect.stringContaining('which is not an object') })])
    expect(reading.policy).toEqual({ mode: 'fixed' })
  })

  it('reports the auto mode, which comes with a later release, and reads it as fixed with the placement as recorded', () => {
    const reading = readCiPlacement(manifest({ policy: { mode: 'auto' }, placement: { prReady: 'github' } }))
    expect(reading.policy).toEqual({ mode: 'fixed' })
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.policy.mode', issue: expect.stringContaining('ci.policy.mode is "auto", which comes with a later release') })])
    expect(where(reading).prReady).toBe('github')
  })

  it.each([
    ['missing', {}, 'ci.policy.mode is missing'],
    ['a word that is not one', { mode: 'sometimes' }, 'ci.policy.mode is "sometimes", which is not fixed'],
    ['another case', { mode: 'Fixed' }, 'which is not fixed']
  ])('reports a mode that is %s', (_name, policy, text) => {
    const reading = readCiPlacement(manifest({ policy }))
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.policy.mode', issue: expect.stringContaining(text) })])
    expect(reading.policy).toEqual({ mode: 'fixed' })
  })

  it('reports a policy resource that is not declared, and reads no resource chosen', () => {
    const reading = readCiPlacement(manifest({ policy: { mode: 'fixed', resource: 'mac-mini' } }))
    expect(reading.policy).toEqual({ mode: 'fixed' })
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.policy.resource', issue: expect.stringContaining('which is not a declared resource (github, local)') })])
  })

  it('lists the issues of the resources, then of the policy and the placement, then of the overflow', () => {
    const reading = readCiPlacement(manifest({ resources: { github: { plan: 'gold' } }, policy: { mode: 'auto' }, placement: { release: 'nowhere' }, overflow: { to: 'github', when: 'never' } }))
    expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.resources.github.plan', 'ci.policy.mode', 'ci.placement.release', 'ci.overflow.when'])
    expect(where(reading)).toEqual(DEFAULT_CI_PLACEMENT)
    expect(reading.overflow).toBeNull()
  })

  it('never throws on what a hand edit can leave in the file', () => {
    for (const value of [
      undefined,
      0,
      '',
      true,
      { ci: 'x' },
      { ci: { resources: 3, policy: 4, placement: 5, overflow: 6 } },
      { ci: { placement: { prReady: { a: 1 } }, policy: { mode: {}, resource: [] } } }
    ]) {
      expect(() => readCiPlacement(value)).not.toThrow()
    }
  })
})
