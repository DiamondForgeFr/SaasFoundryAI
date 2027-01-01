import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { LocalPlatform } from '../../../ci/constraints'
import { planDefinitions } from '../../../ci/definitions'
import { readCiPlacement } from '../../../ci/placement'
import { analyzeMachine } from '../../../ci/machine/analysis'
import { runMachineRemove, type MachineRemoveDeps, type MachineRemoveOptions } from '../../../ci/machine/remove'
import { machineStorePath, readMachineStore, storedAnalysisOf, updateMachineLocal } from '../../../ci/machine/store'
import { CiPlacementError } from '../../../ci/placement-record'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'
import { fakeMachine, NONCE } from './fake-machine'

// #1421 (FR-CIP-007, AC-1 and AC-2) — `sf ci machine remove`: takes a machine out of the manifest after showing, kind by kind, where the work runs without it. A kind
// that would have nowhere to run is named before any question, and `--yes` never places it. Nothing is written without the developer's validation, and nothing is written
// over a block that changed since the preview. What the clone kept of the machine goes with it, and no value of it is ever printed.

const ALIAS = 'lent-box-alias'
const SITE = 'https://example.com/health'

const WORKFLOW = '.github/workflows/test.yml'
const KINDS = ['agentTests', 'prReady', 'nightly', 'release'] as const

const vault = { label: 'vault', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }
const builder = { label: 'builder', platform: 'linux', arch: 'x64', trusted: false, via: 'executor' }
const resources = (machines: unknown[], extra: Record<string, unknown> = {}) => ({ resources: { github: {}, local: {}, machines }, ...extra })

/** What `sf ci policy set fixed vault` records: the policy, and every kind under the machine. */
const ALL_ON_VAULT = { agentTests: 'vault', prReady: 'vault', nightly: 'vault', release: 'vault' }
/** The nightly suites need secrets and the only trusted machine runs everything: removing it leaves the nightly suites with nowhere but this computer (AC-1). */
const ONLY_TRUSTED = resources([vault], { needs: { nightly: { secrets: true } }, policy: { mode: 'fixed', resource: 'vault' }, placement: ALL_ON_VAULT })
/** The same need, and nothing recorded: the nightly suites run on the trusted machine only because a constraint moved them there, and the removal must not hide it. */
const MOVED_BY_A_CONSTRAINT = resources([vault], { needs: { nightly: { secrets: true } } })
/** The nightly suites need secrets and a Windows machine: no resource is left that accepts them, so the removal stops. */
const NOTHING_ACCEPTS = resources([{ label: 'win-box', platform: 'windows', arch: 'x64', trusted: true, via: 'executor' }], {
  needs: { nightly: { secrets: true, platform: 'windows' } },
  placement: { nightly: 'win-box' }
})
/** Two machines: the nightly suites run on the one that leaves, the tests of the agent on the one that stays. */
const TWO_MACHINES = resources([vault, builder], { placement: { agentTests: 'builder', prReady: 'local', nightly: 'vault', release: 'github' } })

/** What `sf ci policy set fixed github` records while the nightly suites need secrets: GitHub is not trusted, so the one trusted machine takes them. */
const FIXED_ON_GITHUB = resources([vault], {
  needs: { nightly: { secrets: true } },
  policy: { mode: 'fixed', resource: 'github' },
  placement: { agentTests: 'github', prReady: 'github', nightly: 'vault', release: 'github' }
})
/** The same, for the pull-request-ready check: it needs secrets and the one trusted machine takes it. */
const PR_READY_ON_VAULT = resources([vault], {
  needs: { prReady: { secrets: true } },
  policy: { mode: 'fixed', resource: 'github' },
  placement: { agentTests: 'github', prReady: 'vault', nightly: 'github', release: 'github' }
})
/** Fixed on a machine that is not trusted, with a trusted one beside it that takes the nightly suites. */
const FIXED_ON_BUILDER = resources([vault, builder], {
  needs: { nightly: { secrets: true } },
  policy: { mode: 'fixed', resource: 'builder' },
  placement: { agentTests: 'builder', prReady: 'builder', nightly: 'vault', release: 'builder' }
})
/** Two trusted machines, fixed on GitHub: the nightly suites run on the first, so the second can leave and the policy still gives the placement. */
const vaultTwo = { ...vault, label: 'vault-two' }
const TWO_TRUSTED = resources([vault, vaultTwo], {
  needs: { nightly: { secrets: true } },
  policy: { mode: 'fixed', resource: 'github' },
  placement: { agentTests: 'github', prReady: 'github', nightly: 'vault', release: 'github' }
})
/** Every kind is recorded on a machine that is not trusted, fixed on it, and the pull-request-ready check has come to need secrets since: it ran nowhere. */
const NAMED_WITH_NO_PLACE = resources([builder], {
  needs: { prReady: { secrets: true } },
  policy: { mode: 'fixed', resource: 'builder' },
  placement: { agentTests: 'builder', prReady: 'builder', nightly: 'builder', release: 'builder' }
})
/** A Mac recorded as a self-hosted runner takes no work: the tests of the agent that name it run nowhere. */
const mac = { label: 'mac', platform: 'macos', arch: 'arm64', trusted: true, via: 'runner' }
const MAC_AS_A_RUNNER = resources([mac], { placement: { agentTests: 'mac' } })
/** The pull-request-ready check needs a Windows machine and secrets, and there is none: it has nowhere to run, with the machine and without it. */
const NOWHERE_AFTER_TOO = resources([builder], { needs: { prReady: { secrets: true, platform: 'windows' } }, placement: { prReady: 'builder' } })
/** The release builds have nowhere to run, and the machine that leaves does not run them: only the tests of the agent are on it. */
const ANOTHER_KIND_HAS_NO_PLACE = resources([vault, builder], { needs: { release: { secrets: true, platform: 'windows' } }, placement: { agentTests: 'vault' } })

/** Two trusted runners, fixed on GitHub, and the pull-request-ready check needs secrets: the policy puts it on the first trusted machine, and on the second once the first is gone. */
const other = { ...vault, label: 'other' }
const POLICY_STILL_PLACES = resources([vault, other], {
  needs: { prReady: { secrets: true } },
  policy: { mode: 'fixed', resource: 'github' },
  placement: { agentTests: 'github', prReady: 'vault', nightly: 'github', release: 'github' }
})
/** Fixed on this computer (a Mac), the nightly suites need Linux: the policy puts them on the first Linux machine, and on the second once the first is gone. */
const FIXED_LOCAL_NIGHTLY_ON_LINUX = resources([vault, other], {
  needs: { nightly: { platform: 'linux' } },
  policy: { mode: 'fixed', resource: 'local' },
  placement: { agentTests: 'local', prReady: 'local', nightly: 'vault', release: 'local' }
})
/** The nightly suites need secrets, are recorded on a machine that is not trusted, and no resource the rules move work to takes them: only this computer would. */
const ONLY_THIS_COMPUTER_TAKES_IT = resources([builder], { needs: { nightly: { secrets: true } }, placement: { nightly: 'builder' } })
/** A Mac recorded as a self-hosted runner holds the pull-request-ready check, which therefore runs nowhere, and a Linux machine whose label GitHub gives to every runner. */
const reserved = { label: 'linux', platform: 'linux', arch: 'x64', trusted: false, via: 'runner' }
const OLD_REFUSAL_ON_THE_SAME_KEY = resources([mac, reserved], { placement: { prReady: 'mac' } })

interface Run {
  options?: MachineRemoveOptions
  label?: string
  interactive?: boolean
  answer?: boolean
  /** Runs while the prompt is open, to change the project between the preview and the write. */
  during?: () => void
}

