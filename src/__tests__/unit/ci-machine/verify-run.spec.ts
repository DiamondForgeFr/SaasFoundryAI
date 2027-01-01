import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { systemLimitsOf } from '../../../ci/machine/limits'
import type { RemoteResult, RemoteRunner } from '../../../ci/machine/remote'
import { machineStorePath, updateMachineLocal } from '../../../ci/machine/store'
import type { GithubRepository } from '../../../lines/protection'
import { runMachineVerify, verifyConsentJson, verifyConsentLines, VERIFY_VERSION, type MachineVerifyDeps, type MachineVerifyOptions } from '../../../ci/machine/verify-run'
import { plannedVerifyCommands } from '../../../ci/machine/probes'
import { CiPlacementError } from '../../../ci/placement-record'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'
import { framesOfScript, NONCE } from './fake-machine'

// #1423 (FR-CIP-008, AC-1) — `sf ci machine verify`: read-only over SSH, with the consent of the developer and the commands shown first; "in effect" or the exact difference.
// The command refuses before it connects whatever has nothing to verify (a Mac, a Windows machine, a machine an executor drives, a commitment with no cap), keeps nothing
// in the clone (not the alias, not the result) and writes nothing in the manifest. The transport is a stand-in that prints what `systemctl show` and the cgroup files print:
// no `ssh` starts here, and no real machine was read (the end-to-end spec starts a fake `ssh` through the compiled CLI).

const ALIAS = 'lent-box-alias'
const UNIT = 'actions.runner.example-project.build-box.service'
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/
const NIGHT = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }

const machine = (extra: Record<string, unknown> = {}) => ({
  label: 'build-box',
  platform: 'linux',
  arch: 'x64',
  trusted: false,
  via: 'runner',
  commitment: { maxCores: 2, maxMemoryGb: 4, lowPriority: true, windows: [NIGHT], timezone: 'Europe/Paris' },
  ...extra
})
const resources = (machines: unknown[]) => ({ resources: { github: {}, local: {}, machines } })

/** What a machine whose runner service holds the limits of the commitment above prints, by probe. */
const IN_EFFECT: Record<string, string> = {
  identify: 'Linux 6.8.0-45-generic x86_64',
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
  listener: `   4242  19 0::/system.slice/${UNIT}`
}

interface Machine extends RemoteRunner {
  scripts: string[]
}

function machineThat(answers: Record<string, string | null> = {}, extra: Partial<RemoteResult> = {}, around: { before?: string; after?: string } = {}): Machine {
  const scripts: string[] = []
  return {
    scripts,
    async run(script) {
      scripts.push(script)
      const { nonce, ids } = framesOfScript(script)
      const parts = [around.before ?? '']
      for (const id of ids) {
        const answer = id in answers ? answers[id] : IN_EFFECT[id]
        parts.push(`@@SF:BEGIN:${nonce}:${id}\n`, answer === null ? '' : `${answer}\n`, `@@SF:END:${nonce}:${id}:${answer === null ? 1 : 0}\n`)
      }
      parts.push(around.after ?? '')
      return { stdout: parts.join(''), exitCode: 0, timedOut: false, truncated: false, failure: null, ...extra }
    }
  }
}

interface Run {
  options?: MachineVerifyOptions
  label?: string
  interactive?: boolean
  answer?: boolean
  machine?: RemoteRunner
  /** The push remote of the checkout: by default the repository the unit of `UNIT` is named after. `null`: it is not a GitHub repository; `'throws'`: it cannot be read. */
  repository?: GithubRepository | null | 'throws'
}

