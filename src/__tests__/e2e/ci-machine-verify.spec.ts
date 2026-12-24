import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { checkReadOnly } from '../../ci/machine/probes'
import { SSH_FIXED_OPTIONS } from '../../ci/machine/remote'
import { installFakeSsh, type FakeSsh } from '../helpers/fake-ssh'
import { spawnSync } from '../helpers/bounded-child'
import { sandboxGitEnv } from '../helpers/pushed-git-sandbox'

const CLI = resolve(__dirname, '../../../bin/sf.js')
const ALIAS = 'lent-box-alias'
const ORIGIN = 'https://github.com/example/project.git'
const UNIT = 'actions.runner.example-project.build-box.service'
const POSIX = process.platform !== 'win32'
/** A control character, an escape, or a character that reorders text: none of them reaches a terminal from a machine. */
const MOVES_A_TERMINAL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/

// #1423 (FR-CIP-008, AC-1) — `sf ci machine verify` through the compiled CLI, in a child with no terminal on either end: what a coding agent and a script see. `ssh` is
// the stand-in of the other e2e specs: it replays a synthetic machine whose probes answer what `systemctl show` and the cgroup files print, and logs what it was given, so
// that what the CLI asks of a machine is read from its arguments (the alias after `--`, one remote command that is a read-only form of the catalogue). No real machine, no
// real ssh and no SSH configuration of the developer is reached, and the format of a real `systemctl show` is not verified here: the specs of the parsers and the VM test do.
const describeOnPosix = POSIX ? describe : describe.skip

