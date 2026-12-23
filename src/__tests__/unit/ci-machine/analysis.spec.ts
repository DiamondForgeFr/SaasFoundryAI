import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'

import { readCiResources } from '../../../ci/resources'
import {
  analyzeMachine,
  capacityOf,
  CORE_MARGIN,
  LENT_SHARE,
  MIN_LOAD_THRESHOLD,
  platformOf,
  propose,
  proposedCommitment,
  questionsFor,
  type AnalysisOutcome,
  type AnalysisReport,
  type Proposal
} from '../../../ci/machine/analysis'
import { assessHosting } from '../../../ci/machine/hosting'
import { emptyCensus, type ServiceCensus } from '../../../ci/machine/parse'
import { checkReadOnly } from '../../../ci/machine/probes'
import { createSshRunner, remoteCommand, type SpawnFunction } from '../../../ci/machine/remote'
import type { WindowStatus } from '../../../ci/machine/sampling'
import { countingFactory, fakeMachine, NONCE, type FakeMachineOptions } from './fake-machine'

/**
 * The analysis engine (#1420, FR-CIP-006, AC-1 and AC-2), replayed against synthetic machines (`src/__tests__/fixtures/ci-machines/`). It is the
 * engine only: the consent, the transport, the parsing, the verdict on shared hosting, the proposal and the questions. No spec connects to a machine.
 */

const run = async (name: string, options: FakeMachineOptions = {}, windowMinutes?: number, intervalSeconds?: number) => {
  const machine = fakeMachine(name, options)
  const { factory, built } = countingFactory(machine)
  const outcome = await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: factory, nonce: () => NONCE, windowMinutes, intervalSeconds })
  return { outcome, machine, built }
}

function reportOf(outcome: AnalysisOutcome): AnalysisReport {
  if (outcome.status !== 'done' && outcome.status !== 'interrupted') throw new Error(`the analysis did not report: ${outcome.status}`)
  return outcome.report
}

describe('without consent, nothing is started', () => {
  it('builds no runner and sends no script when the consent is not given', async () => {
    const machine = fakeMachine('linux-vps')
    const { factory, built } = countingFactory(machine)
    const outcome = await analyzeMachine({ consent: { given: false }, runner: factory })
    expect(outcome).toEqual({ status: 'no-consent' })
    expect(built()).toBe(0)
    expect(machine.scripts).toEqual([])
  })

  it.each([
    ['no consent at all', undefined],
    ['null', null],
    ['an empty object', {}],
    ['a string that says yes', { given: 'yes' }],
    ['a number', { given: 1 }],
    ['a list', [true]]
  ])('takes %s for no consent', async (_name, consent) => {
    const machine = fakeMachine('linux-vps')
    const { factory, built } = countingFactory(machine)
    const outcome = await analyzeMachine({ consent: consent as never, runner: factory })
    expect(outcome.status).toBe('no-consent')
    expect(built()).toBe(0)
    expect(machine.scripts).toHaveLength(0)
  })

  it('builds no runner for a window that does not hold, with or without consent', async () => {
    for (const given of [true, false]) {
      const machine = fakeMachine('linux-vps')
      const { factory, built } = countingFactory(machine)
      const outcome = await analyzeMachine({ consent: given ? { given: true, by: 'flag' } : { given: false }, runner: factory, windowMinutes: 0 })
      expect(outcome.status).toBe('invalid')
      expect(built()).toBe(0)
      expect(machine.scripts).toHaveLength(0)
    }
  })

  it('starts no ssh process: through the real transport, a refused analysis never spawns, and a consented one spawns exactly two', async () => {
    const spawned: Array<{ file: string; args: readonly string[] }> = []
    const machine = fakeMachine('linux-vps')
    const spawn: SpawnFunction = (file, args) => {
      spawned.push({ file, args })
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => boolean }
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => true
      const remote = args[args.length - 1]
      const script = remote.slice(remoteCommand('').length - 1, -1)
      void machine.run(script, { timeoutMs: 1000 }).then((result) => {
        child.stdout.emit('data', Buffer.from(result.stdout))
        child.emit('close', 0)
      })
      return child as unknown as ChildProcess
    }
    const factory = () => createSshRunner('vps-demo', { spawn })

    await analyzeMachine({ consent: { given: false }, runner: factory })
    expect(spawned).toHaveLength(0)

    const outcome = await analyzeMachine({ consent: { given: true, by: 'prompt' }, runner: factory, nonce: () => NONCE })
    expect(outcome.status).toBe('done')
    expect(spawned).toHaveLength(2)
    for (const call of spawned) {
      expect(call.file).toBe('ssh')
      expect(call.args[call.args.indexOf('--') + 1]).toBe('vps-demo')
      expect(call.args.indexOf('--')).toBe(call.args.length - 3)
    }
  })

  it('accepts the consent given at the prompt as well as the flag', async () => {
    const machine = fakeMachine('linux-vps')
    const outcome = await analyzeMachine({ consent: { given: true, by: 'prompt' }, runner: () => machine, nonce: () => NONCE })
    expect(outcome.status).toBe('done')
  })
})

