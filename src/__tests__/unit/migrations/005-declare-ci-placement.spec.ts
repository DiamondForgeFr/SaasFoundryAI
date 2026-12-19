import { readCiPlacement } from '../../../ci/placement'
import { manifestMigrations } from '../../../migrations/manifest'
import { migration005 } from '../../../migrations/manifest/005-declare-ci-placement'
import { runManifestMigrations, targetManifestVersion } from '../../../migrations/manifest/registry'
import type { CiConfig, SaaSFoundryManifest } from '../../../types'

// #1415 (FR-CIP-001, AC-3) — `sf update` records the placement that held before it existed, through a numbered migration. The migration is pure and
// idempotent, written for every manifest, and leaves alone a block the developer already recorded.

const DEFAULT_BLOCK = {
  resources: { github: {}, local: {} },
  policy: { mode: 'fixed' },
  placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' }
}

const manifestWith = (ci?: unknown): SaaSFoundryManifest => ({
  manifestVersion: 4,
  version: '1.5.0',
  generatedAt: '2026-12-01T00:00:00.000Z',
  structure: 'monorepo',
  projectName: 'acme',
  ...(ci === undefined ? {} : { ci: ci as CiConfig })
})

describe('migration 005 — declare the CI placement (#1415)', () => {
  it('goes from 4 to 5 and is the last of the chain', () => {
    expect(migration005).toEqual(expect.objectContaining({ from: 4, to: 5, name: 'declare-ci-placement' }))
    expect(manifestMigrations[manifestMigrations.length - 1]).toBe(migration005)
    expect(targetManifestVersion()).toBe(5)
  })

  it('records the default placement on a manifest with no ci block, and stamps the version', () => {
    const result = migration005.up(manifestWith())
    expect(result.manifestVersion).toBe(5)
    expect(result.ci).toEqual(DEFAULT_BLOCK)
  })

  it('records it for a harness-only manifest as for a scaffolded one: the project kind does not matter', () => {
    const harnessOnly = { ...manifestWith(), structure: 'cli' as const, modules: { harness: { version: 5, managed: true } } }
    expect(migration005.up(harnessOnly).ci).toEqual(DEFAULT_BLOCK)
  })

  it('merges beside an overflow and keeps it as written, and any other key of the block', () => {
    const ci = { overflow: { to: 'github', when: 'loaded' }, futureKey: { a: [1] } }
    const result = migration005.up(manifestWith(ci))
    expect(result.ci).toEqual({ ...DEFAULT_BLOCK, ...ci })
    expect(Object.keys(result.ci!)).toEqual(['resources', 'policy', 'placement', 'overflow', 'futureKey'])
  })

  it('merges into an empty block', () => {
    expect(migration005.up(manifestWith({})).ci).toEqual(DEFAULT_BLOCK)
  })

  it.each([
    ['resources', { resources: { github: { plan: 'free' } } }],
    ['a policy', { policy: { mode: 'fixed', resource: 'github' } }],
    ['a placement', { placement: { prReady: 'github' } }],
    ['all three, as sf ci policy set writes them', { ...DEFAULT_BLOCK, policy: { mode: 'fixed', resource: 'local' } }]
  ])("leaves a block that already records %s: it is the developer's", (_name, ci) => {
    const result = migration005.up(manifestWith(ci))
    expect(result.ci).toEqual(ci)
    expect(result.manifestVersion).toBe(5)
  })

  it.each([
    ['a string', 'github'],
    ['a list', []],
    ['null', null],
    ['a number', 3]
  ])('leaves a ci that is %s as written, and moves only the version: sf workflow validate reports it', (_name, ci) => {
    const input = { ...manifestWith(), ci } as unknown as SaaSFoundryManifest
    const result = migration005.up(input)
    expect(result.ci).toEqual(ci)
    expect(result.manifestVersion).toBe(5)
  })

  it('is idempotent', () => {
    for (const ci of [undefined, {}, { overflow: { to: 'github', when: 'loaded' } }, { policy: { mode: 'fixed', resource: 'github' } }]) {
      const once = migration005.up(manifestWith(ci))
      expect(migration005.up(once)).toEqual(once)
    }
  })

  it('does not mutate its input, and hands out a block nobody else holds', () => {
    const input = manifestWith({ overflow: { to: 'github', when: 'loaded' } })
    const snapshot = structuredClone(input)
    const result = migration005.up(input)
    expect(input).toEqual(snapshot)
    result.ci!.placement!.prReady = 'github'
    expect(migration005.up(manifestWith()).ci!.placement!.prReady).toBe('local')
  })

  it('records what the reader reads when the block is absent: the default is one value', () => {
    const recorded = readCiPlacement(migration005.up(manifestWith()))
    const absent = readCiPlacement(manifestWith())
    expect(recorded.placement).toEqual(absent.placement)
    expect(recorded.policy).toEqual(absent.policy)
    expect(recorded.resources.machines).toEqual(absent.resources.machines)
    expect(recorded.issues).toEqual([])
  })

  it('takes a v4 manifest to the target version through the dispatcher, and a second run changes nothing', () => {
    const first = runManifestMigrations(manifestWith({ overflow: { to: 'github', when: 'loaded' } }))
    expect(first.appliedMigrations.map((migration) => migration.name)).toEqual(['declare-ci-placement'])
    expect(first.manifest.manifestVersion).toBe(5)
    const second = runManifestMigrations(first.manifest)
    expect(second.appliedMigrations).toEqual([])
    expect(second.manifest).toEqual(first.manifest)
  })
})
