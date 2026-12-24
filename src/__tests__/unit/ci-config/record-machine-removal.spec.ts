import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { CiPlacementError, ciBlockWithoutMachine, recordMachineRemoval, referencesTo } from '../../../ci/placement-record'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'

// #1421 (FR-CIP-007, AC-2) — `recordMachineRemoval` takes one machine out of `ci.resources.machines` with what names it, in ONE change, through the locked, edit-detecting
// writer of the manifest: only when the `ci` block is still the one the developer was shown, and never into a block that the reader would not read back as it was
// shown (another machine changed, the machine still named, an issue the block did not carry before).

const vault = { label: 'vault', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }
const builder = { label: 'builder', platform: 'linux', arch: 'x64', trusted: false, via: 'executor' }
const BLOCK = {
  resources: { github: {}, local: {}, machines: [vault, builder] },
  needs: { release: { secrets: true } },
  policy: { mode: 'fixed', resource: 'vault' },
  placement: { agentTests: 'vault', prReady: 'local', nightly: 'builder', release: 'vault' },
  overflow: { to: 'vault', when: 'busy' }
}

describe('referencesTo (#1421)', () => {
  it('lists every place that names the machine besides its own entry, without regard to case', () => {
    expect(referencesTo(BLOCK, 'VAULT')).toEqual(['ci.policy.resource', 'ci.placement.agentTests', 'ci.placement.release', 'ci.overflow.to'])
  })

  it('lists nothing for a machine that is not named, and for a block that is not an object', () => {
    expect(referencesTo(BLOCK, 'ghost')).toEqual([])
    expect(referencesTo('text', 'vault')).toEqual([])
    expect(referencesTo(undefined, 'vault')).toEqual([])
  })
})

describe('ciBlockWithoutMachine (#1421)', () => {
  it('takes the machine out, drops the resource of the policy and the overflow that name it, and keeps every other key as it was', () => {
    const next = ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: 'local', release: 'github' })
    expect(next).toEqual({
      resources: { github: {}, local: {}, machines: [builder] },
      needs: { release: { secrets: true } },
      policy: { mode: 'fixed' },
      placement: { agentTests: 'local', prReady: 'local', nightly: 'builder', release: 'github' }
    })
    expect(Object.keys(next)).toEqual(['resources', 'needs', 'policy', 'placement'])
  })

  it('removes a kind from the placement for null, and the placement itself when nothing is left in it', () => {
    expect(ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: null, prReady: null, nightly: null, release: null }).placement).toBeUndefined()
    expect((ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: null, release: null }).placement as Record<string, unknown>).nightly).toBe('builder')
  })

  it('changes a key where it stands, so that the order of the placement is the developer’s', () => {
    const next = ciBlockWithoutMachine(BLOCK, 'vault', { release: 'github', agentTests: 'local' })
    expect(Object.keys(next.placement as object)).toEqual(['agentTests', 'prReady', 'nightly', 'release'])
  })

  it('records a kind that had no key, last, in the order of the kinds', () => {
    const next = ciBlockWithoutMachine({ resources: { github: {}, local: {}, machines: [vault] } }, 'vault', { release: 'github', nightly: 'local' })
    expect(Object.keys(next.placement as object)).toEqual(['nightly', 'release'])
  })

  it('leaves a list of no machine, which the schema allows', () => {
    expect(ciBlockWithoutMachine({ resources: { github: {}, local: {}, machines: [vault] } }, 'vault').resources).toEqual({ github: {}, local: {}, machines: [] })
  })

  it('removes the entry whatever the case of the label', () => {
    expect((ciBlockWithoutMachine(BLOCK, 'Vault').resources as { machines: unknown[] }).machines).toEqual([builder])
  })

  it('does not change the block it was given', () => {
    const before = JSON.stringify(BLOCK)
    ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: 'local' })
    expect(JSON.stringify(BLOCK)).toBe(before)
  })

  it('refuses a machine that is not in the list, exit 1', () => {
    expect(() => ciBlockWithoutMachine(BLOCK, 'ghost')).toThrow(expect.objectContaining({ exitCode: 1 }))
  })

  it('refuses a label that two entries share, exit 2: it is not clear which to remove', () => {
    const twice = { resources: { github: {}, local: {}, machines: [vault, { ...vault, label: 'VAULT' }] } }
    expect(() => ciBlockWithoutMachine(twice, 'vault')).toThrow(expect.objectContaining({ exitCode: 2 }))
  })

  it.each([
    ['a ci block that is not an object', 'text'],
    ['no resources', {}],
    ['resources that are not an object', { resources: [] }],
    ['machines that are not a list', { resources: { machines: {} } }]
  ])('refuses %s, exit 2, and says to fix it first', (_name, ci) => {
    expect(() => ciBlockWithoutMachine(ci, 'vault')).toThrow(expect.objectContaining({ exitCode: 2 }))
  })
})