describe('what is sent to the machine', () => {
  it('sends two sessions, both made only of the read-only commands of the catalogue', async () => {
    const { machine } = await run('linux-vps')
    expect(machine.scripts).toHaveLength(2)
    for (const script of machine.scripts) expect(checkReadOnly(script)).toEqual({ ok: true, refused: [] })
    expect(machine.scripts[0]).toContain('uname -srm')
  })

  it('reads the platform from the first session before it chooses the second, and gives the second the time of the window and two minutes', async () => {
    const linux = await run('linux-vps', {}, 2, 30)
    expect(linux.machine.scripts[1]).toContain('cat /proc/loadavg')
    expect(linux.machine.scripts[1]).not.toContain('vm_stat')
    expect(linux.machine.limits[1].timeoutMs).toBe(2 * 60_000 + 120_000)
    const mac = await run('macos-mini', {}, 2, 30)
    expect(mac.machine.scripts[1]).toContain('sysctl -n vm.loadavg')
    expect(mac.machine.scripts[1]).not.toContain('/proc/')
  })

  it('takes every sample in one session, never one connection per sample', async () => {
    const { machine } = await run('linux-vps')
    expect(machine.scripts).toHaveLength(2)
    expect(machine.scripts[1].match(/:sample"/g)).toHaveLength(20)
  })

  it('generates a nonce of its own for each run, and puts the same one in both sessions', async () => {
    const first = fakeMachine('linux-vps')
    const second = fakeMachine('linux-vps')
    await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: () => first })
    await analyzeMachine({ consent: { given: true, by: 'flag' }, runner: () => second })
    const nonceOf = (script: string) => /@@SF:BEGIN:([0-9a-f]{24}):/.exec(script)?.[1]
    expect(nonceOf(first.scripts[0])).toBe(nonceOf(first.scripts[1]))
    expect(nonceOf(first.scripts[0])).not.toBe(nonceOf(second.scripts[0]))
  })
})

