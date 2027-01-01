import { CI_CONSTRAINT_IDS, CI_CONSTRAINTS, runnerLimitsRefusal, type PlacementConstraint, type PlacementContext } from '../../../ci/constraints'
import { CI_KINDS } from '../../../ci/kinds'
import { CI_PLATFORMS, CI_ARCHES } from '../../../ci/resources'
import type { CiKind, CiMachine } from '../../../types'

// #1416 (FR-CIP-002, AC-1, AC-2) — the three hard constraints of a placement, each as a predicate: whether a resource satisfies it for a kind, and why not.
// Where a kind goes when a constraint refuses its resource is decided by `resolvePlacement` (placement-diff.spec.ts and placement.spec.ts).

const constraint = (id: string): PlacementConstraint => {
  const found = CI_CONSTRAINTS.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`no constraint ${id}`)
  return found
}
const machine = (extra: Partial<CiMachine> = {}): CiMachine => ({ label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: true, ...extra })
const resources = (github: { trusted?: boolean } = {}, ...machines: CiMachine[]): PlacementContext['resources'] => ({ github, machines })
const verdict = (id: string, kind: CiKind, resource: string, context: PlacementContext) => constraint(id).check(kind, resource, context)

const FORK = 'a pull request from a fork of a public repository runs code from outside the project, so it runs on GitHub-hosted runners only'

describe('the hard constraints', () => {
  it('are four, in the order their reasons are looked at, and named as sf ci placement names them', () => {
    expect(CI_CONSTRAINT_IDS).toEqual(['fork-pr-public', 'secrets-trusted', 'platform-match', 'runner-limits'])
  })

  it('say nothing about a placement that declares no need and is no fork pull request: absence changes nothing', () => {
    for (const kind of CI_KINDS)
      for (const resource of ['github', 'local', 'mac-mini']) for (const one of CI_CONSTRAINTS) expect(one.check(kind, resource, { resources: resources({}, machine()) })).toBeUndefined()
  })
})

describe('fork-pr-public (AC-1)', () => {
  const check = (resource: string, context: PlacementContext) => verdict('fork-pr-public', 'prReady', resource, { isForkPr: true, resources: resources({}, machine()), ...context })

  it.each([
    ['a public repository', 'public' as const, ''],
    ['a repository whose visibility was not read, which is read as public', undefined, ', visibility not read: treated as public']
  ])('keeps the pull requests of a fork on GitHub-hosted runners on %s', (_name, visibility, unread) => {
    expect(check('github', { visibility })).toEqual({ ok: true })
    expect(check('local', { visibility })).toEqual({ ok: false, reason: `${FORK}${unread}` })
    expect(check('mac-mini', { visibility })).toEqual({ ok: false, reason: `${FORK}${unread}` })
  })

  it.each(['private', 'internal'] as const)('does not concern a pull request of a fork on a %s repository', (visibility) => {
    for (const resource of ['github', 'local', 'mac-mini']) expect(check(resource, { visibility })).toBeUndefined()
  })

  it('does not concern the repository own pull requests, on any visibility', () => {
    for (const visibility of [undefined, 'public', 'private', 'internal'] as const)
      for (const isForkPr of [false, undefined]) expect(verdict('fork-pr-public', 'prReady', 'local', { isForkPr, visibility })).toBeUndefined()
  })

  it('concerns the pull-request-ready check only: no other kind of work runs a pull request of a fork', () => {
    for (const kind of CI_KINDS.filter((one) => one !== 'prReady')) expect(verdict('fork-pr-public', kind, 'local', { isForkPr: true, visibility: 'public' })).toBeUndefined()
  })

  it('sends the pull requests of a fork to GitHub, and says what a resource has to be', () => {
    expect(constraint('fork-pr-public').targets?.('prReady', { isForkPr: true, visibility: 'public' })).toEqual(['github'])
    expect(constraint('fork-pr-public').requires?.('prReady', { isForkPr: true })).toBe('GitHub-hosted')
    expect(constraint('fork-pr-public').targets?.('prReady', { isForkPr: true, visibility: 'private' })).toBeUndefined()
    expect(constraint('fork-pr-public').requires?.('prReady', { visibility: 'public' })).toBeUndefined()
  })
})

