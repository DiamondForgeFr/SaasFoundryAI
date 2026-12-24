import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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
      const root = project(resources([vault, builder], { overflow: { to: 'vault', when: 'busy' } }))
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

      const { readCiPlacement } = await import('../../../ci/placement')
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
})