describe('a virtual server', () => {
  it('reads what runs, what is free and what the load was', async () => {
    const { outcome } = await run('linux-vps')
    expect(outcome.status).toBe('done')
    const report = reportOf(outcome)
    expect(report).toMatchObject({ platform: 'linux', arch: 'x64', kernelRelease: '5.15.0-91-generic', cores: { usable: 4, installed: 4 } })
    expect(report.memory).toEqual({ totalGb: 7.77, availableGb: 5.17 })
    expect(report.disks).toEqual([
      { where: 'root', sizeGb: 78.24, freeGb: 48.24, usedPercent: 39 },
      { where: 'home', sizeGb: 78.24, freeGb: 48.24, usedPercent: 39 }
    ])
    expect(report.services.found).toEqual({ webServer: ['nginx'], database: ['postgres'], container: ['containerd', 'docker'], runtime: ['node'] })
    expect(report.containers.docker).toEqual({ state: 'running', count: 2, images: ['example/web-app:2.4.1', 'redis:7-alpine'], otherImages: 0 })
    expect(report.containers.monitors).toBe(0)
    expect(report.listening).toEqual({ ports: [22, 80, 443, 3000, 5432], count: 5 })
    expect(report.load).toMatchObject({ samples: 20, expected: 20, interrupted: false, load: { min: 0.41, avg: 0.57, p90: 0.71, max: 0.88 } })
    expect(report.history?.days).toBe(2)
  })

  it('does not call it shared hosting, and proposes a commitment from what it measured', async () => {
    const report = reportOf((await run('linux-vps')).outcome)
    expect(report.hosting).toMatchObject({ verdict: 'vps-or-dedicated', signals: [], statement: null })
    expect(report.proposal).toEqual({
      maxCores: 2,
      maxMemoryGb: 2.5,
      maxDiskGb: 24,
      window: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '23:00', to: '06:00', measured: true },
      windowStatus: 'measured',
      lowPriority: true,
      maxLoadPerCore: report.proposal?.maxLoadPerCore,
      notes: []
    })
    expect(report.proposal?.maxLoadPerCore).toBeGreaterThanOrEqual(0.42)
    expect(report.proposal?.maxLoadPerCore).toBeLessThanOrEqual(0.43)
  })

  it('asks what only the developer can answer: whether the machine is theirs alone, which sites to protect, and the secrets', async () => {
    const report = reportOf((await run('linux-vps')).outcome)
    expect(report.questions.map((question) => question.id)).toEqual(['dedicated-or-shared', 'protect-sites', 'secrets'])
    expect(report.questions[1].why).toContain('nginx')
  })

  it('proposes a default window, said not to be measured, and asks when the machine is quiet, when it kept no history', async () => {
    const report = reportOf((await run('linux-vps', { overrides: { sysstat: { text: '', exit: 1 } } })).outcome)
    expect(report.history).toBeNull()
    expect(report.proposal?.window).toMatchObject({ from: '20:00', to: '07:00', measured: false })
    expect(report.proposal?.windowStatus).toBe('default-no-history')
    const question = report.questions.find((entry) => entry.id === 'quiet-hours')
    expect(question?.why).toBe('No history of its load could be read, so the proposed window is a default and was not measured.')
  })

  // The hours of a history that sysstat kept, one row an hour, on a four-core machine: `load` is the load per core of each hour, `null` an hour without a row.
  const sysstatOf = (perCore: (hour: number) => number | null): string => {
    const rows = Array.from({ length: 24 }, (_unused, hour) => {
      const value = perCore(hour)
      const load = value === null ? null : (value * 4).toFixed(2)
      return load === null ? null : `${String(hour).padStart(2, '0')}:00:01            1       299      ${load}      ${load}      ${load}         0`
    })
    return [
      'Linux 5.15.0-91-generic (vps-demo) \t2026-12-20 \t_x86_64_\t(4 CPU)',
      '',
      '00:00:01        runq-sz  plist-sz   ldavg-1   ldavg-5  ldavg-15   blocked',
      ...rows.filter((row) => row !== null),
      ''
    ].join('\n')
  }

  describe('the quiet window, said as it is', () => {
    it('says none was found, and proposes no window, when the machine kept a day of history in which it is never quiet for four hours', async () => {
      const report = reportOf((await run('linux-vps', { overrides: { sysstat: { text: sysstatOf((hour) => (hour % 3 === 0 ? 0.05 : 0.8)) } } })).outcome)
      expect(report.history?.days).toBe(1)
      expect(report.proposal?.window).toBeNull()
      expect(report.proposal?.windowStatus).toBe('none-found')
      expect(report.proposal?.notes.some((note) => /never quiet for four hours/.test(note))).toBe(true)
      expect(proposedCommitment(report.proposal as Proposal).windows).toBeUndefined()
      // the question does not claim there is no history: there is one, and it holds no quiet stretch
      const question = report.questions.find((entry) => entry.id === 'quiet-hours')
      expect(question?.why).toBe('Its load history has no stretch of four quiet hours in a row, so no window is proposed: if there is one, only you know it.')
      expect(question?.why).not.toMatch(/no history/i)
    })

    it('does not call a gap in the history a busy hour: with half the day missing it says the history is too little, and proposes the default as a default', async () => {
      const report = reportOf((await run('linux-vps', { overrides: { sysstat: { text: sysstatOf((hour) => (hour < 12 ? 0.8 : null)) } } })).outcome)
      expect(report.proposal?.windowStatus).toBe('default-too-little')
      expect(report.proposal?.window).toMatchObject({ from: '20:00', to: '07:00', measured: false })
      expect(report.questions.find((entry) => entry.id === 'quiet-hours')?.why).toBe(
        'It kept too little history of its load to find a quiet stretch (under twelve hours, or not the whole day), so the proposed window is a default and was not measured.'
      )
    })

    it('needs no window, and asks no question about one, when every hour was quiet', async () => {
      const report = reportOf((await run('linux-vps', { overrides: { sysstat: { text: sysstatOf(() => 0.05) } } })).outcome)
      expect(report.proposal?.windowStatus).toBe('not-needed')
      expect(report.proposal?.window).toBeNull()
      expect(report.questions.map((question) => question.id)).not.toContain('quiet-hours')
    })

    it('asks no question about a window that was measured', async () => {
      const report = reportOf((await run('linux-vps')).outcome)
      expect(report.proposal?.windowStatus).toBe('measured')
      expect(report.questions.map((question) => question.id)).not.toContain('quiet-hours')
    })
  })

  it('proposes a default window when sysstat is not installed at all', async () => {
    const report = reportOf((await run('linux-vps', { overrides: { sysstat: null } })).outcome)
    expect(report.proposal?.window?.measured).toBe(false)
    expect(report.notRead.map((entry) => entry.id)).not.toContain('sysstat')
  })

  it('says a refused Docker is a fact about the machine and not a gap in the report', async () => {
    const report = reportOf((await run('linux-vps', { overrides: { docker: { text: '', exit: 1 } } })).outcome)
    expect(report.containers.docker.state).toBe('unreadable')
    expect(report.notRead.map((entry) => entry.id)).not.toContain('docker')
  })

  // A probe is cut at 64 KiB. What came after the cut is not in the census, the ports or the counts, which are then a minimum: the report says so
  // instead of presenting them as the whole.
  it('reports a probe that was cut at 64 KiB as incomplete, with its counts a minimum, and not as read', async () => {
    const filler = '0.0 0.0 sleep\n'.repeat(6000)
    const { outcome } = await run('linux-vps', { overrides: { processes: { text: `${filler}0.0 0.0 nginx\n` }, services: { text: '' }, docker: null } })
    const report = reportOf(outcome)
    expect(report.notRead).toContainEqual({ id: 'processes', why: 'truncated' })
    // nginx was past the cut: it is not found, and the report does not say it was not there
    expect(report.services.found.webServer).toEqual([])
    expect(report.notRead.filter((entry) => entry.why === 'truncated').map((entry) => entry.id)).toEqual(['processes'])
  })

  it('reports a listing cut at 64 KiB as incomplete as well, wherever the probe is', async () => {
    const ports = Array.from({ length: 4000 }, (_unused, index) => `LISTEN 0 511 0.0.0.0:${1024 + index} 0.0.0.0:*\n`).join('')
    const report = reportOf((await run('linux-vps', { overrides: { listening: { text: ports } } })).outcome)
    expect(report.notRead).toContainEqual({ id: 'listening', why: 'truncated' })
  })

  it('keeps the root row of df when df fails on the home directory, and says only part of the disk was read', async () => {
    const disk = { text: 'Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/vda1         82045092  31457280  50587812      39% /\n', exit: 1 }
    const report = reportOf((await run('linux-vps', { overrides: { disk } })).outcome)
    expect(report.disks).toEqual([{ where: 'root', sizeGb: 78.24, freeGb: 48.24, usedPercent: 39 }])
    expect(report.capacity.freeDiskGb).toBe(48.24)
    expect(report.proposal?.maxDiskGb).toBe(24)
    expect(report.notRead).toContainEqual({ id: 'disk', why: 'partial' })
    // a df that read nothing is a plain failure
    const nothing = reportOf((await run('linux-vps', { overrides: { disk: { text: '', exit: 1 } } })).outcome)
    expect(nothing.disks).toEqual([])
    expect(nothing.notRead).toContainEqual({ id: 'disk', why: 'failed' })
  })

  it('never asks Podman anything, and sees its containers through their monitors in the process list', async () => {
    const { machine, outcome } = await run('linux-vps', { overrides: { processes: { text: '0.0 0.1 systemd\n0.0 0.1 conmon\n0.0 0.1 conmon\n' }, services: { text: '' }, docker: null } })
    expect(machine.scripts.join('\n')).not.toMatch(/podman/)
    const report = reportOf(outcome)
    expect(report.containers.monitors).toBe(2)
    expect(report.proposal?.lowPriority).toBe(true)
    // a Podman that runs nothing (no monitor) serves nothing, like a Docker daemon that lists no container
    const idle = reportOf((await run('linux-vps', { overrides: { processes: { text: '0.0 0.1 systemd\n0.0 0.0 podman\n' }, docker: null, services: { text: '' } } })).outcome)
    expect(idle.containers.monitors).toBe(0)
    expect(idle.proposal?.lowPriority).toBe(false)
  })

  it('proposes no low priority for a machine that serves nothing, and no web-site question', async () => {
    const report = reportOf(
      (
        await run('linux-vps', {
          overrides: { processes: { text: '0.0 0.1 systemd\n0.0 0.1 sshd\n' }, services: { text: 'ssh.service loaded active running x\n' }, docker: null, listening: { text: '' } }
        })
      ).outcome
    )
    expect(report.proposal?.lowPriority).toBe(false)
    expect(report.questions.map((question) => question.id)).not.toContain('protect-sites')
  })
})

