import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { analyzeMachine } from '../../../ci/machine/analysis'
import { runMachineCommit, type MachineCommitDeps, type MachineCommitOptions } from '../../../ci/machine/commit'
import { sharedHostingStatement } from '../../../ci/machine/hosting'
import { machineStorePath, readMachineStore, storedAnalysisOf, updateMachineLocal, type StoredAnalysis } from '../../../ci/machine/store'
import { CiPlacementError } from '../../../ci/placement-record'
import type { CiWindow } from '../../../types'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'
import { fakeMachine, NONCE, type FakeMachineOptions } from './fake-machine'

// #1420 (FR-CIP-006, AC-1 to AC-3) — `sf ci machine commit`: records the commitment of a machine under its label, after showing it, and writes nothing
// the developer did not validate. The manifest holds the label and the commitment; the address of a protected site stays in the store of the clone; an
// address, a user, an alias or a key never reaches the manifest, an output or an error.

const ALIAS = 'lent-box-alias'
const SITE = 'https://example.com/health'
const POSIX = process.platform !== 'win32'

const dayList = (...days: string[]) => days
const WEEKDAYS = dayList('mon', 'tue', 'wed', 'thu', 'fri')
const NIGHT = { days: WEEKDAYS, from: '20:00', to: '07:00' }
/** The same window, typed as the commitment of a stored analysis holds it. */
const NIGHT_WINDOW = NIGHT as unknown as CiWindow

const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: false, ...extra })
const resources = (machines: unknown[], extra: Record<string, unknown> = {}) => ({ resources: { github: {}, local: {}, machines }, ...extra })

interface Run {
  options?: MachineCommitOptions
  label?: string
  interactive?: boolean
  answer?: boolean
  /** Runs while the prompt is open, to change the project between the preview and the write. */
  during?: () => void
  /** The date of the run. Absent: two days after the analyses the specs keep (2026-12-01), so that none of them is old. */
  now?: Date
}

