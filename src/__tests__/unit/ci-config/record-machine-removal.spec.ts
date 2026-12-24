import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { CiConfigIssue } from '../../../ci/config-issue'
import type { LocalPlatform } from '../../../ci/constraints'
import { CiPlacementError, addedIssues, ciBlockWithoutMachine, recordCiPolicy, recordMachine, recordMachineRemoval, referencesTo, writeFailureCause } from '../../../ci/placement-record'
import type { CiKind, CiResourceId } from '../../../types'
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

describe('addedIssues (#1421, third review, L2)', () => {
  const state = (path: string, issue: string): CiConfigIssue => ({ path, issue, remediation: 'Fix it.', kind: 'state' })
  const none: Record<CiKind, CiResourceId | null> = { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' }
  const reading = (issues: CiConfigIssue[], placement: Partial<Record<CiKind, CiResourceId | null>> = {}) => ({ issues, placement: { ...none, ...placement } })

  it('does not count an issue of a kind that had no place and has none: the removal did not cause it', () => {
    const before = reading([state('ci.placement.release', 'The release builds cannot be placed: no resource is trusted.')], { release: null })
    const after = reading([state('ci.placement.release', 'The release builds cannot be placed: no resource is trusted (and none is declared).')], { release: null })
    expect(addedIssues(before, after)).toEqual([])
  })

  it('does not count an issue of a kind that has a place, when its words are the same ones', () => {
    const issue = state('ci.placement.nightly', 'ci.placement.nightly is "local", which a constraint refuses: the nightly suites run on github.')
    expect(addedIssues(reading([issue]), reading([issue]))).toEqual([])
  })

  it('counts an issue at the key of a kind that has a place now, when its reason is not the one that stood: an old issue does not hide a new one', () => {
    const was = state('ci.placement.prReady', 'The pull-request-ready check cannot be placed: runner-limits.')
    const now = state('ci.placement.prReady', 'ci.placement.prReady is "other", which a constraint refuses (secrets-trusted): the pull-request-ready check run on github.')
    expect(addedIssues(reading([was], { prReady: null }), reading([now], { prReady: 'github' }))).toEqual([now])
  })

  it('keeps an issue that is no kind of work known by its key: the fork pull requests', () => {
    const was = state('ci.placement.forkPullRequests', 'A pull request from a fork would run on a lent machine.')
    const now = state('ci.placement.forkPullRequests', 'A pull request from a fork would run on another lent machine.')
    expect(addedIssues(reading([was]), reading([now]))).toEqual([])
  })

  it('counts an issue at a key that had none', () => {
    const now = state('ci.placement.nightly', 'The nightly suites cannot be placed: platform-match.')
    expect(addedIssues(reading([]), reading([now], { nightly: null }))).toEqual([now])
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

  // the release needs secrets and only this computer (and the machine that leaves) takes them: it goes to this computer
  const MOVED = { agentTests: 'local', release: 'local' }

  it('writes the block without the machine in one change, and keeps the rest of the file', async () => {
    const root = project(BLOCK)
    const next = ciBlockWithoutMachine(BLOCK, 'vault', MOVED)
    await recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next })

    const manifest = manifestOf(root)
    expect(manifest.ci).toEqual(next)
    expect(manifest.projectName).toBe('external')
    expect(manifest.manifestVersion).toBe(5)
    expect(readFileSync(join(root, '.saasfoundry.json'), 'utf8').endsWith('}\n')).toBe(true)
  })

  it('refuses when the ci block changed since the preview, exit 1, and writes nothing', async () => {
    const root = project(BLOCK)
    const next = ciBlockWithoutMachine(BLOCK, 'vault', MOVED)
    const shown = { ...BLOCK, placement: { ...BLOCK.placement, prReady: 'builder' } }
    const error = await recordMachineRemoval({ root, label: 'vault', expected: shown, next }).catch((caught: Error) => caught)

    expect(error).toBeInstanceOf(CiPlacementError)
    expect((error as CiPlacementError).exitCode).toBe(1)
    expect((error as Error).message).toMatch(/changed since the preview/)
    expect(manifestOf(root).ci).toEqual(BLOCK)
  })

  it('refuses when someone edited the manifest after the preview, even in a key the removal does not write', async () => {
    const root = project(BLOCK)
    const next = ciBlockWithoutMachine(BLOCK, 'vault', MOVED)
    const edited = { ...BLOCK, needs: { release: { secrets: false } } }
    writeFileSync(join(root, '.saasfoundry.json'), `${JSON.stringify({ ...manifestOf(root), ci: edited }, null, 2)}\n`)

    await expect(recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next })).rejects.toMatchObject({ exitCode: 1 })
    expect(manifestOf(root).ci).toEqual(edited)
  })

  it('refuses a block that still names the machine, and writes nothing', async () => {
    const root = project(BLOCK)
    // the machine leaves the list and a kind stays recorded on it: the manifest would name a machine that is not declared
    const next = { ...(ciBlockWithoutMachine(BLOCK, 'vault', MOVED) as Record<string, unknown>), overflow: { to: 'vault', when: 'busy' } }
    await expect(recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next })).rejects.toMatchObject({ exitCode: 1 })
    expect(manifestOf(root).ci).toEqual(BLOCK)
  })

  it('refuses a block in which another machine changed, and writes nothing', async () => {
    const root = project(BLOCK)
    const next = ciBlockWithoutMachine(BLOCK, 'vault', MOVED)
    const changed = { ...next, resources: { github: {}, local: {}, machines: [{ ...builder, trusted: true }] } }
    await expect(recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next: changed })).rejects.toMatchObject({ exitCode: 1 })
    expect(manifestOf(root).ci).toEqual(BLOCK)
  })

  it('refuses a block that carries an issue the block did not carry before, and writes nothing', async () => {
    const root = project(BLOCK)
    const next = ciBlockWithoutMachine(BLOCK, 'vault', MOVED)
    const broken = { ...next, placement: { ...(next.placement as object), nightly: 'not-a-resource' } }
    await expect(recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next: broken })).rejects.toMatchObject({ exitCode: 1 })
    expect(manifestOf(root).ci).toEqual(BLOCK)
  })

  it('says nothing about the machine in the refusal of a changed block: only that it changed', async () => {
    const root = project(BLOCK)
    const error = await recordMachineRemoval({ root, label: 'vault', expected: {}, next: ciBlockWithoutMachine(BLOCK, 'vault', MOVED) }).catch((caught: Error) => caught)
    expect(JSON.stringify([(error as Error).message, (error as CiPlacementError).remediation])).not.toContain('vault')
  })

  describe('where the placement stands against the constraints, once the machine is gone (B1)', () => {
    const MAC: LocalPlatform = { platform: 'macos', arch: 'arm64' }
    /** What `sf ci policy set fixed github` records: the nightly suites need secrets, GitHub is not trusted, so the only trusted machine takes them. */
    const FIXED_ON_GITHUB = {
      resources: { github: {}, local: {}, machines: [vault] },
      needs: { nightly: { secrets: true } },
      policy: { mode: 'fixed', resource: 'github' },
      placement: { agentTests: 'github', prReady: 'github', nightly: 'vault', release: 'github' }
    }
    /** A kind that no declared resource takes, before the removal and after it: the prReady check needs a Windows machine, and none is declared. */
    const NOWHERE = {
      resources: { github: {}, local: {}, machines: [{ label: 'box', platform: 'linux', arch: 'x64', trusted: false, via: 'executor' }] },
      needs: { prReady: { secrets: true, platform: 'windows' } },
      placement: { prReady: 'box' }
    }

    it('refuses a block that records a kind where the policy that stays no longer puts it: generation and sf ci policy set would both refuse the project', async () => {
      const root = project(FIXED_ON_GITHUB)
      // the nightly suites go to this computer, and the policy stays fixed on GitHub, which gives them no place now that the trusted machine is gone
      const next = ciBlockWithoutMachine(FIXED_ON_GITHUB, 'vault', { nightly: 'local' })
      expect((next.policy as Record<string, unknown>).resource).toBe('github')

      const error = await recordMachineRemoval({ root, label: 'vault', expected: FIXED_ON_GITHUB, next, context: { localPlatform: MAC } }).catch((caught: Error) => caught)
      expect(error).toBeInstanceOf(CiPlacementError)
      expect((error as CiPlacementError).exitCode).toBe(1)
      expect((error as Error).message).toContain('ci.placement.nightly')
      expect(manifestOf(root).ci).toEqual(FIXED_ON_GITHUB)
    })

    it('writes the block once the policy that no longer gives the placement is dropped', async () => {
      const root = project(FIXED_ON_GITHUB)
      const next = { ...ciBlockWithoutMachine(FIXED_ON_GITHUB, 'vault', { nightly: 'local' }), policy: { mode: 'fixed' } }
      await recordMachineRemoval({ root, label: 'vault', expected: FIXED_ON_GITHUB, next, context: { localPlatform: MAC } })
      expect(manifestOf(root).ci).toEqual(next)
    })

    it('accepts the issue of a kind that had nowhere to run before the removal and has none after it', async () => {
      const root = project(NOWHERE)
      const next = ciBlockWithoutMachine(NOWHERE, 'box', { prReady: null })
      await recordMachineRemoval({ root, label: 'box', expected: NOWHERE, next, context: { localPlatform: MAC } })
      expect(manifestOf(root).ci).toEqual(next)
    })

    it('judges the block against the platform of this computer, as the preview did, and not against an unknown one', async () => {
      // nightly needs a Mac, and this computer is one: it holds there. Read with no platform it would be refused, and the preview would have lied.
      const ci = { resources: { github: {}, local: {}, machines: [vault] }, needs: { nightly: { platform: 'macos' } }, placement: { nightly: 'github' } }
      const root = project(ci)
      const next = ciBlockWithoutMachine(ci, 'vault', { nightly: 'local' })
      await expect(recordMachineRemoval({ root, label: 'vault', expected: ci, next })).rejects.toMatchObject({ exitCode: 1 })
      await recordMachineRemoval({ root, label: 'vault', expected: ci, next, context: { localPlatform: MAC } })
      expect(manifestOf(root).ci).toEqual(next)
    })
  })

  describe('the cause of a failed write (L1)', () => {
    const coded = (code: string, message: string): Error => Object.assign(new Error(message), { code })

    it('says the code of a system error and never its message, which carries the path', () => {
      expect(writeFailureCause(coded('EACCES', "EACCES: permission denied, open '/home/someone/project/.saasfoundry.json.lock'"))).toBe('EACCES')
      expect(writeFailureCause(coded('ENOSPC', 'ENOSPC: no space left on device, write'))).toBe('ENOSPC')
    })

    it('says a sentence of the writer as it is, without its final period', () => {
      expect(writeFailureCause(new Error('A technical transition is in progress.'))).toBe('A technical transition is in progress')
    })

    it('says nothing of a message that holds a path, a quoted piece of a file or anything that is not a plain sentence', () => {
      for (const message of [
        'Cannot write /home/someone/project/.saasfoundry.json',
        'Cannot write C:\\Users\\someone\\project',
        `Unexpected token 'x', "{"token":"x" is not valid JSON`,
        'Unexpected token } in JSON at position 5 {"a":1}',
        'lower case does not start a sentence',
        'Short'
      ])
        expect(writeFailureCause(new Error(message))).toBe('unknown error')
      expect(writeFailureCause('a string')).toBe('unknown error')
      expect(writeFailureCause(undefined)).toBe('unknown error')
    })
  })

  describe('a write that fails (L1)', () => {
    const asRoot = process.getuid?.() === 0
    const closed = async (root: string, write: () => Promise<unknown>): Promise<Error> => {
      chmodSync(root, 0o555)
      try {
        return (await write().catch((caught: Error) => caught)) as Error
      } finally {
        chmodSync(root, 0o755)
      }
    }

    // a folder that cannot be written is the failure of the system that carries its path in its message: the refusal says the code and never the path
    ;(asRoot ? it.skip : it)('says the code of the system and never the path, in the removal of a machine', async () => {
      const root = project(BLOCK)
      const error = await closed(root, () => recordMachineRemoval({ root, label: 'vault', expected: BLOCK, next: ciBlockWithoutMachine(BLOCK, 'vault', MOVED) }))
      expect(error).toBeInstanceOf(CiPlacementError)
      expect((error as CiPlacementError).exitCode).toBe(1)
      expect(error.message).toMatch(/was not written \([A-Z]+\)/)
      expect(error.message).not.toContain(root)
      expect(manifestOf(root).ci).toEqual(BLOCK)
    })
    ;(asRoot ? it.skip : it)('says the code of the system and never the path, in the recording of a machine', async () => {
      const root = project(BLOCK)
      const next = { label: 'extra', platform: 'linux', arch: 'x64', trusted: false, via: 'executor' }
      const error = await closed(root, () => recordMachine({ root, label: 'extra', expected: BLOCK, next }))
      expect(error).toBeInstanceOf(CiPlacementError)
      expect(error.message).toMatch(/was not written \([A-Z]+\)/)
      expect(error.message).not.toContain(root)
    })
    ;(asRoot ? it.skip : it)('says the code of the system and never the path, in the recording of a policy', async () => {
      const root = project(BLOCK)
      const error = await closed(root, () => recordCiPolicy({ root, expected: BLOCK, next: { ...BLOCK, policy: { mode: 'fixed' } } }))
      expect(error).toBeInstanceOf(CiPlacementError)
      expect(error.message).toMatch(/was not written \([A-Z]+\)/)
      expect(error.message).not.toContain(root)
    })
  })
})