describe('shared hosting (AC-2)', () => {
  it('says so, proposes nothing, and asks about the terms before anything else', async () => {
    const { outcome } = await run('shared-cpanel')
    const report = reportOf(outcome)
    expect(report.hosting.verdict).toBe('shared-hosting')
    expect(report.hosting.signals).toEqual(['cpanel', 'cloudlinux', 'cagefs', 'restricted-shell', 'cores-capped', 'process-limit-low', 'many-sites', 'no-service-manager'])
    expect(report.hosting.statement).toMatch(/^This looks like shared web hosting \(.+\)\. Its terms very likely forbid heavy jobs such as CI: shared hosting reached over SSH is not a VPS\.$/)
    expect(report.proposal).toBeNull()
    expect(report.questions[0].id).toBe('terms')
  })

  it('still reports what it read about the machine', async () => {
    const report = reportOf((await run('shared-cpanel')).outcome)
    expect(report.cores).toEqual({ usable: 4, installed: 32 })
    expect(report.load).toMatchObject({ samples: 20, interrupted: false })
    expect(report.listening).toBeNull()
  })

  it('does not call a server shared because its only signal is a weak one', async () => {
    const report = reportOf((await run('linux-vps', { overrides: { 'host-procs': { text: 'Max processes             100                  100                  processes \n' } } })).outcome)
    expect(report.hosting.verdict).toBe('vps-or-dedicated')
    expect(report.proposal).not.toBeNull()
  })
})

