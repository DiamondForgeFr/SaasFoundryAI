import type { CiKindNeeds } from '../../../types'
import { CI_KIND_LABELS, CI_KINDS, DEFAULT_CI_PLACEMENT, defaultCiBlock, nextCiBlock, planFixedPolicy, readCiPlacement, unplacedRemediation } from '../../../ci/placement'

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
    // a kind that differs from what the policy gives is a state to repair, which sf ci policy set does (#1416): reported, and never blocking it
    expect(reading.issues).toEqual([
      expect.objectContaining({
        path: 'ci.placement.nightly',
        kind: 'state',
        issue: 'ci.placement.nightly is "github", which is not what fixed on local gives now (local): a hand edit, or a machine, a need or a constraint changed since it was written.',
        remediation: 'Run sf ci policy set fixed local again to record the placement as it is now, or set ci.placement.nightly by hand.'
      })
    ])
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

  // #1479: a key that `ci` or `ci.policy` never holds used to be read without a word, and `sf ci policy set` wrote it back
  it.each([
    ['ci', manifest({ ...defaultCiBlock(), token: 'SECRET' }), 'ci.token', 'ci carries "token", which the manifest never holds ('],
    [
      'ci.policy',
      manifest({ policy: { mode: 'fixed', resource: 'github', host: 'SECRET' } }),
      'ci.policy.host',
      'ci.policy carries "host", which the manifest never holds (a policy holds a mode and a resource)'
    ]
  ])('reports a key that %s never holds by its name, never its value, as a key issue, and reads the rest of the block as if it were not there', (_where, value, path, text) => {
    const reading = readCiPlacement(value)
    expect(reading.issues).toEqual([expect.objectContaining({ path, kind: 'key', issue: expect.stringContaining(text) })])
    expect(JSON.stringify(reading)).not.toContain('SECRET')
  })

  it('still reads the policy beside a key it never holds', () => {
    const reading = readCiPlacement(manifest({ policy: { mode: 'fixed', resource: 'github', limit: 3 }, placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' } }))
    expect(reading.policy).toEqual({ mode: 'fixed', resource: 'github' })
    for (const placed of reading.kinds) expect(placed.reason).toEqual({ type: 'policy', detail: 'fixed on github' })
  })

  it('lists a key of ci first, then the issues of the resources, the policy, the placement and the overflow, each key of the overflow before its values', () => {
    const reading = readCiPlacement(
      manifest({ resources: { github: { plan: 'gold' } }, policy: { mode: 'auto', limit: 3 }, placement: { release: 'nowhere' }, overflow: { to: 'github', when: 'never', host: 'x' }, runners: [] })
    )
    expect(reading.issues.map((issue) => issue.path)).toEqual([
      'ci.runners',
      'ci.resources.github.plan',
      'ci.policy.limit',
      'ci.policy.mode',
      'ci.placement.release',
      'ci.overflow.host',
      'ci.overflow.when'
    ])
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

// #1416 (FR-CIP-002) — the hard constraints, read back. The manifest records the placement as resolved (a kind that a constraint moved is recorded where
// it was moved to), and the reader re-derives why, so that `sf ci placement` names every constraint that moved a kind (AC-3).
describe('readCiPlacement — the hard constraints', () => {
  const mac = (label: string, extra: Record<string, unknown> = {}) => ({ label, platform: 'macos', arch: 'arm64', trusted: true, ...extra })
  const SIGNING = { release: { secrets: true, platform: 'macos' } }
  const TWO_MACS = { machines: [mac('mac-mini', { trusted: false }), mac('mac-studio')] }
  const written = (ci: Record<string, unknown>, resource: string, context = {}) => {
    const plan = planFixedPolicy(readCiPlacement(manifest(ci), { context }), resource, context)
    if (!plan.ok) throw new Error('unexpected')
    return nextCiBlock(ci, plan)
  }

  describe('absence is today', () => {
    // a manifest that declares no need places every kind exactly as before #1416, whatever is read about the repository
    it.each([
      ['no ci block', manifest()],
      ['the default block', manifest(defaultCiBlock())],
      ['a policy on GitHub, recorded', manifest({ policy: { mode: 'fixed', resource: 'github' }, placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' } })],
      [
        'a policy on a machine, recorded',
        manifest({
          resources: { machines: [mac('mac-mini', { trusted: false })] },
          policy: { mode: 'fixed', resource: 'mac-mini' },
          placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-mini' }
        })
      ],
      ['a placement that differs per kind', manifest({ resources: { machines: [mac('mac-mini')] }, placement: { prReady: 'github', nightly: 'mac-mini' } })]
    ])('resolves %s as it would with no constraint at all', (_name, value) => {
      const none = readCiPlacement(value, { constraints: [] })
      for (const visibility of [undefined, 'public', 'private', 'internal'] as const) {
        const reading = readCiPlacement(value, { context: { visibility, localPlatform: { platform: 'linux', arch: 'x64' } } })
        expect(reading.kinds).toEqual(none.kinds)
        expect(reading.placement).toEqual(none.placement)
        expect(reading.issues).toEqual(none.issues)
      }
    })

    it('does not change what a manifest without a policy resource, or without a placement, shows', () => {
      expect(readCiPlacement(manifest(), { context: { visibility: 'public' } }).kinds.map((placed) => placed.reason.type)).toEqual(['default', 'default', 'default', 'default'])
    })
  })

  describe('AC-3: every constraint that moved a kind is named', () => {
    it('re-derives the constraint from what the policy wrote: a kind recorded on its target says it was moved, from where, and why', () => {
      const ci = { resources: TWO_MACS, needs: SIGNING }
      const reading = readCiPlacement(manifest(written(ci, 'mac-mini')))
      const release = reading.kinds.find((placed) => placed.kind === 'release')
      expect(release).toMatchObject({ resource: 'mac-studio', reason: { type: 'constraint' } })
      expect(release?.reason.detail).toBe('secrets-trusted: this work needs secrets, and mac-mini is not trusted; moved from mac-mini')
      expect(reading.kinds.filter((placed) => placed.kind !== 'release').map((placed) => placed.reason)).toEqual(Array(3).fill({ type: 'policy', detail: 'fixed on mac-mini' }))
      expect(reading.placement).toEqual({ agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-studio' })
      expect(reading.issues).toEqual([])
    })

    it('names the constraint that sent each kind: the platform, the secrets, or both, on the first that refused', () => {
      const ci = {
        resources: { machines: [mac('linux-box', { platform: 'linux', trusted: true }), mac('mac-mini', { trusted: false }), mac('mac-studio')] },
        needs: { release: { secrets: true, platform: 'macos' }, nightly: { platform: 'macos' } }
      }
      const reading = readCiPlacement(manifest(written(ci, 'linux-box')))
      const detail = (kind: string) => reading.kinds.find((placed) => placed.kind === kind)?.reason.detail
      expect(detail('nightly')).toBe('platform-match: this work runs only on macos, and linux-box is linux arm64; moved from linux-box')
      expect(detail('release')).toBe('platform-match: this work runs only on macos, and linux-box is linux arm64; moved from linux-box')
      // moved to mac-mini for the platform would have broken the secrets, which the one search sees: both kinds went to the trusted mac
      expect(reading.placement).toMatchObject({ nightly: 'mac-mini', release: 'mac-studio' })
    })

    it('says a kind is where it is because of the policy, not a constraint, when nothing moved it', () => {
      const ci = { resources: { machines: [mac('mac-studio')] }, needs: SIGNING }
      const reading = readCiPlacement(manifest(written(ci, 'mac-studio')))
      expect(reading.kinds.map((placed) => placed.reason.type)).toEqual(['policy', 'policy', 'policy', 'policy'])
    })

    it('shows the fork pull requests on GitHub, as a row that is derived and never recorded', () => {
      const ci = { resources: { machines: [mac('mac-studio')] } }
      const recorded = written(ci, 'mac-studio', { visibility: 'public' })
      expect(recorded.placement).toEqual({ agentTests: 'mac-studio', prReady: 'mac-studio', nightly: 'mac-studio', release: 'mac-studio' })
      expect(JSON.stringify(recorded)).not.toContain('fork')
      const reading = readCiPlacement(manifest(recorded), { context: { visibility: 'public' } })
      expect(reading.forkPullRequests).toEqual({
        kind: 'prReady',
        label: 'from a fork',
        resource: 'github',
        reason: { type: 'constraint', detail: expect.stringContaining('fork-pr-public: a pull request from a fork of a public repository') }
      })
      expect(reading.forkPullRequests?.reason.detail).toMatch(/; moved from mac-studio$/)
      // the kinds themselves are untouched by it: the check of the repository own pull requests stays where it was put
      expect(reading.placement.prReady).toBe('mac-studio')
    })

    it.each([
      ['a private repository', { visibility: 'private' as const }],
      ['an internal repository', { visibility: 'internal' as const }]
    ])('shows no fork pull requests row on %s', (_name, context) => {
      expect(readCiPlacement(manifest(defaultCiBlock()), { context }).forkPullRequests).toBeNull()
    })

    it('shows the fork row on a repository whose visibility was not read, and says so', () => {
      expect(readCiPlacement(manifest(defaultCiBlock())).forkPullRequests?.reason.detail).toContain('visibility not read: treated as public')
    })

    it('shows no fork row when the check already runs on GitHub, or runs nowhere', () => {
      expect(readCiPlacement(manifest({ policy: { mode: 'fixed', resource: 'github' }, placement: { prReady: 'github' } })).forkPullRequests).toBeNull()
      const none = readCiPlacement(manifest({ resources: { machines: [mac('mac-mini', { trusted: false })] }, needs: { prReady: { secrets: true } }, placement: { prReady: 'mac-mini' } }))
      expect(none.placement.prReady).toBeNull()
      expect(none.forkPullRequests).toBeNull()
    })

    it('leaves the fork row unplaced when GitHub cannot take the check the project declared a need for', () => {
      const reading = readCiPlacement(manifest({ resources: { machines: [mac('mac-studio')] }, needs: { prReady: { secrets: true } }, placement: { prReady: 'mac-studio' } }))
      expect(reading.placement.prReady).toBe('mac-studio')
      expect(reading.forkPullRequests).toMatchObject({ resource: null, reason: { type: 'unplaced' } })
      expect(reading.forkPullRequests?.reason.detail).toContain('no declared resource is GitHub-hosted and trusted')
      // nobody asked what the visibility is (the validation of the manifest asks GitHub nothing): the row says it, and no issue is raised for it
      expect(reading.issues).toEqual([])
    })

    describe('a fork pull request that has nowhere to run is reported, never left silent', () => {
      const ci = { resources: { machines: [mac('mac-studio')] }, needs: { prReady: { secrets: true } }, placement: { prReady: 'mac-studio' } }
      const forkIssue = {
        path: 'ci.placement.forkPullRequests',
        kind: 'state',
        issue: expect.stringMatching(/^Pull requests from a fork cannot be placed: they run on GitHub-hosted runners only, and the pull-request-ready check needs secrets while GitHub is not trusted/),
        remediation: expect.stringContaining('Set ci.resources.github.trusted to true when the secrets of the pull-request-ready check are kept in GitHub')
      }

      it.each([
        ['a public repository', { visibility: 'public' as const, visibilityAsked: true }],
        ['a repository whose visibility was asked and not read, which is read as public', { visibilityAsked: true }]
      ])('says so, as a state issue that never blocks sf ci policy set, on %s', (_name, context) => {
        const reading = readCiPlacement(manifest(ci), { context })
        expect(reading.forkPullRequests).toMatchObject({ resource: null, reason: { type: 'unplaced' } })
        expect(reading.issues).toEqual([forkIssue])
      })

      it.each([
        ['a private repository', { visibility: 'private' as const, visibilityAsked: true }],
        ['an internal repository', { visibility: 'internal' as const, visibilityAsked: true }]
      ])('says nothing on %s, where a fork pull request is no concern of the rule', (_name, context) => {
        const reading = readCiPlacement(manifest(ci), { context })
        expect(reading.forkPullRequests).toBeNull()
        expect(reading.issues).toEqual([])
      })

      it('says nothing when GitHub is trusted with the secrets: the fork pull requests run there', () => {
        const trusted = { ...ci, resources: { github: { trusted: true }, machines: [mac('mac-studio')] } }
        const reading = readCiPlacement(manifest(trusted), { context: { visibility: 'public', visibilityAsked: true } })
        expect(reading.forkPullRequests).toMatchObject({ resource: 'github' })
        expect(reading.issues).toEqual([])
      })

      it('says nothing for a check that needs no secrets', () => {
        const reading = readCiPlacement(manifest({ resources: { machines: [mac('mac-studio')] }, placement: { prReady: 'mac-studio' } }), { context: { visibility: 'public', visibilityAsked: true } })
        expect(reading.forkPullRequests).toMatchObject({ resource: 'github' })
        expect(reading.issues).toEqual([])
      })

      it('puts it after the issues of the placement, and before those of the overflow', () => {
        const reading = readCiPlacement(manifest({ ...ci, overflow: { to: 'github', when: 'never' } }), { context: { visibility: 'public', visibilityAsked: true } })
        expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.placement.forkPullRequests', 'ci.overflow.when'])
      })
    })

    it('ignores a fork the caller says the placement is about: it is the placement of the repository own work, with the fork row beside it', () => {
      const reading = readCiPlacement(manifest(defaultCiBlock()), { context: { visibility: 'public', isForkPr: true } })
      expect(reading.placement).toEqual(DEFAULT_CI_PLACEMENT)
    })

    it('reads what each kind needs and what GitHub keeps from the manifest, whatever the caller puts in the context', () => {
      const reading = readCiPlacement(manifest({ resources: { github: { trusted: true } }, needs: { release: { secrets: true } } }), {
        context: { needs: { release: { secrets: false } }, resources: { github: {}, machines: [] } }
      })
      expect(reading.needs).toEqual({ release: { secrets: true } })
      expect(reading.placement.release).toBe('github')
      expect(reading.issues).toEqual([])
    })
  })

  describe('AC-2: a kind that signs', () => {
    it('stays on GitHub when the project says GitHub keeps its secrets, and only then', () => {
      expect(readCiPlacement(manifest({ resources: { github: { trusted: true } }, needs: SIGNING })).placement.release).toBe('github')
      for (const github of [{}, { trusted: false }]) {
        const reading = readCiPlacement(manifest({ resources: { github }, needs: SIGNING }))
        expect(reading.placement.release).toBeNull()
        expect(reading.kinds.find((placed) => placed.kind === 'release')?.reason.type).toBe('unplaced')
      }
    })

    it('stays on this computer when it is the platform the need names, and not otherwise', () => {
      const ci = { placement: { release: 'local' }, needs: SIGNING }
      expect(readCiPlacement(manifest(ci), { context: { localPlatform: { platform: 'macos', arch: 'arm64' } } }).placement.release).toBe('local')
      expect(readCiPlacement(manifest(ci), { context: { localPlatform: { platform: 'linux', arch: 'x64' } } }).placement.release).toBeNull()
      expect(readCiPlacement(manifest(ci)).placement.release).toBeNull()
    })

    it('is placed only on a trusted machine of the matching platform, and on none of the others', () => {
      const ci = {
        resources: { machines: [mac('linux-trusted', { platform: 'linux' }), mac('mac-untrusted', { trusted: false }), mac('mac-trusted')] },
        needs: SIGNING,
        placement: { release: 'linux-trusted' }
      }
      const reading = readCiPlacement(manifest(ci))
      expect(reading.placement.release).toBe('mac-trusted')
    })

    it('names the kind as unplaceable, in an issue of its own that does not block the policy command, with what to declare', () => {
      const reading = readCiPlacement(manifest({ resources: { machines: [mac('mac-mini', { trusted: false })] }, needs: SIGNING, placement: { release: 'mac-mini' } }))
      expect(reading.placement.release).toBeNull()
      expect(reading.issues).toEqual([
        {
          path: 'ci.placement.release',
          kind: 'state',
          issue: 'release builds cannot be placed: secrets-trusted: this work needs secrets, and mac-mini is not trusted; no declared resource is trusted and macos.',
          remediation:
            'Declare a trusted macos machine in ci.resources.machines, or set ci.resources.github.trusted to true when the secrets are kept in GitHub, then run sf ci policy set fixed <resource> again.'
        }
      ])
    })

    it('never gives a reader a resource for a kind that has none: the placement map keeps null, never the default', () => {
      const reading = readCiPlacement(manifest({ needs: SIGNING }))
      expect(reading.placement).toEqual({ agentTests: 'local', prReady: 'local', nightly: 'github', release: null })
    })
  })

  describe('a recorded placement that is no longer what the constraints give', () => {
    it('reports a machine that stopped being trusted, shows the kind where the constraints put it now, and tells how to record it', () => {
      const trusted = { resources: { machines: [mac('mac-mini'), mac('mac-studio')] }, needs: SIGNING }
      const recorded = written(trusted, 'mac-mini') // everything on mac-mini, which was trusted
      const turned = { ...recorded, resources: { machines: [mac('mac-mini', { trusted: false }), mac('mac-studio')] } }
      const reading = readCiPlacement(manifest(turned))
      expect(reading.placement.release).toBe('mac-studio')
      expect(reading.kinds.find((placed) => placed.kind === 'release')?.reason.detail).toContain('moved from mac-mini')
      expect(reading.issues).toEqual([
        {
          path: 'ci.placement.release',
          kind: 'state',
          issue: 'ci.placement.release is "mac-mini", which is not what fixed on mac-mini gives now (mac-studio): a hand edit, or a machine, a need or a constraint changed since it was written.',
          remediation: 'Run sf ci policy set fixed mac-mini again to record the placement as it is now, or set ci.placement.release by hand.'
        }
      ])
      // and the command that repairs it writes what the reading shows
      expect(written(turned, 'mac-mini').placement).toEqual({ agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-studio' })
    })

    // The manifest keeps the resource that a constraint now refuses: it is `ci.placement` that is stale, and only the reading knows. A reader of the
    // manifest alone would route the work to a machine that is not trusted, so the state issue is what tells it not to (kind "state").
    it('keeps the violating resource in the manifest, and carries the state issue that says it no longer holds: m1 holds the release, then m1 is untrusted and the release needs secrets', () => {
      const m1 = (trusted: boolean) => ({ machines: [mac('m1', { trusted })] })
      const before = { resources: m1(true), policy: { mode: 'fixed', resource: 'm1' }, placement: { agentTests: 'm1', prReady: 'm1', nightly: 'm1', release: 'm1' } }
      expect(readCiPlacement(manifest(before)).issues).toEqual([])

      const after = { ...before, resources: m1(false), needs: { release: { secrets: true } } }
      expect((after.placement as Record<string, string>).release).toBe('m1')
      const reading = readCiPlacement(manifest(after))
      expect(reading.placement.release).toBeNull()
      const states = reading.issues.filter((issue) => issue.kind === 'state')
      expect(states).toEqual([expect.objectContaining({ path: 'ci.placement.release', kind: 'state' })])
      expect(reading.issues.filter((issue) => issue.kind !== 'state')).toEqual([])
    })

    it('carries the state issue when the placement is recorded and no policy chose a resource, so a reader can tell that ci.placement is not to be trusted', () => {
      const reading = readCiPlacement(manifest({ resources: { machines: [mac('m1', { trusted: false }), mac('m2')] }, needs: { release: { secrets: true } }, placement: { release: 'm1' } }))
      expect(reading.placement.release).toBe('m2')
      expect(reading.issues.map((issue) => [issue.path, issue.kind])).toEqual([['ci.placement.release', 'state']])
    })

    it('reports a need added after the placement was written', () => {
      const recorded = written({ resources: TWO_MACS }, 'mac-mini')
      const reading = readCiPlacement(manifest({ ...recorded, needs: SIGNING }))
      expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.placement.release'])
      expect(reading.placement.release).toBe('mac-studio')
    })

    it('reports a recorded kind that a constraint refuses when no policy chose a resource: it runs where the constraints put it, which the manifest does not say', () => {
      const reading = readCiPlacement(manifest({ resources: TWO_MACS, needs: SIGNING, placement: { release: 'mac-mini' } }))
      expect(reading.placement.release).toBe('mac-studio')
      expect(reading.issues).toEqual([
        {
          path: 'ci.placement.release',
          kind: 'state',
          issue: 'ci.placement.release is "mac-mini", which a constraint refuses (secrets-trusted: this work needs secrets, and mac-mini is not trusted): the release builds run on mac-studio.',
          remediation: 'Set ci.placement.release to mac-studio in .saasfoundry.json, or choose where the work runs with sf ci policy set fixed <resource>.'
        }
      ])
    })

    it('reports the default of a kind the same way when it is refused', () => {
      const reading = readCiPlacement(manifest({ resources: TWO_MACS, needs: SIGNING }))
      // release defaults to GitHub, which is not trusted: it runs on the first machine that is
      expect(reading.placement.release).toBe('mac-studio')
      expect(reading.issues[0].issue).toContain('ci.placement.release is "github" (the default of its kind), which a constraint refuses')
    })

    it('does not report a policy that the manifest follows', () => {
      const ci = { resources: TWO_MACS, needs: SIGNING }
      expect(readCiPlacement(manifest(written(ci, 'mac-studio'))).issues).toEqual([])
      // a policy on GitHub, where the release cannot stay: the manifest records it on the trusted mac, and that is what the policy gives
      const onGithub = readCiPlacement(manifest(written(ci, 'github')))
      expect(onGithub.issues).toEqual([])
      expect(onGithub.kinds.find((placed) => placed.kind === 'release')?.reason.detail).toBe(
        'secrets-trusted: this work needs secrets, and GitHub is not trusted (ci.resources.github.trusted is not true); moved from github'
      )
    })

    it('lists the issues of the needs after the resources and before the policy and the placement, and the states after the placement', () => {
      const reading = readCiPlacement(
        manifest({
          resources: { github: { plan: 'gold' } },
          needs: { release: { secrets: 'yes' } },
          policy: { mode: 'auto' },
          placement: { nightly: 'nowhere' },
          overflow: { to: 'github', when: 'never' }
        })
      )
      expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.resources.github.plan', 'ci.needs.release.secrets', 'ci.policy.mode', 'ci.placement.nightly', 'ci.overflow.when'])
      expect(reading.issues.map((issue) => issue.kind)).toEqual([undefined, undefined, undefined, undefined, undefined])
    })
  })

  // #1423 (D2, D10) — a Mac or a Windows machine recorded as a self-hosted runner takes no work, and the kind it would have taken is never moved without saying so
  describe('a Mac or a Windows machine recorded as a self-hosted runner (#1423)', () => {
    const MAC_RUNNER = mac('mac-box', { via: 'runner' })
    const LINUX_RUNNER = { label: 'linux-box', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }
    const REFUSAL = 'runner-limits: mac-box is recorded as a self-hosted runner, and a Mac cannot be held to the cores and the memory its owner commits'

    it('leaves every kind unplaced, with the reason and the command that fixes it, when the policy put the work on it', () => {
      const ci = {
        resources: { machines: [MAC_RUNNER] },
        policy: { mode: 'fixed', resource: 'mac-box' },
        placement: { agentTests: 'mac-box', prReady: 'mac-box', nightly: 'mac-box', release: 'mac-box' }
      }
      const reading = readCiPlacement(manifest(ci))
      expect(reading.placement).toEqual({ agentTests: null, prReady: null, nightly: null, release: null })
      for (const placed of reading.kinds) {
        expect(placed.reason.type).toBe('unplaced')
        expect(placed.reason.detail).toContain(REFUSAL)
        expect(placed.reason.detail).toContain('(sf ci machine join mac-box --as executor)')
      }
      expect(reading.issues.map((issue) => [issue.path, issue.kind])).toEqual([
        ['ci.placement.agentTests', 'state'],
        ['ci.placement.prReady', 'state'],
        ['ci.placement.nightly', 'state'],
        ['ci.placement.release', 'state']
      ])
    })

    it('never moves a kind to another machine on its own: the owner chooses, and the placement shows nothing placed', () => {
      const reading = readCiPlacement(manifest({ resources: { machines: [MAC_RUNNER, LINUX_RUNNER] }, placement: { release: 'mac-box' } }))
      expect(reading.placement.release).toBeNull()
      expect(reading.kinds.find((placed) => placed.kind === 'release')?.reason.type).toBe('unplaced')
    })

    it('refuses sf ci policy set fixed on it, leaves the manifest as it is, and names the executor as the way out', () => {
      const ci = { resources: { machines: [MAC_RUNNER, LINUX_RUNNER] } }
      const plan = planFixedPolicy(readCiPlacement(manifest(ci)), 'mac-box', {})
      expect(plan).toMatchObject({ ok: false, reason: 'unplaced' })
      if (!plan.ok && plan.reason === 'unplaced') {
        expect(plan.unplaced.map((placed) => placed.kind)).toEqual(['agentTests', 'prReady', 'nightly', 'release'])
        expect(plan.unplaced[0].reason.detail).toContain(REFUSAL)
      }
      expect(planFixedPolicy(readCiPlacement(manifest(ci)), 'linux-box', {}).ok).toBe(true)
    })

    it('says how the kind gets a place, in the remediation of the state issue', () => {
      const reading = readCiPlacement(manifest({ resources: { machines: [MAC_RUNNER] }, placement: { release: 'mac-box' } }))
      const remediation = reading.issues.find((issue) => issue.path === 'ci.placement.release')?.remediation
      expect(remediation).toBe(
        'Declare a machine in ci.resources.machines, or drive mac-box through an executor (sf ci machine join mac-box --as executor), then run sf ci policy set fixed <resource> again.'
      )
    })

    it('names every such machine in the remediation, and none that an executor drives or that runs Linux', () => {
      const context = {
        resources: {
          github: {},
          machines: [
            { label: 'mac-box', platform: 'macos' as const, trusted: false, via: 'runner' as const },
            { label: 'win-box', platform: 'windows' as const, trusted: false, via: 'runner' as const },
            { label: 'mac-exec', platform: 'macos' as const, trusted: false, via: 'executor' as const },
            { label: 'linux-box', platform: 'linux' as const, trusted: false, via: 'runner' as const }
          ]
        }
      }
      expect(unplacedRemediation('release', context)).toBe(
        'Declare a machine in ci.resources.machines, or drive mac-box and win-box through an executor (sf ci machine join mac-box --as executor; sf ci machine join win-box --as executor)'
      )
    })

    it('places the kinds again once the machine is driven through an executor, with the caps in its commitment kept', () => {
      const executor = mac('mac-box', { via: 'executor', commitment: { maxCores: 2 } })
      const reading = readCiPlacement(
        manifest({
          resources: { machines: [executor] },
          policy: { mode: 'fixed', resource: 'mac-box' },
          placement: { agentTests: 'mac-box', prReady: 'mac-box', nightly: 'mac-box', release: 'mac-box' }
        })
      )
      expect(reading.placement).toEqual({ agentTests: 'mac-box', prReady: 'mac-box', nightly: 'mac-box', release: 'mac-box' })
      expect(reading.issues).toEqual([])
    })

    it('does not touch a Linux runner, nor a manifest with no machine driven through a runner', () => {
      const linux = readCiPlacement(
        manifest({
          resources: { machines: [LINUX_RUNNER] },
          policy: { mode: 'fixed', resource: 'linux-box' },
          placement: { agentTests: 'linux-box', prReady: 'linux-box', nightly: 'linux-box', release: 'linux-box' }
        })
      )
      expect(linux.placement.release).toBe('linux-box')
      expect(linux.issues).toEqual([])
      const none = readCiPlacement(manifest(defaultCiBlock()), { constraints: [] })
      expect(readCiPlacement(manifest(defaultCiBlock())).kinds).toEqual(none.kinds)
    })
  })

  describe('the remediation of a kind no resource can take', () => {
    it.each([
      [{ secrets: true, platform: 'macos' }, 'Declare a trusted macos machine in ci.resources.machines, or set ci.resources.github.trusted to true when the secrets are kept in GitHub'],
      [{ secrets: true }, 'Declare a trusted machine in ci.resources.machines, or set ci.resources.github.trusted to true when the secrets are kept in GitHub'],
      [
        { secrets: true, platform: 'windows', arch: 'x64' },
        'Declare a trusted windows x64 machine in ci.resources.machines, or set ci.resources.github.trusted to true when the secrets are kept in GitHub'
      ],
      [{ platform: 'linux' }, 'Declare a linux machine in ci.resources.machines'],
      [{}, 'Declare a machine in ci.resources.machines']
    ])('for the need %j', (need, expected) => {
      expect(unplacedRemediation('release', { needs: { release: need as CiKindNeeds } })).toBe(expected)
    })
  })
})