describe('runMachineCommit (#1420)', () => {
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

  function project(ci?: Record<string, unknown>) {
    sandbox = reportSandbox(ci)
    return sandbox.root
  }

  async function run(root: string, input: Run = {}) {
    const out: string[] = []
    const prompts: string[] = []
    const deps: MachineCommitDeps = {
      interactive: input.interactive ?? false,
      confirm: async (message) => {
        prompts.push(message)
        input.during?.()
        return input.answer ?? false
      },
      out: (text) => out.push(text),
      localPlatform: { platform: 'macos', arch: 'arm64' },
      now: () => input.now ?? new Date('2026-12-03T10:00:00.000Z')
    }
    const result = await runMachineCommit({ root, label: input.label ?? 'mac-mini', options: input.options ?? {} }, deps).then(
      (outcome) => ({ outcome, error: undefined as CiPlacementError | undefined }),
      (error: CiPlacementError) => ({ outcome: undefined, error })
    )
    return { ...result, out: out.join('\n'), prompts }
  }

  const manifestText = (root: string) => readFileSync(join(root, '.saasfoundry.json'), 'utf8')
  const ciOf = (root: string) => (JSON.parse(manifestText(root)).ci ?? {}) as { resources?: { machines?: Array<Record<string, unknown>> }; policy?: unknown; placement?: unknown }
  const machinesOf = (root: string) => ciOf(root).resources?.machines ?? []
  const storeOf = async (root: string) => {
    const path = await machineStorePath(root)
    if (path === undefined) return undefined
    const reading = await readMachineStore(path)
    return reading.ok ? reading.store : undefined
  }

  /** What `sf ci machine analyze` leaves in the clone for a label: the alias and the summary of an analysis of a synthetic machine. */
  async function keepAnalysis(root: string, scenario: string, label = 'mac-mini', machineOptions?: FakeMachineOptions): Promise<StoredAnalysis> {
    const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: () => fakeMachine(scenario, machineOptions), nonce: () => NONCE })
    if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the fixture did not analyse')
    const analysis = storedAnalysisOf(outcome, new Date('2026-12-01T10:00:00.000Z'))
    await updateMachineLocal((await machineStorePath(root)) as string, label, () => ({ ssh: ALIAS, analysis }))
    return analysis
  }

  /** Changes the analysis the clone kept for a label, as a store of another release, or one that was edited, would hold it. */
  async function tamper(root: string, change: (analysis: StoredAnalysis) => StoredAnalysis, label = 'mac-mini'): Promise<StoredAnalysis> {
    let changed: StoredAnalysis | undefined
    await updateMachineLocal((await machineStorePath(root)) as string, label, (current) => {
      if (current?.analysis === undefined) throw new Error('no analysis kept')
      changed = change(current.analysis)
      return { ...current, analysis: changed }
    })
    return changed as StoredAnalysis
  }

  describe('a machine recorded from the flags', () => {
    const FLAGS: MachineCommitOptions = { platform: 'macos', arch: 'arm64', maxCores: '2', maxMemoryGb: '4', window: ['mon-fri 20:00-07:00'], yes: true }

    it('records the first machine of a project that records no ci block, with GitHub and this computer beside it, and nothing else of ci', async () => {
      const root = project()
      const result = await run(root, { options: FLAGS })
      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('written')
      expect(ciOf(root)).toEqual({ resources: { github: {}, local: {}, machines: [machine({ commitment: { maxCores: 2, maxMemoryGb: 4, windows: [NIGHT] } })] } })
      expect(JSON.parse(manifestText(root)).projectName).toBe('external')
    })

    it('writes the manifest the way the other commands do: two-space JSON and a final newline', async () => {
      const root = project()
      await run(root, { options: FLAGS })
      expect(manifestText(root)).toMatch(/^\{\n {2}"version"/)
      expect(manifestText(root).endsWith('}\n')).toBe(true)
    })

    it('shows the machine before it says it recorded it, and says what it changes about where the work runs', async () => {
      const root = project()
      const result = await run(root, { options: FLAGS })
      expect(result.out.indexOf('Machine mac-mini: new')).toBeGreaterThanOrEqual(0)
      expect(result.out.indexOf('Machine mac-mini: new')).toBeLessThan(result.out.indexOf('Recorded in .saasfoundry.json'))
      expect(result.out).toContain('macos arm64, not trusted, 2 cores at most, 4 GB memory at most, only mon-fri 20:00-07:00')
      expect(result.out).toContain('No kind of work runs somewhere else because of it.')
    })

    it('records a machine as not trusted unless it is told to trust it', async () => {
      const root = project()
      await run(root, { options: FLAGS })
      expect(machinesOf(root)[0].trusted).toBe(false)
      const trusted = project()
      await run(trusted, { options: { ...FLAGS, trusted: true } })
      expect(machinesOf(trusted)[0].trusted).toBe(true)
    })

    it('records a machine with no commitment when none is given', async () => {
      const root = project()
      await run(root, { options: { platform: 'linux', yes: true } })
      expect(machinesOf(root)).toEqual([{ label: 'mac-mini', platform: 'linux', trusted: false }])
    })

    it.each([
      ['mon-fri 20:00-07:00', WEEKDAYS],
      ['sat,sun 08:00-12:00', ['sat', 'sun']],
      ['mon,wed,fri 01:00-05:30', ['mon', 'wed', 'fri']],
      ['tue 22:00-23:00', ['tue']],
      ['daily 22:00-06:00', ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']]
    ])('reads the window %p', async (text, days) => {
      const root = project()
      const result = await run(root, { options: { platform: 'linux', window: [text], yes: true } })
      expect(result.error).toBeUndefined()
      const window = (machinesOf(root)[0].commitment as { windows: Array<{ days: string[]; from: string; to: string }> }).windows[0]
      expect(window.days).toEqual(days)
      expect(`${window.from}-${window.to}`).toBe(text.split(' ')[1])
    })

    it('takes several windows, and a window given replaces the ones recorded', async () => {
      const root = project(resources([machine({ commitment: { windows: [NIGHT] } })]))
      await run(root, { options: { window: ['sat 08:00-12:00', 'sun 08:00-12:00'], yes: true } })
      expect((machinesOf(root)[0].commitment as { windows: unknown[] }).windows).toEqual([
        { days: ['sat'], from: '08:00', to: '12:00' },
        { days: ['sun'], from: '08:00', to: '12:00' }
      ])
    })

    it('records the time zone, the load limit and the priority', async () => {
      const root = project()
      await run(root, { options: { platform: 'linux', timezone: 'Europe/Paris', maxLoadPerCore: '0.7', lowPriority: true, maxDiskGb: '40', yes: true } })
      expect(machinesOf(root)[0].commitment).toEqual({ maxDiskGb: 40, timezone: 'Europe/Paris', lowPriority: true, maxLoadPerCore: 0.7 })
    })

    // #1423 (D9): what an executor does with a job when the machine is busy, which only an executor reads
    describe('--when-busy', () => {
      it.each(['wait', 'next'])('records %s in the commitment of a machine an executor drives, and shows it', async (how) => {
        const root = project()
        const result = await run(root, { options: { platform: 'linux', maxCores: '2', whenBusy: how, yes: true } })
        expect(result.error).toBeUndefined()
        expect(machinesOf(root)[0].commitment).toEqual({ maxCores: 2, whenBusy: how })
        if (how === 'next') expect(result.out).toContain('when busy, work goes to the next resource its kind may run on')
      })

      it('leaves a recorded value alone when the flag is left out, and replaces it when it is given', async () => {
        const root = project(resources([machine({ platform: 'linux', arch: undefined, commitment: { whenBusy: 'next' } })]))
        await run(root, { options: { maxCores: '2', yes: true } })
        expect(machinesOf(root)[0].commitment).toEqual({ whenBusy: 'next', maxCores: 2 })
        await run(root, { options: { whenBusy: 'wait', yes: true } })
        expect(machinesOf(root)[0].commitment).toEqual({ whenBusy: 'wait', maxCores: 2 })
      })

      it('says it in the JSON of the preview, with what it was and where it comes from', async () => {
        const root = project(resources([machine({ platform: 'linux', arch: undefined, commitment: { whenBusy: 'wait' } })]))
        const result = await run(root, { options: { whenBusy: 'next', json: true, dryRun: true } })
        const json = JSON.parse(result.out)
        expect(json.change.fields).toContainEqual({ field: 'whenBusy', before: 'wait', after: 'next' })
        expect(json.provenance.fields).toContainEqual({ field: 'whenBusy', source: 'passed', replaces: 'wait' })
      })

      it('refuses it on a machine recorded as a self-hosted runner, exit 1: GitHub queues its jobs and no executor reschedules them', async () => {
        const root = project(resources([machine({ platform: 'linux', arch: undefined, via: 'runner' })]))
        const before = manifestText(root)
        const result = await run(root, { options: { whenBusy: 'next', yes: true } })
        expect(result.error?.exitCode).toBe(1)
        expect(result.error?.message).toBe('--when-busy does not apply to a machine recorded as a self-hosted runner.')
        expect(result.error?.remediation).toContain('sf ci machine join mac-mini --as executor')
        expect(manifestText(root)).toBe(before)
      })

      it('lets a runner keep every other value it records', async () => {
        const root = project(resources([machine({ platform: 'linux', arch: undefined, via: 'runner' })]))
        const result = await run(root, { options: { maxCores: '2', yes: true } })
        expect(result.error).toBeUndefined()
        expect(machinesOf(root)[0].commitment).toEqual({ maxCores: 2 })
      })
    })

    it('records the sites to protect by label and threshold, and the address of each in the store of the clone only', async () => {
      const root = project()
      const result = await run(root, { options: { platform: 'linux', protect: ['blog:800', 'shop:500'], siteUrl: [`blog=${SITE}`], yes: true } })
      expect(result.error).toBeUndefined()
      expect((machinesOf(root)[0].commitment as { protect: unknown[] }).protect).toEqual([
        { label: 'blog', maxResponseMs: 800 },
        { label: 'shop', maxResponseMs: 500 }
      ])
      expect(manifestText(root)).not.toContain('example.com')
      expect(result.out).not.toContain('example.com')
      expect((await storeOf(root))?.machines['mac-mini']?.sites).toEqual({ blog: SITE })
      if (POSIX) expect(statSync((await machineStorePath(root)) as string).mode & 0o777).toBe(0o600)
    })

    it('says which protected site has no address kept in this clone', async () => {
      const root = project()
      const result = await run(root, { options: { platform: 'linux', protect: ['blog:800', 'shop:500'], siteUrl: [`blog=${SITE}`], yes: true } })
      expect(result.out).toMatch(/no address kept in this clone.*shop/)
      expect(result.out).not.toMatch(/no address kept in this clone.*blog/)
    })

    it('keeps the address of a site when the manifest says nothing new', async () => {
      const root = project(resources([machine({ commitment: { protect: [{ label: 'blog', maxResponseMs: 800 }] } })]))
      const before = manifestText(root)
      const result = await run(root, { options: { siteUrl: [`blog=${SITE}`], yes: true } })
      expect(result.error).toBeUndefined()
      expect(manifestText(root)).toBe(before)
      expect((await storeOf(root))?.machines['mac-mini']?.sites).toEqual({ blog: SITE })
    })

    it('never writes ci.policy or ci.placement', async () => {
      const root = project()
      await run(root, { options: FLAGS })
      expect(ciOf(root).policy).toBeUndefined()
      expect(ciOf(root).placement).toBeUndefined()
    })
  })

  describe('a machine that is replaced', () => {
    const existing = () => machine({ trusted: true, commitment: { maxCores: 4, maxDiskGb: 40 } })

    it('changes what the flags name and keeps the rest of the machine, the other machines, and the policy and the placement', async () => {
      const other = { label: 'builder', platform: 'linux', trusted: true }
      const ci = { ...resources([other, existing()]), policy: { mode: 'fixed', resource: 'github' }, placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' } }
      const root = project(ci)
      const result = await run(root, { options: { maxCores: '2', yes: true } })
      expect(result.outcome).toBe('written')
      expect(ciOf(root)).toEqual({ ...ci, resources: { github: {}, local: {}, machines: [other, machine({ trusted: true, commitment: { maxCores: 2, maxDiskGb: 40 } })] } })
      expect(result.out).toContain('Machine mac-mini: changes')
      expect(result.out).toMatch(/cores\s+4 -> 2/)
    })

    it('changes the trust only when it is told to', async () => {
      const root = project(resources([existing()]))
      await run(root, { options: { notTrusted: true, yes: true } })
      expect(machinesOf(root)[0].trusted).toBe(false)
    })

    it('refuses --trusted together with --not-trusted, exit 1', async () => {
      const root = project(resources([existing()]))
      const before = manifestText(root)
      const result = await run(root, { options: { trusted: true, notTrusted: true, yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(manifestText(root)).toBe(before)
    })

    it('finds the machine without regard to the case of the label, and keeps the label it has', async () => {
      const root = project(resources([existing()]))
      await run(root, { label: 'MAC-MINI', options: { maxCores: '2', yes: true } })
      expect(machinesOf(root)).toHaveLength(1)
      expect(machinesOf(root)[0].label).toBe('mac-mini')
    })

    it('says it is already recorded, writes nothing and exits 0, when nothing differs', async () => {
      const root = project(resources([existing()]))
      const before = manifestText(root)
      const result = await run(root, { options: { maxCores: '4', yes: true } })
      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('unchanged')
      expect(manifestText(root)).toBe(before)
      expect(result.out).toContain('already recorded as shown')
    })

    it('keeps a machine driven as a self-hosted runner as it is', async () => {
      const root = project(resources([machine({ via: 'runner', trusted: true })]))
      await run(root, { options: { maxCores: '2', yes: true } })
      expect(machinesOf(root)[0].via).toBe('runner')
    })
  })

  describe('from the last analysis', () => {
    it('records the platform, the architecture and the commitment the analysis proposed, as the developer reads them in the preview', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'macos-mini')
      const result = await run(root, { options: { fromAnalysis: true, yes: true } })
      expect(result.error).toBeUndefined()
      const written = machinesOf(root)[0]
      expect(written).toMatchObject({ label: 'mac-mini', platform: 'macos', trusted: false })
      expect(written.arch).toBe(analysis.arch ?? undefined)
      expect(written.commitment).toEqual(analysis.proposal?.commitment)
      expect(result.out).toContain('Machine mac-mini: new')
    })

    it('lets a flag win over the proposal, key by key, and keeps the rest of the proposal', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'linux-vps')
      await run(root, { options: { fromAnalysis: true, maxCores: '1', yes: true } })
      expect(machinesOf(root)[0].commitment).toEqual({ ...analysis.proposal?.commitment, maxCores: 1 })
    })

    it('refuses with no analysis kept for the label, exit 1, and says to analyse first', async () => {
      const root = project()
      const before = manifestText(root)
      const result = await run(root, { options: { fromAnalysis: true, yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.remediation).toMatch(/sf ci machine analyze/)
      expect(manifestText(root)).toBe(before)
    })

    it('refuses an analysis of another machine kept under another label', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps', 'builder')
      const result = await run(root, { options: { fromAnalysis: true, yes: true } })
      expect(result.error?.exitCode).toBe(1)
    })

    it('refuses an analysis that proposed nothing, exit 1: the caps are the developer to give', async () => {
      const root = project()
      await keepAnalysis(root, 'shared-cpanel')
      const before = manifestText(root)
      const result = await run(root, { options: { fromAnalysis: true, termsAllowCi: true, yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toMatch(/proposed no commitment/)
      expect(manifestText(root)).toBe(before)
    })

    it('refuses an analysis of another platform than the machine recorded, exit 1', async () => {
      const root = project(resources([machine({ platform: 'linux', arch: undefined })]))
      await keepAnalysis(root, 'macos-mini')
      const before = manifestText(root)
      const result = await run(root, { options: { fromAnalysis: true, yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toMatch(/platform/)
      expect(manifestText(root)).toBe(before)
    })

    it('does not need the analysis to record a machine whose platform is given', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      const result = await run(root, { options: { platform: 'macos', arch: 'x64', yes: true } })
      expect(machinesOf(root)[0]).toMatchObject({ platform: 'macos', arch: 'x64' })
      expect(result.error).toBeUndefined()
    })
  })

  describe('a machine that looks like shared hosting', () => {
    it('refuses (exit 2) with the statement, even with --yes, and writes nothing', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'shared-cpanel')
      const before = manifestText(root)
      const result = await run(root, { options: { platform: 'linux', maxCores: '1', yes: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain(sharedHostingStatement(analysis.hosting.signals))
      expect(result.error?.remediation).toMatch(/--terms-allow-ci/)
      expect(manifestText(root)).toBe(before)
    })

    // the terms are the first thing said: a machine that cannot be recorded is not shown as one that can (L4 of the review)
    it('says the terms first: no preview of the machine comes before them, and none comes at all', async () => {
      const root = project()
      await keepAnalysis(root, 'shared-cpanel')
      const result = await run(root, { options: { platform: 'linux', maxCores: '1', yes: true } })
      expect(result.out).toBe('')
    })

    it('refuses a dry run the same way: what an agent shows the developer says it first', async () => {
      const root = project()
      await keepAnalysis(root, 'shared-cpanel')
      const result = await run(root, { options: { platform: 'linux', dryRun: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.out).toBe('')
    })

    it('refuses --from-analysis with the terms and exit 2, not with the missing proposal and exit 1: the next step that was printed works', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'shared-cpanel')
      const before = manifestText(root)
      const result = await run(root, { options: { fromAnalysis: true, yes: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain(sharedHostingStatement(analysis.hosting.signals))
      expect(result.error?.message).not.toMatch(/proposed no commitment/)
      expect(result.out).toBe('')
      expect(manifestText(root)).toBe(before)
    })

    it('refuses the same way under --json: the JSON says the terms are required, and carries no preview', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'shared-cpanel')
      const result = await run(root, { options: { fromAnalysis: true, json: true, yes: true } })
      expect(result.error?.exitCode).toBe(2)
      const json = JSON.parse(result.out)
      expect(json).toEqual({ machineVersion: 1, label: 'mac-mini', written: false, refused: true, terms: { required: true, statement: sharedHostingStatement(analysis.hosting.signals) } })
    })

    it('checks the terms before the caps against the machine: the terms are the first thing said, whatever else is wrong', async () => {
      const root = project()
      await keepAnalysis(root, 'shared-cpanel')
      const result = await run(root, { options: { platform: 'linux', maxCores: '100', yes: true } })
      expect(result.error?.exitCode).toBe(2)
    })

    it('says that nothing is proposed, exit 1, once the terms are said to allow CI, and gives the caps to the developer', async () => {
      const root = project()
      await keepAnalysis(root, 'shared-cpanel')
      const result = await run(root, { options: { fromAnalysis: true, termsAllowCi: true, yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toMatch(/proposed no commitment/)
      expect(result.error?.remediation).toMatch(/--max-cores/)
    })

    it('records the machine once the developer says its terms allow CI jobs', async () => {
      const root = project()
      await keepAnalysis(root, 'shared-cpanel')
      const result = await run(root, { options: { platform: 'linux', maxCores: '1', termsAllowCi: true, yes: true } })
      expect(result.error).toBeUndefined()
      expect(machinesOf(root)).toHaveLength(1)
    })

    it('does not ask for the terms of a machine that does not look like shared hosting', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      const result = await run(root, { options: { fromAnalysis: true, yes: true } })
      expect(result.error).toBeUndefined()
    })
  })

  // What a machine says about its size is data, and a cap is a promise to stay under what the machine has (M2 of the review): a cap above what the last
  // analysis measured is refused, naming the capacity; with nothing to compare to, it is let through and the preview says it was not checked.
  describe('the caps held against the machine', () => {
    const LINUX = { platform: 'linux', yes: true } as const

    it('refuses a number of cores above what the last analysis measured, exit 1, naming the capacity and the date, and writes nothing', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'linux-vps')
      const before = manifestText(root)
      const result = await run(root, { options: { ...LINUX, maxCores: String((analysis.capacity.cores as number) + 1) } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain(`--max-cores ${(analysis.capacity.cores as number) + 1}`)
      expect(result.error?.message).toContain(`${analysis.capacity.cores} cores`)
      expect(result.error?.message).toContain('2026-12-01')
      expect(result.error?.remediation).toMatch(/sf ci machine analyze mac-mini/)
      expect(result.out).toBe('')
      expect(manifestText(root)).toBe(before)
    })

    it('refuses a memory above, and a disk above, in the same way, each naming its own capacity', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'linux-vps')
      const memory = await run(root, { options: { ...LINUX, maxMemoryGb: String(Math.ceil(analysis.capacity.memoryGb as number) + 1) } })
      expect(memory.error?.exitCode).toBe(1)
      expect(memory.error?.message).toContain(`${analysis.capacity.memoryGb} GB of memory`)
      const disk = await run(root, { options: { ...LINUX, maxDiskGb: String(Math.ceil(analysis.capacity.diskGb as number) + 1) } })
      expect(disk.error?.exitCode).toBe(1)
      expect(disk.error?.message).toContain(`${analysis.capacity.diskGb} GB of disk`)
      expect(machinesOf(root)).toEqual([])
    })

    it('refuses a cap that is only just above what the machine has: the comparison is exact, not rounded', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'linux-vps')
      expect(analysis.capacity).toMatchObject({ memoryGb: 7.77, diskGb: 78.24 })
      const memory = await run(root, { options: { ...LINUX, maxMemoryGb: '7.78' } })
      expect(memory.error?.exitCode).toBe(1)
      const disk = await run(root, { options: { ...LINUX, maxDiskGb: '78.25' } })
      expect(disk.error?.exitCode).toBe(1)
      const equal = await run(root, { options: { ...LINUX, maxMemoryGb: '7.77', maxDiskGb: '78.24' } })
      expect(equal.error).toBeUndefined()
    })

    it('accepts a cap equal to what the machine has, and a lower one, and says each was checked', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'linux-vps')
      const { cores, memoryGb, diskGb } = analysis.capacity
      const result = await run(root, { options: { ...LINUX, json: true, maxCores: String(cores), maxMemoryGb: String(memoryGb), maxDiskGb: String((diskGb as number) - 1) } })
      expect(result.error).toBeUndefined()
      expect(JSON.parse(result.out).provenance.capacity).toMatchObject({ measured: { cores, memoryGb, diskGb }, checked: ['maxCores', 'maxMemoryGb', 'maxDiskGb'], notChecked: [] })
    })

    it('does not let a core count that the machine inflates set a cap: nproc 100000 beside nproc --all 4 proposes no more than 4', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'linux-vps', 'mac-mini', { overrides: { nproc: { text: '100000\n' } } })
      expect(analysis.capacity.cores).toBe(4)
      const result = await run(root, { options: { fromAnalysis: true, yes: true } })
      expect(result.error).toBeUndefined()
      expect(((machinesOf(root)[0].commitment ?? {}) as { maxCores?: number }).maxCores ?? 0).toBeLessThanOrEqual(4)
      const above = await run(root, { options: { fromAnalysis: true, maxCores: '74999', yes: true }, label: 'mac-mini' })
      expect(above.error?.exitCode).toBe(1)
      expect(above.error?.message).toContain('4 cores')
    })

    it('refuses a proposal above what the machine has, as a store that was edited or kept by another release could hold it, and names it as the proposal', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      await tamper(root, (analysis) => ({ ...analysis, proposal: { window: 'measured', commitment: { ...analysis.proposal?.commitment, maxCores: 74999 } } }))
      const before = manifestText(root)
      const result = await run(root, { options: { fromAnalysis: true, yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('the proposal kept for this machine (74999)')
      expect(manifestText(root)).toBe(before)
    })

    it('lets a flag that is within the machine win over a proposal that is not: the cap that is recorded is the one that is checked', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      await tamper(root, (analysis) => ({ ...analysis, proposal: { window: 'measured', commitment: { ...analysis.proposal?.commitment, maxCores: 74999 } } }))
      const result = await run(root, { options: { fromAnalysis: true, maxCores: '2', yes: true } })
      expect(result.error).toBeUndefined()
      expect((machinesOf(root)[0].commitment as { maxCores: number }).maxCores).toBe(2)
    })

    it('says in the preview that a cap was not checked when no analysis of the machine is kept, and lets it through', async () => {
      const root = project()
      const result = await run(root, { options: { ...LINUX, maxCores: '64' } })
      expect(result.error).toBeUndefined()
      expect(result.out).toMatch(/Note: the caps \(cores\) were not checked against the machine: no analysis of this machine is kept in this clone/)
      expect((machinesOf(root)[0].commitment as { maxCores: number }).maxCores).toBe(64)
    })

    it('says the same in the JSON: which cap, and why', async () => {
      const root = project()
      const result = await run(root, { options: { ...LINUX, maxCores: '64', maxMemoryGb: '8', json: true } })
      const { capacity } = JSON.parse(result.out).provenance
      expect(capacity).toEqual({
        measured: null,
        analysisAt: null,
        checked: [],
        recordedAbove: [],
        notChecked: [
          { field: 'maxCores', reason: 'no analysis of this machine is kept in this clone' },
          { field: 'maxMemoryGb', reason: 'no analysis of this machine is kept in this clone' }
        ]
      })
    })

    it('says a cap was not checked when the analysis kept is of another platform, and does not compare to it', async () => {
      const root = project()
      await keepAnalysis(root, 'macos-mini')
      const result = await run(root, { options: { ...LINUX, maxCores: '64' } })
      expect(result.error).toBeUndefined()
      expect(result.out).toMatch(/not checked against the machine: the analysis kept is of another platform \(macos, and this machine is linux\)/)
    })

    it('says a cap was not checked when the analysis kept did not read that size, as one kept before the sizes were: nothing is made up', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      await tamper(root, (analysis) => ({ ...analysis, capacity: { cores: null, memoryGb: null, diskGb: null } }))
      const result = await run(root, { options: { ...LINUX, maxCores: '64', maxDiskGb: '10' } })
      expect(result.error).toBeUndefined()
      expect(result.out).toMatch(/the caps \(cores, disk\) were not checked against the machine: the analysis kept did not read the cores of this machine; the analysis kept did not read the disk/)
    })

    it('checks only the caps this run sets: a cap that is recorded and not touched is left as it is, and is never said to be "not checked"', async () => {
      const root = project(resources([machine({ platform: 'linux', arch: undefined, commitment: { maxCores: 64 } })]))
      await keepAnalysis(root, 'linux-vps')
      const result = await run(root, { options: { trusted: true, yes: true } })
      expect(result.error).toBeUndefined()
      expect(result.out).not.toMatch(/not checked/)
      expect((machinesOf(root)[0].commitment as { maxCores: number }).maxCores).toBe(64)
    })

    // M2 left a gap: only the caps a run sets were held against the machine, so a cap recorded earlier (before the analysis, or on a machine since resized)
    // stayed above what the machine has and nothing said so. It is warned of, in the preview and in the JSON, and never refused: this run did not set it.
    describe('a cap recorded earlier that is above the machine and that this run does not touch', () => {
      const recorded = { maxCores: 64, maxMemoryGb: 64, maxDiskGb: 50 }
      const stale = (commitment: Record<string, unknown> = recorded) => project(resources([machine({ platform: 'linux', arch: undefined, commitment })]))

      it('is warned of in the preview, naming each cap, what is recorded, what the machine has and the date, and is left as it is, exit 0', async () => {
        const root = stale()
        await keepAnalysis(root, 'linux-vps')
        const result = await run(root, { options: { trusted: true, yes: true } })
        expect(result.error).toBeUndefined()
        expect(result.outcome).toBe('written')
        expect(result.out).toMatch(/^Warning: caps already recorded for this machine are above what the analysis of 2026-12-01 measured on it: /m)
        expect(result.out).toContain('--max-cores 64 (measured 4)')
        expect(result.out).toContain('--max-memory-gb 64 (measured 7.77)')
        expect(result.out).not.toContain('--max-disk-gb')
        expect(result.out).toMatch(/sf ci machine analyze mac-mini again/)
        expect(machinesOf(root)[0].commitment).toMatchObject(recorded)
      })

      it('says it in the singular for one cap', async () => {
        const root = stale({ maxCores: 64 })
        await keepAnalysis(root, 'linux-vps')
        const result = await run(root, { options: { trusted: true, yes: true } })
        expect(result.out).toMatch(/Warning: a cap already recorded for this machine is above what the analysis of 2026-12-01 measured on it: --max-cores 64 \(measured 4\)\./)
      })

      it('is in the JSON, as data: the key of the cap, what is recorded and what was measured, and the refusal flag stays off', async () => {
        const root = stale()
        await keepAnalysis(root, 'linux-vps')
        const result = await run(root, { options: { trusted: true, yes: true, json: true } })
        expect(result.error).toBeUndefined()
        const json = JSON.parse(result.out)
        expect(json.written).toBe(true)
        expect(json.refused).toBeUndefined()
        expect(json.provenance.capacity.recordedAbove).toEqual([
          { field: 'maxCores', recorded: 64, measured: 4 },
          { field: 'maxMemoryGb', recorded: 64, measured: 7.77 }
        ])
        expect(json.provenance.capacity.checked).toEqual([])
        expect(json.provenance.capacity.notChecked).toEqual([])
      })

      it('is in the preview of a dry run, and in the text of a run that changes nothing, where the cap would otherwise go unsaid', async () => {
        const root = stale()
        await keepAnalysis(root, 'linux-vps')
        const dry = await run(root, { options: { trusted: true, dryRun: true } })
        expect(dry.outcome).toBe('previewed')
        expect(dry.out).toContain('--max-cores 64 (measured 4)')
        const again = await run(root, { options: { platform: 'linux', yes: true } })
        expect(again.outcome).toBe('unchanged')
        expect(again.out).toContain('--max-cores 64 (measured 4)')
        const json = await run(root, { options: { platform: 'linux', yes: true, json: true } })
        expect(JSON.parse(json.out)).toMatchObject({ unchanged: true, provenance: { capacity: { recordedAbove: [expect.objectContaining({ field: 'maxCores' }), expect.anything()] } } })
      })

      it('says nothing of a cap that is within the machine, equal to it included, and lists none in the JSON', async () => {
        const root = stale({ maxCores: 4, maxMemoryGb: 7.77, maxDiskGb: 78.24 })
        await keepAnalysis(root, 'linux-vps')
        const result = await run(root, { options: { trusted: true, yes: true, json: true } })
        expect(result.error).toBeUndefined()
        expect(JSON.parse(result.out).provenance.capacity.recordedAbove).toEqual([])
        const text = await run(root, { options: { platform: 'linux', dryRun: true } })
        expect(text.out).not.toMatch(/Warning/)
      })

      it('says a cap is above when it is only just above: the comparison is exact', async () => {
        const root = stale({ maxMemoryGb: 7.78, maxDiskGb: 78.25 })
        await keepAnalysis(root, 'linux-vps')
        const result = await run(root, { options: { trusted: true, yes: true, json: true } })
        expect(JSON.parse(result.out).provenance.capacity.recordedAbove).toEqual([
          { field: 'maxMemoryGb', recorded: 7.78, measured: 7.77 },
          { field: 'maxDiskGb', recorded: 78.25, measured: 78.24 }
        ])
      })

      it('says nothing of a cap that this run sets: a flag within the machine replaces it, and one above is refused as before', async () => {
        const root = stale()
        await keepAnalysis(root, 'linux-vps')
        const lowered = await run(root, { options: { maxCores: '2', maxMemoryGb: '4', maxDiskGb: '50', yes: true, json: true } })
        expect(lowered.error).toBeUndefined()
        expect(JSON.parse(lowered.out).provenance.capacity.recordedAbove).toEqual([])
        const again = project(resources([machine({ platform: 'linux', arch: undefined, commitment: recorded })]))
        await keepAnalysis(again, 'linux-vps')
        const above = await run(again, { options: { maxCores: '64', yes: true } })
        expect(above.error?.exitCode).toBe(1)
        expect(above.error?.message).toContain('--max-cores 64')
      })

      it('says nothing of a cap that this run clears', async () => {
        const root = stale({ maxCores: 64 })
        await keepAnalysis(root, 'linux-vps')
        const result = await run(root, { options: { clear: ['max-cores'], yes: true, json: true } })
        expect(result.error).toBeUndefined()
        expect(JSON.parse(result.out).provenance.capacity.recordedAbove).toEqual([])
      })

      it('says nothing when no analysis is kept, when it is of another platform, or when it did not read that size: there is nothing to compare to', async () => {
        const none = stale()
        const bare = await run(none, { options: { trusted: true, yes: true, json: true } })
        expect(JSON.parse(bare.out).provenance.capacity.recordedAbove).toEqual([])
        expect((await run(none, { options: { platform: 'linux', dryRun: true } })).out).not.toMatch(/Warning/)

        const other = stale()
        await keepAnalysis(other, 'macos-mini')
        const elsewhere = await run(other, { options: { trusted: true, yes: true, json: true } })
        expect(JSON.parse(elsewhere.out).provenance.capacity.recordedAbove).toEqual([])

        const blind = stale()
        await keepAnalysis(blind, 'linux-vps')
        await tamper(blind, (analysis) => ({ ...analysis, capacity: { cores: null, memoryGb: 8, diskGb: null } }))
        const partly = await run(blind, { options: { trusted: true, yes: true, json: true } })
        expect(JSON.parse(partly.out).provenance.capacity.recordedAbove).toEqual([{ field: 'maxMemoryGb', recorded: 64, measured: 8 }])
      })

      it('keeps the exit code of the run, whatever it says: the warning never refuses and never writes', async () => {
        const root = stale()
        await keepAnalysis(root, 'linux-vps')
        const before = manifestText(root)
        const declined = await run(root, { options: { trusted: true }, interactive: true, answer: false })
        expect(declined.outcome).toBe('declined')
        expect(declined.out).toContain('Warning')
        expect(manifestText(root)).toBe(before)
        const refused = await run(root, { options: { trusted: true } })
        expect(refused.error?.exitCode).toBe(2)
      })
    })

    it('says nothing about checking when the run sets no cap', async () => {
      const root = project()
      const result = await run(root, { options: { ...LINUX, timezone: 'Europe/Paris' } })
      expect(result.out).not.toMatch(/not checked/)
    })
  })

  // Where the values come from (M3 of the review): the developer who validates a preview knows which value the analysis proposed, which one a flag gave,
  // which one was already recorded, and how old the analysis is.
  describe('where the values come from', () => {
    const FROM = { fromAnalysis: true } as const

    it('says which analysis the values come from, by its date and whether it finished, and marks each value as proposed, passed, recorded or default', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      const result = await run(root, { options: { ...FROM, maxMemoryGb: '2', dryRun: true } })
      expect(result.out).toContain('Where the values come from: the analysis of 2026-12-01 (complete), then your flags.')
      expect(result.out).toMatch(/platform\s+linux x64\s+proposed by the analysis/)
      expect(result.out).toMatch(/trusted\s+no\s+the default of a new machine/)
      expect(result.out).toMatch(/cores\s+\d+\s+proposed by the analysis/)
      expect(result.out).toMatch(/memory\s+2 GB\s+passed with a flag/)
    })

    it('marks what the manifest already records as recorded, and names the recorded value that a proposal replaces', async () => {
      const root = project(resources([machine({ platform: 'linux', arch: undefined, trusted: true })]))
      const analysis = await keepAnalysis(root, 'linux-vps')
      const proposedCores = analysis.proposal?.commitment.maxCores as number
      await run(root, { options: { platform: 'linux', maxCores: String(proposedCores + 1), yes: true } })
      const result = await run(root, { options: { ...FROM, dryRun: true } })
      expect(result.out).toMatch(/trusted\s+yes\s+recorded/)
      expect(result.out).toContain(`proposed by the analysis (replaces ${proposedCores + 1}, which was recorded)`)
    })

    it('says when the window is a default that was not measured, and only then', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      await tamper(root, (analysis) => ({ ...analysis, proposal: { window: 'default', commitment: { ...analysis.proposal?.commitment, windows: [NIGHT_WINDOW] } } }))
      const unmeasured = await run(root, { options: { ...FROM, dryRun: true } })
      expect(unmeasured.out).toMatch(/windows\s+mon-fri 20:00-07:00\s+proposed by the analysis: a default, not measured on this machine/)
      await tamper(root, (analysis) => ({ ...analysis, proposal: { window: 'measured', commitment: { ...analysis.proposal?.commitment, windows: [NIGHT_WINDOW] } } }))
      const measured = await run(root, { options: { ...FROM, dryRun: true } })
      expect(measured.out).toMatch(/windows\s+mon-fri 20:00-07:00\s+proposed by the analysis$/m)
      expect(measured.out).not.toContain('not measured')
    })

    it('does not say a window is a default when a flag gave the windows', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      await tamper(root, (analysis) => ({ ...analysis, proposal: { window: 'default', commitment: { ...analysis.proposal?.commitment, windows: [NIGHT_WINDOW] } } }))
      const result = await run(root, { options: { ...FROM, window: ['sat 01:00-05:00'], dryRun: true } })
      expect(result.out).toMatch(/windows\s+sat 01:00-05:00\s+passed with a flag/)
      expect(result.out).not.toContain('not measured')
    })

    it('says nothing of an analysis when --from-analysis is not given: the values are the flags and the manifest', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      const result = await run(root, { options: { platform: 'linux', maxCores: '2', dryRun: true } })
      expect(result.out).not.toContain('Where the values come from')
    })

    it('refuses an analysis of another platform than the one passed with --platform, exit 1, naming both', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      const before = manifestText(root)
      const result = await run(root, { options: { ...FROM, platform: 'macos', yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('(linux)')
      expect(result.error?.message).toContain('--platform (macos)')
      expect(manifestText(root)).toBe(before)
    })

    it('accepts an analysis of the platform that is passed, and one of the platform that is recorded', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      expect((await run(root, { options: { ...FROM, platform: 'linux', dryRun: true } })).error).toBeUndefined()
      const recorded = project(resources([machine({ platform: 'linux', arch: undefined })]))
      await keepAnalysis(recorded, 'linux-vps')
      expect((await run(recorded, { options: { ...FROM, dryRun: true } })).error).toBeUndefined()
    })

    it('refuses an interrupted analysis, exit 1: it rests on part of the readings, and says to analyse again', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'linux-vps', 'mac-mini', { cutAfterFrames: 3 })
      expect(analysis.status).toBe('interrupted')
      const before = manifestText(root)
      const result = await run(root, { options: { ...FROM, yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toMatch(/interrupted/)
      expect(result.error?.remediation).toMatch(/sf ci machine analyze mac-mini/)
      expect(manifestText(root)).toBe(before)
    })

    it('still takes the values of the developer when the analysis was interrupted: only its proposal is refused', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps', 'mac-mini', { cutAfterFrames: 3 })
      const result = await run(root, { options: { platform: 'linux', maxCores: '1', yes: true } })
      expect(result.error).toBeUndefined()
    })

    it('warns of an analysis that is more than 7 days old, with its date, and still proposes it', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      const old = await run(root, { options: { ...FROM, dryRun: true }, now: new Date('2026-12-20T10:00:00.000Z') })
      expect(old.error).toBeUndefined()
      expect(old.out).toContain('Note: this analysis is from 2026-12-01, 19 days ago: the machine may have changed since.')
      const edge = await run(root, { options: { ...FROM, dryRun: true }, now: new Date('2026-12-08T10:00:00.000Z') })
      expect(edge.out).not.toContain('days ago')
      const past = await run(root, { options: { ...FROM, dryRun: true }, now: new Date('2026-12-09T10:00:00.000Z') })
      expect(past.out).toContain('8 days ago')
    })

    it('carries the same facts in the JSON: the analysis, its age, and the source of each value', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'linux-vps')
      const result = await run(root, { options: { ...FROM, maxMemoryGb: '2', json: true, dryRun: true }, now: new Date('2026-12-20T10:00:00.000Z') })
      const { provenance } = JSON.parse(result.out)
      expect(provenance.analysis).toEqual({ at: '2026-12-01T10:00:00.000Z', status: 'done', ageDays: 19, stale: true })
      const source = (field: string) => provenance.fields.find((entry: { field: string }) => entry.field === field)
      expect(source('platform')).toEqual({ field: 'platform', source: 'proposed', replaces: null })
      expect(source('trusted')).toEqual({ field: 'trusted', source: 'default', replaces: null })
      expect(source('maxMemoryGb')).toEqual({ field: 'maxMemoryGb', source: 'passed', replaces: null })
      expect(source('maxCores')).toEqual({ field: 'maxCores', source: 'proposed', replaces: null })
      expect(analysis.proposal?.commitment.maxCores).toBeDefined()
    })

    it('says in the JSON that no analysis was read when --from-analysis is not given, and still says which values a flag gave', async () => {
      const root = project()
      const result = await run(root, { options: { platform: 'linux', maxCores: '2', json: true, dryRun: true } })
      const { provenance } = JSON.parse(result.out)
      expect(provenance.analysis).toBeNull()
      expect(provenance.fields).toEqual(
        expect.arrayContaining([
          { field: 'platform', source: 'passed', replaces: null },
          { field: 'maxCores', source: 'passed', replaces: null }
        ])
      )
    })

    it('marks a window that is a default in the JSON', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      await tamper(root, (analysis) => ({ ...analysis, proposal: { window: 'default', commitment: { ...analysis.proposal?.commitment, windows: [NIGHT_WINDOW] } } }))
      const result = await run(root, { options: { ...FROM, json: true, dryRun: true } })
      expect(JSON.parse(result.out).provenance.fields).toContainEqual({ field: 'windows', source: 'proposed', replaces: null, notMeasured: true })
    })
  })

  // A recorded value goes away only through `--clear`, which the preview shows like any other change (L1 of the review).
  describe('clearing a recorded value', () => {
    const FULL_COMMITMENT: Record<string, unknown> = {
      maxCores: 2,
      maxMemoryGb: 4,
      maxDiskGb: 20,
      windows: [NIGHT],
      timezone: 'Europe/Paris',
      lowPriority: true,
      maxLoadPerCore: 0.7,
      protect: [{ label: 'blog', maxResponseMs: 800 }],
      whenBusy: 'next'
    }
    const FULL = machine({ platform: 'linux', arch: undefined, commitment: FULL_COMMITMENT })
    const commitmentOf = (root: string) => (machinesOf(root)[0].commitment ?? {}) as Record<string, unknown>

    it.each([
      ['max-cores', 'maxCores'],
      ['max-memory-gb', 'maxMemoryGb'],
      ['max-disk-gb', 'maxDiskGb'],
      ['max-load-per-core', 'maxLoadPerCore'],
      ['timezone', 'timezone'],
      ['windows', 'windows'],
      ['protect', 'protect'],
      ['low-priority', 'lowPriority'],
      ['when-busy', 'whenBusy']
    ])('removes %s from the machine, shows it going, and keeps every other value', async (word, key) => {
      const root = project(resources([FULL]))
      const result = await run(root, { options: { clear: [word], yes: true } })
      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('written')
      const expected = { ...FULL_COMMITMENT }
      delete expected[key]
      expect(commitmentOf(root)).toEqual(expected)
      expect(result.out).toMatch(/-> none/)
    })

    it('removes several at once, and every key if it is told to, leaving a machine with no commitment', async () => {
      const root = project(resources([FULL]))
      const all = ['max-cores', 'max-memory-gb', 'max-disk-gb', 'max-load-per-core', 'timezone', 'windows', 'protect', 'low-priority', 'when-busy']
      const result = await run(root, { options: { clear: all, yes: true } })
      expect(result.error).toBeUndefined()
      expect(machinesOf(root)[0]).toEqual({ label: 'mac-mini', platform: 'linux', trusted: false })
    })

    it('shows the value that goes, the way the other changes are shown, and writes nothing on a dry run', async () => {
      const root = project(resources([FULL]))
      const before = manifestText(root)
      const result = await run(root, { options: { clear: ['max-cores'], dryRun: true } })
      expect(result.outcome).toBe('previewed')
      expect(result.out).toMatch(/cores\s+2 -> none/)
      expect(manifestText(root)).toBe(before)
    })

    it('says it in the JSON: the field that goes, and where its value came from', async () => {
      const root = project(resources([FULL]))
      const result = await run(root, { options: { clear: ['timezone'], json: true, dryRun: true } })
      const json = JSON.parse(result.out)
      expect(json.change.fields).toContainEqual({ field: 'timezone', before: 'Europe/Paris', after: null })
      expect(json.provenance.fields).toContainEqual({ field: 'timezone', source: 'cleared', replaces: 'Europe/Paris' })
    })

    it('drops nothing that it is not told to: a flag that is left out keeps its recorded value', async () => {
      const root = project(resources([FULL]))
      await run(root, { options: { maxCores: '3', yes: true } })
      expect(commitmentOf(root)).toEqual({ ...FULL_COMMITMENT, maxCores: 3 })
    })

    it('wins over what the analysis proposes: the proposal does not bring the key back', async () => {
      const root = project(resources([machine({ platform: 'linux', arch: undefined })]))
      const analysis = await keepAnalysis(root, 'linux-vps')
      expect(analysis.proposal?.commitment.maxMemoryGb).toBeDefined()
      const result = await run(root, { options: { fromAnalysis: true, clear: ['max-memory-gb'], yes: true } })
      expect(result.error).toBeUndefined()
      expect(commitmentOf(root).maxMemoryGb).toBeUndefined()
      expect(commitmentOf(root).maxCores).toBeDefined()
    })

    it('says that there is nothing to clear for a key that is not recorded, and writes nothing', async () => {
      const root = project(resources([machine({ platform: 'linux', arch: undefined })]))
      const before = manifestText(root)
      const result = await run(root, { options: { clear: ['max-cores'], yes: true } })
      expect(result.outcome).toBe('unchanged')
      expect(result.out).toContain('Nothing to clear for max-cores: no value is recorded for it.')
      expect(manifestText(root)).toBe(before)
    })

    it('refuses a key that cannot be cleared, exit 1, and names the keys that can', async () => {
      const root = project(resources([FULL]))
      const before = manifestText(root)
      for (const word of ['platform', 'trusted', 'ssh', 'constructor', '__proto__', 'toString', '']) {
        const result = await run(root, { options: { clear: [word], yes: true } })
        expect(result.error?.exitCode).toBe(1)
        expect(result.error?.message).toBe('--clear does not hold.')
        expect(result.error?.remediation).toContain('max-cores, max-memory-gb')
      }
      expect(manifestText(root)).toBe(before)
    })

    it('refuses to clear and to set the same key, exit 1, whichever flag sets it', async () => {
      const root = project(resources([FULL]))
      const before = manifestText(root)
      const pairs: Array<[string, MachineCommitOptions]> = [
        ['max-cores', { maxCores: '3' }],
        ['max-memory-gb', { maxMemoryGb: '3' }],
        ['max-disk-gb', { maxDiskGb: '3' }],
        ['max-load-per-core', { maxLoadPerCore: '1' }],
        ['timezone', { timezone: 'UTC' }],
        ['windows', { window: ['daily 01:00-02:00'] }],
        ['protect', { protect: ['shop:100'] }],
        ['low-priority', { lowPriority: false }],
        ['when-busy', { whenBusy: 'wait' }]
      ]
      for (const [word, flag] of pairs) {
        const result = await run(root, { options: { clear: [word], ...flag, yes: true } })
        expect(result.error?.exitCode).toBe(1)
        expect(result.error?.message).toMatch(/cannot be given together/)
      }
      expect(manifestText(root)).toBe(before)
    })

    it('says that the addresses of the sites stay in this clone when the sites are no longer protected', async () => {
      const root = project(resources([FULL]))
      await run(root, { options: { siteUrl: [`blog=${SITE}`], yes: true } })
      const result = await run(root, { options: { clear: ['protect'], yes: true } })
      expect(result.out).toContain('The addresses kept in this clone for blog stay there')
      expect((await storeOf(root))?.machines['mac-mini']?.sites).toEqual({ blog: SITE })
      expect(manifestText(root)).not.toContain('example.com')
    })

    it('says in the text where a cleared value came from when the values of an analysis are shown, and that the proposal does not bring it back', async () => {
      const root = project(resources([machine({ platform: 'linux', arch: undefined, commitment: { maxMemoryGb: 4 } })]))
      await keepAnalysis(root, 'linux-vps')
      const result = await run(root, { options: { fromAnalysis: true, clear: ['max-memory-gb'], dryRun: true } })
      expect(result.out).toMatch(/memory\s+none\s+cleared \(was 4 GB\)/)
    })
  })

  // The address of a protected site is looked up by the label of the site, and a label is a name, not a property (L6 of the review); and the preview says
  // what it would keep, not what it kept (L7).
  describe('the sites kept in this clone', () => {
    it('says that a protected site named like a property of every object has no address, as any other site without one', async () => {
      const root = project()
      await run(root, { options: { platform: 'linux', protect: ['blog:800'], siteUrl: [`blog=${SITE}`], yes: true } })
      const result = await run(root, { options: { protect: ['blog:800', 'constructor:500'], yes: true } })
      expect(result.error).toBeUndefined()
      expect(result.out).toMatch(/no address kept in this clone for the protected site constructor/)
      const none = project()
      const first = await run(none, { options: { platform: 'linux', protect: ['constructor:500'], yes: true } })
      expect(first.out).toMatch(/no address kept in this clone for the protected site constructor/)
    })

    it('keeps the address of a site named like a property of every object, and finds it again', async () => {
      const root = project()
      await run(root, { options: { platform: 'linux', protect: ['constructor:500'], siteUrl: [`constructor=${SITE}`], yes: true } })
      expect(Object.keys((await storeOf(root))?.machines['mac-mini']?.sites ?? {})).toEqual(['constructor'])
      const again = await run(root, { options: { protect: ['constructor:500'], dryRun: true } })
      expect(again.out).not.toMatch(/no address kept/)
    })

    it('keeps a machine labelled like a property of every object, and its sites', async () => {
      const root = project()
      const result = await run(root, { label: 'constructor', options: { platform: 'linux', protect: ['blog:800'], siteUrl: [`blog=${SITE}`], yes: true } })
      expect(result.error).toBeUndefined()
      expect(machinesOf(root)[0].label).toBe('constructor')
      expect(Object.entries((await storeOf(root))?.machines ?? {}).find(([key]) => key === 'constructor')?.[1].sites).toEqual({ blog: SITE })
      const another = await run(root, { label: 'builder', options: { platform: 'linux', protect: ['blog:800'], yes: true } })
      expect(another.out).toMatch(/no address kept in this clone for the protected site blog/)
    })

    it('says "would keep" in a dry run and never "kept": nothing is kept by a preview', async () => {
      const root = project()
      const result = await run(root, { options: { platform: 'linux', protect: ['blog:800'], siteUrl: [`blog=${SITE}`], dryRun: true } })
      expect(result.out).toContain('Would keep in this clone only, never in the manifest: the address of blog.')
      expect(result.out).not.toMatch(/Kept in/)
      expect(Object.keys((await storeOf(root))?.machines ?? {})).toEqual([])
    })

    it('says "will keep" before the developer validates, and says it kept the address once it did', async () => {
      const root = project()
      const refused = await run(root, { options: { platform: 'linux', protect: ['blog:800'], siteUrl: [`blog=${SITE}`] } })
      expect(refused.out).toContain('Will keep in this clone only, never in the manifest: the address of blog.')
      const written = await run(root, { options: { platform: 'linux', protect: ['blog:800'], siteUrl: [`blog=${SITE}`], yes: true } })
      expect(written.out).toContain('is kept in the Git directory of this clone')
    })
  })

  describe('the validation of the developer', () => {
    const FLAGS: MachineCommitOptions = { platform: 'linux', maxCores: '2' }

    it('refuses to write what nobody validated, exit 2, after showing it, with no terminal and no --yes', async () => {
      const root = project()
      const before = manifestText(root)
      const result = await run(root, { options: FLAGS })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.remediation).toMatch(/--yes/)
      expect(result.out).toContain('Machine mac-mini: new')
      expect(manifestText(root)).toBe(before)
    })

    it('refuses with --json too, prints the JSON, and never prompts even at a terminal', async () => {
      const root = project()
      const before = manifestText(root)
      const result = await run(root, { options: { ...FLAGS, json: true }, interactive: true, answer: true })
      expect(result.error?.exitCode).toBe(2)
      expect(result.prompts).toEqual([])
      expect(JSON.parse(result.out)).toMatchObject({ machineVersion: 1, label: 'mac-mini', written: false, refused: true })
      expect(manifestText(root)).toBe(before)
    })

    it('writes nothing for a dry run, whatever the other flags say', async () => {
      const root = project()
      const before = manifestText(root)
      const result = await run(root, { options: { ...FLAGS, dryRun: true, yes: true } })
      expect(result.outcome).toBe('previewed')
      expect(manifestText(root)).toBe(before)
      expect(result.out).not.toContain('Recorded')
    })

    it('writes after a yes at the prompt, and not after a no', async () => {
      const no = project()
      const refused = await run(no, { options: FLAGS, interactive: true, answer: false })
      expect(refused.outcome).toBe('declined')
      expect(refused.out).toContain('Nothing written.')
      expect(machinesOf(no)).toEqual([])
      const yes = project()
      const accepted = await run(yes, { options: FLAGS, interactive: true, answer: true })
      expect(accepted.outcome).toBe('written')
      expect(accepted.prompts).toHaveLength(1)
      expect(machinesOf(yes)).toHaveLength(1)
    })

    it('refuses to write when the ci block changed between the preview and the answer, exit 1', async () => {
      const root = project(resources([]))
      const result = await run(root, {
        options: FLAGS,
        interactive: true,
        answer: true,
        during: () => {
          const manifest = JSON.parse(manifestText(root))
          manifest.ci.policy = { mode: 'fixed', resource: 'github' }
          writeFileSync(join(root, '.saasfoundry.json'), `${JSON.stringify(manifest, null, 2)}\n`)
        }
      })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toMatch(/changed since the preview/)
      expect(machinesOf(root)).toEqual([])
    })

    it('prints the JSON of a written machine: the change, the moves, and no address, no alias, no site', async () => {
      const root = project()
      await keepAnalysis(root, 'linux-vps')
      const result = await run(root, { options: { fromAnalysis: true, protect: ['blog:800'], siteUrl: [`blog=${SITE}`], yes: true, json: true } })
      const json = JSON.parse(result.out)
      expect(json).toMatchObject({ machineVersion: 1, label: 'mac-mini', written: true, change: { isNew: true, moves: [] } })
      expect(json.local.kept).toEqual(['site:blog'])
      expect(result.out).not.toContain('example.com')
      expect(result.out).not.toContain(ALIAS)
    })
  })

  describe('where the work runs because of the machine', () => {
    const ciNeedingSecrets = () => ({ ...resources([]), needs: { release: { secrets: true } }, placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' } })

    it('shows a kind that moves onto a machine that is trusted, with the constraint that moves it', async () => {
      const root = project(ciNeedingSecrets())
      const result = await run(root, { options: { platform: 'macos', arch: 'arm64', trusted: true, yes: true } })
      expect(result.out).toMatch(/release builds\s+none\s+-> mac-mini/)
      expect(result.out).toContain('sf ci generate')
      // `sf ci generate` writes at once; only `--dry-run` shows the changes first: the message never says otherwise (#1421)
      expect(result.out).toContain('run sf ci generate (sf ci generate --dry-run shows what changes first)')
      expect(result.out).not.toContain('before it writes')
    })

    // #1425: the windows, the load, the disk and the container limits are written in the workflow, and the caps on the machine itself: a changed commitment of a
    // runner is in effect only once both are done, whether or not a kind of work moves
    describe('a commitment of a runner that changes', () => {
      const runner = (extra: Record<string, unknown> = {}) => machine({ platform: 'linux', arch: 'x64', via: 'runner', commitment: { maxDiskGb: 40, maxCores: 2 }, ...extra })
      const onRunner = (extra: Record<string, unknown> = {}) => ({
        ...resources([runner(extra)]),
        policy: { mode: 'fixed', resource: 'mac-mini' },
        placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'github', release: 'github' }
      })

      it('needs sf ci generate and a push when the workflow holds the value, and no limits script when no cap changes', async () => {
        const result = await run(project(onRunner()), { options: { maxDiskGb: '60', yes: true } })
        expect(result.out).toContain('run sf ci generate (sf ci generate --dry-run shows what changes first)')
        expect(result.out).toContain('commit and push')
        expect(result.out).not.toContain('limits script')
      })

      it('needs the limits script run again on the machine when a cap changes, and says so before and after the write', async () => {
        for (const options of [
          { maxCores: '4', dryRun: true },
          { maxCores: '4', yes: true }
        ]) {
          const result = await run(project(onRunner()), { options })
          expect(result.out).toContain('limits script')
          expect(result.out).toContain('sf ci machine join mac-mini --as runner --dry-run')
          expect(result.out).toContain('sudo ./svc.sh stop')
          expect(result.out).toContain('sf ci machine verify mac-mini')
          expect(result.out).toContain('sf ci generate')
        }
      })

      it('says to take the drop-in off the machine when no cap or priority is left', async () => {
        const result = await run(project(onRunner()), { options: { clear: ['max-cores'], yes: true } })
        expect(result.out).toContain('saasfoundry-limits.conf')
        expect(result.out).toContain('daemon-reload')
      })

      it('says it as data too', async () => {
        const result = await run(project(onRunner()), { options: { maxCores: '4', yes: true, json: true } })
        const followUp = JSON.parse(result.out).followUp as Array<{ id: string; text: string }>
        expect(followUp.map((step) => step.id)).toEqual(['generate', 'limits'])
      })

      it.each([
        ['a machine an executor drives', onRunner({ via: 'executor' }), { maxCores: '4', yes: true }],
        [
          'a runner that no kind of work is placed on, for the workflow',
          { ...resources([runner()]), placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' } },
          { maxDiskGb: '60', yes: true }
        ],
        ['a change the workflow and the service do not hold', onRunner(), { protect: ['blog:800'], yes: true }]
      ])('says neither for %s', async (_name, ci, options) => {
        const result = await run(project(ci), { options })
        expect(result.out).not.toContain('sf ci generate')
        expect(result.out).not.toContain('limits script')
      })
    })

    it('shows no move for a machine that is not trusted', async () => {
      const root = project(ciNeedingSecrets())
      const result = await run(root, { options: { platform: 'macos', arch: 'arm64', yes: true } })
      expect(result.out).toContain('No kind of work runs somewhere else because of it.')
    })

    it('shows a kind that leaves a machine that stops being trusted', async () => {
      const ci = {
        resources: { github: { trusted: true }, local: {}, machines: [machine({ trusted: true })] },
        needs: { release: { secrets: true } },
        placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'mac-mini' }
      }
      const root = project(ci)
      const result = await run(root, { options: { notTrusted: true, yes: true } })
      expect(result.out).toMatch(/release builds\s+mac-mini\s+-> github/)
    })
  })

  // #1420: `runs-on: [self-hosted, linux]` goes to any self-hosted runner of that system, so a machine registered as a runner under a label GitHub gives to
  // runners could be sent work that is not its own, and could not be told from the others. `commit` records a commitment and never how the machine is driven (that
  // is `sf ci machine join`, which refuses such a label for a runner, and `sf ci generate` refuses it too), so it cannot know whether the machine is meant for an
  // executor only: it WARNS, for a new machine as for one that is already recorded, and refuses nothing. The manifest stays readable and the commitment editable.
  describe('a label that GitHub already gives to runners', () => {
    const FLAGS: MachineCommitOptions = { platform: 'linux', maxCores: '2', yes: true }

    it.each(['linux', 'Linux', 'LINUX', 'self-hosted', 'macOS', 'windows', 'x64', 'x86', 'arm', 'arm64', 'ubuntu-latest', 'macos-15', 'Windows-2025', 'macos-latest', 'xcode-27'])(
      'records a new machine named %s, and warns that it can only be driven by an executor',
      async (label) => {
        const root = project()
        const result = await run(root, { label, options: FLAGS })
        expect(result.error).toBeUndefined()
        expect(result.outcome).toBe('written')
        expect(machinesOf(root).map((entry) => entry.label)).toEqual([label])
        // how the machine is driven is not said by `commit`: the default is an executor, and a runner is `sf ci machine join`'s to record
        expect(machinesOf(root)[0].via).toBeUndefined()
        expect(result.out).toContain(`Warning: the label ${label} is `)
        expect(result.out).toMatch(/GitHub (gives|hosts)/)
        expect(result.out).toContain('sf ci machine join and sf ci generate refuse it as a self-hosted runner')
        expect(result.out).toContain(`sf ci machine join ${label} --as executor`)
        expect(result.out).toContain('a label of your own')
      }
    )

    it('says it under --dry-run, which writes nothing, and in --json as a note', async () => {
      const root = project()
      const before = manifestText(root)
      const dry = await run(root, { label: 'linux', options: { ...FLAGS, yes: undefined, dryRun: true } })
      expect(dry.error).toBeUndefined()
      expect(dry.out).toContain('Warning: the label linux is one that GitHub gives to every self-hosted runner')
      expect(manifestText(root)).toBe(before)
      const json = await run(root, { label: 'ubuntu-latest', options: { ...FLAGS, yes: undefined, dryRun: true, json: true } })
      expect((JSON.parse(json.out).notes as string[]).join('\n')).toContain('Warning: the label ubuntu-latest is the name of a runner that GitHub hosts')
      expect(manifestText(root)).toBe(before)
    })

    // an ordinary name that starts like a name of GitHub is not one: `macos-mini` is a label of the project's own, and warning of it would teach to ignore the warning
    it.each(['linux-box', 'build-linux', 'mini-arm', 'ubuntu', 'macos_15', 'x64box', 'macos-mini', 'ubuntu-box', 'windows-laptop', 'ubuntu-24-04-arm', 'macos-ghp0123456789abcdef'])(
      'records a new machine named %s without a word of warning: it only starts like a name of GitHub',
      async (label) => {
        const root = project()
        const result = await run(root, { label, options: FLAGS })
        expect(result.error).toBeUndefined()
        expect(result.outcome).toBe('written')
        expect(machinesOf(root).map((entry) => entry.label)).toEqual([label])
        expect(result.out).not.toContain('GitHub gives')
        expect(result.out).not.toContain('GitHub hosts')
        expect(result.out).not.toContain('Warning:')
      }
    )

    it('warns, and does not refuse, for a machine that is already recorded under such a label: the manifest stays readable and its commitment can be edited', async () => {
      const root = project(resources([machine({ label: 'linux', platform: 'linux', commitment: { maxCores: 2 } })]))
      const result = await run(root, { label: 'linux', options: { maxCores: '3', yes: true } })
      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('written')
      expect((machinesOf(root)[0].commitment as { maxCores: number }).maxCores).toBe(3)
      expect(result.out).toContain('the label linux is one that GitHub gives to every self-hosted runner')
      expect(result.out).toContain('sf ci machine join and sf ci generate refuse it as a self-hosted runner')
      expect(result.out).toContain('--as executor')
    })

    it('says it in --dry-run, in --json and when nothing changes, so that it is never read between the lines', async () => {
      const root = project(resources([machine({ label: 'ubuntu-latest', platform: 'linux', commitment: { maxCores: 2 } })]))
      const dry = await run(root, { label: 'ubuntu-latest', options: { maxCores: '3', dryRun: true } })
      expect(dry.out).toContain('the label ubuntu-latest is the name of a runner that GitHub hosts')
      const json = await run(root, { label: 'ubuntu-latest', options: { maxCores: '3', dryRun: true, json: true } })
      expect((JSON.parse(json.out).notes as string[]).join('\n')).toContain('the label ubuntu-latest is the name of a runner that GitHub hosts')
      const same = await run(root, { label: 'ubuntu-latest', options: { maxCores: '2', yes: true } })
      expect(same.outcome).toBe('unchanged')
      expect(same.out).toContain('the label ubuntu-latest is the name of a runner that GitHub hosts')
    })

    it('says nothing of it for a machine whose label is its own', async () => {
      const root = project(resources([machine({ commitment: { maxCores: 2 } })]))
      const result = await run(root, { options: { maxCores: '3', yes: true } })
      expect(result.out).not.toContain('GitHub gives')
      expect(result.out).not.toContain('GitHub hosts')
    })
  })

  describe('what does not hold', () => {
    it.each([
      ['a ci block that is not an object', 'text'],
      ['resources that are not an object', { resources: [] }],
      ['a machine with a key it must not hold', resources([machine({ address: '192.0.2.10' })])],
      ['a machine with a platform that does not exist', resources([machine({ platform: 'plan9' })])],
      ['a list of machines that is not a list', { resources: { machines: {} } }]
    ])('refuses %s, exit 2, and writes nothing', async (_name, ci) => {
      const root = project(ci as Record<string, unknown>)
      const before = manifestText(root)
      const result = await run(root, { options: { platform: 'linux', yes: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(manifestText(root)).toBe(before)
      expect(`${result.error?.message}${result.error?.remediation}`).not.toContain('192.0.2.10')
    })

    it.each([
      ['a label that is an address', '192.0.2.10', {}],
      ['a label that is reserved', 'github', {}],
      ['no platform to record', 'mac-mini', {}],
      ['a platform that does not exist', 'mac-mini', { platform: 'plan9' }],
      ['an architecture that does not exist', 'mac-mini', { platform: 'linux', arch: 'mips' }],
      ['no cores', 'mac-mini', { platform: 'linux', maxCores: '0' }],
      ['cores that are not a number', 'mac-mini', { platform: 'linux', maxCores: 'many' }],
      ['cores that are not whole', 'mac-mini', { platform: 'linux', maxCores: '1.5' }],
      ['a memory that is negative', 'mac-mini', { platform: 'linux', maxMemoryGb: '-1' }],
      ['a disk that is not a number', 'mac-mini', { platform: 'linux', maxDiskGb: '4e1' }],
      ['a load limit that is out of range', 'mac-mini', { platform: 'linux', maxLoadPerCore: '99' }],
      ['a window with an hour that does not exist', 'mac-mini', { platform: 'linux', window: ['mon 25:00-07:00'] }],
      ['a window that is no window', 'mac-mini', { platform: 'linux', window: ['whenever'] }],
      ['a window with a day that does not exist', 'mac-mini', { platform: 'linux', window: ['funday 01:00-02:00'] }],
      ['a time zone that does not exist', 'mac-mini', { platform: 'linux', timezone: 'Not/AZone' }],
      ['a way of waiting that is neither wait nor next', 'mac-mini', { platform: 'linux', whenBusy: 'elsewhere' }],
      ['a site with no threshold', 'mac-mini', { platform: 'linux', protect: ['blog'] }],
      ['a site with a threshold that is not a number', 'mac-mini', { platform: 'linux', protect: ['blog:slow'] }],
      ['a site named by an address', 'mac-mini', { platform: 'linux', protect: ['example.com:800'] }],
      ['an address of a site that is not protected', 'mac-mini', { platform: 'linux', protect: ['blog:800'], siteUrl: [`shop=${SITE}`] }],
      ['an address of a site that is not an address', 'mac-mini', { platform: 'linux', protect: ['blog:800'], siteUrl: ['blog=ftp://example.com/x'] }],
      ['an address of a site with credentials', 'mac-mini', { platform: 'linux', protect: ['blog:800'], siteUrl: ['blog=https://user:secret@example.com/x'] }],
      ['an address of a site with no label', 'mac-mini', { platform: 'linux', protect: ['blog:800'], siteUrl: [SITE] }]
    ])('refuses %s, exit 1, writes nothing and echoes nothing of it', async (_name, label, options) => {
      const root = project()
      const before = manifestText(root)
      const result = await run(root, { label, options: { ...options, yes: true } as MachineCommitOptions })
      expect(result.error?.exitCode).toBe(1)
      expect(manifestText(root)).toBe(before)
      expect(await storeOf(root)).toBeDefined()
      const said = `${result.error?.message} ${result.error?.remediation} ${result.out}`
      for (const secret of ['192.0.2.10', 'plan9', 'mips', 'Not/AZone', 'secret', 'funday', 'example.com', 'whenever', 'many']) expect(said).not.toContain(secret)
      expect((await storeOf(root))?.machines).toEqual({})
    })

    it('refuses a store that does not hold, exit 1, before it writes anything', async () => {
      const root = project()
      const path = (await machineStorePath(root)) as string
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
      writeFileSync(path, 'not json', { mode: 0o600 })
      const before = manifestText(root)
      const result = await run(root, { options: { platform: 'linux', yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(manifestText(root)).toBe(before)
      expect(readFileSync(path, 'utf8')).toBe('not json')
    })
  })
})