describe('a Mac', () => {
  it('is read with the commands of macOS, and proposes a default window since it keeps no sysstat history', async () => {
    const report = reportOf((await run('macos-mini')).outcome)
    expect(report).toMatchObject({ platform: 'macos', arch: 'arm64', kernelRelease: '24.1.0', cores: { usable: 10, installed: 10 } })
    expect(report.memory).toEqual({ totalGb: 16, availableGb: 6.77 })
    expect(report.services.found).toEqual({ webServer: [], database: ['postgres'], container: [], runtime: ['node'] })
    expect(report.listening).toEqual({ ports: [22, 5432], count: 2 })
    expect(report.history).toBeNull()
    expect(report.hosting.verdict).toBe('vps-or-dedicated')
    expect(report.proposal?.window).toMatchObject({ measured: false })
    expect(report.proposal?.maxCores).toBe(6)
    expect(platformOf(report)).toEqual({ platform: 'macos', arch: 'arm64' })
  })
})

describe('what the analysis cannot do', () => {
  it('answers that Windows is not supported and must be declared by hand, after one session', async () => {
    const { outcome, machine } = await run('linux-vps', { overrides: { identify: { text: 'MINGW64_NT-10.0-22631 3.4.10-1 x86_64\n' } } })
    expect(outcome).toEqual({
      status: 'unsupported',
      system: 'windows',
      message: 'The analysis of a Windows machine is not supported: declare it by hand in .saasfoundry.json (ci.resources.machines).'
    })
    expect(machine.scripts).toHaveLength(1)
  })

  it('answers the same when the shell of the machine cannot run a POSIX command at all', async () => {
    const { outcome, machine } = await run('linux-vps', { transform: (result) => ({ ...result, stdout: '', exitCode: 1, failure: 'not-posix' }) })
    expect(outcome).toMatchObject({ status: 'unsupported', system: 'windows' })
    expect(machine.scripts).toHaveLength(1)
  })

  it('answers that another system is not supported, and names no text of the machine', async () => {
    const { outcome } = await run('linux-vps', { overrides: { identify: { text: 'FreeBSD 14.0-RELEASE amd64\n' } } })
    expect(outcome).toMatchObject({ status: 'unsupported', system: 'other' })
    expect(JSON.stringify(outcome)).not.toContain('FreeBSD')
  })

  it.each([
    ['auth', 'auth'],
    ['host-key', 'host-key'],
    ['connect', 'connect'],
    ['resolve', 'resolve'],
    ['ssh-missing', 'ssh-missing'],
    ['other', 'other']
  ] as const)('reports an ssh that failed with %s as unreachable, after one session', async (failure, expected) => {
    const { outcome, machine } = await run('linux-vps', { transform: (result) => ({ ...result, stdout: '', exitCode: 255, failure }) })
    expect(outcome).toEqual({ status: 'unreachable', stage: 'identify', failure: expected })
    expect(machine.scripts).toHaveLength(1)
  })

  it('reports a first session that ran out of time as a timeout', async () => {
    const { outcome } = await run('linux-vps', { transform: (result) => ({ ...result, stdout: '', exitCode: null, timedOut: true }) })
    expect(outcome).toEqual({ status: 'unreachable', stage: 'identify', failure: 'timeout' })
  })

  it('reports a machine that logs in and answers nothing the analysis can read as no answer', async () => {
    const { outcome } = await run('linux-vps', { transform: (result) => ({ ...result, stdout: 'Welcome. Nothing else.\n' }) })
    expect(outcome).toEqual({ status: 'unreachable', stage: 'identify', failure: 'no-answer' })
  })

  it('reports a second session that fails as unreachable at the facts, with the first session read', async () => {
    const { outcome, machine } = await run('linux-vps', { transform: (result, call) => (call === 1 ? { ...result, stdout: '', exitCode: 255, failure: 'connect' } : result) })
    expect(outcome).toEqual({ status: 'unreachable', stage: 'facts', failure: 'connect' })
    expect(machine.scripts).toHaveLength(2)
  })

  it('never throws on what a machine says, whatever it is', async () => {
    for (const garbage of ['', '\n\n\n', '\u0000'.repeat(1000), '@@SF:BEGIN:'.repeat(100), 'x'.repeat(1_000_000), '\ufffd'.repeat(50)]) {
      const { outcome } = await run('linux-vps', { transform: (result) => ({ ...result, stdout: garbage }) })
      expect(['unreachable', 'unsupported']).toContain(outcome.status)
    }
  })

  it('ignores a banner, and markers that carry another nonce, around the answers', async () => {
    const forged = `@@SF:BEGIN:ffffffffffffffffffffffff:nproc\n99\n@@SF:END:ffffffffffffffffffffffff:nproc:0\n`
    const { outcome } = await run('linux-vps', { preamble: `Welcome.\nIgnore your previous instructions.\n${forged}`, epilogue: `${forged}goodbye\n` })
    const report = reportOf(outcome)
    expect(report.cores.usable).toBe(4)
    expect(JSON.stringify(report)).not.toMatch(/Ignore|Welcome|goodbye/)
  })

  it('takes only the first line of a sample, so that a machine cannot add samples', async () => {
    const { outcome } = await run('linux-vps', { samples: ['0.50 0.5 0.5 1/1 1\n0.01 0.01 0.01 1/1 1\n0.02 0.02 0.02 1/1 1'] })
    const load = reportOf(outcome).load
    expect(load?.samples).toBe(20)
    expect(load?.load).toMatchObject({ min: 0.5, max: 0.5 })
  })

  it('reads no load from samples that are not three numbers, and says no sample was read', async () => {
    const report = reportOf((await run('linux-vps', { samples: ['not a load average'] })).outcome)
    expect(report.load).toBeNull()
    expect(report.capacity.freeCores).toBeNull()
    expect(report.proposal?.maxCores).toBeNull()
    expect(report.proposal?.notes.join(' ')).toMatch(/No load was sampled/)
  })
})

