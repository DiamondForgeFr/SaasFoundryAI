import { manifestMigrations } from '../../../migrations/manifest'
import { migration006 } from '../../../migrations/manifest/006-declare-spike-type'
import { runManifestMigrations, targetManifestVersion } from '../../../migrations/manifest/registry'
import { WORKFLOW_PRESETS } from '../../../prompts/workflow.prompts'
import type { SaaSFoundryManifest, WorkflowConfig } from '../../../types'

// #1533 (FR-SPIKE-006) — `workflow.issueTypes` is read as a closed list, so a project generated before sf-spike gets the entry from a numbered
// migration, which touches nothing else in the list and does not turn issue types on where a project uses none.

const EARLIER = ['sf-epic', 'sf-story', 'sf-task', 'sf-issue'].map((name) => ({ name }))
const SPIKE = { name: 'sf-spike', description: 'An idea to explore, which ends on a decision (no PR, no branch)', color: 'YELLOW' }

const manifestWith = (workflow?: Record<string, unknown>): SaaSFoundryManifest => ({
  manifestVersion: 5,
  version: '1.5.0',
  generatedAt: '2026-12-01T00:00:00.000Z',
  structure: 'monorepo',
  projectName: 'acme',
  ...(workflow ? { workflow: { tool: 'github-projects', ...workflow } as WorkflowConfig } : {})
})
const typesAfter = (issueTypes: unknown): unknown => migration006.up(manifestWith({ issueTypes })).workflow?.issueTypes

describe('migration 006 — declare the spike type (#1533)', () => {
  it('goes from 5 to 6 and is the sixth of the chain', () => {
    expect(migration006).toEqual(expect.objectContaining({ from: 5, to: 6, name: 'declare-spike-type' }))
    expect(manifestMigrations[5]).toBe(migration006)
  })

  it('adds sf-spike after the four earlier types', () => {
    const result = migration006.up(manifestWith({ issueTypes: EARLIER }))
    expect(result.manifestVersion).toBe(6)
    expect(result.workflow?.issueTypes).toEqual([...EARLIER, SPIKE])
  })

  it.each(['saasfoundry', 'solo'] as const)('gives a project of the %s preset the list a new project gets, key for key', (preset) => {
    const { issueTypes } = WORKFLOW_PRESETS[preset]
    expect(JSON.stringify(typesAfter(issueTypes.slice(0, 4)))).toBe(JSON.stringify(issueTypes))
  })

  it.each<[string, unknown[]]>([
    ['a fifth type', [...EARLIER, { name: 'sf-incident', description: 'Production is down', color: 'ORANGE' }]],
    ['a renamed type', [{ name: 'Initiative', color: 'PURPLE' }, ...EARLIER.slice(1)]],
    ['a recoloured type', [{ name: 'sf-epic', color: 'PINK' }, ...EARLIER.slice(1)]],
    ['a type removed on purpose, which is not put back', EARLIER.filter(({ name }) => name !== 'sf-task')],
    ['a type of its own named Spike', [...EARLIER, { name: 'Spike' }]],
    ['an entry with a key this version does not know', [{ name: 'sf-epic', icon: 'mountain' }, ...EARLIER.slice(1)]]
  ])('keeps %s, in its place', (_name, issueTypes) => {
    expect(typesAfter(issueTypes)).toEqual([...issueTypes, SPIKE])
  })

  it.each<[string, unknown[]]>([
    ['with its own description and colour', [{ name: 'sf-spike', description: 'Our way', color: 'PINK' }, ...EARLIER]],
    ['in another case', [...EARLIER, { name: 'SF-Spike' }]],
    ['as a bare name', [...EARLIER, 'sf-spike']]
  ])('leaves alone a list that already names sf-spike %s', (_name, issueTypes) => {
    expect(typesAfter(issueTypes)).toEqual(issueTypes)
  })

  it.each<[string, unknown]>([
    ['an empty list', []],
    ['a string', 'sf-epic'],
    ['an object', { name: 'sf-epic' }],
    ['null', null]
  ])('leaves %s as written, and moves only the version', (_name, issueTypes) => {
    const input = manifestWith({ issueTypes })
    expect(migration006.up(input)).toEqual({ ...input, manifestVersion: 6 })
  })

  it.each<[string, SaaSFoundryManifest]>([
    ['no list', manifestWith({})],
    ['no workflow', manifestWith()]
  ])('declares no type in a manifest with %s', (_name, input) => {
    expect(JSON.stringify(migration006.up(input))).toBe(JSON.stringify({ ...input, manifestVersion: 6 }))
  })

  it('passes over an entry that is neither a type nor a name', () => {
    expect(typesAfter([null, 3, ...EARLIER])).toEqual([null, 3, ...EARLIER, SPIKE])
  })

  it('is idempotent, does not mutate its input, and hands out an entry nobody else holds', () => {
    const input = manifestWith({ issueTypes: EARLIER })
    const snapshot = structuredClone(input)
    const once = migration006.up(input)
    expect(migration006.up(once)).toEqual(once)
    expect(input).toEqual(snapshot)
    once.workflow!.issueTypes![4].color = 'PINK'
    expect(typesAfter(EARLIER)).toEqual([...EARLIER, SPIKE])
  })

  it('does not put sf-spike back in a project that removed it after the migration', () => {
    const { manifest } = runManifestMigrations(manifestWith({ issueTypes: EARLIER }))
    const removed = { ...manifest, workflow: { ...manifest.workflow!, issueTypes: EARLIER } }
    const second = runManifestMigrations(removed)
    expect(manifest.manifestVersion).toBe(targetManifestVersion())
    expect(second.appliedMigrations).toEqual([])
    expect(second.manifest.workflow?.issueTypes).toEqual(EARLIER)
  })
})
