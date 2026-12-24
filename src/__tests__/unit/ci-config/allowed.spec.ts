import { allowedResources, readCiPlacement } from '../../../ci/placement'
import { CI_CONSTRAINTS } from '../../../ci/constraints'
import { CI_KINDS } from '../../../ci/kinds'
import { placementJson, policyJson } from '../../../ci/placement-view'

// #1423 (FR-CIP-008, D9) — `kinds[].allowed` of `sf ci placement --json`: the resources the hard constraints accept for a kind, in fallback order. An executor
// whose machine says `whenBusy: next` hands the job on to one of them, and to nothing outside the list. The list is built from the same constraints that place
// a kind, so that a move to "the next resource" can never land on one that breaks them.

const base = { version: '1.6.0', structure: 'cli', projectName: 'p' }
const mac = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: true, ...extra })
const box = (label: string, extra: Record<string, unknown> = {}) => ({ label, platform: 'linux', arch: 'x64', trusted: false, ...extra })
const placed = (ci: unknown, context: Record<string, unknown> = {}) => readCiPlacement({ ...base, ci }, { context })
const allowedOf = (ci: unknown, context: Record<string, unknown> = {}) => placed(ci, context).allowed

describe('kinds[].allowed: what the constraints accept for a kind, in fallback order (#1423)', () => {
  it('is GitHub alone when no machine is lent, for every kind, and never this computer', () => {
    const allowed = allowedOf({})
    for (const kind of CI_KINDS) expect(allowed[kind]).toEqual(['github'])
    // `local` is where agentTests and prReady run by default: that is a placement, and no resource a job is sent on to
    expect(placed({}).placement.agentTests).toBe('local')
    for (const kind of CI_KINDS) expect(allowed[kind]).not.toContain('local')
  })

  it('lists the machines in the order the project declares them, then GitHub', () => {
    const ci = { resources: { machines: [box('zeta'), box('alpha'), box('mid_2')] } }
    for (const kind of CI_KINDS) expect(allowedOf(ci)[kind]).toEqual(['zeta', 'alpha', 'mid_2', 'github'])
  })

  it('does not depend on where the kind runs: the same list for a kind placed on a machine, on GitHub or on this computer', () => {
    const resources = { machines: [box('alpha'), box('beta')] }
    const onMachine = placed({ resources, policy: { mode: 'fixed', resource: 'beta' }, placement: { agentTests: 'beta', prReady: 'beta', nightly: 'beta', release: 'beta' } })
    const onGithub = placed({ resources, policy: { mode: 'fixed', resource: 'github' }, placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' } })
    expect(onMachine.placement.nightly).toBe('beta')
    expect(onGithub.placement.nightly).toBe('github')
    expect(onMachine.allowed).toEqual(onGithub.allowed)
    expect(onMachine.allowed.nightly).toEqual(['alpha', 'beta', 'github'])
  })

  describe('the constraints each take what they refuse out of the list', () => {
    it('secrets-trusted: a kind that uses secrets is accepted on a trusted machine, and on GitHub only when the project keeps its secrets there', () => {
      const resources = { machines: [box('alpha'), mac({ label: 'beta' }), box('gamma', { trusted: true })] }
      const needs = { release: { secrets: true } }
      expect(allowedOf({ resources, needs }).release).toEqual(['beta', 'gamma'])
      expect(allowedOf({ resources: { ...resources, github: { trusted: true } }, needs }).release).toEqual(['beta', 'gamma', 'github'])
      // a kind that needs no secrets is not narrowed by them
      expect(allowedOf({ resources, needs }).nightly).toEqual(['alpha', 'beta', 'gamma', 'github'])
    })

    it('platform-match: a kind bound to a platform is accepted on a machine of that platform, and on GitHub, which hosts them all', () => {
      const resources = { machines: [mac(), box('build-box')] }
      expect(allowedOf({ resources, needs: { nightly: { platform: 'linux' } } }).nightly).toEqual(['build-box', 'github'])
      expect(allowedOf({ resources, needs: { nightly: { platform: 'macos', arch: 'arm64' } } }).nightly).toEqual(['mac-mini', 'github'])
      expect(allowedOf({ resources, needs: { nightly: { platform: 'windows' } } }).nightly).toEqual(['github'])
    })

    it('runner-limits: a Mac or a Windows machine recorded as a runner is accepted for nothing, and the same Mac driven by an executor is', () => {
      const asRunner = allowedOf({ resources: { machines: [mac({ via: 'runner' }), box('build-box', { via: 'runner' })] } })
      for (const kind of CI_KINDS) expect(asRunner[kind]).toEqual(['build-box', 'github'])
      const asExecutor = allowedOf({ resources: { machines: [mac({ via: 'executor' })] } })
      for (const kind of CI_KINDS) expect(asExecutor[kind]).toEqual(['mac-mini', 'github'])
    })

    it('says that no resource can take a kind as an empty list, the way it places it on none', () => {
      const reading = placed({ resources: { machines: [box('alpha')] }, needs: { release: { secrets: true } }, policy: { mode: 'fixed', resource: 'alpha' }, placement: { release: 'alpha' } })
      expect(reading.kinds.find((kind) => kind.kind === 'release')?.resource).toBeNull()
      expect(reading.allowed.release).toEqual([])
    })

    it('fork-pr-public: the pull requests of a fork of a public repository are accepted on GitHub alone, and the other kinds are not narrowed by it', () => {
      const ci = { resources: { machines: [box('alpha')] }, policy: { mode: 'fixed', resource: 'alpha' }, placement: { agentTests: 'alpha', prReady: 'alpha', nightly: 'alpha', release: 'alpha' } }
      const reading = placed(ci, { visibility: 'public' })
      expect(reading.forkPullRequests?.resource).toBe('github')
      expect(reading.forkPullRequestsAllowed).toEqual(['github'])
      expect(reading.allowed.prReady).toEqual(['alpha', 'github'])
    })

    it('has no row for the pull requests of a fork when the repository is not public, or when the check already runs on GitHub', () => {
      expect(placed({}, { visibility: 'private' }).forkPullRequestsAllowed).toBeNull()
      expect(placed({ policy: { mode: 'fixed', resource: 'github' }, placement: { prReady: 'github' } }, { visibility: 'public' }).forkPullRequestsAllowed).toBeNull()
    })
  })

  it('is built from the constraints of the CI, so a constraint added to them narrows it', () => {
    const context = { resources: { github: {}, machines: [] as never[] }, needs: {} }
    const refuseGithub = { id: 'test-only', check: (_kind: string, resource: string) => (resource === 'github' ? { ok: false as const, reason: 'no' } : undefined) }
    expect(allowedResources('nightly', context)).toEqual(['github'])
    expect(allowedResources('nightly', context, [...CI_CONSTRAINTS, refuseGithub])).toEqual([])
  })

  describe('in sf ci placement --json', () => {
    const json = (ci: unknown, context: Record<string, unknown> = {}) => {
      const reading = placed(ci, context)
      return placementJson(reading) as { placementVersion: number; kinds: { kind: string; resource: string | null; allowed: string[] }[]; forkPullRequests: { allowed: string[] } | null }
    }

    it('adds allowed to each kind, in the order of the kinds, and keeps the version: an addition no reader of version 1 reads', () => {
      const out = json({ resources: { machines: [box('alpha')] } })
      expect(out.placementVersion).toBe(1)
      expect(out.kinds.map((kind) => kind.kind)).toEqual(['agentTests', 'prReady', 'nightly', 'release'])
      for (const kind of out.kinds) expect(kind.allowed).toEqual(['alpha', 'github'])
    })

    it('adds it to the fork row when there is one', () => {
      const out = json(
        { resources: { machines: [box('alpha')] }, policy: { mode: 'fixed', resource: 'alpha' }, placement: { agentTests: 'alpha', prReady: 'alpha', nightly: 'alpha', release: 'alpha' } },
        { visibility: 'public' }
      )
      expect(out.forkPullRequests?.allowed).toEqual(['github'])
    })

    it('keeps every field that was there, with the type it had', () => {
      const out = placementJson(placed({ resources: { machines: [box('alpha')] } })) as Record<string, unknown>
      // #1425 adds `machineViews` beside the resources: nothing that was there moves in meaning or type
      expect(Object.keys(out)).toEqual(['placementVersion', 'source', 'policy', 'resources', 'machineViews', 'needs', 'context', 'kinds', 'forkPullRequests', 'overflow', 'issues'])
      const kind = (out.kinds as Record<string, unknown>[])[0]
      expect(Object.keys(kind)).toEqual(['kind', 'label', 'resource', 'reason', 'allowed'])
    })

    it('is no part of the JSON of sf ci policy set, which says what it wrote and not what an executor may choose', () => {
      expect(JSON.stringify(policyJson({ resource: 'github', changes: [], written: false }))).not.toContain('allowed')
    })
  })
})