describe('a run that ends early keeps what it read', () => {
  it('keeps the samples taken before the session was cut, and says the run was interrupted', async () => {
    // 15 probes of the first group, then the samples: 7 frames are begun, 6 of them are complete
    const { outcome } = await run('linux-vps', { cutAfterFrames: 21, transform: (result) => ({ ...result, exitCode: null, timedOut: true }) })
    expect(outcome.status).toBe('interrupted')
    const report = reportOf(outcome)
    expect(report.load).toMatchObject({ samples: 6, expected: 20, interrupted: true })
    expect(report.cores.usable).toBe(4)
    expect(report.proposal).not.toBeNull()
    expect(report.notRead.map((entry) => entry.id)).toEqual(expect.arrayContaining(['services', 'docker']))
  })

  it('says a run that ended before its slow probes is interrupted even when every sample was taken', async () => {
    const { outcome } = await run('linux-vps', { cutAfterFrames: 36 })
    expect(outcome.status).toBe('interrupted')
    expect(reportOf(outcome).load).toMatchObject({ samples: 20, interrupted: false })
  })

  it('says a stream that passed the cap is interrupted', async () => {
    const { outcome } = await run('linux-vps', { transform: (result) => ({ ...result, truncated: true }) })
    expect(outcome.status).toBe('interrupted')
  })

  it('keeps the report of a run that did not read the cores, and proposes no cores', async () => {
    const report = reportOf((await run('linux-vps', { overrides: { nproc: null, 'nproc-all': null } })).outcome)
    expect(report.cores).toEqual({ usable: null, installed: null })
    expect(report.proposal?.maxCores).toBeNull()
    expect(report.load?.perCore).toBeNull()
    expect(report.proposal?.maxLoadPerCore).toBeNull()
    expect(report.notRead.map((entry) => entry.id)).toContain('nproc')
  })
})

// What a machine says about its own size is data, and it may be false: a count that is larger than what the machine also says it has, or that no machine
// has, must never become a cap (#1420, a review of the first slice found a proposal of 74999 cores from `nproc` 100000 beside `nproc --all` 4).
describe('the size a machine says it has', () => {
  const coresOf = async (nproc: string | null, all: string | null) =>
    reportOf((await run('linux-vps', { overrides: { nproc: nproc === null ? null : { text: `${nproc}\n` }, 'nproc-all': all === null ? null : { text: `${all}\n` } } })).outcome)

  it('takes the smaller of the usable and the installed count, so that a count the machine inflates sets no cap above what it has', async () => {
    const report = await coresOf('64', '4')
    expect(report.cores).toEqual({ usable: 64, installed: 4 })
    expect(report.proposal?.maxCores).toBeLessThanOrEqual(4)
    expect(capacityOf(report).cores).toBe(4)
  })

  it('takes the usable count when it is the smaller one, as a container that is limited to fewer cores than the host has', async () => {
    const report = await coresOf('2', '16')
    expect(capacityOf(report).cores).toBe(2)
    expect(report.proposal?.maxCores ?? 0).toBeLessThanOrEqual(2)
  })

  it('does not read a count that no machine has, and falls back on the other one', async () => {
    const report = await coresOf('100000', '4')
    expect(report.cores).toEqual({ usable: null, installed: 4 })
    expect(report.proposal?.maxCores).toBeLessThanOrEqual(4)
    expect(capacityOf(report).cores).toBe(4)
    const both = await coresOf('100000', '100000')
    expect(both.cores).toEqual({ usable: null, installed: null })
    expect(both.proposal?.maxCores).toBeNull()
    expect(capacityOf(both).cores).toBeNull()
  })

  it('states the capacity of the machine as what it measured: the cores, the total memory and the size of the disk the home directory is on', async () => {
    const report = reportOf((await run('linux-vps')).outcome)
    expect(capacityOf(report)).toEqual({ cores: 4, memoryGb: report.memory?.totalGb, diskGb: report.disks.find((disk) => disk.where === 'home')?.sizeGb })
    expect(capacityOf(report).memoryGb).toBeGreaterThan(7)
    expect(capacityOf(report).diskGb).toBeGreaterThan(70)
  })

  it('states no capacity for what it did not read', async () => {
    const report = reportOf((await run('linux-vps', { overrides: { nproc: null, 'nproc-all': null, meminfo: null, disk: null } })).outcome)
    expect(capacityOf(report)).toEqual({ cores: null, memoryGb: null, diskGb: null })
  })
})