describe('runMachineRemove (#1421)', () => {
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

  /** A project that declares the `ci` block, as a monorepo so that its generated workflow has a place. */
  function project(ci: Record<string, unknown>, workflow?: string) {
    sandbox = reportSandbox(ci)
    const root = sandbox.root
    const manifest = JSON.parse(readFileSync(join(root, '.saasfoundry.json'), 'utf8'))
    writeFileSync(join(root, '.saasfoundry.json'), `${JSON.stringify({ ...manifest, structure: 'monorepo' }, null, 2)}\n`)
    if (workflow !== undefined) {
      mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
      writeFileSync(join(root, WORKFLOW), workflow)
    }
    return root
  }

  async function run(root: string, input: Run = {}) {
    const out: string[] = []
    const prompts: string[] = []
    const deps: MachineRemoveDeps = {
      interactive: input.interactive ?? false,
      confirm: async (message) => {
        prompts.push(message)
        input.during?.()
        return input.answer ?? false
      },
      out: (text) => out.push(text),
      localPlatform: { platform: 'macos', arch: 'arm64' },
      readRepository: async () => ({ host: 'github.com', owner: 'example', repo: 'project' })
    }
    const result = await runMachineRemove({ root, label: input.label ?? 'vault', options: input.options ?? {} }, deps).then(
      (outcome) => ({ outcome, error: undefined as CiPlacementError | undefined }),
      (error: CiPlacementError) => ({ outcome: undefined, error })
    )
    return { ...result, out: out.join('\n'), prompts }
  }

  const manifestText = (root: string) => readFileSync(join(root, '.saasfoundry.json'), 'utf8')
  const ciOf = (root: string) =>
    (JSON.parse(manifestText(root)).ci ?? {}) as {
      resources?: { machines?: Array<Record<string, unknown>> }
      policy?: Record<string, unknown>
      placement?: Record<string, unknown>
      overflow?: unknown
    }
  const labelsOf = (root: string) => (ciOf(root).resources?.machines ?? []).map((machine) => machine.label)
  const storeOf = async (root: string) => {
    const reading = await readMachineStore((await machineStorePath(root)) as string)
    return reading.ok ? reading.store : undefined
  }

  /** What `sf ci machine analyze` and `sf ci machine commit` leave in the clone for a label: the alias, the address of a protected site and the summary of an analysis. */
  async function keepLocal(root: string, label = 'vault') {
    const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: () => fakeMachine('linux-vps'), nonce: () => NONCE })
    if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the fixture did not analyse')
    const analysis = storedAnalysisOf(outcome, new Date('2026-12-01T10:00:00.000Z'))
    await updateMachineLocal((await machineStorePath(root)) as string, label, () => ({ ssh: ALIAS, sites: { blog: SITE }, analysis }))
  }

  describe('a kind with nowhere to run (AC-1)', () => {
    it('names the nightly suites as unplaced before anything is asked, and proposes the resource the constraints accept', async () => {
      const root = project(ONLY_TRUSTED)
      const before = manifestText(root)
      const result = await run(root, { interactive: true, answer: true })

      expect(result.outcome).toBeUndefined()
      expect(result.error?.exitCode).toBe(2)
      expect(result.prompts).toEqual([])
      expect(manifestText(root)).toBe(before)
      expect(result.out).toContain('nowhere to run')
      expect(result.out).toMatch(/nightly full suites \(it ran on vault\)/)
      expect(result.out).toContain('the constraints accept: local')
      expect(result.out).toContain('sf ci machine remove vault --move nightly=local')
      // the unplaced kinds are said before the machine and the table, so that they are read before anything is asked
      expect(result.out.indexOf('nowhere to run')).toBeLessThan(result.out.indexOf('Machine vault: remove'))
      expect(result.out).not.toContain('Writes in .saasfoundry.json')
    })

    it('never writes it with --yes alone: a kind that has nowhere to run is placed by the developer, with --move', async () => {
      const root = project(ONLY_TRUSTED)
      const before = manifestText(root)
      const result = await run(root, { options: { yes: true } })

      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toMatch(/nightly full suites would have nowhere to run once vault is gone/)
      expect(result.error?.remediation).toContain('--yes alone does not place a kind that has nowhere to run')
      expect(manifestText(root)).toBe(before)
    })

    it('says so with --dry-run too, and writes nothing', async () => {
      const root = project(ONLY_TRUSTED)
      const before = manifestText(root)
      const result = await run(root, { options: { dryRun: true } })

      expect(result.error?.exitCode).toBe(2)
      expect(result.out).toContain('nowhere to run')
      expect(manifestText(root)).toBe(before)
    })

    it('says it as JSON, with the kind, the resources the constraints accept and the reason, and writes nothing', async () => {
      const root = project(ONLY_TRUSTED)
      const before = manifestText(root)
      const result = await run(root, { options: { json: true, yes: true } })

      expect(result.error?.exitCode).toBe(2)
      const report = JSON.parse(result.out)
      expect(report).toMatchObject({ removalVersion: 1, label: 'vault', written: false, refused: true, reason: 'unplaced', unplaced: ['nightly'] })
      const nightly = report.kinds.find((entry: { kind: string }) => entry.kind === 'nightly')
      expect(nightly).toMatchObject({ before: 'vault', after: null, displaced: true, unplaced: true, accepted: ['local'] })
      expect(nightly.refused.map((entry: { resource: string }) => entry.resource)).toEqual(['github'])
      expect(manifestText(root)).toBe(before)
    })

    it('places it where the developer says, when the constraints accept it, and writes the whole removal in one change', async () => {
      const root = project(ONLY_TRUSTED)
      const result = await run(root, { options: { move: ['nightly=local'], yes: true } })

      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('written')
      expect(labelsOf(root)).toEqual([])
      expect(ciOf(root).policy).toEqual({ mode: 'fixed' })
      expect(ciOf(root).placement).toEqual({ agentTests: 'local', prReady: 'local', nightly: 'local', release: 'github' })
      expect(JSON.parse(manifestText(root)).ci.needs).toEqual({ nightly: { secrets: true } })
      expect(result.out).toContain('your choice, --move nightly=local')
      expect(result.out).toContain('Removed from .saasfoundry.json')
    })

    it('names a kind that runs on the machine only because a constraint moved it there, though nothing is recorded for it', async () => {
      const root = project(MOVED_BY_A_CONSTRAINT)
      const before = manifestText(root)
      const preview = await run(root, { options: { yes: true } })

      expect(preview.error?.exitCode).toBe(2)
      expect(preview.out).toMatch(/nightly full suites \(it ran on vault\)/)
      expect(manifestText(root)).toBe(before)

      const written = await run(root, { options: { yes: true, move: ['nightly=local'] } })
      expect(written.outcome).toBe('written')
      expect(ciOf(root).placement).toEqual({ nightly: 'local' })
      expect(labelsOf(root)).toEqual([])
    })

    it('stops when no resource accepts it, whatever the flags, and says why', async () => {
      const root = project(NOTHING_ACCEPTS)
      const before = manifestText(root)
      const result = await run(root, { label: 'win-box', options: { yes: true } })

      expect(result.error?.exitCode).toBe(2)
      expect(result.out).toContain('no resource accepts it')
      expect(result.out).toMatch(/github \(this work needs secrets, and GitHub is not trusted/)
      expect(result.error?.remediation).toContain('a trusted windows machine in ci.resources.machines')
      expect(manifestText(root)).toBe(before)
      expect(JSON.parse((await run(root, { label: 'win-box', options: { yes: true, json: true } })).out)).toMatchObject({ reason: 'no-resource', written: false })
    })

    it('refuses a --move that the constraints refuse, exit 2, with the reason and what is accepted', async () => {
      const root = project(ONLY_TRUSTED)
      const before = manifestText(root)
      const result = await run(root, { options: { move: ['nightly=github'], yes: true } })

      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('Nightly full suites cannot run on github')
      expect(result.error?.message).toContain('GitHub is not trusted')
      expect(result.error?.remediation).toContain('The constraints accept local for it. Name one of them.')
      expect(manifestText(root)).toBe(before)
    })

    it('refuses a --move that names a resource that is not declared once the machine is gone, exit 2', async () => {
      const root = project(ONLY_TRUSTED)
      const result = await run(root, { options: { move: ['nightly=vault'], yes: true } })

      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('not declared once vault is gone (declared: github, local)')
      expect(labelsOf(root)).toEqual(['vault'])
    })

    it('refuses a --move that does not hold, exit 1, and never says back what was typed', async () => {
      const root = project(ONLY_TRUSTED)
      for (const move of ['nightly', 'nightly=', '=github', 'weekly=github', 'nightly=192.0.2.10 -x']) {
        const result = await run(root, { options: { move: [move], yes: true } })
        expect(result.error?.exitCode).toBe(1)
        expect(`${result.error?.message} ${result.error?.remediation}`).not.toContain('192.0.2.10')
      }
      expect((await run(root, { options: { move: ['nightly=local', 'nightly=local'], yes: true } })).error?.message).toContain('names nightly twice')
      expect(labelsOf(root)).toEqual(['vault'])
    })

    it('refuses a --move for a kind that did not run on the machine: there is nothing to move, exit 1', async () => {
      const root = project(TWO_MACHINES)
      const result = await run(root, { options: { move: ['release=github'], yes: true } })

      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('--move names release, which does not run on vault')
      expect(result.error?.remediation).toContain('nightly')
      expect(labelsOf(root)).toEqual(['vault', 'builder'])
    })

    it('reads the kind of a --move without regard to case, hyphens and underscores: pr-ready, PR_READY, agent_tests', async () => {
      const root = project(resources([vault], { policy: { mode: 'fixed', resource: 'vault' }, placement: ALL_ON_VAULT }))
      const result = await run(root, { options: { move: ['PR_READY=github', 'agent-tests=github'], dryRun: true } })

      expect(result.error).toBeUndefined()
      expect(result.out).toMatch(/pull-request-ready check\s+vault\s+-> github \(your choice, --move prReady=github\)/)
      expect(result.out).toMatch(/agent tests while coding\s+vault\s+-> github \(your choice, --move agentTests=github\)/)
    })
  })

  describe('where each kind of work runs, before and after', () => {
    it('shows the placement of every kind, and only the kinds that ran on the machine move', async () => {
      const root = project(TWO_MACHINES)
      const result = await run(root, { options: { dryRun: true } })

      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('previewed')
      expect(result.out).toContain('Where each kind of work runs, before and after:')
      expect(result.out).toMatch(/agent tests while coding\s+builder\s+\(unchanged\)/)
      expect(result.out).toMatch(/pull-request-ready check\s+local\s+\(unchanged\)/)
      expect(result.out).toMatch(/nightly full suites\s+vault\s+-> github \(default: /)
      expect(result.out).toMatch(/release builds\s+github\s+\(unchanged\)/)
    })

    it('records the kind that moved, and leaves every other one exactly where it was', async () => {
      const root = project(TWO_MACHINES)
      const result = await run(root, { options: { yes: true } })

      expect(result.outcome).toBe('written')
      expect(labelsOf(root)).toEqual(['builder'])
      expect(ciOf(root).placement).toEqual({ agentTests: 'builder', prReady: 'local', nightly: 'github', release: 'github' })
      expect(JSON.parse(manifestText(root)).ci.resources.machines[0]).toEqual(builder)
    })

    it('does not move the kinds that ran on another machine when the removed one is the policy: they are pinned where they run', async () => {
      const root = project(resources([vault, builder], { policy: { mode: 'fixed', resource: 'vault' }, placement: { agentTests: 'builder', prReady: 'vault', nightly: 'vault', release: 'vault' } }))
      const preview = await run(root, { options: { dryRun: true } })

      expect(preview.out).toContain('ci.policy.resource')
      expect(preview.out).toMatch(/agent tests while coding\s+builder\s+\(unchanged\)/)
      expect(preview.out).toMatch(/nightly full suites\s+vault\s+-> github/)
      const written = await run(root, { options: { yes: true } })
      expect(written.outcome).toBe('written')
      expect(ciOf(root).policy).toEqual({ mode: 'fixed' })
      expect(ciOf(root).placement?.agentTests).toBe('builder')
    })

    it('says what names the machine besides its own entry, and what becomes of each', async () => {
      const root = project(resources([vault, builder], { policy: { mode: 'fixed', resource: 'vault' }, placement: { prReady: 'vault' } }))
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).toContain('Named in .saasfoundry.json besides its own entry, and what becomes of it:')
      expect(result.out).toMatch(/ci\.policy\.resource\s+fixed on vault -> fixed, no resource chosen/)
      expect(result.out).toMatch(/ci\.placement\.prReady\s+vault -> /)
    })

    it('drops an overflow that names the machine, and says nothing overflows any more', async () => {
      const root = project(resources([vault, builder], { overflow: { to: 'vault', when: 'loaded' } }))
      const result = await run(root, { options: { yes: true } })

      expect(result.error).toBeUndefined()
      expect(result.out).toMatch(/ci\.overflow\.to\s+when this computer is loaded, its work may run on vault -> removed/)
      expect(ciOf(root).overflow).toBeUndefined()
      expect(labelsOf(root)).toEqual(['builder'])
    })

    it('writes nothing more than it showed: the other machines, GitHub, this computer and every other key stay as they were, key for key', async () => {
      const trustedBuilder = { ...builder, trusted: true }
      const ci = resources([vault, trustedBuilder], { needs: { release: { secrets: true } }, placement: { nightly: 'vault' } })
      const root = project(ci)
      const result = await run(root, { options: { yes: true } })

      expect(result.error).toBeUndefined()
      const after = JSON.parse(manifestText(root)).ci
      expect(after.resources.github).toEqual({})
      expect(after.resources.local).toEqual({})
      expect(after.resources.machines).toEqual([trustedBuilder])
      // the release builds ran on the removed machine because a constraint moved them there, and go to the one that is left for the same reason: it is written, not left to a rule
      expect(after.placement).toEqual({ nightly: 'github', release: 'builder' })
      expect(after.needs).toEqual({ release: { secrets: true } })
      expect(Object.keys(after)).toEqual(['resources', 'needs', 'placement'])
    })

    it('reads back valid through the readers of the block: the placement is the one that was shown', async () => {
      const root = project(TWO_MACHINES)
      const text = await run(root, { options: { dryRun: true } })
      await run(root, { options: { yes: true } })

      const held = readCiPlacement(JSON.parse(manifestText(root)), { context: { localPlatform: { platform: 'macos', arch: 'arm64' } } })
      expect(held.issues.filter((issue) => issue.kind !== 'state')).toEqual([])
      expect(held.placement).toEqual({ agentTests: 'builder', prReady: 'local', nightly: 'github', release: 'github' })
      expect(text.out).toMatch(/nightly full suites\s+vault\s+-> github/)
    })

    it('says when a machine that hands its work to the next resource when it is busy sees what it may choose from change', async () => {
      const follower = { ...builder, commitment: { maxCores: 2, whenBusy: 'next' } }
      const root = project(resources([vault, follower], { placement: { nightly: 'vault' } }))
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).toContain('builder hands its work to the next resource its kind may run on when it is busy (whenBusy: next)')
      expect(result.out).toMatch(/nightly full suites: vault, builder, github -> builder, github/)
    })
  })

  describe('nothing is written without the developer validating it (AC-2)', () => {
    it('shows the removal and refuses, exit 2, without --yes and with no terminal: the manifest and the clone are as they were', async () => {
      const root = project(TWO_MACHINES)
      await keepLocal(root)
      const before = manifestText(root)
      const storeBefore = await storeOf(root)
      const result = await run(root)

      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('the developer validates the removal above')
      expect(result.error?.remediation).toContain('--yes')
      expect(result.out).toContain('Machine vault: remove')
      expect(manifestText(root)).toBe(before)
      expect(await storeOf(root)).toEqual(storeBefore)
    })

    it('never writes with --dry-run, even with --yes, and exits 0 with the preview', async () => {
      const root = project(TWO_MACHINES)
      await keepLocal(root)
      const before = manifestText(root)
      const result = await run(root, { options: { dryRun: true, yes: true } })

      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('previewed')
      expect(result.out).toContain('Would write in .saasfoundry.json')
      expect(result.out).toContain('Would be removed from this clone too')
      expect(manifestText(root)).toBe(before)
      expect((await storeOf(root))?.machines.vault).toBeDefined()
    })

    it('asks at a terminal, defaults to no, and writes nothing on a no', async () => {
      const root = project(TWO_MACHINES)
      const before = manifestText(root)
      const result = await run(root, { interactive: true, answer: false })

      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('declined')
      expect(result.prompts).toEqual(['Remove the machine vault from .saasfoundry.json?'])
      expect(result.out).toContain('Nothing written.')
      expect(manifestText(root)).toBe(before)
    })

    it('writes on a yes at the prompt, after the preview', async () => {
      const root = project(TWO_MACHINES)
      const result = await run(root, { interactive: true, answer: true })

      expect(result.outcome).toBe('written')
      expect(result.out.indexOf('Machine vault: remove')).toBeLessThan(result.out.indexOf('Removed from .saasfoundry.json'))
      expect(labelsOf(root)).toEqual(['builder'])
    })

    it('asks nothing of --json: without --yes it prints the preview as JSON, refuses, exit 2, even at a terminal', async () => {
      const root = project(TWO_MACHINES)
      const before = manifestText(root)
      for (const interactive of [false, true]) {
        const result = await run(root, { interactive, options: { json: true } })
        expect(result.error?.exitCode).toBe(2)
        expect(result.prompts).toEqual([])
        expect(JSON.parse(result.out)).toMatchObject({ removalVersion: 1, label: 'vault', written: false, refused: true, reason: 'unvalidated' })
      }
      expect(manifestText(root)).toBe(before)
    })

    it('prints the versioned preview with --dry-run --json, and writes nothing', async () => {
      const root = project(TWO_MACHINES)
      const before = manifestText(root)
      const result = await run(root, { options: { dryRun: true, json: true } })

      expect(result.error).toBeUndefined()
      const report = JSON.parse(result.out)
      expect(report).toMatchObject({ removalVersion: 1, label: 'vault', recorded: true, written: false, unplaced: [] })
      expect(report.kinds.map((entry: { kind: string }) => entry.kind)).toEqual([...KINDS])
      expect(report.kinds.find((entry: { kind: string }) => entry.kind === 'nightly')).toMatchObject({ before: 'vault', after: 'github', displaced: true, unplaced: false })
      expect(manifestText(root)).toBe(before)
    })

    it('writes with --yes --json, and says it as JSON', async () => {
      const root = project(TWO_MACHINES)
      const result = await run(root, { options: { yes: true, json: true } })

      expect(result.outcome).toBe('written')
      expect(JSON.parse(result.out)).toMatchObject({ removalVersion: 1, label: 'vault', written: true })
      expect(labelsOf(root)).toEqual(['builder'])
    })

    it('writes nothing over a ci block that changed since the preview, exit 1, and keeps what the clone holds', async () => {
      const root = project(TWO_MACHINES)
      await keepLocal(root)
      const changed = () => {
        const manifest = JSON.parse(manifestText(root))
        manifest.ci.placement.release = 'builder'
        writeFileSync(join(root, '.saasfoundry.json'), `${JSON.stringify(manifest, null, 2)}\n`)
      }
      const result = await run(root, { interactive: true, answer: true, during: changed })

      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('changed since the preview: nothing was written')
      expect(labelsOf(root)).toEqual(['vault', 'builder'])
      expect(ciOf(root).placement?.release).toBe('builder')
      expect((await storeOf(root))?.machines.vault).toBeDefined()
    })

    it('writes nothing when the machine was removed by someone else between the preview and the write, exit 1', async () => {
      const root = project(TWO_MACHINES)
      const removed = () => {
        const manifest = JSON.parse(manifestText(root))
        manifest.ci.resources.machines = [builder]
        writeFileSync(join(root, '.saasfoundry.json'), `${JSON.stringify(manifest, null, 2)}\n`)
      }
      const result = await run(root, { interactive: true, answer: true, during: removed })

      expect(result.error?.exitCode).toBe(1)
      expect(labelsOf(root)).toEqual(['builder'])
    })
  })

  describe('a machine that is not recorded', () => {
    it('says so, exit 2, and writes nothing, when nothing is kept in the clone for it either', async () => {
      const root = project(TWO_MACHINES)
      const before = manifestText(root)
      const result = await run(root, { label: 'ghost', options: { yes: true } })

      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('no machine is recorded under this label')
      expect(manifestText(root)).toBe(before)
      expect(JSON.parse((await run(root, { label: 'ghost', options: { yes: true, json: true } })).out)).toMatchObject({ removalVersion: 1, written: false, refused: true, reason: 'no-machine' })
    })

    it('does not echo a label that nobody recorded in its JSON', async () => {
      const root = project(TWO_MACHINES)
      const result = await run(root, { label: 'ghost', options: { json: true, yes: true } })
      expect(result.out).not.toContain('ghost')
    })

    it('removes what the clone still keeps of a machine the manifest no longer names, after the same validation', async () => {
      const root = project(resources([builder]))
      await keepLocal(root, 'vault')
      const before = manifestText(root)
      const refused = await run(root)
      expect(refused.error?.exitCode).toBe(2)
      expect(refused.out).toContain('not recorded in ci.resources.machines, so nothing is removed from .saasfoundry.json')
      expect((await storeOf(root))?.machines.vault).toBeDefined()

      const written = await run(root, { options: { yes: true } })
      expect(written.outcome).toBe('written')
      expect(manifestText(root)).toBe(before)
      expect((await storeOf(root))?.machines.vault).toBeUndefined()
    })

    it('refuses --move for a machine the manifest does not name, exit 1', async () => {
      const root = project(resources([builder]))
      await keepLocal(root, 'vault')
      const result = await run(root, { options: { move: ['nightly=github'], yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect((await storeOf(root))?.machines.vault).toBeDefined()
    })
  })

  describe('what the clone keeps of the machine', () => {
    it('is removed with it, and said in the preview with no value of it', async () => {
      const root = project(TWO_MACHINES)
      await keepLocal(root)
      await keepLocal(root, 'builder')
      const preview = await run(root, { options: { dryRun: true } })

      expect(preview.out).toContain(
        'Would be removed from this clone too (in its Git directory, never in the manifest): its SSH alias, the address of 1 protected site, the summary of its last analysis. Their values are not shown.'
      )
      const written = await run(root, { options: { yes: true } })
      expect(written.out).toContain('Removed from this clone: what it kept of vault.')
      const store = await storeOf(root)
      expect(store?.machines.vault).toBeUndefined()
      // the other machine keeps its own
      expect(store?.machines.builder?.ssh).toBe(ALIAS)
    })

    it('never prints a value it holds, in the text or in the JSON: no alias, no address, no path', async () => {
      const root = project(TWO_MACHINES)
      await keepLocal(root)
      const texts = [(await run(root, { options: { dryRun: true } })).out, (await run(root, { options: { dryRun: true, json: true } })).out, (await run(root, { options: { yes: true } })).out]
      for (const text of texts) {
        expect(text).not.toContain(ALIAS)
        expect(text).not.toContain('example.com')
        expect(text).not.toContain(root)
      }
    })

    it('says in the JSON which facts are kept and which were removed, as categories and counts', async () => {
      const root = project(TWO_MACHINES)
      await keepLocal(root)
      const preview = JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out)
      expect(preview.local).toEqual({ kept: { alias: true, sites: 1, analysis: true }, removed: false })
      const written = JSON.parse((await run(root, { options: { yes: true, json: true } })).out)
      expect(written.local).toEqual({ kept: { alias: true, sites: 1, analysis: true }, removed: true })
    })

    it('says that nothing is kept when it is so', async () => {
      const root = project(TWO_MACHINES)
      const result = await run(root, { options: { dryRun: true } })
      expect(result.out).toContain('Nothing is kept in this clone for it.')
    })
  })

  describe('what the command does not do', () => {
    it('says it, with the steps for a runner, built from the label and the repository the clone pushes to, and no token', async () => {
      const root = project(TWO_MACHINES)
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).toContain('This command removes nothing on the machine and nothing on GitHub: it makes no SSH call, no request to GitHub, and it holds no token.')
      expect(result.out).toContain('vault is registered as a self-hosted runner of the repository')
      expect(result.out).toContain('actions-runner-vault')
      expect(result.out).toContain('actions.runner.example-project.vault.service.d')
      expect(result.out).toContain('./config.sh remove')
      expect(result.out).toMatch(/removal token, which you paste there and never put on a command line/)
    })

    it('names the executor for a machine that is driven by one, and still says the runner it may have registered', async () => {
      const root = project(resources([vault, builder], { placement: { nightly: 'builder' } }))
      const result = await run(root, { label: 'builder', options: { dryRun: true } })

      expect(result.out).toContain("builder is driven by an executor: remove it from the executor's own configuration too")
      expect(result.out).not.toContain('actions.runner.example-project.builder')
    })

    it('uses a placeholder, never a guess, when the repository is not known', async () => {
      const root = project(TWO_MACHINES)
      const out: string[] = []
      await runMachineRemove(
        { root, label: 'vault', options: { dryRun: true } },
        { interactive: false, confirm: async () => false, out: (text) => out.push(text), localPlatform: { platform: 'macos', arch: 'arm64' }, readRepository: async () => null }
      )
      expect(out.join('\n')).toContain('actions.runner.<owner>-<repository>.vault.service.d')
    })

    it('says a generated workflow that still names the label would wait for ever, and what to run', async () => {
      const root = project(TWO_MACHINES, 'name: test\njobs:\n  nightly:\n    runs-on: ["self-hosted", "vault"]\n')
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).toContain('.github/workflows/test.yml still names the label vault: a job that asks for it waits for ever for a runner that is not there. Run sf ci generate')
    })

    it('says nothing of a workflow that names only a comment, another machine whose label starts like it, or nothing', async () => {
      const root = project(TWO_MACHINES, '# vault is gone\njobs:\n  a:\n    runs-on: ["self-hosted", "vault-two"]\n  b:\n    runs-on: ubuntu-latest\n')
      const result = await run(root, { options: { dryRun: true } })
      expect(result.out).not.toContain('waits for ever')
    })

    it('says to run sf ci generate once the machine is removed, when the workflow still names it', async () => {
      const root = project(TWO_MACHINES, 'jobs:\n  a:\n    runs-on: [self-hosted, vault]\n')
      const result = await run(root, { options: { yes: true } })
      expect(result.out).toContain('still names vault: run sf ci generate')
    })
  })

  describe('a ci block that does not hold', () => {
    it('refuses, exit 2, and writes nothing, whatever the flags', async () => {
      const root = project(resources([vault], { placement: { nightly: 'nowhere' } }))
      const before = manifestText(root)
      const result = await run(root, { options: { yes: true } })

      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('does not hold')
      expect(manifestText(root)).toBe(before)
    })

    it('refuses a label that is an address or is not a label, exit 1, without echoing it', async () => {
      const root = project(TWO_MACHINES)
      for (const label of ['192.0.2.10', 'a b', '-x']) {
        const result = await run(root, { label, options: { yes: true } })
        expect(result.error?.exitCode).toBe(1)
        expect(`${result.error?.message}${result.error?.remediation}`).not.toContain('192.0.2.10')
      }
    })
  })

  // ── what the first review found (B1, B2, M1 to M3, L2, L5) ────────────────

  const THIS_COMPUTER: LocalPlatform = { platform: 'macos', arch: 'arm64' }
  /** Where the placement stands against the constraints, as `sf ci placement` reads it: what stops `sf ci generate` and what `sf ci policy set` is there to fix. */
  const stateOf = (root: string) => readCiPlacement(JSON.parse(manifestText(root)), { context: { localPlatform: THIS_COMPUTER } }).issues.filter((issue) => issue.kind === 'state')
  /** What `sf ci generate` plans for the project as it is on disk (against a private repository: the question is the placement, not the visibility). */
  const generates = (root: string) => planDefinitions(JSON.parse(manifestText(root)), root, { visibility: 'private', localPlatform: THIS_COMPUTER })
  const setManifest = (root: string, extra: Record<string, unknown>) => writeFileSync(join(root, '.saasfoundry.json'), `${JSON.stringify({ ...JSON.parse(manifestText(root)), ...extra }, null, 2)}\n`)
  const writeWorkflow = (root: string, path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  /** The lines of the "Writes in ..." block of a preview that name a key of ci, with their columns squeezed. */
  const writtenKeys = (out: string) => {
    const lines = out.split('\n')
    const at = lines.findIndex((line) => /^(Writes|Would write) in \.saasfoundry\.json/.test(line))
    if (at < 0) return []
    const keys: string[] = []
    for (const line of lines.slice(at + 1)) {
      if (!/^ {2}ci\./.test(line)) break
      keys.push(line.trim().replace(/\s{2,}/g, ' '))
    }
    return keys
  }

  describe('a project that still generates, and still accepts a policy, once the machine is gone (B1)', () => {
    const cases: Array<[string, Record<string, unknown>, string[], string]> = [
      ['fixed on GitHub, the nightly suites need secrets, one trusted machine, moved to this computer', FIXED_ON_GITHUB, ['nightly=local'], 'github'],
      ['fixed on GitHub, the pull-request-ready check needs secrets, no --move', PR_READY_ON_VAULT, [], 'github'],
      ['fixed on a machine that is not trusted, two machines, the nightly suites moved to this computer', FIXED_ON_BUILDER, ['nightly=local'], 'builder']
    ]

    it.each(cases)('drops the policy that no longer gives the placement, says so, and leaves a project that generates: %s', async (_name, ci, move, policy) => {
      const root = project(ci)
      expect(stateOf(root)).toEqual([])
      expect(generates(root)).toMatchObject({ ok: true })

      const preview = await run(root, { options: { move, dryRun: true } })
      expect(preview.error).toBeUndefined()
      expect(preview.out).toContain(`The policy is fixed on ${policy}, and once vault is gone it no longer gives the placement shown above`)
      expect(preview.out).toMatch(new RegExp(`ci\\.policy\\.resource\\s+removed \\(was ${policy}\\)`))

      const written = await run(root, { options: { move, yes: true } })
      expect(written.outcome).toBe('written')
      expect(ciOf(root).policy).toEqual({ mode: 'fixed' })
      expect(stateOf(root)).toEqual([])
      expect(generates(root)).toMatchObject({ ok: true })
    })

    it('says in the JSON which policy it dropped and for which kinds', async () => {
      const root = project(FIXED_ON_GITHUB)
      const report = JSON.parse((await run(root, { options: { move: ['nightly=local'], dryRun: true, json: true } })).out)
      expect(report.policyDropped).toEqual({ was: 'github', kinds: ['nightly'] })
    })

    it('keeps the policy when it still gives the placement: the machine that leaves was not the one that runs anything', async () => {
      const root = project(TWO_TRUSTED)
      expect(stateOf(root)).toEqual([])
      const preview = await run(root, { label: 'vault-two', options: { dryRun: true } })
      expect(preview.out).not.toContain('no longer gives the placement')

      const written = await run(root, { label: 'vault-two', options: { yes: true } })
      expect(written.outcome).toBe('written')
      expect(ciOf(root).policy).toEqual({ mode: 'fixed', resource: 'github' })
      expect(ciOf(root).placement).toEqual({ agentTests: 'github', prReady: 'github', nightly: 'vault', release: 'github' })
      expect(stateOf(root)).toEqual([])
    })

    it('refuses, exit 2, when sf ci generate would refuse the project once the machine is gone, whatever else holds, and says how to place the kind elsewhere', async () => {
      const root = project(resources([vault, builder], { placement: { prReady: 'vault' } }))
      // the check runs on a runner now; on a machine that an executor drives it needs the statuses of a local CI, and the project declares none
      setManifest(root, { workflow: { localCi: { requiredStatuses: [] } } })
      expect(generates(root)).toMatchObject({ ok: true })
      const before = manifestText(root)

      const refused = await run(root, { options: { yes: true, move: ['prReady=builder'] } })
      expect(refused.error?.exitCode).toBe(2)
      expect(refused.error?.message).toContain('sf ci generate would refuse')
      expect(refused.error?.message).toContain('workflow.localCi.requiredStatuses')
      expect(refused.error?.remediation).toContain('--move prReady=')
      expect(manifestText(root)).toBe(before)
      expect(JSON.parse((await run(root, { options: { yes: true, json: true, move: ['prReady=builder'] } })).out)).toMatchObject({ written: false, refused: true, reason: 'generation' })

      const moved = await run(root, { options: { yes: true, move: ['prReady=github'] } })
      expect(moved.outcome).toBe('written')
      expect(generates(root)).toMatchObject({ ok: true })
    })
  })

  describe('a machine that a kind with nowhere to run names (B2)', () => {
    it('can be removed, and shown with --dry-run: the kind it names is displaced wherever it runs now', async () => {
      const root = project(NAMED_WITH_NO_PLACE)
      const result = await run(root, { label: 'builder', options: { dryRun: true } })

      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('previewed')
      expect(result.out).toMatch(/pull-request-ready check\s+none\s+-> local/)
      expect(JSON.parse((await run(root, { label: 'builder', options: { dryRun: true, json: true } })).out).kinds.find((entry: { kind: string }) => entry.kind === 'prReady')).toMatchObject({
        before: null,
        after: 'local',
        displaced: true,
        unplaced: false
      })
    })

    it('removes it, and places the kind where the rules of the placement put it', async () => {
      const root = project(NAMED_WITH_NO_PLACE)
      const written = await run(root, { label: 'builder', options: { yes: true } })

      expect(written.error).toBeUndefined()
      expect(written.outcome).toBe('written')
      expect(labelsOf(root)).toEqual([])
      expect(ciOf(root).policy).toEqual({ mode: 'fixed' })
      expect(ciOf(root).placement).toEqual({ agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' })
      expect(stateOf(root)).toEqual([])
      expect(generates(root)).toMatchObject({ ok: true })
    })

    it('removes a Mac recorded as a runner, which takes no work, with --dry-run and without', async () => {
      const root = project(MAC_AS_A_RUNNER)
      expect(stateOf(root).map((issue) => issue.path)).toEqual(['ci.placement.agentTests'])
      const preview = await run(root, { label: 'mac', options: { dryRun: true } })

      expect(preview.error).toBeUndefined()
      expect(preview.outcome).toBe('previewed')
      expect(preview.out).toMatch(/agent tests while coding\s+none\s+-> local/)

      const written = await run(root, { label: 'mac', options: { yes: true } })
      expect(written.outcome).toBe('written')
      expect(labelsOf(root)).toEqual([])
      expect(ciOf(root).placement).toEqual({ agentTests: 'local' })
      expect(stateOf(root)).toEqual([])
    })

    it('lets --move place such a kind where the developer says, as for a kind that ran on the machine', async () => {
      const root = project(MAC_AS_A_RUNNER)
      const written = await run(root, { label: 'mac', options: { yes: true, move: ['agentTests=github'] } })

      expect(written.outcome).toBe('written')
      expect(ciOf(root).placement).toEqual({ agentTests: 'github' })
    })

    it('still refuses a --move for a kind that the machine does not name and does not run', async () => {
      const root = project(MAC_AS_A_RUNNER)
      const result = await run(root, { label: 'mac', options: { yes: true, move: ['nightly=local'] } })

      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.remediation).toContain('agentTests')
      expect(labelsOf(root)).toEqual(['mac'])
    })
  })

  describe('a kind that has nowhere to run once the machine is gone, and had none before (M1)', () => {
    it('is named, with why and what to declare, and does not stop the removal: --dry-run exits 0', async () => {
      const root = project(ANOTHER_KIND_HAS_NO_PLACE)
      const result = await run(root, { options: { dryRun: true } })

      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('previewed')
      expect(result.out).toContain('Still nowhere to run once vault is gone (they had none before, and the removal does not change it):')
      expect(result.out).toMatch(/release builds: secrets-trusted/)
      expect(result.out).toContain('Declare a trusted windows machine in ci.resources.machines')
      expect(result.out).toMatch(/release builds\s+none\s+\(nowhere to run, as before\)/)
      // the kind that the removal does place is placed
      expect(result.out).toMatch(/agent tests while coding\s+vault\s+-> local/)
    })

    it('writes the removal with --yes: the project is no worse than it was, and the kind is still said not to be placed', async () => {
      const root = project(ANOTHER_KIND_HAS_NO_PLACE)
      const before = stateOf(root).map((issue) => issue.path)
      const written = await run(root, { options: { yes: true } })

      expect(written.error).toBeUndefined()
      expect(written.outcome).toBe('written')
      expect(labelsOf(root)).toEqual(['builder'])
      expect(ciOf(root).placement).toEqual({ agentTests: 'local' })
      expect(before).toEqual(['ci.placement.release'])
      expect(stateOf(root).map((issue) => issue.path)).toEqual(before)
    })

    it('says it in the JSON: unplaced is what the removal causes, stillUnplaced what was so before it', async () => {
      const root = project(ANOTHER_KIND_HAS_NO_PLACE)
      const report = JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out)

      expect(report.unplaced).toEqual([])
      expect(report.stillUnplaced).toEqual(['release'])
      expect(report.kinds.find((entry: { kind: string }) => entry.kind === 'release')).toMatchObject({ before: null, after: null, displaced: false, unplaced: false, stillUnplaced: true })
    })

    it('names a kind that the machine names and that has none either way, and removes its key', async () => {
      const root = project(NOWHERE_AFTER_TOO)
      const preview = await run(root, { label: 'builder', options: { dryRun: true } })

      expect(preview.error).toBeUndefined()
      expect(preview.outcome).toBe('previewed')
      expect(preview.out).toContain('Still nowhere to run once builder is gone')
      expect(preview.out).toMatch(/pull-request-ready check: platform-match/)

      const written = await run(root, { label: 'builder', options: { yes: true } })
      expect(written.outcome).toBe('written')
      expect(labelsOf(root)).toEqual([])
      expect(ciOf(root).placement).toBeUndefined()
    })

    it('still refuses, exit 2, a kind that the removal itself leaves with nowhere to run, with --dry-run and with --yes', async () => {
      const root = project(ONLY_TRUSTED)
      expect((await run(root, { options: { dryRun: true } })).error?.exitCode).toBe(2)
      expect((await run(root, { options: { yes: true } })).error?.exitCode).toBe(2)
      expect(JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out)).toMatchObject({ unplaced: ['nightly'], stillUnplaced: [] })
      expect(labelsOf(root)).toEqual(['vault'])
    })
  })

  describe('what is written is computed from the block, and listed key by key (M2)', () => {
    it('lists every key of ci that is removed or changed, and no other', async () => {
      const root = project(TWO_MACHINES)
      const result = await run(root, { options: { dryRun: true } })

      expect(writtenKeys(result.out)).toEqual(['ci.resources.machines[vault] removed', 'ci.placement.nightly vault -> github'])
      expect(result.out).not.toContain('Nothing else of the ci block changes')
      expect(result.out).toContain('nothing else of the file changes')
    })

    it('lists the policy that goes with its value, a key that is added, and the kind that moves', async () => {
      const root = project(FIXED_ON_GITHUB)
      const result = await run(root, { options: { move: ['nightly=local'], dryRun: true } })

      expect(writtenKeys(result.out)).toEqual(['ci.resources.machines[vault] removed', 'ci.policy.resource removed (was github)', 'ci.placement.nightly vault -> local'])
    })

    it('lists a key that did not exist, with the value it is given', async () => {
      const root = project(MOVED_BY_A_CONSTRAINT)
      const result = await run(root, { options: { move: ['nightly=local'], dryRun: true } })

      expect(writtenKeys(result.out)).toEqual(['ci.resources.machines[vault] removed', 'ci.placement.nightly added: local'])
    })

    it('lists the overflow that goes, key by key', async () => {
      const root = project(resources([vault, builder], { overflow: { to: 'vault', when: 'loaded' } }))
      const result = await run(root, { options: { dryRun: true } })

      expect(writtenKeys(result.out)).toEqual(['ci.resources.machines[vault] removed', 'ci.overflow.to removed (was vault)', 'ci.overflow.when removed (was loaded)'])
    })

    it.each([
      ['two machines', TWO_MACHINES, []],
      ['fixed on GitHub', FIXED_ON_GITHUB, ['nightly=local']],
      ['a pin', MOVED_BY_A_CONSTRAINT, ['nightly=local']],
      ['an overflow', resources([vault, builder], { overflow: { to: 'vault', when: 'loaded' } }), []]
    ] as Array<[string, Record<string, unknown>, string[]]>)('says exactly the keys that the file differs by after the write: %s', async (_name, ci, move) => {
      const root = project(ci)
      const shown = JSON.parse((await run(root, { options: { move, dryRun: true, json: true } })).out).writes as Array<{ path: string }>
      const before = JSON.parse(manifestText(root)).ci
      await run(root, { options: { move, yes: true } })
      const after = JSON.parse(manifestText(root)).ci

      // the keys of the block whose value differs, by path; a machine of the list is a key of its own
      const leaves = (value: unknown, path: string): Record<string, string> =>
        typeof value === 'object' && value !== null && !Array.isArray(value)
          ? Object.assign({}, ...Object.entries(value).map(([key, inner]) => leaves(inner, `${path}.${key}`)))
          : Array.isArray(value) && path === 'ci.resources.machines'
            ? Object.fromEntries(value.map((machine: { label: string }) => [`${path}[${machine.label}]`, JSON.stringify(machine)]))
            : { [path]: JSON.stringify(value) }
      const was = leaves(before, 'ci')
      const now = leaves(after, 'ci')
      const differ = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((path) => was[path] !== now[path]).sort()
      expect(shown.map((entry) => entry.path).sort()).toEqual(differ)
    })
  })

  describe('the workflows that still name the label (M3)', () => {
    it('reads every workflow of the folder, whatever its name and its extension', async () => {
      const root = project(TWO_MACHINES)
      writeWorkflow(root, '.github/workflows/deploy.yaml', 'jobs:\n  a:\n    runs-on: [self-hosted, vault]\n')
      writeWorkflow(root, '.github/workflows/ci.yml', 'jobs:\n  a:\n    runs-on: ubuntu-latest\n')
      writeWorkflow(root, '.github/workflows/notes.txt', 'runs-on: [self-hosted, vault]\n')
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).toContain('.github/workflows/deploy.yaml still names the label vault')
      expect(result.out).not.toContain('ci.yml')
      expect(result.out).not.toContain('notes.txt')
    })

    it('matches the label without regard to case, as GitHub does for the label of a runner', async () => {
      const root = project(TWO_MACHINES)
      writeWorkflow(root, '.github/workflows/build.yml', 'jobs:\n  a:\n    runs-on: [Self-Hosted, VAULT]\n')
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).toContain('.github/workflows/build.yml still names the label vault')
    })

    it('reads the workflows of each repository of a multirepo', async () => {
      const root = project(TWO_MACHINES)
      setManifest(root, { structure: 'multirepo' })
      writeWorkflow(root, 'apps/external-api/.github/workflows/release.yml', 'jobs:\n  a:\n    runs-on: [self-hosted, vault]\n')
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).toContain('apps/external-api/.github/workflows/release.yml still names the label vault')
    })

    it('never follows a link, never counts what it points to, and says it could not read it', async () => {
      const root = project(TWO_MACHINES)
      writeWorkflow(root, 'elsewhere.txt', 'runs-on: [self-hosted, vault]\n')
      mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
      symlinkSync(join(root, 'elsewhere.txt'), join(root, '.github', 'workflows', 'linked.yml'))
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).not.toContain('still names the label')
      expect(result.out).toContain('Could not read: .github/workflows/linked.yml (it is not a regular file).')
      expect(result.out).toContain('A job in it that names the label vault would not be found here')
      expect(JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out).workflowsUnread).toEqual([{ path: '.github/workflows/linked.yml', because: 'it is not a regular file' }])
    })

    it('does not read a file over a mebibyte, and says so', async () => {
      const root = project(TWO_MACHINES)
      writeWorkflow(root, '.github/workflows/big.yml', `# ${'x'.repeat(1024 * 1024)}\nruns-on: [self-hosted, vault]\n`)
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).toContain('Could not read: .github/workflows/big.yml (it is larger than 1 MiB).')
      expect(result.out).not.toContain('still names the label')
    })

    it('reads at most a hundred files of a folder, and says the list is not complete', async () => {
      const root = project(TWO_MACHINES)
      for (let index = 0; index < 101; index++) writeWorkflow(root, `.github/workflows/w${String(index).padStart(3, '0')}.yml`, 'jobs: {}\n')
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).toContain('Not everything was read: more than 100 workflow files in .github/workflows (the first 100 were read).')
      expect(JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out).workflowsIncomplete).toEqual(['more than 100 workflow files in .github/workflows'])
    })

    it('says nothing when nothing could not be read', async () => {
      const root = project(TWO_MACHINES, 'jobs:\n  a:\n    runs-on: ubuntu-latest\n')
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).not.toContain('Could not read')
      expect(result.out).not.toContain('Not everything was read')
    })
  })

  describe('an overflow that stays now applies to a kind that moved (L2)', () => {
    const OVERFLOWING = resources([vault, builder], {
      overflow: { to: 'github', when: 'loaded' },
      placement: { agentTests: 'vault', prReady: 'builder', nightly: 'github', release: 'github' }
    })

    it('says in one line which kinds the overflow starts to apply to, and where it sends them', async () => {
      const root = project(OVERFLOWING)
      const result = await run(root, { options: { dryRun: true } })

      expect(result.out).toContain(
        'ci.overflow stays (when this computer is loaded, its work may run on github), and now applies to agent tests while coding, which run on this computer once vault is gone.'
      )
      expect(JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out).overflow).toEqual({ to: 'github', appliesTo: ['agentTests'] })
    })

    it('says nothing when no kind moves to this computer, or when there is no overflow', async () => {
      const root = project(resources([vault, builder], { overflow: { to: 'github', when: 'loaded' }, placement: { agentTests: 'builder', prReady: 'builder', nightly: 'vault', release: 'github' } }))
      expect((await run(root, { options: { dryRun: true } })).out).not.toContain('ci.overflow stays')
      expect((await run(project(TWO_MACHINES), { options: { dryRun: true } })).out).not.toContain('ci.overflow stays')
    })
  })

  describe('what the command says about sf ci generate (L5)', () => {
    it('says that sf ci generate writes at once and that its --dry-run shows what changes first, never the other way round', async () => {
      const root = project(TWO_MACHINES, 'jobs:\n  a:\n    runs-on: [self-hosted, vault]\n')
      const preview = await run(root, { options: { dryRun: true } })
      expect(preview.out).toContain('Run sf ci generate once the machine is removed (sf ci generate --dry-run shows what changes first).')

      const written = await run(root, { options: { yes: true } })
      expect(written.out).toContain('run sf ci generate (sf ci generate --dry-run shows what changes first).')
      expect(`${preview.out}${written.out}`).not.toContain('before it writes')
    })
  })

  describe('a policy that still places a kind that goes with the machine keeps it (third review, M1)', () => {
    it('places the kind where the policy puts it, on the second trusted machine, and keeps the policy', async () => {
      const root = project(POLICY_STILL_PLACES)
      expect(stateOf(root)).toEqual([])

      const preview = await run(root, { options: { dryRun: true } })
      expect(preview.error).toBeUndefined()
      expect(preview.out).toMatch(/pull-request-ready check\s+vault\s+-> other/)
      expect(preview.out).not.toContain('no longer gives the placement')
      expect(JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out).policyDropped).toBeNull()

      const written = await run(root, { options: { yes: true } })
      expect(written.outcome).toBe('written')
      expect(ciOf(root).policy).toEqual({ mode: 'fixed', resource: 'github' })
      expect(ciOf(root).placement).toEqual({ agentTests: 'github', prReady: 'other', nightly: 'github', release: 'github' })
      expect(stateOf(root)).toEqual([])
      expect(generates(root)).toMatchObject({ ok: true })
    })

    it('uses the default only when the policy gives the kind nothing: the policy is then dropped, as before', async () => {
      const root = project(PR_READY_ON_VAULT)
      const written = await run(root, { options: { yes: true } })

      expect(written.outcome).toBe('written')
      expect(ciOf(root).policy).toEqual({ mode: 'fixed' })
      expect(ciOf(root).placement).toMatchObject({ prReady: 'local' })
      expect(stateOf(root)).toEqual([])
    })
  })

  describe('a removal does not move work that was not on the machine (third review, M2)', () => {
    /** Where each kind of the workflow runs, as `sf ci generate` plans it (against a private repository). */
    const placesOf = (root: string) => {
      const planned = generates(root)
      if (!planned.ok) throw new Error('the project does not generate')
      return planned.plan.places
    }

    it('keeps the pull-request-ready check on this computer when the policy places the nightly suites on the second machine', async () => {
      const root = project(FIXED_LOCAL_NIGHTLY_ON_LINUX)
      expect(stateOf(root)).toEqual([])
      const before = placesOf(root)
      expect(before.prReady).toEqual({ type: 'elsewhere', resource: 'local' })

      const written = await run(root, { options: { yes: true } })
      expect(written.outcome).toBe('written')
      expect(ciOf(root).policy).toEqual({ mode: 'fixed', resource: 'local' })
      expect(ciOf(root).placement).toMatchObject({ nightly: 'other', prReady: 'local' })
      expect(placesOf(root).prReady).toEqual(before.prReady)
    })

    it('refuses, exit 2, when keeping the policy is not possible and dropping it would send the check to GitHub: it names the kind and what settles it', async () => {
      const root = project(FIXED_LOCAL_NIGHTLY_ON_LINUX)
      const before = manifestText(root)

      const refused = await run(root, { options: { yes: true, move: ['nightly=github'] } })
      expect(refused.error?.exitCode).toBe(2)
      expect(refused.error?.message).toContain('pull-request-ready check')
      expect(refused.error?.message).toContain('did not run on vault')
      expect(refused.error?.remediation).toContain('--move nightly=other')
      expect(refused.error?.remediation).toContain('sf ci policy set fixed <resource>')
      expect(manifestText(root)).toBe(before)
      expect(JSON.parse((await run(root, { options: { dryRun: true, json: true, move: ['nightly=github'] } })).out)).toMatchObject({ written: false, refused: true, reason: 'generation' })
      expect((await run(root, { options: { dryRun: true, move: ['nightly=github'] } })).error?.exitCode).toBe(2)

      // what the refusal names settles it
      const settled = await run(root, { options: { yes: true, move: ['nightly=other'] } })
      expect(settled.outcome).toBe('written')
      expect(placesOf(root).prReady).toEqual({ type: 'elsewhere', resource: 'local' })
    })
  })

  describe('a kind with nowhere to run as before, that a resource would take (third review, L1)', () => {
    it('says which resources the constraints accept and the command that names one, instead of "nothing can take it"', async () => {
      const root = project(ONLY_THIS_COMPUTER_TAKES_IT)
      const preview = await run(root, { label: 'builder', options: { dryRun: true } })

      expect(preview.error).toBeUndefined()
      expect(preview.out).toContain('Still nowhere to run once builder is gone')
      expect(preview.out).toContain('the constraints accept: local')
      expect(preview.out).toContain('sf ci machine remove builder --move nightly=local')
      expect(preview.out).not.toContain('nothing can take it')
      expect(JSON.parse((await run(root, { label: 'builder', options: { dryRun: true, json: true } })).out).kinds.find((entry: { kind: string }) => entry.kind === 'nightly')).toMatchObject({
        stillUnplaced: true,
        accepted: ['local']
      })

      const written = await run(root, { label: 'builder', options: { yes: true, move: ['nightly=local'] } })
      expect(written.outcome).toBe('written')
      expect(ciOf(root).placement).toMatchObject({ nightly: 'local' })
    })

    it('says "nothing can take it" only when no resource would', async () => {
      const root = project(NOWHERE_AFTER_TOO)
      const preview = await run(root, { label: 'builder', options: { dryRun: true } })

      expect(preview.out).toContain('Declare a trusted windows machine')
      expect(preview.out).toContain('ci.placement.prReady  builder -> not recorded (nothing can take it)')
      expect(preview.out).not.toContain('the constraints accept')
      expect(preview.out).not.toContain('--move prReady')
    })
  })

  describe('an old refusal on the same key does not hide a new one (third review, L2)', () => {
    it('refuses, exit 2, the removal that leaves the kind a place that sf ci generate refuses for another reason', async () => {
      const root = project(OLD_REFUSAL_ON_THE_SAME_KEY)
      expect(generates(root)).toMatchObject({ ok: false })
      const before = manifestText(root)

      const refused = await run(root, { label: 'mac', options: { yes: true, move: ['prReady=linux'] } })
      expect(refused.error?.exitCode).toBe(2)
      expect(refused.error?.message).toContain('sf ci generate would refuse')
      expect(refused.error?.message).toContain('ci.placement.prReady')
      expect(manifestText(root)).toBe(before)
    })
  })

  describe('a workflow that sf ci generate does not write is edited by hand (third review, L3)', () => {
    it('says to run sf ci generate for the file it writes, and to edit by hand any other that names the label', async () => {
      const root = project(TWO_MACHINES, 'jobs:\n  a:\n    runs-on: [self-hosted, vault]\n')
      writeWorkflow(root, '.github/workflows/deploy.yaml', 'jobs:\n  a:\n    runs-on: [self-hosted, vault]\n')
      const preview = await run(root, { options: { dryRun: true } })

      expect(preview.out).toContain('.github/workflows/test.yml still names the label vault')
      expect(preview.out).toContain('Run sf ci generate once the machine is removed (sf ci generate --dry-run shows what changes first).')
      expect(preview.out).toContain('.github/workflows/deploy.yaml still names the label vault')
      expect(preview.out).toContain('sf ci generate rewrites only the workflow it generates, not this one: edit it by hand.')
      // the file that is not generated is never told to be generated
      expect(preview.out).not.toMatch(/deploy\.yaml[^\n]*Run sf ci generate/)

      const json = JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out)
      expect(json.workflows).toEqual([
        { path: '.github/workflows/deploy.yaml', namesLabel: true, generated: false },
        { path: '.github/workflows/test.yml', namesLabel: true, generated: true }
      ])

      const written = await run(root, { options: { yes: true } })
      expect(written.out).toContain('.github/workflows/test.yml still names vault: run sf ci generate (sf ci generate --dry-run shows what changes first).')
      expect(written.out).toContain('.github/workflows/deploy.yaml still names vault: sf ci generate does not rewrite it, edit it by hand.')
    })

    it('tells the workflows of each repository of a multirepo that sf ci generate writes from the ones it does not, and a project with no stack has none that it writes', async () => {
      const root = project(TWO_MACHINES)
      setManifest(root, { structure: 'multirepo' })
      writeWorkflow(root, 'apps/external-api/.github/workflows/test.yml', 'jobs:\n  a:\n    runs-on: [self-hosted, vault]\n')
      writeWorkflow(root, 'apps/external-web/.github/workflows/release.yml', 'jobs:\n  a:\n    runs-on: [self-hosted, vault]\n')
      const multirepo = JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out).workflows
      expect(multirepo).toEqual([
        { path: 'apps/external-api/.github/workflows/test.yml', namesLabel: true, generated: true },
        { path: 'apps/external-web/.github/workflows/release.yml', namesLabel: true, generated: false }
      ])

      setManifest(root, { structure: 'cli' })
      writeWorkflow(root, '.github/workflows/test.yml', 'jobs:\n  a:\n    runs-on: [self-hosted, vault]\n')
      expect(JSON.parse((await run(root, { options: { dryRun: true, json: true } })).out).workflows).toEqual([{ path: '.github/workflows/test.yml', namesLabel: true, generated: false }])
    })

    it('does not tell to edit by hand when only the generated file names the label', async () => {
      const root = project(TWO_MACHINES, 'jobs:\n  a:\n    runs-on: [self-hosted, vault]\n')
      const preview = await run(root, { options: { dryRun: true } })

      expect(preview.out).not.toContain('by hand')
    })
  })

  describe('the label is looked for where a job chooses its runner (third review, L4)', () => {
    it('does not take a name, a step, a script or a comment for a runner', async () => {
      const root = project(TWO_MACHINES)
      writeWorkflow(
        root,
        '.github/workflows/names.yml',
        [
          'name: Deploy to vault',
          'jobs:',
          '  vault:',
          '    name: vault',
          '    runs-on: ubuntu-latest # vault is not the runner',
          '    steps:',
          '      - name: Copy to vault',
          '        run: echo "vault"',
          ''
        ].join('\n')
      )
      const preview = await run(root, { options: { dryRun: true } })

      expect(preview.out).not.toContain('still names the label')
      expect(preview.out).not.toContain('names.yml')
    })

    it('reads a runs-on given as a block, as a mapping, through a matrix, and as the labels the generated workflow bakes in', async () => {
      const root = project(TWO_MACHINES)
      writeWorkflow(root, '.github/workflows/block.yml', 'jobs:\n  a:\n    runs-on:\n      - self-hosted\n      - vault\n')
      writeWorkflow(root, '.github/workflows/same-indent.yml', 'jobs:\n  a:\n    runs-on:\n    - self-hosted\n    - vault\n')
      writeWorkflow(root, '.github/workflows/group.yml', 'jobs:\n  a:\n    runs-on:\n      group: lent\n      labels: [vault]\n')
      writeWorkflow(root, '.github/workflows/matrix.yml', 'jobs:\n  a:\n    strategy:\n      matrix:\n        runner: [ubuntu-latest, vault]\n    runs-on: ${{ matrix.runner }}\n')
      writeWorkflow(root, '.github/workflows/baked.yml', 'jobs:\n  classify:\n    env:\n      RUNS_ON_NIGHTLY: \'["self-hosted","vault"]\'\n')
      writeWorkflow(root, '.github/workflows/other-machine.yml', 'jobs:\n  a:\n    runs-on:\n      - self-hosted\n      - vault-two\n')
      const preview = await run(root, { options: { dryRun: true } })

      for (const file of ['block', 'same-indent', 'group', 'matrix', 'baked']) expect(preview.out).toContain(`.github/workflows/${file}.yml`)
      expect(preview.out).not.toContain('other-machine.yml')
    })
  })
})