describe('secrets-trusted (AC-2)', () => {
  const needs = { release: { secrets: true } }
  const check = (resource: string, context: PlacementContext, kind: CiKind = 'release') => verdict('secrets-trusted', kind, resource, { needs, ...context })

  it.each([
    ['says nothing of GitHub when the project did not say that it keeps its secrets there', { github: {} }],
    ['refuses GitHub when it said it does not', { github: { trusted: false } }]
  ])('%s', (_name, declared) => {
    expect(check('github', { resources: resources(declared.github) })).toEqual({ ok: false, reason: 'this work needs secrets, and GitHub is not trusted (ci.resources.github.trusted is not true)' })
  })

  it('accepts GitHub when the project says it keeps its secrets there', () => {
    expect(check('github', { resources: resources({ trusted: true }) })).toEqual({ ok: true })
  })

  it('accepts this computer, which holds the developer own secrets', () => {
    expect(check('local', { resources: resources() })).toEqual({ ok: true })
    expect(check('local', {})).toEqual({ ok: true })
  })

  it('accepts a machine that is trusted, and refuses one that is not, by its label', () => {
    const declared = resources({}, machine({ label: 'trusted-box' }), machine({ label: 'other-box', trusted: false }))
    expect(check('trusted-box', { resources: declared })).toEqual({ ok: true })
    expect(check('other-box', { resources: declared })).toEqual({ ok: false, reason: 'this work needs secrets, and other-box is not trusted' })
  })

  it('refuses a machine nobody declared, and every resource when it does not know the resources', () => {
    expect(check('ghost', { resources: resources({}, machine()) })).toEqual({ ok: false, reason: 'this work needs secrets, and ghost is not a declared machine' })
    expect(check('mac-mini', {})).toMatchObject({ ok: false })
    expect(check('github', {})).toMatchObject({ ok: false })
  })

  it.each([
    ['a kind that declares no need', {}],
    ['a need that says no secrets', { release: { secrets: false } }],
    ['a need of a platform alone', { release: { platform: 'macos' as const } }]
  ])('does not concern %s', (_name, declared) => {
    expect(check('mac-mini', { needs: declared, resources: resources({}, machine({ trusted: false })) })).toBeUndefined()
    expect(constraint('secrets-trusted').requires?.('release', { needs: declared })).toBeUndefined()
  })

  it('concerns the kind that declares the need, and no other', () => {
    const only = { needs: { nightly: { secrets: true } }, resources: resources({}, machine({ trusted: false })) }
    expect(check('mac-mini', only, 'nightly')).toMatchObject({ ok: false })
    expect(check('mac-mini', only, 'release')).toBeUndefined()
    expect(constraint('secrets-trusted').requires?.('nightly', only)).toBe('trusted')
  })

  it('has no place of its own to send a kind: where it goes is for the search to say', () => {
    expect(constraint('secrets-trusted').targets).toBeUndefined()
  })
})

describe('platform-match', () => {
  const check = (resource: string, need: { platform?: 'linux' | 'macos' | 'windows'; arch?: 'x64' | 'arm64' }, context: PlacementContext = {}) =>
    verdict('platform-match', 'release', resource, { needs: { release: need }, ...context })

  it('is met by GitHub, which hosts every platform and architecture', () => {
    for (const platform of CI_PLATFORMS) for (const arch of CI_ARCHES) expect(check('github', { platform, arch })).toEqual({ ok: true })
  })

  describe('on this computer', () => {
    it.each(CI_PLATFORMS)('is met when this computer is %s, and not by the others', (own) => {
      for (const platform of CI_PLATFORMS) {
        const verdictOf = check('local', { platform }, { localPlatform: { platform: own, arch: 'arm64' } })
        expect(verdictOf).toEqual(platform === own ? { ok: true } : { ok: false, reason: `this work runs only on ${platform}, and this computer is ${own} arm64` })
      }
    })

    it('is met on an architecture only when this computer has it', () => {
      expect(check('local', { platform: 'macos', arch: 'arm64' }, { localPlatform: { platform: 'macos', arch: 'arm64' } })).toEqual({ ok: true })
      expect(check('local', { platform: 'macos', arch: 'x64' }, { localPlatform: { platform: 'macos', arch: 'arm64' } })).toEqual({
        ok: false,
        reason: 'this work runs only on macos x64, and this computer is macos arm64'
      })
    })

    it('is never met when the platform of this computer was not read (the placement is read where no one asked)', () => {
      expect(check('local', { platform: 'macos' })).toEqual({ ok: false, reason: 'this work runs only on macos, and the platform of this computer is not known here' })
    })
  })

  describe('on a machine', () => {
    const declared = resources({}, machine({ label: 'mac-arm' }), machine({ label: 'mac-any', arch: undefined }), machine({ label: 'linux-box', platform: 'linux', arch: 'x64' }))

    it('is met by its platform, and refused with the platform it has', () => {
      expect(check('mac-arm', { platform: 'macos' }, { resources: declared })).toEqual({ ok: true })
      expect(check('linux-box', { platform: 'macos' }, { resources: declared })).toEqual({ ok: false, reason: 'this work runs only on macos, and linux-box is linux x64' })
    })

    it('is met on an architecture by a machine that records it, and not by one that does not', () => {
      expect(check('mac-arm', { platform: 'macos', arch: 'arm64' }, { resources: declared })).toEqual({ ok: true })
      expect(check('mac-arm', { platform: 'macos', arch: 'x64' }, { resources: declared })).toMatchObject({ ok: false })
      expect(check('mac-any', { platform: 'macos', arch: 'arm64' }, { resources: declared })).toEqual({
        ok: false,
        reason: 'this work runs only on macos arm64, and mac-any is macos (no architecture recorded)'
      })
      expect(check('mac-any', { platform: 'macos' }, { resources: declared })).toEqual({ ok: true })
    })

    it('holds an architecture alone as a need', () => {
      expect(check('linux-box', { arch: 'x64' }, { resources: declared })).toEqual({ ok: true })
      expect(check('mac-arm', { arch: 'x64' }, { resources: declared })).toMatchObject({ ok: false })
      expect(constraint('platform-match').requires?.('release', { needs: { release: { arch: 'x64' } } })).toBe('x64')
    })

    it('refuses a machine nobody declared', () => {
      expect(check('ghost', { platform: 'macos' }, { resources: declared })).toEqual({ ok: false, reason: 'this work runs only on macos, and ghost is not a declared machine' })
    })
  })

  it('does not concern a kind with no platform and no architecture, and says what a resource has to be otherwise', () => {
    expect(check('mac-mini', {}, { resources: resources({}, machine({ platform: 'linux' })) })).toBeUndefined()
    expect(verdict('platform-match', 'nightly', 'mac-mini', { needs: { release: { platform: 'macos' } } })).toBeUndefined()
    expect(constraint('platform-match').requires?.('release', { needs: { release: { platform: 'macos', arch: 'arm64' } } })).toBe('macos arm64')
    expect(constraint('platform-match').requires?.('release', { needs: { release: { secrets: true } } })).toBeUndefined()
  })
})