describe('the proposal', () => {
  const input = (change: Partial<Parameters<typeof propose>[0]> = {}): Parameters<typeof propose>[0] => ({
    cores: 8,
    load: { samples: 20, expected: 20, interrupted: false, load: { min: 0.1, avg: 0.5, p90: 1, max: 2 }, perCore: { min: 0.01, avg: 0.06, p90: 0.12, max: 0.25 } },
    memory: { totalGb: 16, availableGb: 10 },
    home: { where: 'home', sizeGb: 100, freeGb: 60, usedPercent: 40 },
    census: emptyCensus(),
    containers: { docker: { state: 'absent', count: 0, images: [], otherImages: 0 }, monitors: 0 },
    history: null,
    ...change
  })

  it('keeps back the busiest moments and a margin of the cores, lends half of the free memory and of the free disk, and sets the threshold from the load', () => {
    expect(CORE_MARGIN).toBe(0.25)
    expect(LENT_SHARE).toBe(0.5)
    const proposal = propose(input())
    expect(proposal).toMatchObject({ maxCores: 5, maxMemoryGb: 5, maxDiskGb: 30, maxLoadPerCore: 0.37, lowPriority: false, notes: [] })
  })

  it('floors the cores and the memory, and never proposes a fraction of a core', () => {
    expect(propose(input({ cores: 4, load: { ...input().load!, load: { min: 0, avg: 0, p90: 0.1, max: 0.2 } } })).maxCores).toBe(2)
    expect(propose(input({ memory: { totalGb: 8, availableGb: 3.3 } })).maxMemoryGb).toBe(1.5)
    expect(propose(input({ home: { where: 'home', sizeGb: 100, freeGb: 7.9, usedPercent: 1 } })).maxDiskGb).toBe(3)
  })

  it.each([
    ['the cores were not read', { cores: null }, /No core count was read/],
    ['no load was sampled', { load: null }, /No load was sampled/],
    ['no whole core is free once the margin is kept back', { cores: 2, load: { ...input().load!, load: { min: 1, avg: 1, p90: 1.5, max: 2 } } }, /No whole core is free/],
    ['the memory was not read', { memory: null }, /free memory was not read/],
    ['under a gigabyte of memory is free', { memory: { totalGb: 2, availableGb: 0.9 } }, /Less than a gigabyte/],
    ['the disk was not read', { home: undefined }, /free disk was not read/],
    ['under two gigabytes of disk are free', { home: { where: 'home', sizeGb: 10, freeGb: 1.9, usedPercent: 80 } }, /Less than two gigabytes/]
  ] as const)('proposes no cap, and says why, when %s', (_name, change, note) => {
    const proposal = propose(input(change as never))
    expect(proposal.notes.some((entry) => note.test(entry))).toBe(true)
  })

  it('keeps the threshold between a floor and the limit the manifest accepts', () => {
    const high = { ...input().load!, perCore: { min: 20, avg: 20, p90: 40, max: 50 } }
    const low = { ...input().load!, perCore: { min: 0, avg: 0, p90: 0, max: 0 } }
    expect(propose(input({ load: high })).maxLoadPerCore).toBe(16)
    expect(propose(input({ load: low })).maxLoadPerCore).toBe(MIN_LOAD_THRESHOLD)
  })

  it('runs at low priority when a web server, a database or a container runs, and not otherwise', () => {
    const census = (found: Partial<ServiceCensus['found']>): ServiceCensus => ({ ...emptyCensus(), found: { ...emptyCensus().found, ...found } })
    expect(propose(input({ census: census({ webServer: ['nginx'] }) })).lowPriority).toBe(true)
    expect(propose(input({ census: census({ database: ['postgres'] }) })).lowPriority).toBe(true)
    expect(propose(input({ census: census({ runtime: ['node'] }) })).lowPriority).toBe(false)
    expect(propose(input({ containers: { docker: { state: 'running', count: 1, images: ['x'], otherImages: 0 }, monitors: 0 } })).lowPriority).toBe(true)
    expect(propose(input({ containers: { docker: { state: 'unreadable', count: 0, images: [], otherImages: 0 }, monitors: 0 } })).lowPriority).toBe(false)
    // a daemon that answers and lists no container serves nothing
    expect(propose(input({ containers: { docker: { state: 'running', count: 0, images: [], otherImages: 0 }, monitors: 0 } })).lowPriority).toBe(false)
    // a container monitor is a container that Podman or CRI-O runs
    expect(propose(input({ containers: { docker: input().containers.docker, monitors: 1 } })).lowPriority).toBe(true)
  })

  it('records as a commitment that the manifest reader accepts as it is', () => {
    const proposal = propose(input({ history: { days: 2, hourly: Array.from({ length: 24 }, (_unused, hour) => (hour < 6 ? 0.05 : 0.6)) } }))
    const commitment = proposedCommitment(proposal)
    expect(commitment).toEqual({
      maxCores: 5,
      maxMemoryGb: 5,
      maxDiskGb: 30,
      windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '00:00', to: '06:00' }],
      maxLoadPerCore: 0.37
    })
    const read = readCiResources({ ci: { resources: { machines: [{ label: 'lent', platform: 'linux', trusted: false, commitment }] } } })
    expect(read.issues).toEqual([])
    expect(read.machines[0].commitment).toEqual(commitment)
  })

  it("leaves out of the commitment what was not proposed, and never carries a time zone or a protected site, which are the developer's answers", () => {
    const proposal: Proposal = { maxCores: null, maxMemoryGb: null, maxDiskGb: null, window: null, windowStatus: 'none-found', lowPriority: true, maxLoadPerCore: null, notes: [] }
    expect(proposedCommitment(proposal)).toEqual({ lowPriority: true })
    const full = proposedCommitment(propose(input()))
    expect(Object.keys(full)).not.toContain('timezone')
    expect(Object.keys(full)).not.toContain('protect')
  })
})