describe('runMachineVerify (#1423)', () => {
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
    const built: string[] = []
    const transport = input.machine ?? machineThat()
    const deps: MachineVerifyDeps = {
      interactive: input.interactive ?? false,
      confirm: async (message) => {
        prompts.push(message)
        return input.answer ?? false
      },
      out: (text) => out.push(text),
      readRepository: async () => {
        if (input.repository === 'throws') throw new Error('no remote')
        return input.repository === undefined ? { host: 'github.com', owner: 'example', repo: 'project' } : input.repository
      },
      runner: (alias) => {
        built.push(alias)
        return transport
      },
      nonce: () => NONCE
    }
    const result = await runMachineVerify({ root, label: input.label ?? 'build-box', options: input.options ?? {} }, deps).then(
      (outcome) => ({ outcome, error: undefined as CiPlacementError | undefined }),
      (error: CiPlacementError) => ({ outcome: undefined, error })
    )
    return { ...result, out: out.join('\n'), prompts, built, transport: transport as Machine }
  }

  const manifestText = (root: string) => readFileSync(join(root, '.saasfoundry.json'), 'utf8')
  const said = (result: { out: string; error?: CiPlacementError }) => `${result.out}\n${result.error?.message ?? ''}\n${result.error?.remediation ?? ''}`
  const json = (result: { out: string }) => JSON.parse(result.out) as Record<string, unknown>

  describe('what it consents to', () => {
    it('prints every command it would run, what they are compared with, and what it never does, then refuses (exit 2) with no terminal and no --yes, and connects to nothing', async () => {
      const root = project(resources([machine()]))
      const before = manifestText(root)
      const result = await run(root, { options: { ssh: ALIAS } })
      expect(result.error).toBeInstanceOf(CiPlacementError)
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.remediation).toMatch(/--yes/)
      for (const command of plannedVerifyCommands()) expect(result.out).toContain(`  ${command}`)
      expect(result.out).toContain('CPUQuota=200%')
      expect(result.out).toContain('It installs, writes, starts and stops nothing on the machine')
      expect(result.out).toContain('Nothing is recorded in .saasfoundry.json, and nothing is kept in this clone')
      expect(result.built).toEqual([])
      expect(result.transport.scripts).toEqual([])
      expect(manifestText(root)).toBe(before)
    })

    it('refuses --json too, as JSON, and never prompts even at a terminal', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, json: true }, interactive: true, answer: true })
      expect(result.error?.exitCode).toBe(2)
      expect(result.prompts).toEqual([])
      expect(result.built).toEqual([])
      expect(json(result)).toMatchObject({ verifyVersion: VERIFY_VERSION, status: 'no-consent', label: 'build-box', readOnly: true, manifestWritten: false, contacted: false, kept: [] })
    })

    it('asks at a terminal, and a no is an answer that exits 0 and runs nothing', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS }, interactive: true, answer: false })
      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('declined')
      expect(result.prompts).toEqual(['Run this read-only verification on the machine build-box?'])
      expect(result.built).toEqual([])
      expect(result.out).toContain('Nothing was run: no consent was given.')
    })

    it('runs on the answer yes at a terminal, and on --yes without one', async () => {
      const root = project(resources([machine()]))
      expect((await run(root, { options: { ssh: ALIAS }, interactive: true, answer: true })).outcome).toBe('in-effect')
      expect((await run(root, { options: { ssh: ALIAS, yes: true } })).outcome).toBe('in-effect')
    })

    it('shows the commands without an alias and connects to nothing under --dry-run, with or without --yes, as text or as JSON', async () => {
      const root = project(resources([machine()]))
      const before = manifestText(root)
      for (const options of [{ dryRun: true }, { dryRun: true, yes: true }, { dryRun: true, ssh: ALIAS }]) {
        const result = await run(root, { options })
        expect(result.error).toBeUndefined()
        expect(result.outcome).toBe('previewed')
        expect(result.out).toContain('This is a dry run: it contacted nothing and kept nothing.')
        expect(result.built).toEqual([])
        expect(result.prompts).toEqual([])
      }
      const asJson = json(await run(root, { options: { dryRun: true, json: true } }))
      expect(asJson).toMatchObject({ verifyVersion: 1, status: 'dry-run', commands: plannedVerifyCommands(), readOnly: true, contacted: false, kept: [] })
      expect(asJson.expected).toEqual(systemLimitsOf({ maxCores: 2, maxMemoryGb: 4, lowPriority: true }).map(({ key, value }) => ({ key, value })))
      expect(manifestText(root)).toBe(before)
    })

    it('says in the consent text where the alias comes from, and never what it is', async () => {
      const root = project(resources([machine()]))
      const passed = await run(root, { options: { ssh: ALIAS } })
      expect(passed.out).toContain('the SSH alias you passed')
      expect(passed.out).not.toContain(ALIAS)
      const dry = await run(root, { options: { dryRun: true } })
      expect(dry.out).toMatch(/alias you pass|alias this clone remembers/)
    })
  })

  describe('the verdict', () => {
    it('says the limits are in effect (exit 0), lists what the service holds, what is not covered, and that nothing was changed or kept', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true } })
      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('in-effect')
      expect(result.out).toContain('The limits of the commitment of build-box are in effect on its runner service (systemd 255).')
      expect(result.out).toContain(`${UNIT}: active (running)`)
      expect(result.out).toContain('CPUQuota=200%')
      expect(result.out).toContain('a container that a job starts runs under the Docker daemon, outside the cgroup of this service')
      expect(result.out).toContain('Nothing was changed on the machine, and nothing was kept in this clone.')
      expect(result.built).toEqual([ALIAS])
      expect(result.transport.scripts).toHaveLength(1)
    })

    it('says the exact difference and the way to put the limits in effect, prints it before it exits 2', async () => {
      const root = project(resources([machine()]))
      const machineOf = machineThat({
        show: IN_EFFECT.show.replace('MemoryMax=4294967296', 'MemoryMax=2147483648'),
        cgroup: IN_EFFECT.cgroup.replace('memory.max:4294967296', 'memory.max:2147483648')
      })
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineOf })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toBe('the limits of build-box are not in effect on its runner service.')
      expect(result.out).toContain('The limits of the commitment of build-box are NOT in effect on its runner service. What differs:')
      expect(result.out).toContain(`  - memory of ${UNIT}: the commitment says 4096 MiB; found 2048 MiB (systemd)`)
      expect(result.out).toContain(`  - memory-kernel of ${UNIT}: the commitment says 4096 MiB; found 2048 MiB (kernel)`)
      expect(result.out).toContain('sudo ./svc.sh stop')
      expect(result.out).toContain('sudo sh <the limits script>')
      expect(result.out.indexOf('sudo sh <the limits script>')).toBeLessThan(result.out.indexOf('sudo ./svc.sh start'))
      expect(result.out).toContain('then run sf ci machine verify build-box again.')
      expect(result.out).not.toContain('are in effect on its runner service (')
    })

    it('says a service that was installed and never started is not in effect: the step that was skipped is the start', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat({ show: '', cgroup: '', listener: null }) })
      expect(result.error?.exitCode).toBe(2)
      expect(result.out).toContain('not loaded: it has not been started since the machine booted')
      expect(result.out).toContain('the limits file on the machine is as the commitment says')
    })

    // an installed unit that was never started is "not loaded", and what its limits file holds says which step was skipped: the limits file in place leaves the start alone,
    // and one that is absent or stale means the start would run the runner with no limit
    describe('says what to do for a service that is installed and not loaded, from what its limits file holds', () => {
      const notLoaded = { show: '', cgroup: '', listener: null }

      it('gives the start alone when the limits file is the one of the commitment, in the text and in the JSON', async () => {
        const root = project(resources([machine()]))
        const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat(notLoaded) })
        expect(result.out).toContain('(the limits file on the machine is as the commitment says), so it takes no job: start it with sudo ./svc.sh start')
        expect(result.out).toContain('  sudo ./svc.sh start       (its limits are in place)')
        expect(result.out).not.toContain('sudo sh <the limits script>')
        const asJson = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat(notLoaded) }))
        expect(asJson.steps).toEqual(['sudo ./svc.sh start'])
      })

      it.each([
        ['absent', null, 'the limits file on the machine is absent'],
        ['stale', IN_EFFECT['drop-ins'].replace('MemoryMax=4096M', 'MemoryMax=1024M'), 'the limits file on the machine is not what the commitment says']
      ])('gives the limits script first, chained to the start, when the limits file is %s: the start alone would run the runner with no limit', async (state, dropIns, said) => {
        const root = project(resources([machine()]))
        const answers = { ...notLoaded, 'drop-ins': dropIns }
        const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat(answers) })
        expect(result.out).toContain(said)
        expect(result.out).toContain('it is not limited yet, so put the limits in place first (the steps below), and start it after them, never before')
        expect(result.out).toContain('sudo sh <the limits script> && sudo ./svc.sh start')
        expect(result.out).not.toContain('(its limits are in place)')
        expect(result.out).not.toContain('start it with sudo ./svc.sh start')
        expect(result.out).not.toContain('sudo ./svc.sh stop')
        const asJson = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat(answers) }))
        expect(asJson.steps).toEqual(['sudo sh <the limits script> && sudo ./svc.sh start'])
        expect((asJson.units as Array<{ dropIn: string }>)[0].dropIn).toBe(state === 'absent' ? 'absent' : 'differs')
      })
    })

    // GitHub does not tell github.com/Example/Project from github.com/example/project: the remote of the checkout may spell the repository another way than the runner was
    // registered with, and it is still the same service
    it('verifies the service of the runner when the remote spells the repository in another case than the machine does, and names the service as the machine holds it', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, repository: { host: 'github.com', owner: 'Example', repo: 'Project' } })
      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('in-effect')
      expect(result.out).toContain(`${UNIT}: active (running)`)
      const asJson = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, repository: { host: 'github.com', owner: 'Example', repo: 'Project' } }))
      expect(asJson).toMatchObject({ status: 'in-effect', unit: UNIT, homonyms: [] })
    })

    it('says in the consent text that the case of the owner and of the repository does not count', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, dryRun: true } })
      expect(result.out).toContain('whatever the case of the owner and of the repository, which GitHub does not tell apart')
    })

    describe('does not give the niceness paragraph when the commitment asks for no niceness', () => {
      const READ = 'The niceness is read from the running Runner.Listener of the service'
      const capsOnly = machine({ commitment: { maxCores: 2, maxMemoryGb: 4, windows: [NIGHT], timezone: 'Europe/Paris' } })

      it('gives it, and says the I/O class is inferred and not read, when the commitment asks for a low priority', async () => {
        const root = project(resources([machine()]))
        const result = await run(root, { options: { ssh: ALIAS, yes: true } })
        expect(result.out).toContain(READ)
        expect(result.out).toContain('it is inferred, and not read, from the niceness')
      })

      it('leaves it out when only caps are asked', async () => {
        const root = project(resources([capsOnly]))
        const result = await run(root, { options: { ssh: ALIAS, yes: true } })
        expect(result.outcome).toBe('in-effect')
        expect(result.out).not.toContain(READ)
        expect(result.out).not.toContain('I/O class')
      })

      it('marks in the JSON that the I/O class is inferred, and marks nothing when it is not asked', async () => {
        const low = json(await run(project(resources([machine()])), { options: { ssh: ALIAS, yes: true, json: true } }))
        expect(low.inferred).toEqual(['IOSchedulingClass'])
        const caps = json(await run(project(resources([capsOnly])), { options: { ssh: ALIAS, yes: true, json: true } }))
        expect(caps.inferred).toEqual([])
      })
    })

    describe('a systemd before 243, which has no OOMPolicy', () => {
      const old = { systemd: 'systemd 242 (242.0-1)', show: IN_EFFECT.show.replace('OOMPolicy=continue\n', '') }

      it('says the limits script cannot fix it, and gives no step for it (exit 2)', async () => {
        const root = project(resources([machine()]))
        const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat(old) })
        expect(result.error?.exitCode).toBe(2)
        expect(result.out).toContain('systemd 242 is older than 243, which has no OOMPolicy')
        expect(result.out).toContain('The limits script cannot fix it')
        expect(result.out).toContain('The limits script does not put that right')
        expect(result.out).not.toContain('sudo sh <the limits script>')
        const asJson = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat(old) }))
        expect(asJson.steps).toEqual([])
        expect((asJson.differences as Array<{ id: string }>).map((difference) => difference.id)).toEqual(['oom-version'])
      })

      it('still gives the steps for the other differences, and starts a stopped service whose limits are in place with the start alone', async () => {
        const root = project(resources([machine()]))
        const wrong = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat({ ...old, show: old.show.replace('MemoryMax=4294967296', 'MemoryMax=infinity') }) }))
        expect(wrong.steps).toEqual(['sudo ./svc.sh stop', 'sudo sh <the limits script> && sudo ./svc.sh start'])
        const stopped = old.show.replace('ActiveState=active', 'ActiveState=inactive').replace('SubState=running', 'SubState=dead')
        const asJson = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat({ ...old, show: stopped, cgroup: '', listener: null }) }))
        expect(asJson.steps).toEqual(['sudo ./svc.sh start'])
      })
    })

    it('verifies the service of THIS repository by its exact name: a capped runner of the same label for another repository is a homonym, information only, and the verdict is not in effect', async () => {
      const root = project(resources([machine()]))
      const homonym = 'actions.runner.example-second.build-box.service'
      const answers = {
        units: `/etc/systemd/system/${homonym}`,
        'drop-ins': IN_EFFECT['drop-ins'].split(UNIT).join(homonym),
        show: IN_EFFECT.show.split(UNIT).join(homonym),
        cgroup: IN_EFFECT.cgroup.split(UNIT).join(homonym),
        listener: IN_EFFECT.listener.split(UNIT).join(homonym)
      }
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat(answers) })
      expect(result.error?.exitCode).toBe(2)
      expect(result.out).toContain(`the commitment says the service ${UNIT}, installed and running; found none installed (1 other runner service found)`)
      expect(result.out).toContain(
        `For information, not a difference: ${homonym} carries the runner name build-box too, for another repository. It was not verified, and nothing is said of its limits.`
      )
      expect(result.out).not.toContain('are in effect on its runner service')
      const asJson = await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat(answers) })
      expect(json(asJson)).toMatchObject({ status: 'differs', unit: UNIT, units: [], homonyms: [homonym], steps: ['sudo ./svc.sh install && sudo sh <the limits script> && sudo ./svc.sh start'] })
    })

    it('says the homonym beside the service that is in effect, as information', async () => {
      const root = project(resources([machine()]))
      const homonym = 'actions.runner.example-second.build-box.service'
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat({ units: `/etc/systemd/system/${UNIT}\n/etc/systemd/system/${homonym}` }) })
      expect(result.outcome).toBe('in-effect')
      expect(result.out).toContain(`For information, not a difference: ${homonym} carries the runner name build-box too`)
      const asJson = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat({ units: `/etc/systemd/system/${UNIT}\n/etc/systemd/system/${homonym}` }) }))
      expect(asJson).toMatchObject({ status: 'in-effect', unit: UNIT, homonyms: [homonym], steps: [] })
    })

    it('says a service that was started before the limits, and then reloaded, is not in effect, whatever its unit says (exit 2)', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat({ listener: `   4242   0 0::/system.slice/${UNIT}` }) })
      expect(result.error?.exitCode).toBe(2)
      expect(result.out).toContain(
        `  - nice-kernel of ${UNIT}: the commitment says 19; found 0 (kernel: the running Runner.Listener of the service, which started before the limits were written): restart the service`
      )
      expect(result.out).toContain('sudo ./svc.sh stop')
    })

    it('says a runner started by hand is not held by any limit (exit 2), and that the limits script does not put that right', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat({ listener: `${IN_EFFECT.listener}\n   9001   0 0::/user.slice/user-1000.slice/session-3.scope` }) })
      expect(result.error?.exitCode).toBe(2)
      expect(result.out).toContain("1 Runner.Listener process outside every runner service (process 9001): started by hand, in a container, or another project's runner.")
      expect(result.out).toContain('The limits script does not put that right')
      expect(result.out).not.toContain('sudo sh <the limits script>')
    })

    it('gives the limits step before the start for a service that is stopped and not limited, in the text and in the JSON, chained so that the start never follows a script that failed', async () => {
      const root = project(resources([machine()]))
      const stoppedAndUncapped = IN_EFFECT.show
        .replace('ActiveState=active', 'ActiveState=inactive')
        .replace('SubState=running', 'SubState=dead')
        .replace('MemoryMax=4294967296', 'MemoryMax=infinity')
        .replace('Nice=19', 'Nice=0')
      const answers = { 'drop-ins': null, show: stoppedAndUncapped, cgroup: '', listener: null }
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat(answers) })
      expect(result.error?.exitCode).toBe(2)
      expect(result.out).toContain('inactive (dead), so it takes no job: it is not limited yet, so put the limits in place first (the steps below), and start it after them, never before')
      expect(result.out).not.toContain('start it with sudo ./svc.sh start')
      expect(result.out).not.toContain('sudo ./svc.sh stop')
      expect(result.out).toContain('sudo sh <the limits script> && sudo ./svc.sh start')
      const asJson = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat(answers) }))
      expect(asJson.steps).toEqual(['sudo sh <the limits script> && sudo ./svc.sh start'])
      const first = (asJson.differences as Array<{ id: string; found: string }>).find((difference) => difference.id === 'service')
      expect(first?.found).not.toContain('sudo ./svc.sh start')
    })

    it('says that a job passed the memory cap when the service failed in the oom-kill state with its limits in place, and gives the start alone, in the text and in the JSON', async () => {
      const root = project(resources([machine()]))
      const killed = IN_EFFECT.show.replace('ActiveState=active', 'ActiveState=failed').replace('SubState=running', 'SubState=failed').replace('Result=success', 'Result=oom-kill')
      const answers = { show: killed, cgroup: '', listener: null }
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat(answers) })
      expect(result.error?.exitCode).toBe(2)
      expect(result.out).toContain(
        'failed (failed), so it takes no job: a job passed the memory cap and the kernel killed it (Result=oom-kill), and the service stopped with it; start it again with sudo ./svc.sh start'
      )
      expect(result.out).toContain('  sudo ./svc.sh start       (its limits are in place)')
      expect(result.out).not.toContain('sudo sh <the limits script>')
      const asJson = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat(answers) }))
      expect(asJson.steps).toEqual(['sudo ./svc.sh start'])
    })

    it('says the unit does not continue after a job passed the memory cap, with the limits step first, when the oom-kill state comes with the default policy', async () => {
      const root = project(resources([machine()]))
      const killed = IN_EFFECT.show
        .replace('ActiveState=active', 'ActiveState=failed')
        .replace('SubState=running', 'SubState=failed')
        .replace('Result=success', 'Result=oom-kill')
        .replace('OOMPolicy=continue', 'OOMPolicy=stop')
      const asJson = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat({ show: killed, cgroup: '', listener: null }) }))
      expect(asJson.steps).toEqual(['sudo sh <the limits script> && sudo ./svc.sh start'])
      const ids = (asJson.differences as Array<{ id: string }>).map((difference) => difference.id)
      expect(ids).toEqual(['service', 'oom'])
    })

    it('tells a service that runs to stop first, and the JSON lists the steps in the same order', async () => {
      const root = project(resources([machine()]))
      const answers = { show: IN_EFFECT.show.replace('MemoryMax=4294967296', 'MemoryMax=infinity') }
      const asJson = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat(answers) }))
      expect(asJson.steps).toEqual(['sudo ./svc.sh stop', 'sudo sh <the limits script> && sudo ./svc.sh start'])
    })

    it('says a service that runs with no limit file is not in effect, whatever the rest says (the step that was skipped is the limits script)', async () => {
      const root = project(resources([machine()]))
      const uncapped = IN_EFFECT.show
        .replace('CPUQuotaPerSecUSec=2s', 'CPUQuotaPerSecUSec=infinity')
        .replace('MemoryMax=4294967296', 'MemoryMax=infinity')
        .replace('MemorySwapMax=0', 'MemorySwapMax=infinity')
        .replace('TasksMax=4096', 'TasksMax=infinity')
        .replace('Nice=19', 'Nice=0')
        .replace('CPUWeight=1', 'CPUWeight=[not set]')
        .replace('IOSchedulingClass=3', 'IOSchedulingClass=0')
      const result = await run(root, {
        options: { ssh: ALIAS, yes: true },
        machine: machineThat({ 'drop-ins': null, show: uncapped, cgroup: '/sys/fs/cgroup/system.slice/' + UNIT + '/cpu.max:max 100000' })
      })
      expect(result.error?.exitCode).toBe(2)
      for (const id of ['cpu', 'memory', 'swap', 'tasks', 'nice', 'weight', 'io']) expect(result.out).toContain(`  - ${id} of ${UNIT}`)
    })

    it('reads a ssh session that cannot be read as not verified (exit 1), and never as in effect or as a difference', async () => {
      const root = project(resources([machine()]))
      const failing: RemoteRunner = {
        async run() {
          return { stdout: '', exitCode: 255, timedOut: false, truncated: false, failure: 'auth' }
        }
      }
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: failing })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('not verified: the machine could not be read: SSH refused the login')
      expect(result.out).not.toContain('NOT in effect')
    })

    it('reads a system that is not Linux as not verified (exit 1)', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat({ identify: 'Darwin 24.1.0 arm64' }) })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('the machine answered as a Mac, and a runner whose limits are verified is a Linux one')
    })

    it('reads a session that ended before everything was answered as not verified (exit 1)', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: machineThat({}, { timedOut: true }) })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('the session ended before the machine had answered everything, so nothing is said of its limits')
    })

    it('prints a JSON report of the same facts, with the differences as typed values and no alias', async () => {
      const root = project(resources([machine()]))
      const ok = json(await run(root, { options: { ssh: ALIAS, yes: true, json: true } }))
      expect(ok).toMatchObject({ verifyVersion: 1, label: 'build-box', status: 'in-effect', readOnly: true, contacted: true, kept: [], systemd: 255, differences: [] })
      expect(JSON.stringify(ok)).not.toContain(ALIAS)
      const bad = await run(root, { options: { ssh: ALIAS, yes: true, json: true }, machine: machineThat({ show: IN_EFFECT.show.replace('TasksMax=4096', 'TasksMax=100') }) })
      expect(bad.error?.exitCode).toBe(2)
      expect(json(bad)).toMatchObject({ status: 'differs', differences: [expect.objectContaining({ id: 'tasks', unit: UNIT, expected: '4096', found: '100 (systemd)' })] })
    })

    it('prints no character of the machine that moves a terminal, whatever it wrote', async () => {
      const root = project(resources([machine()]))
      const hostile = machineThat({ show: `${IN_EFFECT.show}\nDescription=\u001b[2J\u202eevil` }, {}, { before: '\u001b]0;pwned\u0007Welcome\n', after: '\u202e\u001b[31m\n' })
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, machine: hostile })
      expect(`${result.out}${result.error?.message ?? ''}`).not.toMatch(CONTROL)
      expect(result.outcome).toBe('in-effect')
    })
  })

  describe('what it refuses before it connects', () => {
    it('refuses a machine nobody recorded (exit 2), without echoing the label, in JSON too', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { label: 'typo-box', options: { ssh: ALIAS, yes: true, json: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toBe('no machine is recorded under this label, so there is nothing to verify.')
      expect(json(result)).toEqual({ verifyVersion: 1, status: 'refused', reason: 'no-machine', contacted: false, kept: [] })
      expect(said(result)).not.toContain('typo-box')
      expect(result.built).toEqual([])
    })

    it.each([
      ['macos', 'arm64', 'a Mac cannot be held to the cores and the memory its owner commits'],
      ['windows', 'x64', 'a Windows machine cannot be held to the cores and the memory its owner commits']
    ])('refuses a %s machine (exit 2): there is no service of a runner to read on it, and says to drive it through an executor', async (platform, arch, words) => {
      const root = project(resources([machine({ platform, arch })]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain(words)
      expect(result.error?.remediation).toContain('sf ci machine join build-box --as executor')
      expect(result.built).toEqual([])
    })

    it.each([
      ['driven by an executor', { via: 'executor' }],
      ['whose manner of joining is not stated', { via: undefined }]
    ])('refuses a machine %s (exit 2): it has no service of a runner whose limits could be read', async (_name, extra) => {
      const root = project(resources([machine(extra)]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true, json: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('is not recorded as a self-hosted runner')
      expect(json(result)).toMatchObject({ status: 'refused', reason: 'not-a-runner', label: 'build-box', contacted: false })
      expect(result.built).toEqual([])
    })

    it.each([
      ['no commitment at all', undefined],
      ['windows only', { windows: [NIGHT], timezone: 'Europe/Paris' }],
      ['a load, a disk and sites to protect', { maxLoadPerCore: 1, maxDiskGb: 20, protect: [{ label: 'blog', maxResponseMs: 800 }] }]
    ])('says there is nothing to verify, and contacts nothing, for a commitment with %s (exit 0)', async (_name, commitment) => {
      const root = project(resources([machine({ commitment })]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true } })
      expect(result.error).toBeUndefined()
      expect(result.outcome).toBe('nothing-to-verify')
      expect(result.out).toContain(
        'holds no cap and no priority, so it asks for no limit on the service of its runner and there is nothing to verify. Nothing was contacted, so what the machine holds is not known.'
      )
      // it does not say that no limit is applied: it did not read the machine, and a limits file written under an earlier commitment may still be there
      expect(result.out).not.toContain('no limit is applied')
      expect(result.out).toContain('A limits file written earlier, under a commitment that had a cap or a priority, may still limit the service.')
      expect(result.out).toContain('sudo rm /etc/systemd/system/<service>.d/saasfoundry-limits.conf, then sudo systemctl daemon-reload, and restart the service')
      expect(result.out).not.toMatch(/rm -r/)
      expect(result.built).toEqual([])
      expect(json(await run(root, { options: { json: true } }))).toEqual({ verifyVersion: 1, label: 'build-box', status: 'nothing-to-verify', contacted: false, kept: [] })
    })

    it.each([
      ['not a GitHub repository', null],
      ['not on github.com', { host: 'git.example.org', owner: 'example', repo: 'project' }],
      ['unreadable', 'throws' as const]
    ])('refuses (exit 2) when the push remote is %s: the name of the service of the runner is not known, so nothing can be verified, and nothing is contacted', async (_name, repository) => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true, json: true }, repository })
      expect(result.error?.exitCode).toBe(2)
      expect(result.error?.message).toContain('the push remote of this checkout is not a repository on github.com')
      expect(json(result)).toEqual({ verifyVersion: 1, label: 'build-box', status: 'refused', reason: 'unsupported-repository', contacted: false, kept: [] })
      expect(result.built).toEqual([])
      expect((await run(root, { options: { dryRun: true }, repository })).error?.exitCode).toBe(2)
    })

    it('refuses (exit 1) a repository whose service would have a name that the runner shortens, before it connects', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true }, repository: { host: 'github.com', owner: 'o'.repeat(39), repo: 'r'.repeat(100) } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('the service of the runner cannot be named')
      expect(result.built).toEqual([])
    })

    it('refuses a commitment whose memory cap no runner starts inside (exit 1), before it connects', async () => {
      const root = project(resources([machine({ commitment: { maxMemoryGb: 0.01 } })]))
      const result = await run(root, { options: { ssh: ALIAS, yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toContain('cannot become limits: the memory cap is under 64 MiB')
      expect(result.built).toEqual([])
    })

    it('refuses a label that does not hold, and an alias that does not hold, and a ci block that does not hold', async () => {
      const root = project(resources([machine()]))
      await expect(run(root, { label: 'bad label' })).resolves.toMatchObject({ error: expect.any(CiPlacementError) })
      await expect(run(root, { options: { ssh: '-oProxyCommand=evil' } })).resolves.toMatchObject({ error: expect.any(CiPlacementError) })
      const broken = project({ resources: { github: {}, local: {}, machines: 'nope' } })
      const result = await run(broken, { options: { ssh: ALIAS, yes: true } })
      expect(result.error?.exitCode).toBe(2)
      expect(result.built).toEqual([])
    })

    it('needs an alias: passed, or the one analyze kept in this clone, and says so (exit 1) when it has none, naming --dry-run as the way to read the commands', async () => {
      const root = project(resources([machine()]))
      const result = await run(root, { options: { yes: true } })
      expect(result.error?.exitCode).toBe(1)
      expect(result.error?.message).toBe('no SSH alias is known for this machine.')
      expect(result.error?.remediation).toContain('--dry-run shows the commands without one')
      expect(result.built).toEqual([])
    })
  })

  describe('what it keeps', () => {
    it('uses the alias that analyze kept in this clone, and keeps nothing itself: not the alias, not the result, not the manifest', async () => {
      const root = project(resources([machine()]))
      const path = await machineStorePath(root)
      expect(path).toBeDefined()
      await updateMachineLocal(path as string, 'build-box', () => ({ ssh: ALIAS }))
      const stored = existsSync(path as string) ? readFileSync(path as string, 'utf8') : ''
      const before = manifestText(root)
      const result = await run(root, { options: { yes: true } })
      expect(result.outcome).toBe('in-effect')
      expect(result.built).toEqual([ALIAS])
      expect(readFileSync(path as string, 'utf8')).toBe(stored)
      expect(manifestText(root)).toBe(before)
      expect(result.out).not.toContain(ALIAS)
      // without the consent, the commands are shown with where the alias comes from, and still never the alias
      const asked = await run(root, { options: {} })
      expect(asked.error?.exitCode).toBe(2)
      expect(asked.out).toContain('the SSH alias this clone remembers for it')
      expect(asked.out).not.toContain(ALIAS)
      expect(asked.built).toEqual([])
    })

    it('prefers the alias it is passed to the one this clone remembers, and does not keep it', async () => {
      const root = project(resources([machine()]))
      const path = (await machineStorePath(root)) as string
      await updateMachineLocal(path, 'build-box', () => ({ ssh: 'remembered-alias' }))
      const stored = readFileSync(path, 'utf8')
      const result = await run(root, { options: { ssh: ALIAS, yes: true } })
      expect(result.built).toEqual([ALIAS])
      expect(readFileSync(path, 'utf8')).toBe(stored)
      expect(readFileSync(path, 'utf8')).not.toContain(ALIAS)
    })

    it('never prints the alias, whatever it says: not in the report, the JSON or the refusal', async () => {
      const root = project(resources([machine()]))
      const failing: RemoteRunner = {
        async run() {
          throw new Error(`could not use ${ALIAS}`)
        }
      }
      const bad = await run(root, { options: { ssh: ALIAS, yes: true }, machine: failing })
      expect(bad.error?.exitCode).toBe(1)
      expect(said(bad)).not.toContain(ALIAS)
      expect(said(bad)).toContain('<alias>')
      for (const options of [
        { ssh: ALIAS, yes: true },
        { ssh: ALIAS, yes: true, json: true },
        { ssh: ALIAS, dryRun: true }
      ])
        expect(said(await run(root, { options }))).not.toContain(ALIAS)
    })
  })
})