describeOnPosix('sf ci machine verify through the compiled CLI (#1423)', () => {
  let dir: string
  let project: string
  let fake: FakeSsh

  const NIGHT = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }
  const MACHINE = {
    label: 'build-box',
    platform: 'linux',
    arch: 'x64',
    trusted: false,
    via: 'runner',
    commitment: { maxCores: 2, maxMemoryGb: 4, lowPriority: true, windows: [NIGHT], timezone: 'Europe/Paris' }
  }

  /** What the runner service of the machine prints when the limits of the commitment above are in effect. */
  const IN_EFFECT: Record<string, string> = {
    cgroup2: '',
    systemd: 'systemd 255 (255.4-1ubuntu8)',
    units: `/etc/systemd/system/${UNIT}`,
    'drop-ins': ['[Service]', 'CPUQuota=200%', 'MemoryMax=4096M', 'MemorySwapMax=0', 'OOMPolicy=continue', 'TasksMax=4096', 'Nice=19', 'CPUWeight=1', 'IOSchedulingClass=idle']
      .map((line) => `/etc/systemd/system/${UNIT}.d/saasfoundry-limits.conf:${line}`)
      .join('\n'),
    show: [
      `Id=${UNIT}`,
      'LoadState=loaded',
      'ActiveState=active',
      'SubState=running',
      'Result=success',
      'NeedDaemonReload=no',
      `DropInPaths=/etc/systemd/system/${UNIT}.d/saasfoundry-limits.conf`,
      'CPUQuotaPerSecUSec=2s',
      'MemoryMax=4294967296',
      'MemorySwapMax=0',
      'OOMPolicy=continue',
      'TasksMax=4096',
      'Nice=19',
      'CPUWeight=1',
      'IOSchedulingClass=3'
    ].join('\n'),
    cgroup: Object.entries({ 'cpu.max': '200000 100000', 'memory.max': '4294967296', 'memory.swap.max': '0', 'pids.max': '4096', 'cpu.weight': '1' })
      .map(([file, value]) => `/sys/fs/cgroup/system.slice/${UNIT}/${file}:${value}`)
      .join('\n'),
    // the Runner.Listener of the service: it carries the niceness the unit says, so the service started after the limits were written
    listener: `   4242  19 0::/system.slice/${UNIT}`
  }

  function writeManifest(machines: unknown[]) {
    writeFileSync(
      join(project, '.saasfoundry.json'),
      `${JSON.stringify(
        {
          version: '1.6.0',
          manifestVersion: 5,
          generatedAt: '2026-01-01T00:00:00.000Z',
          structure: 'cli',
          projectName: 'shop',
          workflow: { tool: 'none', workingBranch: 'develop' },
          ci: { resources: { github: {}, local: {}, machines } }
        },
        null,
        2
      )}\n`
    )
  }

  /** Puts a machine behind `ssh`, with the answers the spec asks for. Replaces the one in place: the shim reads its state at each call. */
  function machine(answers: Record<string, string> = {}, extra: { fail?: string; preamble?: string } = {}) {
    // a real command ends its last line: the end marker of a probe starts a line of its own
    const lines = Object.fromEntries(Object.entries({ ...IN_EFFECT, ...answers }).map(([id, text]) => [id, text === '' || text.endsWith('\n') ? text : `${text}\n`]))
    fake = installFakeSsh(dir, { scenario: 'linux-vps', answers: lines, ...extra })
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sf-ci-verify-e2e-')))
    project = join(dir, 'project')
    mkdirSync(project)
    spawnSync('git', ['init', '-q'], { cwd: project, env: sandboxGitEnv() })
    // the service of a runner is named after the push remote: example/project gives the unit of UNIT
    spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: project, env: sandboxGitEnv() })
    writeManifest([MACHINE])
    machine()
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const sf = (...args: string[]) => spawnSync(process.execPath, [CLI, 'ci', 'machine', 'verify', ...args], { cwd: project, encoding: 'utf8', env: fake.env() })
  const manifest = () => readFileSync(join(project, '.saasfoundry.json'), 'utf8')
  const everythingSaid = (run: { stdout: string; stderr: string }) => `${run.stdout}\n${run.stderr}`
  const gitStatus = () => spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: project, encoding: 'utf8', env: sandboxGitEnv() }).stdout.trim().split('\n').filter(Boolean)

  it('says the limits are in effect, exits 0, and asks the machine for the read-only commands of the catalogue only, in one session', () => {
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('The limits of the commitment of build-box are in effect on its runner service')
    expect(run.stdout).toContain(UNIT)
    const calls = fake.calls()
    expect(calls).toHaveLength(1)
    const args = calls[0]
    const dashes = args.indexOf('--')
    expect(args.slice(0, dashes)).toEqual([...SSH_FIXED_OPTIONS])
    expect(args[dashes + 1]).toBe(ALIAS)
    expect(args).toHaveLength(dashes + 3)
    const script = /^exec env LC_ALL=C LANG=C S_TIME_FORMAT=ISO \/bin\/sh -c '([^']*)'$/.exec(args[dashes + 2])?.[1]
    expect(script).toBeDefined()
    expect(checkReadOnly(script as string)).toEqual({ ok: true, refused: [] })
  })

  it('never prints the alias, keeps nothing (no store, no change in the tree), and writes nothing in the manifest', () => {
    const before = manifest()
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(everythingSaid(run)).not.toContain(ALIAS)
    expect(manifest()).toBe(before)
    expect(gitStatus()).toEqual(['?? .saasfoundry.json'])
    expect(existsSync(join(project, '.git', 'saasfoundry', 'ci-machines', 'machines.json'))).toBe(false)
  })

  it('says the exact difference and exits 2 when the service has no cap: the drop-in is missing, and what to run', () => {
    machine({
      'drop-ins': '',
      show: IN_EFFECT.show
        .replace('CPUQuotaPerSecUSec=2s', 'CPUQuotaPerSecUSec=infinity')
        .replace('MemoryMax=4294967296', 'MemoryMax=infinity')
        .replace('DropInPaths=/etc/systemd/system/' + UNIT + '.d/saasfoundry-limits.conf', 'DropInPaths='),
      cgroup: `/sys/fs/cgroup/system.slice/${UNIT}/cpu.max:max 100000\n/sys/fs/cgroup/system.slice/${UNIT}/memory.max:max`
    })
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(run.status).toBe(2)
    expect(run.stdout).toContain('are NOT in effect on its runner service')
    expect(run.stdout).toMatch(/- cpu of \S+: the commitment says 200% \(2 cores\); found no limit \(systemd\)/)
    expect(run.stdout).toMatch(/- memory of \S+: the commitment says 4096 MiB; found no limit \(systemd\)/)
    expect(run.stdout).toContain('sudo sh <the limits script>')
    expect(run.stderr).toContain('are not in effect')
    expect(everythingSaid(run)).not.toContain(ALIAS)
  })

  it('says the same as JSON, versioned, with the differences and with nothing kept', () => {
    machine({ show: IN_EFFECT.show.replace('MemorySwapMax=0', 'MemorySwapMax=infinity') })
    const run = sf('build-box', '--ssh', ALIAS, '--yes', '--json')

    expect(run.status).toBe(2)
    const report = JSON.parse(run.stdout)
    expect(report).toMatchObject({ verifyVersion: 1, label: 'build-box', status: 'differs', readOnly: true, contacted: true, kept: [] })
    expect(report.differences).toEqual([{ id: 'swap', unit: UNIT, expected: 'no swap (0)', found: 'no limit (systemd)' }])
    expect(run.stdout).not.toContain(ALIAS)
  })

  it('says that a job passed the memory cap, and how to start the service again, when it stopped in the oom-kill state; exits 2', () => {
    machine({
      show: IN_EFFECT.show.replace('ActiveState=active', 'ActiveState=failed').replace('SubState=running', 'SubState=failed').replace('Result=success', 'Result=oom-kill'),
      cgroup: '',
      listener: ''
    })
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(run.status).toBe(2)
    expect(run.stdout).toContain('a job passed the memory cap and the kernel killed it (Result=oom-kill)')
    expect(run.stdout).toContain('start it again with sudo ./svc.sh start')
  })

  it('says the policy toward a job killed for lack of memory, as JSON, when the unit does not continue', () => {
    machine({ show: IN_EFFECT.show.replace('OOMPolicy=continue', 'OOMPolicy=stop') })
    const run = sf('build-box', '--ssh', ALIAS, '--yes', '--json')

    expect(run.status).toBe(2)
    expect(JSON.parse(run.stdout).differences).toEqual([
      {
        id: 'oom',
        unit: UNIT,
        expected: 'continue (a job past the memory cap is killed alone, and the service stays up)',
        found: 'stop (systemd): a job past the memory cap would stop the whole service until somebody starts it again by hand'
      }
    ])
  })

  it('does not take a service of another repository for the one of this runner: it is a homonym, said as information, and the exact name is verified', () => {
    // the machine holds, in effect, the runner of the same label of another repository, and none of this one
    const other = 'actions.runner.example-other.build-box.service'
    machine(Object.fromEntries(Object.entries(IN_EFFECT).map(([id, text]) => [id, text.split(UNIT).join(other)])))
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(run.status).toBe(2)
    expect(run.stdout).toContain('are NOT in effect')
    expect(run.stdout).toContain(`the service ${UNIT}, installed and running; found none installed (1 other runner service found)`)
    expect(run.stdout).toContain(`For information, not a difference: ${other} carries the runner name build-box too, for another repository`)
  })

  it('says that a runner started by hand is held by none of the limits, although the service is in effect', () => {
    machine({ listener: `   4242  19 0::/system.slice/${UNIT}\n   4300   0 0::/user.slice/user-1000.slice/session-3.scope` })
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(run.status).toBe(2)
    expect(run.stdout).toContain('outside every runner service')
  })

  it('says that the Runner.Listener started before the limits were written, when it carries the niceness it had before', () => {
    machine({ listener: `   4242   0 0::/system.slice/${UNIT}` })
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(run.status).toBe(2)
    expect(run.stdout).toContain('restart the service')
  })

  it('refuses (exit 2), before it asks the machine anything, when the push remote is not a github.com repository', () => {
    spawnSync('git', ['remote', 'set-url', 'origin', 'https://git.example.com/example/project.git'], { cwd: project, env: sandboxGitEnv() })
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(run.status).toBe(2)
    expect(everythingSaid(run)).toMatch(/github\.com/)
    expect(fake.calls()).toEqual([])
  })

  it('prints the commands and refuses (exit 2) without the consent: no terminal, no --yes, and ssh is never started', () => {
    const run = sf('build-box', '--ssh', ALIAS)

    expect(run.status).toBe(2)
    expect(run.stdout).toContain('systemctl show')
    expect(run.stderr).toMatch(/--yes/)
    expect(fake.calls()).toEqual([])
    expect(everythingSaid(run)).not.toContain(ALIAS)
  })

  it('shows the commands and connects to nothing with --dry-run, even with --yes and with no alias to give', () => {
    const run = sf('build-box', '--yes', '--dry-run')

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('systemctl show')
    expect(fake.calls()).toEqual([])
    const json = sf('build-box', '--dry-run', '--json')
    expect(json.status).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject({ verifyVersion: 1, status: 'dry-run', label: 'build-box', contacted: false, kept: [] })
    expect(fake.calls()).toEqual([])
  })

  it('refuses a Mac or a Windows machine recorded as a runner, an executor and an unknown label, before it connects (exit 2)', () => {
    for (const platform of ['macos', 'windows']) {
      writeManifest([{ ...MACHINE, label: 'mac-box', platform }])
      const run = sf('mac-box', '--ssh', ALIAS, '--yes')
      expect(run.status).toBe(2)
      expect(everythingSaid(run)).toMatch(/executor/)
    }
    writeManifest([{ ...MACHINE, via: 'executor' }])
    expect(sf('build-box', '--ssh', ALIAS, '--yes').status).toBe(2)
    expect(sf('nobody', '--ssh', ALIAS, '--yes').status).toBe(2)
    expect(fake.calls()).toEqual([])
  })

  it('has nothing to verify, and contacts nothing, for a commitment with no cap and no priority', () => {
    writeManifest([{ ...MACHINE, commitment: { windows: [NIGHT], timezone: 'Europe/Paris' } }])
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(run.status).toBe(0)
    expect(run.stdout).toContain('nothing to verify')
    expect(fake.calls()).toEqual([])
  })

  it('exits 1, and says nothing of the limits, when the machine cannot be read, and never prints the alias', () => {
    machine({}, { fail: 'Permission denied (publickey).' })
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('not verified')
    expect(run.stdout).not.toContain('in effect')
    expect(everythingSaid(run)).not.toContain(ALIAS)
  })

  it('exits 1 with no alias known, and says how to give one', () => {
    const run = sf('build-box', '--yes')

    expect(run.status).toBe(1)
    expect(run.stderr).toContain('no SSH alias is known')
    expect(fake.calls()).toEqual([])
  })

  it('prints nothing that moves a terminal, whatever the machine puts around its answers', () => {
    machine({}, { preamble: 'Welcome\u001b]0;owned\u0007\u202e banner\n' })
    const run = sf('build-box', '--ssh', ALIAS, '--yes')

    expect(run.status).toBe(0)
    expect(everythingSaid(run)).not.toMatch(MOVES_A_TERMINAL)
  })
})