// #1423 (D2, D10) — a Mac and a Windows machine cannot be held to the cores and the memory their owner commits, so recorded as a self-hosted runner they take no work: the
// kind they would have taken has no place, and it is never moved to another machine without the developer knowing.
describe('runner-limits (#1423)', () => {
  const check = (resource: string, context: PlacementContext, kind: CiKind = 'release') => verdict('runner-limits', kind, resource, context)
  const declared = resources(
    {},
    machine({ label: 'mac-runner', platform: 'macos', via: 'runner' }),
    machine({ label: 'win-runner', platform: 'windows', arch: 'x64', via: 'runner' }),
    machine({ label: 'mac-executor', platform: 'macos', via: 'executor' }),
    machine({ label: 'mac-default', platform: 'macos' }),
    machine({ label: 'linux-runner', platform: 'linux', arch: 'x64', via: 'runner' }),
    machine({ label: 'win-executor', platform: 'windows', via: 'executor' })
  )

  it.each(CI_KINDS)('refuses a Mac recorded as a self-hosted runner for %s, with the reason join gives and the command that fixes it', (kind) => {
    expect(check('mac-runner', { resources: declared }, kind)).toEqual({
      ok: false,
      reason:
        'mac-runner is recorded as a self-hosted runner, and a Mac cannot be held to the cores and the memory its owner commits (it has no cgroups, and nothing else holds a process to a number of cores and an amount of memory), so it joins the CI through an executor only (sf ci machine join mac-runner --as executor)'
    })
  })

  it('refuses a Windows machine recorded as a self-hosted runner, and says what is missing there', () => {
    const verdictOf = check('win-runner', { resources: declared })
    expect(verdictOf).toMatchObject({ ok: false })
    expect((verdictOf as { reason: string }).reason).toContain('win-runner is recorded as a self-hosted runner, and a Windows machine cannot be held to the cores and the memory its owner commits')
    expect((verdictOf as { reason: string }).reason).toContain('(sf ci machine join win-runner --as executor)')
  })

  it('says nothing of a Mac or a Windows machine driven by an executor, or whose manner is not stated (the default is the executor)', () => {
    for (const resource of ['mac-executor', 'mac-default', 'win-executor']) expect(check(resource, { resources: declared })).toBeUndefined()
  })

  it('says nothing of a Linux runner: systemd holds it to its caps', () => {
    expect(check('linux-runner', { resources: declared })).toBeUndefined()
  })

  it('says nothing of GitHub, of this computer, of a machine nobody declared, or of a context that carries no resources', () => {
    expect(check('github', { resources: declared })).toBeUndefined()
    expect(check('local', { resources: declared })).toBeUndefined()
    expect(check('ghost', { resources: declared })).toBeUndefined()
    expect(check('mac-runner', {})).toBeUndefined()
  })

  it('leaves no place to move the kind to: it names none, so the kind stays unplaced instead of landing somewhere unsaid', () => {
    expect(constraint('runner-limits').targets?.('release', { resources: declared })).toEqual([])
    expect(constraint('runner-limits').requires).toBeUndefined()
  })

  it('has one source for the reason, which is the refusal of the join: Mac and Windows only', () => {
    expect(runnerLimitsRefusal('macos')).toContain('a Mac cannot be held')
    expect(runnerLimitsRefusal('windows')).toContain('a Windows machine cannot be held')
    expect(runnerLimitsRefusal('linux')).toBeUndefined()
  })
})
