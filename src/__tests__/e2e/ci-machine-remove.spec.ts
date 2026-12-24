import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { updateMachineLocal } from '../../ci/machine/store'
import { installFakeSsh, type FakeSsh } from '../helpers/fake-ssh'
import { spawnSync } from '../helpers/bounded-child'
import { sandboxGitEnv } from '../helpers/pushed-git-sandbox'

const CLI = resolve(__dirname, '../../../bin/sf.js')
const ALIAS = 'lent-box-alias'
const SITE = 'https://example.com/health'
const POSIX = process.platform !== 'win32'

const vault = { label: 'vault', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }
const builder = { label: 'builder', platform: 'linux', arch: 'x64', trusted: false, via: 'executor' }

// #1421 (FR-CIP-007, AC-1 and AC-2) — `sf ci machine remove` through the compiled CLI, in a child with no terminal on either end: what a coding agent and a script see.
// A stand-in `ssh` is first on the PATH and logs what it is given, so that "it makes no SSH call" is read from its log and not taken on trust. No real machine, no real
// ssh, no GitHub and no SSH configuration of the developer is reached.
describe('sf ci machine remove through the compiled CLI (#1421)', () => {
  let dir: string
  let project: string
  let fake: FakeSsh

  /** The `ci` block of a project that lends one trusted runner, and whose nightly suites need secrets: removing it leaves them nowhere but this computer. */
  const ONLY_TRUSTED = {
    resources: { github: {}, local: {}, machines: [vault] },
    needs: { nightly: { secrets: true } },
    policy: { mode: 'fixed', resource: 'vault' },
    placement: { agentTests: 'vault', prReady: 'vault', nightly: 'vault', release: 'vault' }
  }
  const TWO_MACHINES = { resources: { github: {}, local: {}, machines: [vault, builder] }, placement: { agentTests: 'builder', prReady: 'local', nightly: 'vault', release: 'github' } }

  function setUp(ci: Record<string, unknown>) {
    writeFileSync(
      join(project, '.saasfoundry.json'),
      `${JSON.stringify({ version: '1.6.0', manifestVersion: 5, generatedAt: '2026-01-01T00:00:00.000Z', structure: 'monorepo', projectName: 'shop', workflow: { tool: 'none', workingBranch: 'develop' }, ci }, null, 2)}\n`
    )
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sf-ci-machine-remove-e2e-')))
    project = join(dir, 'project')
    mkdirSync(project)
    spawnSync('git', ['init', '-q'], { cwd: project, env: sandboxGitEnv() })
    fake = installFakeSsh(dir, { scenario: 'linux-vps' })
    setUp(ONLY_TRUSTED)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const sf = (...args: string[]) => spawnSync(process.execPath, [CLI, 'ci', 'machine', 'remove', ...args], { cwd: project, encoding: 'utf8', env: fake.env() })
  const manifest = () => readFileSync(join(project, '.saasfoundry.json'), 'utf8')
  const storePath = () => {
    const gitDir = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: project, encoding: 'utf8', env: sandboxGitEnv() }).stdout.trim()
    return join(project, gitDir, 'saasfoundry', 'ci-machines', 'machines.json')
  }
  /** What `sf ci machine analyze` and `commit` leave in the clone for a label: the SSH alias and the address of a protected site. */
  const keepLocal = async (label = 'vault') => {
    await updateMachineLocal(storePath(), label, () => ({ ssh: ALIAS, sites: { blog: SITE } }))
  }
  const kept = () => (JSON.parse(readFileSync(storePath(), 'utf8')) as { machines: Record<string, unknown> }).machines
  const everythingSaid = (run: { stdout: string; stderr: string }) => `${run.stdout}\n${run.stderr}`

  describe('a kind with nowhere to run (AC-1)', () => {
    it('names the nightly suites first, proposes this computer, writes nothing and exits 2 with --dry-run', () => {
      const before = manifest()
      const run = sf('vault', '--dry-run')

      expect(run.status).toBe(2)
      expect(run.stdout.startsWith('Once vault is gone, this kind of work has nowhere to run:')).toBe(true)
      expect(run.stdout).toContain('nightly full suites (it ran on vault)')
      expect(run.stdout).toContain('the constraints accept: local')
      expect(run.stdout).toContain('sf ci machine remove vault --move nightly=local')
      expect(run.stderr).toMatch(/nightly full suites would have nowhere to run once vault is gone/)
      expect(manifest()).toBe(before)
    })

    it('does not place it with --yes alone, exit 2, and the manifest and the clone are as they were', async () => {
      await keepLocal()
      const before = manifest()
      const run = sf('vault', '--yes')

      expect(run.status).toBe(2)
      expect(run.stderr).toMatch(/--yes alone does not place a kind that has nowhere to run/)
      expect(manifest()).toBe(before)
      expect(kept().vault).toBeDefined()
    })

    it('says it as JSON, with the reason and no address', async () => {
      await keepLocal()
      const run = sf('vault', '--yes', '--json')

      expect(run.status).toBe(2)
      expect(JSON.parse(run.stdout)).toMatchObject({ removalVersion: 1, label: 'vault', written: false, refused: true, reason: 'unplaced', unplaced: ['nightly'] })
      expect(everythingSaid(run)).not.toContain(ALIAS)
      expect(everythingSaid(run)).not.toContain('example.com')
    })

    it('refuses a move that the constraints refuse, exit 2, with the reason, and writes nothing', () => {
      const before = manifest()
      const run = sf('vault', '--move', 'nightly=github', '--yes')

      expect(run.status).toBe(2)
      expect(run.stderr).toContain('Nightly full suites cannot run on github')
      expect(manifest()).toBe(before)
    })

    it('removes the machine once the developer says where the nightly suites go: one change, read back, and the clone forgets the machine', async () => {
      await keepLocal()
      await keepLocal('builder')
      const run = sf('vault', '--move', 'nightly=local', '--yes')

      expect(run.status).toBe(0)
      expect(run.stdout).toContain('Removed from .saasfoundry.json: the machine vault and what named it. It reads back as shown.')
      const ci = JSON.parse(manifest()).ci
      expect(ci.resources.machines).toEqual([])
      expect(ci.policy).toEqual({ mode: 'fixed' })
      expect(ci.placement).toEqual({ agentTests: 'local', prReady: 'local', nightly: 'local', release: 'github' })
      expect(ci.needs).toEqual({ nightly: { secrets: true } })
      expect(Object.keys(kept())).toEqual(['builder'])
      expect(JSON.parse(manifest()).projectName).toBe('shop')
    })
  })

  describe('nothing is written without validation (AC-2)', () => {
    it('shows the removal and refuses, exit 2, with no terminal and no --yes: the manifest and the clone are untouched', async () => {
      setUp(TWO_MACHINES)
      await keepLocal()
      const before = manifest()
      const run = sf('vault')

      expect(run.status).toBe(2)
      expect(run.stdout).toContain('Machine vault: remove')
      expect(run.stderr).toMatch(/the developer validates the removal above/)
      expect(run.stderr).toMatch(/--yes/)
      expect(manifest()).toBe(before)
      expect(kept().vault).toBeDefined()
    })

    it('writes nothing for a dry run, even with --yes, and prints the versioned preview as JSON', async () => {
      setUp(TWO_MACHINES)
      await keepLocal()
      const before = manifest()
      const run = sf('vault', '--yes', '--dry-run', '--json')

      expect(run.status).toBe(0)
      expect(JSON.parse(run.stdout)).toMatchObject({ removalVersion: 1, label: 'vault', recorded: true, written: false, unplaced: [] })
      expect(manifest()).toBe(before)
      expect(kept().vault).toBeDefined()
    })

    it('never asks of --json: it prints the preview as JSON and refuses, exit 2', () => {
      setUp(TWO_MACHINES)
      const before = manifest()
      const run = sf('vault', '--json')

      expect(run.status).toBe(2)
      expect(JSON.parse(run.stdout)).toMatchObject({ removalVersion: 1, written: false, refused: true, reason: 'unvalidated' })
      expect(manifest()).toBe(before)
    })

    it('writes the removal once it is validated, and moves only the kind that ran on the machine', () => {
      setUp(TWO_MACHINES)
      const run = sf('vault', '--yes')

      expect(run.status).toBe(0)
      const ci = JSON.parse(manifest()).ci
      expect(ci.resources.machines).toEqual([builder])
      expect(ci.placement).toEqual({ agentTests: 'builder', prReady: 'local', nightly: 'github', release: 'github' })
    })

    it('refuses an argument that nobody asked for, exit 1, and writes nothing: "-- --dry-run" is not a dry run that was not seen', () => {
      setUp(TWO_MACHINES)
      const before = manifest()
      const run = sf('vault', '--yes', '--', '--dry-run')

      expect(run.status).toBe(1)
      expect(run.stderr).toMatch(/too many arguments/)
      expect(manifest()).toBe(before)
      expect(sf('vault', 'builder', '--yes').status).toBe(1)
      expect(manifest()).toBe(before)
    })

    it('refuses a label that is an address, exit 1, and does not say it back', () => {
      const run = sf('192.0.2.10', '--yes')

      expect(run.status).toBe(1)
      expect(everythingSaid(run)).not.toContain('192.0.2.10')
    })

    it('refuses a machine nobody recorded, exit 2, and does not say its label back', () => {
      setUp(TWO_MACHINES)
      const before = manifest()
      const run = sf('ghost-machine', '--yes')

      expect(run.status).toBe(2)
      expect(everythingSaid(run)).not.toContain('ghost-machine')
      expect(manifest()).toBe(before)
    })
  })

  describe('what it does not do', () => {
    it('makes no SSH call and prints no value this clone keeps: no alias, no address, no path of this computer', async () => {
      setUp(TWO_MACHINES)
      await keepLocal()
      const runs = [sf('vault', '--dry-run'), sf('vault', '--dry-run', '--json'), sf('vault', '--yes')]

      for (const run of runs) {
        expect(everythingSaid(run)).not.toContain(ALIAS)
        expect(everythingSaid(run)).not.toContain('example.com')
        expect(everythingSaid(run)).not.toContain(dir)
      }
      expect(runs[0].stdout).toContain('Would be removed from this clone too')
      expect(runs[0].stdout).toContain('Their values are not shown.')
      expect(fake.calls()).toEqual([])
    })

    it('says the steps it leaves, and holds no token', () => {
      setUp(TWO_MACHINES)
      const run = sf('vault', '--dry-run')

      expect(run.stdout).toContain('This command removes nothing on the machine and nothing on GitHub')
      expect(run.stdout).toContain('./config.sh remove')
      expect(run.stdout).not.toMatch(/ghp_|ghs_|AAAA[A-Z0-9]{10}|token=/)
    })

    it('keeps the store of the clone private (mode 0600) when it removes one machine and keeps another', async () => {
      setUp(TWO_MACHINES)
      await keepLocal()
      await keepLocal('builder')
      expect(sf('vault', '--yes').status).toBe(0)

      expect(existsSync(storePath())).toBe(true)
      if (POSIX) expect(statSync(storePath()).mode & 0o777).toBe(0o600)
      expect(Object.keys(kept())).toEqual(['builder'])
    })
  })
})