describe('recordMachineRemoval (#1421)', () => {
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

  it('writes the block without the machine in one change, and keeps the rest of the file', async () => {
    const root = project(BLOCK)
    const next = ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: 'local', release: 'github' })
    await recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next })

    const manifest = manifestOf(root)
    expect(manifest.ci).toEqual(next)
    expect(manifest.projectName).toBe('external')
    expect(manifest.manifestVersion).toBe(5)
    expect(readFileSync(join(root, '.saasfoundry.json'), 'utf8').endsWith('}\n')).toBe(true)
  })

  it('refuses when the ci block changed since the preview, exit 1, and writes nothing', async () => {
    const root = project(BLOCK)
    const next = ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: 'local', release: 'github' })
    const shown = { ...BLOCK, placement: { ...BLOCK.placement, prReady: 'builder' } }
    const error = await recordMachineRemoval({ root, label: 'vault', expected: shown, next }).catch((caught: Error) => caught)

    expect(error).toBeInstanceOf(CiPlacementError)
    expect((error as CiPlacementError).exitCode).toBe(1)
    expect((error as Error).message).toMatch(/changed since the preview/)
    expect(manifestOf(root).ci).toEqual(BLOCK)
  })

  it('refuses when someone edited the manifest after the preview, even in a key the removal does not write', async () => {
    const root = project(BLOCK)
    const next = ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: 'local', release: 'github' })
    const edited = { ...BLOCK, needs: { release: { secrets: false } } }
    writeFileSync(join(root, '.saasfoundry.json'), `${JSON.stringify({ ...manifestOf(root), ci: edited }, null, 2)}\n`)

    await expect(recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next })).rejects.toMatchObject({ exitCode: 1 })
    expect(manifestOf(root).ci).toEqual(edited)
  })

  it('refuses a block that still names the machine, and writes nothing', async () => {
    const root = project(BLOCK)
    // the machine leaves the list and a kind stays recorded on it: the manifest would name a machine that is not declared
    const next = { ...(ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: 'local', release: 'github' }) as Record<string, unknown>), overflow: { to: 'vault', when: 'busy' } }
    await expect(recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next })).rejects.toMatchObject({ exitCode: 1 })
    expect(manifestOf(root).ci).toEqual(BLOCK)
  })

  it('refuses a block in which another machine changed, and writes nothing', async () => {
    const root = project(BLOCK)
    const next = ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: 'local', release: 'github' })
    const changed = { ...next, resources: { github: {}, local: {}, machines: [{ ...builder, trusted: true }] } }
    await expect(recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next: changed })).rejects.toMatchObject({ exitCode: 1 })
    expect(manifestOf(root).ci).toEqual(BLOCK)
  })

  it('refuses a block that carries an issue the block did not carry before, and writes nothing', async () => {
    const root = project(BLOCK)
    const next = ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: 'local', release: 'github' })
    const broken = { ...next, placement: { ...(next.placement as object), nightly: 'not-a-resource' } }
    await expect(recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next: broken })).rejects.toMatchObject({ exitCode: 1 })
    expect(manifestOf(root).ci).toEqual(BLOCK)
  })

  it('says nothing about the machine in the refusal of a changed block: only that it changed', async () => {
    const root = project(BLOCK)
    const error = await recordMachineRemoval({ root, label: 'vault', expected: {}, next: ciBlockWithoutMachine(BLOCK, 'vault', { agentTests: 'local', release: 'github' }) }).catch(
      (caught: Error) => caught
    )
    expect(JSON.stringify([(error as Error).message, (error as CiPlacementError).remediation])).not.toContain('vault')
  })
})
