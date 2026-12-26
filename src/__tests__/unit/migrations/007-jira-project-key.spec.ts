import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import Ajv from 'ajv'
import addFormats from 'ajv-formats'

import { manifestMigrations } from '../../../migrations/manifest'
import { migration007 } from '../../../migrations/manifest/007-jira-project-key'
import { runManifestMigrations, targetManifestVersion } from '../../../migrations/manifest/registry'
import type { SaaSFoundryManifest } from '../../../types'

// #1577 (FR-BRD-003, AC-8, TC-BRD-013): the key an older Jira manifest holds in `workflow.projectUrl` moves to `workflow.ticketKey`, and the site leaves the
// repository. What the URL reader takes is in jira-url.spec.ts; here, each row of the table is what the manifest becomes.
const SITE = 'https://your-domain.atlassian.net'
const FORMAT = { pattern: 'type(#N): description', requireTicket: true, types: ['feat'] }
const KEY = { style: 'key', projectKey: 'ABC' }

const manifestWith = (workflow?: Record<string, unknown>): SaaSFoundryManifest =>
  ({
    manifestVersion: 6,
    version: '1.5.0',
    generatedAt: '2026-12-01T00:00:00.000Z',
    structure: 'monorepo',
    projectName: 'acme',
    ...(workflow ? { workflow: { tool: 'jira', commitFormat: FORMAT, workingBranch: 'develop', ...workflow } } : {})
  }) as unknown as SaaSFoundryManifest
const kept = (input: SaaSFoundryManifest) => ({ ...input, manifestVersion: 7 })

describe('migration 007 — the key of a Jira project (#1577)', () => {
  it('goes from 6 to 7 and is the last of the chain', () => {
    expect(migration007).toEqual(expect.objectContaining({ from: 6, to: 7, name: 'jira-project-key' }))
    expect(manifestMigrations[manifestMigrations.length - 1]).toBe(migration007)
    expect(targetManifestVersion()).toBe(7)
  })

  describe.each([
    ['the URL of the old prompt', `${SITE}/browse/ABC`],
    ['a trailing slash', `${SITE}/browse/ABC/`],
    ['a query', `${SITE}/browse/ABC?filter=1`],
    ['a ticket', `${SITE}/browse/ABC-12`],
    ['a team-managed board', `${SITE}/jira/software/projects/ABC/boards/1`],
    ['a company-managed board', `${SITE}/jira/software/c/projects/ABC/boards/1`],
    ['a business project', `${SITE}/jira/core/projects/ABC/board`],
    ['a project page', `${SITE}/projects/ABC`],
    ['a URL given as the domain', 'https://https://your-domain.atlassian.net//browse/ABC']
  ])('%s', (_name, projectUrl) => {
    it('becomes the key, with the commit pattern that goes with it', () => {
      const { workflow, ...rest } = migration007.up(manifestWith({ projectUrl }))
      expect(rest.manifestVersion).toBe(7)
      expect(workflow).toEqual({ tool: 'jira', workingBranch: 'develop', commitFormat: { ...FORMAT, pattern: 'type(N): description' }, ticketKey: KEY })
    })

    it('is removed and nothing else changes when ticketKey says that key already', () => {
      const { workflow } = migration007.up(manifestWith({ projectUrl, ticketKey: KEY }))
      expect(workflow).toEqual({ tool: 'jira', workingBranch: 'develop', commitFormat: FORMAT, ticketKey: KEY })
    })

    it.each([
      ['another key', { style: 'key', projectKey: 'XYZ' }],
      ['numbers', { style: 'number' }],
      ['a key that does not hold', { style: 'key', projectKey: 'abc' }]
    ])('is kept when ticketKey says %s', (_what, ticketKey) => {
      const input = manifestWith({ projectUrl, ticketKey })
      expect(migration007.up(input)).toEqual(kept(input))
    })
  })

  it.each([
    ['a lowercase key', `${SITE}/browse/abc`],
    ['a one-letter key', `${SITE}/browse/A`],
    ['a dashboard', `${SITE}/jira/dashboards/1`],
    ['a key in the query', `${SITE}/secure/RapidBoard.jspa?projectKey=ABC`],
    ['the site alone', SITE],
    ['a text that is no URL', 'ABC'],
    ['a GitHub board', 'https://github.com/orgs/your-organisation/projects/1'],
    ['a value that is no text', { url: `${SITE}/browse/ABC` }]
  ])('keeps the URL and writes no key: %s', (_name, projectUrl) => {
    const input = manifestWith({ projectUrl })
    expect(migration007.up(input)).toEqual(kept(input))
  })

  it('removes an empty URL, and writes no key', () => {
    const input = manifestWith({ projectUrl: '' })
    const { workflow } = migration007.up(input)
    expect(workflow).toEqual({ tool: 'jira', workingBranch: 'develop', commitFormat: FORMAT })
  })

  it.each<[string, SaaSFoundryManifest]>([
    ['a GitHub Projects project', manifestWith({ tool: 'github-projects', projectUrl: 'https://github.com/orgs/your-organisation/projects/1' })],
    ['another tool, whatever its URL', manifestWith({ tool: 'github-projects', projectUrl: `${SITE}/browse/ABC` })],
    ['a Jira project with no URL', manifestWith({})],
    ['no workflow', manifestWith()]
  ])('changes the version alone: %s', (_name, input) => {
    expect(JSON.stringify(migration007.up(input))).toBe(JSON.stringify(kept(input)))
  })

  it.each([
    ['no commit format', undefined],
    ['a pattern of the project, with no ticket in it', { ...FORMAT, pattern: '<gitmoji> description' }],
    ['a pattern that is no text', { ...FORMAT, pattern: 12 }]
  ])('leaves the commit format as written: %s', (_name, commitFormat) => {
    const { workflow } = migration007.up(manifestWith({ projectUrl: `${SITE}/browse/ABC`, commitFormat }))
    expect(workflow?.commitFormat).toEqual(commitFormat)
    expect(workflow?.ticketKey).toEqual(KEY)
  })

  it('is idempotent, and does not mutate its input', () => {
    const input = manifestWith({ projectUrl: `${SITE}/browse/ABC` })
    const snapshot = structuredClone(input)
    const once = migration007.up(input)
    expect(migration007.up(once)).toEqual(once)
    expect(input).toEqual(snapshot)
    expect(runManifestMigrations(once).appliedMigrations).toEqual([])
  })

  it('leaves a manifest the schema accepts, with no site in it', () => {
    const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures/007-jira-project-key/before.json'), 'utf8')) as SaaSFoundryManifest
    const after = migration007.up(fixture)
    const ajv = new Ajv({ strict: false, allErrors: true })
    addFormats(ajv)
    const validate = ajv.compile(JSON.parse(readFileSync(join(__dirname, '../../../../schemas/saasfoundry-manifest.schema.json'), 'utf8')))
    expect([validate(after), validate.errors]).toEqual([true, null])
    expect(JSON.stringify(after)).not.toMatch(/atlassian|your-domain/)
  })
})
