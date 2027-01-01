import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { CiPlacementError, ciBlockWithMachine, recordMachine } from '../../../ci/placement-record'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'

// #1420 (FR-CIP-006, AC-3) — `recordMachine` writes one machine of `ci.resources.machines` and nothing else: through the locked, edit-detecting writer of
// the manifest, only when the `ci` block is still the one the developer was shown, and never an entry that the reader of the block would not read back as
// it is (an address, a user, a key, a number that does not hold).

const entry = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: false, ...extra })
const other = { label: 'builder', platform: 'linux', trusted: true, commitment: { maxCores: 2 } }

describe('recordMachine (#1420)', () => {
  let restoreEnv: () => void
  let sandbox: ReportSandbox | undefined

  beforeEach(() => {
    restoreEnv = withoutGitEnv()
  })

  afterEach(() => {
    sandbox?.cleanup()
    sandbox = undefined
    restoreEnv()
  })

  const project = (ci: Record<string, unknown> | undefined) => {
    sandbox = reportSandbox(ci)
    return sandbox.root
  }
  const manifestOf = (root: string) => JSON.parse(readFileSync(join(root, '.saasfoundry.json'), 'utf8'))

  describe('the block it writes', () => {
    it('adds the first machine to a project that records no ci block, with GitHub and this computer beside it', () => {
      expect(ciBlockWithMachine(undefined, 'mac-mini', entry())).toEqual({ resources: { github: {}, local: {}, machines: [entry()] } })
    })

    it('adds a machine at the end of the list and keeps every other key as it was', () => {
      const ci = {
        resources: { github: { plan: 'free' }, local: {}, machines: [other] },
        policy: { mode: 'fixed', resource: 'github' },
        placement: { agentTests: 'github' },
        needs: { release: { secrets: true } }
      }
      expect(ciBlockWithMachine(ci, 'mac-mini', entry())).toEqual({ ...ci, resources: { github: { plan: 'free' }, local: {}, machines: [other, entry()] } })
    })

    it('replaces the entry of the same label where it stands, whatever the case of the label', () => {
      const ci = { resources: { github: {}, local: {}, machines: [other, entry({ trusted: true }), { label: 'z', platform: 'linux', trusted: false }] } }
      const next = ciBlockWithMachine(ci, 'MAC-MINI', entry({ trusted: false }))
      expect((next.resources as { machines: unknown[] }).machines).toEqual([other, entry({ trusted: false }), { label: 'z', platform: 'linux', trusted: false }])
    })

    it('adds a block to ci.resources when ci holds others but no resources', () => {
      expect(ciBlockWithMachine({ policy: { mode: 'fixed' } }, 'mac-mini', entry())).toEqual({ policy: { mode: 'fixed' }, resources: { github: {}, local: {}, machines: [entry()] } })
    })

    it('does not change the block it was given', () => {
      const ci = { resources: { github: {}, local: {}, machines: [other] } }
      const before = JSON.stringify(ci)
      ciBlockWithMachine(ci, 'mac-mini', entry())
      expect(JSON.stringify(ci)).toBe(before)
    })

    it.each([
      ['a ci block that is not an object', 'text'],
      ['resources that are not an object', { resources: [] }],
      ['machines that are not a list', { resources: { machines: {} } }]
    ])('refuses %s, and says to fix it first', (_name, ci) => {
      expect(() => ciBlockWithMachine(ci, 'mac-mini', entry())).toThrow(CiPlacementError)
    })

    it('refuses an entry whose label is not the one it replaces', () => {
      expect(() => ciBlockWithMachine(undefined, 'builder', entry())).toThrow(CiPlacementError)
    })
  })

  describe('the write', () => {
    it('records the first machine in the manifest and keeps the rest of the file', async () => {
      const root = project(undefined)
      await recordMachine({ root, label: 'mac-mini', expected: undefined, next: entry() })
      const manifest = manifestOf(root)
      expect(manifest.ci).toEqual({ resources: { github: {}, local: {}, machines: [entry()] } })
      expect(manifest.projectName).toBe('external')
      expect(manifest.manifestVersion).toBe(5)
    })

    it('replaces a machine and leaves the other one, the policy and the placement untouched', async () => {
      const ci = {
        resources: { github: {}, local: {}, machines: [other, entry({ trusted: true })] },
        policy: { mode: 'fixed', resource: 'github' },
        placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' }
      }
      const root = project(ci)
      await recordMachine({ root, label: 'mac-mini', expected: ci, next: entry({ trusted: false, commitment: { maxCores: 4 } }) })
      expect(manifestOf(root).ci).toEqual({ ...ci, resources: { github: {}, local: {}, machines: [other, entry({ trusted: false, commitment: { maxCores: 4 } })] } })
    })

    it('refuses when the ci block changed since the preview, and writes nothing', async () => {
      const ci = { resources: { github: {}, local: {}, machines: [other] } }
      const root = project(ci)
      const shown = { ...ci, policy: { mode: 'fixed', resource: 'github' } }
      const error = await recordMachine({ root, label: 'mac-mini', expected: shown, next: entry() }).catch((caught: Error) => caught)
      expect(error).toBeInstanceOf(CiPlacementError)
      expect((error as CiPlacementError).exitCode).toBe(1)
      expect(manifestOf(root).ci).toEqual(ci)
    })

    it('refuses when the machine was edited by hand after the preview, even in a key it does not write', async () => {
      const ci = { resources: { github: {}, local: {}, machines: [entry()] }, placement: { nightly: 'github' } }
      const root = project(ci)
      const edited = { ...ci, placement: { nightly: 'mac-mini' } }
      writeFileSync(join(root, '.saasfoundry.json'), `${JSON.stringify({ ...manifestOf(root), ci: edited }, null, 2)}\n`)
      await expect(recordMachine({ root, label: 'mac-mini', expected: ci, next: entry({ trusted: true }) })).rejects.toMatchObject({ exitCode: 1 })
      expect(manifestOf(root).ci).toEqual(edited)
    })

    it('says nothing about the machine in the error: only that the block changed', async () => {
      const root = project({ resources: { github: {}, local: {}, machines: [other] } })
      const error = await recordMachine({ root, label: 'mac-mini', expected: {}, next: entry() }).catch((caught: Error) => caught)
      expect((error as Error).message).toMatch(/changed since the preview/)
    })
  })

  describe('what it never writes', () => {
    const refused: Array<[string, Record<string, unknown>]> = [
      ['an address beside the label', entry({ address: '192.0.2.10' })],
      ['a host name', entry({ host: 'builder.example.com' })],
      ['a user', entry({ user: 'ci' })],
      ['a key or a token', entry({ token: 'abc' })],
      ['the SSH alias', entry({ ssh: 'builder-one' })],
      ['an address in the commitment', entry({ commitment: { maxCores: 2, url: 'https://example.com/' } })],
      ['the address of a protected site', entry({ commitment: { protect: [{ label: 'blog', maxResponseMs: 800, url: 'https://example.com/' }] } })],
      ['a number that does not hold', entry({ commitment: { maxCores: 0 } })],
      ['a platform that does not exist', entry({ platform: 'plan9' })],
      ['a label that is an address', entry({ label: '192.0.2.10' })]
    ]
    it.each(refused)('refuses %s, and leaves the manifest as it was', async (_name, next) => {
      const root = project(undefined)
      const before = readFileSync(join(root, '.saasfoundry.json'), 'utf8')
      await expect(recordMachine({ root, label: next.label as string, expected: undefined, next })).rejects.toBeInstanceOf(CiPlacementError)
      expect(readFileSync(join(root, '.saasfoundry.json'), 'utf8')).toBe(before)
    })

    it('does not echo what it refused', async () => {
      const root = project(undefined)
      const error = await recordMachine({ root, label: 'mac-mini', expected: undefined, next: entry({ token: 'abc-secret-value', commitment: { maxCores: 2 } }) }).catch((caught: Error) => caught)
      expect(error).toBeInstanceOf(CiPlacementError)
      expect(JSON.stringify([(error as Error).message, (error as CiPlacementError).remediation])).not.toContain('abc-secret-value')
    })
  })
})