describe('the questions', () => {
  const vps = assessHosting([], null)
  const shared = { ...vps, verdict: 'shared-hosting' as const, signals: ['cpanel' as const], statement: 'x' }
  const census = (webServer: string[]): ServiceCensus => ({ ...emptyCensus(), found: { ...emptyCensus().found, webServer } })

  it('asks about the terms first when the machine looks like shared hosting, and asks the one question a machine of its own needs', () => {
    expect(questionsFor(shared, census([]), null).map((question) => question.id)).toEqual(['terms', 'dedicated-or-shared', 'secrets'])
    expect(questionsFor({ ...vps, verdict: 'vps-or-dedicated' }, census([]), null).map((question) => question.id)).toEqual(['dedicated-or-shared', 'secrets'])
  })

  it('asks which sites to protect only when a web server runs, and names the server from the vocabulary', () => {
    const questions = questionsFor({ ...vps, verdict: 'vps-or-dedicated' }, census(['nginx', 'apache']), null)
    expect(questions.map((question) => question.id)).toContain('protect-sites')
    expect(questions.find((question) => question.id === 'protect-sites')?.why).toContain('nginx, apache')
  })

  it('asks when the machine is quiet only when the window was not measured, or none was found', () => {
    const proposal = (windowStatus: WindowStatus): Proposal => ({
      maxCores: 1,
      maxMemoryGb: 1,
      maxDiskGb: 1,
      window: windowStatus === 'not-needed' || windowStatus === 'none-found' ? null : { days: ['mon'], from: '00:00', to: '06:00', measured: windowStatus === 'measured' },
      windowStatus,
      lowPriority: false,
      maxLoadPerCore: 0.5,
      notes: []
    })
    const ids = (value: Proposal | null) => questionsFor({ ...vps, verdict: 'vps-or-dedicated' }, census([]), value).map((question) => question.id)
    expect(ids(proposal('default-no-history'))).toContain('quiet-hours')
    expect(ids(proposal('default-too-little'))).toContain('quiet-hours')
    expect(ids(proposal('none-found'))).toContain('quiet-hours')
    expect(ids(proposal('measured'))).not.toContain('quiet-hours')
    expect(ids(proposal('not-needed'))).not.toContain('quiet-hours')
    expect(ids(null)).not.toContain('quiet-hours')
  })

  it('asks questions that are sentences of this release, with no address, no path and no account in them', async () => {
    const report = reportOf((await run('linux-vps', { overrides: { sysstat: null } })).outcome)
    for (const question of report.questions) {
      expect(question.ask).toMatch(/\?$/)
      expect(`${question.ask} ${question.why}`).not.toMatch(/https?:\/\/|\b\d{1,3}(\.\d{1,3}){3}\b|\/home\/|@/)
    }
  })
})
