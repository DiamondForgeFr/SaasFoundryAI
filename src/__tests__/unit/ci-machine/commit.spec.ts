import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { analyzeMachine } from '../../../ci/machine/analysis'
import { runMachineCommit, type MachineCommitDeps, type MachineCommitOptions } from '../../../ci/machine/commit'
import { sharedHostingStatement } from '../../../ci/machine/hosting'
import { machineStorePath, readMachineStore, storedAnalysisOf, updateMachineLocal, type StoredAnalysis } from '../../../ci/machine/store'
import { CiPlacementError } from '../../../ci/placement-record'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'
import { fakeMachine, NONCE } from './fake-machine'

// #1420 (FR-CIP-006, AC-1 to AC-3) — `sf ci machine commit`: records the commitment of a machine under its label, after showing it, and writes nothing
// the developer did not validate. The manifest holds the label and the commitment; the address of a protected site stays in the store of the clone; an
// address, a user, an alias or a key never reaches the manifest, an output or an error.

const ALIAS = 'lent-box-alias'
const SITE = 'https://example.com/health'
const POSIX = process.platform !== 'win32'

const dayList = (...days: string[]) => days
const WEEKDAYS = dayList('mon', 'tue', 'wed', 'thu', 'fri')
const NIGHT = { days: WEEKDAYS, from: '20:00', to: '07:00' }

const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: false, ...extra })
const resources = (machines: unknown[], extra: Record<string, unknown> = {}) => ({ resources: { github: {}, local: {}, machines }, ...extra })

interface Run {
  options?: MachineCommitOptions
  label?: string
  interactive?: boolean
  answer?: boolean
  /** Runs while the prompt is open, to change the project between the preview and the write. */
  during?: () => void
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
      localPlatform: { platform: 'macos', arch: 'arm64' }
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
  async function keepAnalysis(root: string, scenario: string, label = 'mac-mini'): Promise<StoredAnalysis> {
    const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: () => fakeMachine(scenario), nonce: () => NONCE })
    if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error('the fixture did not analyse')
    const analysis = storedAnalysisOf(outcome, new Date('2026-12-01T10:00:00.000Z'))
    await updateMachineLocal((await machineStorePath(root)) as string, label, () => ({ ssh: ALIAS, analysis }))
    return analysis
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
    it('shows the commitment, then refuses (exit 2) with the statement, even with --yes, and writes nothing', async () => {
      const root = project()
      const analysis = await keepAnalysis(root, 'shared-cpanel')
      const before = manifestText(root)
      const result = await run(root, { options: { platform: 'linux', maxCores: '1', yes: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain(sharedHostingStatement(analysis.hosting.signals))
      expect(result.error?.remediation).toMatch(/--terms-allow-ci/)
      expect(result.out).toContain('Machine mac-mini: new')
      expect(manifestText(root)).toBe(before)
    })

    it('refuses a dry run the same way: what an agent shows the developer says it first', async () => {
      const root = project()
      await keepAnalysis(root, 'shared-cpanel')
      const result = await run(root, { options: { platform: 'linux', dryRun: true } })
      expect(result.error?.exitCode).toBe(2)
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