describe('the consent text and the JSON of it', () => {
  const limits = systemLimitsOf({ maxCores: 2, maxMemoryGb: 4 })

  it('prints each command on a line of its own, the limits in words, and the dry-run line only for a dry run', () => {
    const lines = verifyConsentLines('build-box', UNIT, limits)
    for (const command of plannedVerifyCommands()) expect(lines).toContain(`  ${command}`)
    expect(lines.join('\n')).toContain('CPUQuota=200%  (at most this much CPU time, 100% being one core)')
    expect(lines.join('\n')).toContain(`the service of its runner, ${UNIT} (the one service whose name is that, whatever the case of the owner and of the repository`)
    expect(lines.join('\n')).not.toContain('This is a dry run')
    expect(verifyConsentLines('build-box', UNIT, limits, 'passed', true).join('\n')).toContain('This is a dry run: it contacted nothing and kept nothing.')
  })

  it('says in the JSON that it is read-only, writes no manifest, contacted nothing and kept nothing', () => {
    expect(verifyConsentJson('build-box', UNIT, limits, 'dry-run')).toEqual({
      verifyVersion: 1,
      status: 'dry-run',
      label: 'build-box',
      unit: UNIT,
      commands: plannedVerifyCommands(),
      expected: limits.map(({ key, value }) => ({ key, value })),
      aliasFrom: 'passed',
      readOnly: true,
      manifestWritten: false,
      contacted: false,
      kept: []
    })
  })
})
