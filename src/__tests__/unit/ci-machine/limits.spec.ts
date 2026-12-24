import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import {
  DROP_IN_FILE,
  LimitsError,
  MIN_MEMORY_MAX_MIB,
  SERVICE_NAME_MAX_LENGTH,
  TASKS_FLOOR,
  UNIT_FOLDER,
  dropInBody,
  limitsLines,
  renderLimitsScript,
  runnerServiceName,
  systemLimitsOf,
  type SystemLimit
} from '../../../ci/machine/limits'
import { spawnSync } from '../../helpers/bounded-child'
import { hermeticPath } from '../../helpers/hermetic-path'

// #1423 (FR-CIP-008, AC-1) — the limits of a Linux runner: the directives that the commitment of a lent machine gives the service of its runner, and the script that
// the developer reads and runs with sudo to write them as a systemd drop-in. The rendering is pure (the same input is the same bytes, and the golden file is the
// script a developer is shown), and the script is run for real, under a real shell, against a folder of the spec: `id`, `uname` and `systemctl` are stand-ins first on the
// PATH, and the two absolute paths the script reads (the folder of the unit files and the file of the cgroup controllers) are the folder of the spec. No machine, no
// systemd and no root are involved.

const GOLDEN = join(__dirname, '../../fixtures/ci-machine-join/limits-script-linux.sh')
const REPOSITORY = { owner: 'example', name: 'project' }
const UNIT = 'actions.runner.example-project.builder.service'

const keys = (limits: readonly SystemLimit[]) => limits.map(({ key, value }) => `${key}=${value}`)

describe('the limits a commitment gives the service of its runner', () => {
  it('asks for nothing when the machine commits to no cap and no priority, whatever else it commits to', () => {
    expect(systemLimitsOf(undefined)).toEqual([])
    expect(systemLimitsOf({})).toEqual([])
    expect(systemLimitsOf({ windows: [{ days: ['mon'], from: '20:00', to: '07:00' }], timezone: 'UTC', maxLoadPerCore: 1, maxDiskGb: 20, protect: [{ label: 'blog', maxResponseMs: 800 }] })).toEqual(
      []
    )
    expect(systemLimitsOf({ lowPriority: false })).toEqual([])
  })

  it('turns a cap on cores into a CPU quota where 100% is one core, and derives the tasks it may create', () => {
    expect(keys(systemLimitsOf({ maxCores: 2 }))).toEqual(['CPUQuota=200%', `TasksMax=${TASKS_FLOOR}`])
    expect(keys(systemLimitsOf({ maxCores: 1 }))).toEqual(['CPUQuota=100%', `TasksMax=${TASKS_FLOOR}`])
    // 1024 tasks per core, and never fewer than 4096
    expect(keys(systemLimitsOf({ maxCores: 8 }))).toEqual(['CPUQuota=800%', 'TasksMax=8192'])
    expect(keys(systemLimitsOf({ maxCores: 3 }))).toEqual(['CPUQuota=300%', `TasksMax=${TASKS_FLOOR}`])
  })

  it('turns a cap on memory into a MemoryMax in whole MiB with no swap, and derives the tasks it may create', () => {
    expect(keys(systemLimitsOf({ maxMemoryGb: 4 }))).toEqual(['MemoryMax=4096M', 'MemorySwapMax=0', 'OOMPolicy=continue', `TasksMax=${TASKS_FLOOR}`])
    // a fraction of a gigabyte is a whole number of MiB, never a decimal
    expect(keys(systemLimitsOf({ maxMemoryGb: 0.5 }))).toEqual(['MemoryMax=512M', 'MemorySwapMax=0', 'OOMPolicy=continue', `TasksMax=${TASKS_FLOOR}`])
    expect(keys(systemLimitsOf({ maxMemoryGb: 1.5 }))[0]).toBe('MemoryMax=1536M')
  })

  it('writes the cores before the memory, the tasks after both, and the priority last', () => {
    expect(keys(systemLimitsOf({ maxCores: 2, maxMemoryGb: 4, lowPriority: true }))).toEqual([
      'CPUQuota=200%',
      'MemoryMax=4096M',
      'MemorySwapMax=0',
      'OOMPolicy=continue',
      `TasksMax=${TASKS_FLOOR}`,
      'Nice=19',
      'CPUWeight=1',
      'IOSchedulingClass=idle'
    ])
  })

  it('gives a low priority alone the three directives of a lower priority, and no cap and no limit on the tasks', () => {
    expect(keys(systemLimitsOf({ lowPriority: true }))).toEqual(['Nice=19', 'CPUWeight=1', 'IOSchedulingClass=idle'])
  })

  it('writes OOMPolicy=continue with every memory cap, and with nothing else: a job past the cap is killed alone and the service takes the next one', () => {
    for (const commitment of [{ maxMemoryGb: 4 }, { maxMemoryGb: 0.5, maxCores: 1 }, { maxMemoryGb: 4, lowPriority: true }]) expect(keys(systemLimitsOf(commitment))).toContain('OOMPolicy=continue')
    for (const commitment of [{ maxCores: 2 }, { lowPriority: true }, { maxCores: 2, lowPriority: true }]) expect(keys(systemLimitsOf(commitment)).join(' ')).not.toContain('OOMPolicy')
    const line = limitsLines(systemLimitsOf({ maxMemoryGb: 4 })).find((one) => one.includes('OOMPolicy'))
    expect(line).toBe('  OOMPolicy=continue  (a job past the memory cap is killed alone, with exit code 137; the service stays up and takes the next job)')
  })

  it('refuses a memory cap no runner starts inside, and says the number it needs without repeating the value', () => {
    for (const maxMemoryGb of [0.06, 0.01, 0]) {
      const refused = () => systemLimitsOf({ maxMemoryGb })
      expect(refused).toThrow(LimitsError)
      expect(refused).toThrow(`the memory cap is under ${MIN_MEMORY_MAX_MIB} MiB`)
    }
    // 64 MiB is the smallest cap there is
    expect(keys(systemLimitsOf({ maxMemoryGb: 0.0625 }))[0]).toBe('MemoryMax=64M')
  })

  it('holds a value of no shape it was not built for, whatever the commitment says', () => {
    for (const maxCores of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 10 ** 12]) expect(() => systemLimitsOf({ maxCores })).toThrow(LimitsError)
    for (const maxMemoryGb of [Number.NaN, Number.POSITIVE_INFINITY, 10 ** 12]) expect(() => systemLimitsOf({ maxMemoryGb })).toThrow(LimitsError)
  })

  it('says each directive in words for the preview, one line each, and writes the drop-in as a [Service] section', () => {
    const limits = systemLimitsOf({ maxCores: 2, maxMemoryGb: 4, lowPriority: true })
    expect(limitsLines(limits)).toHaveLength(limits.length)
    expect(limitsLines(limits)[0]).toBe('  CPUQuota=200%  (at most this much CPU time, 100% being one core)')
    expect(dropInBody(limits)).toBe(['[Service]', ...keys(limits)].join('\n'))
  })
})

describe('the name of the service of a runner', () => {
  it('is the one the runner gives it: actions.runner.<owner>-<repository>.<runner name>.service', () => {
    expect(runnerServiceName('example', 'project', 'builder')).toBe(UNIT)
    expect(runnerServiceName('Some-Org', 'my_repo.v2', 'build-box_2')).toBe('actions.runner.Some-Org-my_repo.v2.build-box_2.service')
  })

  it('refuses a name the runner would cut with a random suffix, and says to record the machine under a shorter label', () => {
    const owner = 'a'.repeat(39)
    const repository = 'r'.repeat(100)
    const refused = () => runnerServiceName(owner, repository, 'builder')
    expect(refused).toThrow(LimitsError)
    expect(refused).toThrow('record the machine under a shorter label')
  })

  it('keeps a name of exactly 150 characters, and refuses one of 151', () => {
    // actions.runner. (15) + owner (7) + - + repository + . + label (32) + .service (8): the repository of 86 characters makes 150
    const label = 'x'.repeat(32)
    expect(runnerServiceName('example', 'r'.repeat(86), label)).toHaveLength(SERVICE_NAME_MAX_LENGTH)
    expect(() => runnerServiceName('example', 'r'.repeat(87), label)).toThrow('shorter label')
  })

  it.each([
    ['an owner that is not an owner', ['exa mple', 'project', 'builder']],
    ['an owner with a slash', ['example/x', 'project', 'builder']],
    ['a repository that is a path', ['example', '..', 'builder']],
    ['a repository with a space', ['example', 'my project', 'builder']],
    ['a label with a space', ['example', 'project', 'my box']],
    ['a label with a quote', ['example', 'project', "box'x"]],
    ['a label GitHub gives to every runner', ['example', 'project', 'self-hosted']],
    ['a reserved resource', ['example', 'project', 'github']]
  ])('refuses %s', (_name, [owner, repository, label]) => {
    expect(() => runnerServiceName(owner, repository, label)).toThrow(LimitsError)
  })
})

describe('the limits script', () => {
  const limits = systemLimitsOf({ maxCores: 2, maxMemoryGb: 4, lowPriority: true })
  const render = (extra: Partial<Parameters<typeof renderLimitsScript>[0]> = {}) => renderLimitsScript({ label: 'builder', repository: REPOSITORY, limits, ...extra })

  it('is the script of the golden file, byte for byte: what the developer is shown is what the spec reads', () => {
    expect(render()).toBe(readFileSync(GOLDEN, 'utf8'))
  })

  it('is the same bytes for the same input, and another script for another commitment', () => {
    expect(render()).toBe(render())
    expect(render({ limits: systemLimitsOf({ maxCores: 1 }) })).not.toBe(render())
  })

  it('starts with a shebang, ends with a newline and is valid shell', () => {
    const script = render()
    expect(script.startsWith('#!/bin/sh\n')).toBe(true)
    expect(script.endsWith('\n')).toBe(true)
    expect(spawnSync('/bin/sh', ['-n'], { input: script, encoding: 'utf8' }).status).toBe(0)
  })

  it('writes the drop-in once, under the folder of the unit files, and changes nothing in the unit file the runner wrote', () => {
    const script = render()
    expect(script).toContain(`sf_file="${UNIT_FOLDER}/$SF_UNIT"`)
    expect(script).toContain('sf_dir="$sf_file.d"')
    expect(script).toContain(`sf_conf="$sf_dir/${DROP_IN_FILE}"`)
    expect(script).toContain(`cat > "$sf_conf" <<'SF_LIMITS_END'\n${dropInBody(limits)}\nSF_LIMITS_END\n`)
    expect(script.match(/^cat > /gm)).toHaveLength(1)
    // the two commands it runs of systemctl: the state of the unit, and the one reload, which is checked
    const code = script.split('\n').filter((line) => !line.startsWith('#'))
    expect(code.filter((line) => /(^|[ $(!])systemctl (is-active|daemon-reload)\b/.test(line) && !/sf_stop/.test(line))).toEqual([
      'sf_state=$(systemctl is-active "$SF_UNIT" || true)',
      'if ! systemctl daemon-reload; then'
    ])
  })

  it('starts, stops, enables and disables nothing: the service is the developer own to start, after the limits', () => {
    const code = render()
      .split('\n')
      .filter((line) => !line.startsWith('#'))
      .join('\n')
    for (const verb of ['start', 'stop', 'restart', 'enable', 'disable', 'mask', 'kill', 'reboot']) expect(code).not.toMatch(new RegExp(`systemctl (--[a-z-]+ )*${verb}\\b`))
    // sudo appears in the messages that tell the developer what to type, and never as a command the script runs
    expect(code).not.toMatch(/^\s*sudo\b/m)
    expect(code).not.toMatch(/(?:&&|\|\||;)\s*sudo\b/)
    expect(code).not.toMatch(/^\s*(?:then|do|else)\s+sudo\b/m)
    // the state is read as a word: `is-active --quiet` answers for active only, and a service that starts or stops runs jobs too
    expect(code).toContain('systemctl is-active "$SF_UNIT"')
    expect(code).not.toContain('--quiet')
  })

  it('holds no token, reaches nothing on the network, and installs and downloads nothing', () => {
    const script = render()
    // it says that it takes none, and names no variable, option or file that would carry one
    expect(script).toContain('take a token')
    expect(script).not.toMatch(/SF_RUNNER|ACTIONS_RUNNER|[A-Z_]*TOKEN[A-Z_]*|--token|--pat\b/)
    expect(script).not.toMatch(/\b(curl|wget|ssh|scp|nc|ncat|apt|apt-get|yum|dnf|pip|npm|npx|git|docker)\b/)
    // the only addresses are the pages of the documentation it cites
    const addresses = script.match(/https?:\/\/[^\s)]+/g) ?? []
    expect(addresses.length).toBeGreaterThan(0)
    for (const address of addresses) expect(address).toMatch(/^https:\/\/(www\.freedesktop\.org\/software\/systemd\/man\/latest\/|docs\.github\.com\/en\/actions\/)/)
  })

  it('stops unless it runs as root, on Linux, with systemd and cgroup v2, from the folder of the runner, before anything is written', () => {
    const script = render()
    const writes = script.indexOf('mkdir -p')
    for (const guard of ['$(id -u)', '$(uname -s)', 'command -v systemctl', '/sys/fs/cgroup/cgroup.controllers', './svc.sh', './.service', 'systemctl is-active']) {
      const at = script.indexOf(guard)
      expect(at).toBeGreaterThan(-1)
      expect(at).toBeLessThan(writes)
    }
    expect(script).toContain('set -eu')
    expect(script).toContain('set +x')
  })

  it('names the order of the steps, the way to take the limits off, and what a container does', () => {
    const script = render()
    expect(script).toContain('AFTER ./svc.sh install and BEFORE ./svc.sh start')
    expect(script).toContain('If this script is never run, the service is not capped')
    expect(script).toContain('a container that a job starts runs under the Docker daemon, outside the cgroup of this service')
  })

  it('says to remove the one file it wrote, never the folder around it, and to reload systemd after', () => {
    const script = render()
    expect(script).toContain(
      `# To take the limits off again, remove this one file (not the folder: it may hold other drop-ins), then reload: sudo rm ${UNIT_FOLDER}/<service>.d/${DROP_IN_FILE}, then sudo systemctl daemon-reload (and restart the service).`
    )
    expect(script).not.toMatch(/rm -r/)
  })

  it('says that a drop-in that sorts after it wins, and that verify is the proof', () => {
    const script = render()
    expect(script).toContain('a later one wins')
    expect(script).toContain('sorts after the one written here and sets the same')
    expect(script).toContain('sf ci machine verify reads what systemd holds for the service, and is the proof')
  })

  it('chains the three steps so that start does not run when this script failed', () => {
    expect(render()).toContain('sudo ./svc.sh install && sudo sh <this script> && sudo ./svc.sh start')
  })

  it('explains OOMPolicy=continue where a memory cap is written, with the exit code a job sees, and not where there is none', () => {
    const script = render()
    expect(script).toContain('OOMPolicy=continue goes with the memory cap')
    expect(script).toContain('exit code 137')
    expect(script).toContain('OOMPolicy=stop')
    expect(script).toContain('https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html')
    const noMemory = render({ limits: systemLimitsOf({ maxCores: 2 }) })
    expect(noMemory).not.toContain('OOMPolicy')
  })

  it('refuses to render with no limit, a directive it does not know, a value of another shape, or a name that does not hold', () => {
    expect(() => render({ limits: [] })).toThrow('there is no limit to apply')
    expect(() => render({ limits: [{ key: 'ExecStart' as never, value: '/bin/sh' }] })).toThrow(LimitsError)
    for (const value of ['200%\nExecStartPre=/bin/sh', '2 00%', '$(id)%', '0%', '200', '']) expect(() => render({ limits: [{ key: 'CPUQuota', value }] })).toThrow(LimitsError)
    expect(() => render({ limits: [{ key: 'Nice', value: '-20' }] })).toThrow(LimitsError)
    expect(() => render({ limits: [{ key: 'IOSchedulingClass', value: 'realtime' }] })).toThrow(LimitsError)
    expect(() => render({ label: "x'; id; '" })).toThrow(LimitsError)
    expect(() => render({ repository: { owner: 'example', name: 'a b' } })).toThrow(LimitsError)
  })

  it('never carries a message that repeats a value it refused', () => {
    for (const run of [
      () => render({ label: "evil'label" }),
      () => render({ limits: [{ key: 'CPUQuota', value: 'SECRETVALUE' }] }),
      () => render({ repository: { owner: 'secretowner', name: 'a b' } })
    ]) {
      try {
        run()
        throw new Error('expected a refusal')
      } catch (error) {
        expect((error as Error).message).not.toMatch(/evil|SECRETVALUE|secretowner/)
      }
    }
  })

  it('holds no character that moves a terminal', () => {
    expect(render()).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/)
  })
})

const POSIX = process.platform !== 'win32'
const describeOnPosix = POSIX ? describe : describe.skip

/**
 * `/bin/sh`, and dash and ksh when the host has them, each once: the script is meant for the shell of a Debian or a Ubuntu (dash) as much as for bash, and ksh93
 * predefines aliases a function of the script could be hidden by.
 */
const SHELLS = ((): string[] => {
  const seen = new Set<string>()
  return ['/bin/sh', '/bin/dash', '/usr/bin/dash', '/bin/ksh', '/usr/bin/ksh', '/bin/ksh93', '/usr/bin/ksh93'].filter((shell) => {
    if (!existsSync(shell)) return false
    const real = realpathSync(shell)
    if (seen.has(real)) return false
    seen.add(real)
    return true
  })
})()

const ID_STUB = `#!/bin/sh
case "$1" in
  -u) printf '%s\\n' "$FAKE_UID" ;;
  *) exit 2 ;;
esac
`

const UNAME_STUB = `#!/bin/sh
case "$1" in
  -s) printf '%s\\n' "$FAKE_UNAME_S" ;;
  *) exit 2 ;;
esac
`

/**
 * systemctl: logs what it was asked, says the state of the unit from a knob of the spec the way the real one does (it prints the word, and its status is 0 for active
 * only), can fail its reload from another, and does nothing else.
 */
const SYSTEMCTL_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG/systemctl.log"
case "$1" in
  is-active)
    state="\${FAKE_STATE:-inactive}"
    printf '%s\\n' "$state"
    [ "$state" = active ]
    ;;
  daemon-reload) [ -z "\${FAKE_RELOAD_FAILS:-}" ] || { echo 'Failed to reload daemon: Access denied' >&2; exit 1; } ;;
  *) exit 9 ;;
esac
`

describeOnPosix.each(SHELLS)('the limits script, run under %s', (shell) => {
  let dir: string
  let bin: string
  let units: string
  let runner: string
  let log: string
  let controllers: string
  const limits = systemLimitsOf({ maxCores: 2, maxMemoryGb: 4, lowPriority: true })

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'sf-limits-run-')))
    bin = join(dir, 'bin')
    units = join(dir, 'units')
    runner = join(dir, 'actions-runner-builder')
    log = join(dir, 'log')
    controllers = join(dir, 'cgroup.controllers')
    for (const folder of [bin, units, runner, log]) mkdirSync(folder)
    for (const [name, text] of [
      ['id', ID_STUB],
      ['uname', UNAME_STUB],
      ['systemctl', SYSTEMCTL_STUB]
    ]) {
      writeFileSync(join(bin, name), text)
      chmodSync(join(bin, name), 0o755)
    }
    writeFileSync(controllers, 'cpuset cpu io memory pids\n')
    // what `sudo ./svc.sh install` leaves behind: the file `.service` of the runner folder, and the unit file that runs from it
    writeFileSync(join(runner, 'svc.sh'), '#!/bin/sh\n')
    writeFileSync(join(runner, '.service'), UNIT)
    writeFileSync(
      join(units, UNIT),
      `[Unit]\nDescription=GitHub Actions Runner\n\n[Service]\nExecStart=${runner}/runsvc.sh\nWorkingDirectory=${runner}\nUser=builder\n\n[Install]\nWantedBy=multi-user.target\n`
    )
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  /**
   * Runs the script from the runner folder. The script names two absolute places of the system (the folder of the unit files and the file of the controllers of the
   * cgroup hierarchy): they are the folder and the file of the spec, and the spec checks that it replaced each of them.
   */
  function run(extraEnv: Record<string, string> = {}, edit: (script: string) => string = (script) => script, input = limits) {
    const original = renderLimitsScript({ label: 'builder', repository: REPOSITORY, limits: input })
    const moved = original.split(UNIT_FOLDER).join(units).split('/sys/fs/cgroup/cgroup.controllers').join(controllers)
    expect(moved).not.toBe(original)
    expect(moved).not.toContain('/etc/systemd')
    const file = join(dir, 'limits.sh')
    writeFileSync(file, edit(moved))
    return spawnSync(shell, [file], {
      cwd: runner,
      encoding: 'utf8',
      timeout: 30_000,
      env: { PATH: `${bin}${delimiter}${hermeticPath('/usr/bin:/bin')}`, FAKE_LOG: log, FAKE_UID: '0', FAKE_UNAME_S: 'Linux', ...extraEnv }
    })
  }

  const dropIn = () => join(units, `${UNIT}.d`, DROP_IN_FILE)
  const systemctlCalls = () => (existsSync(join(log, 'systemctl.log')) ? readFileSync(join(log, 'systemctl.log'), 'utf8').split('\n').filter(Boolean) : [])
  const nothingWritten = () => {
    expect(existsSync(`${join(units, UNIT)}.d`)).toBe(false)
    expect(readdirSync(units)).toEqual([UNIT])
  }

  it('writes the drop-in with the directives of the commitment, reloads systemd once, and starts nothing', () => {
    const result = run()
    expect(result.status).toBe(0)
    expect(readFileSync(dropIn(), 'utf8')).toBe(`${dropInBody(limits)}\n`)
    expect(systemctlCalls()).toEqual([`is-active ${UNIT}`, 'daemon-reload'])
    // the unit file of the runner is exactly what svc.sh wrote
    expect(readFileSync(join(units, UNIT), 'utf8')).toContain('WorkingDirectory=')
    expect(readdirSync(units).sort()).toEqual([UNIT, `${UNIT}.d`])
    expect(result.stdout).toContain(`Limits written for ${UNIT}`)
    expect(result.stdout).toContain('CPUQuota=200%')
    expect(result.stdout).toContain('sudo ./svc.sh start')
    expect(result.stdout).toContain('sf ci machine verify builder')
    expect(result.stderr).toBe('')
  })

  it('makes the drop-in readable by the service and writable by root only', () => {
    expect(run().status).toBe(0)
    expect(statSync(dropIn()).mode & 0o777).toBe(0o644)
  })

  it('can run again over its own drop-in, and writes the same file', () => {
    expect(run().status).toBe(0)
    const first = readFileSync(dropIn(), 'utf8')
    expect(run().status).toBe(0)
    expect(readFileSync(dropIn(), 'utf8')).toBe(first)
  })

  it('writes the directives of a smaller commitment, and nothing of the larger one that was there before', () => {
    expect(run().status).toBe(0)
    const small = systemLimitsOf({ maxCores: 1 })
    expect(run({}, (script) => script, small).status).toBe(0)
    expect(readFileSync(dropIn(), 'utf8')).toBe(`${dropInBody(small)}\n`)
    expect(readFileSync(dropIn(), 'utf8')).not.toContain('MemoryMax')
  })

  it('works on the name the machine holds when the service was registered with another case than the one it was rendered for: GitHub does not tell them apart', () => {
    const held = 'actions.runner.Example-Project.builder.service'
    rmSync(join(units, UNIT))
    writeFileSync(join(runner, '.service'), held)
    writeFileSync(join(units, held), `[Service]\nExecStart=${runner}/runsvc.sh\nWorkingDirectory=${runner}\n`)
    const result = run()
    expect(result.status).toBe(0)
    expect(readFileSync(join(units, `${held}.d`, DROP_IN_FILE), 'utf8')).toBe(`${dropInBody(limits)}\n`)
    expect(readdirSync(units).sort()).toEqual([held, `${held}.d`])
    expect(systemctlCalls()).toEqual([`is-active ${held}`, 'daemon-reload'])
    expect(result.stdout).toContain(`Limits written for ${held}`)
  })

  describe('stops and writes nothing', () => {
    it('when it does not run as root, and says to use sudo', () => {
      const result = run({ FAKE_UID: '501' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('run this with sudo')
      nothingWritten()
      expect(systemctlCalls()).toEqual([])
    })

    it('on a system that is not Linux', () => {
      const result = run({ FAKE_UNAME_S: 'Darwin' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('for a Linux machine with systemd')
      nothingWritten()
    })

    it('when systemctl is not there', () => {
      rmSync(join(bin, 'systemctl'))
      const result = run({ PATH: `${bin}` })
      expect(result.status).not.toBe(0)
      nothingWritten()
    })

    it('on a machine that does not use cgroup v2, and says to drive it through an executor', () => {
      rmSync(controllers)
      const result = run()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('does not use the unified cgroup hierarchy')
      expect(result.stderr).toContain('--as executor')
      nothingWritten()
    })

    it('outside the folder of a runner, and says to run it after svc.sh install', () => {
      rmSync(join(runner, '.service'))
      const result = run()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('run it from the folder of the runner')
      nothingWritten()
    })

    it('in the folder of the runner of another machine: the name of the service is not the one it was rendered for', () => {
      writeFileSync(join(runner, '.service'), 'actions.runner.example-project.other.service')
      const result = run()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('is not the one this script was rendered for')
      nothingWritten()
    })

    it('when the service is not installed', () => {
      rmSync(join(units, UNIT))
      const result = run()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('is not installed: run sudo ./svc.sh install first')
      expect(readdirSync(units)).toEqual([])
    })

    it('when the installed service runs from another folder than the one the script runs in', () => {
      writeFileSync(join(units, UNIT), '[Service]\nWorkingDirectory=/somewhere/else\n')
      const result = run()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('does not run from this folder')
      nothingWritten()
    })

    it.each(['active', 'activating', 'deactivating', 'reloading', 'maintenance'])(
      'when the service is %s, because it takes jobs, or is about to, without the limits: it says to stop it, run the script and start it',
      (state) => {
        const result = run({ FAKE_STATE: state })
        expect(result.status).toBe(1)
        expect(result.stderr).toContain(`${UNIT} is ${state}, so it takes jobs, or is about to, without these limits`)
        expect(result.stderr).toContain('sudo ./svc.sh stop')
        expect(result.stderr).toContain('wait until it is inactive')
        expect(result.stderr).toContain('sudo ./svc.sh start')
        nothingWritten()
        expect(systemctlCalls()).toEqual([`is-active ${UNIT}`])
      }
    )

    it('when the folder of the runner has a line break in its name, which would turn the one name it compares into several', () => {
      const broken = join(dir, 'actions-runner-\nbuilder')
      mkdirSync(broken)
      writeFileSync(join(broken, 'svc.sh'), '#!/bin/sh\n')
      writeFileSync(join(broken, '.service'), UNIT)
      writeFileSync(join(units, UNIT), `[Service]\nWorkingDirectory=/nowhere\nWorkingDirectory=${broken}\n`)
      const original = renderLimitsScript({ label: 'builder', repository: REPOSITORY, limits })
      const moved = original.split(UNIT_FOLDER).join(units).split('/sys/fs/cgroup/cgroup.controllers').join(controllers)
      const file = join(dir, 'limits.sh')
      writeFileSync(file, moved)
      const result = spawnSync(shell, [file], {
        cwd: broken,
        encoding: 'utf8',
        timeout: 30_000,
        env: { PATH: `${bin}${delimiter}${hermeticPath('/usr/bin:/bin')}`, FAKE_LOG: log, FAKE_UID: '0', FAKE_UNAME_S: 'Linux' }
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('has a line break in its name: nothing was written')
      expect(readdirSync(units)).toEqual([UNIT])
      expect(systemctlCalls()).toEqual([])
    })
  })

  it.each(['inactive', 'failed', 'unknown'])('writes under a service that is %s: it takes no job', (state) => {
    expect(run({ FAKE_STATE: state }).status).toBe(0)
    expect(readFileSync(dropIn(), 'utf8')).toBe(`${dropInBody(limits)}\n`)
  })

  it('says what was written, and what to do, when the reload fails after the file is written, and does not say the limits are in place', () => {
    const result = run({ FAKE_RELOAD_FAILS: '1' })
    expect(result.status).toBe(1)
    expect(readFileSync(dropIn(), 'utf8')).toBe(`${dropInBody(limits)}\n`)
    expect(result.stderr).toContain(`the limits file ${dropIn()} was written, but systemctl daemon-reload failed, so systemd has not read it and the service is not limited`)
    expect(result.stderr).toContain('Do not start the service')
    expect(result.stderr).toContain('sudo systemctl daemon-reload yourself')
    expect(result.stderr).toContain(`sudo rm ${dropIn()}`)
    expect(result.stdout).not.toContain('Limits written')
    expect(result.stdout).not.toContain('Start the service now')
  })

  it('never prints a token and reads no environment variable of the registration', () => {
    const result = run({ SF_RUNNER_TOKEN: 'AAAATOKENCANARY0123456789', ACTIONS_RUNNER_INPUT_TOKEN: 'AAAATOKENCANARY0123456789' })
    expect(result.status).toBe(0)
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('AAAATOKENCANARY')
    expect(readFileSync(dropIn(), 'utf8')).not.toContain('AAAATOKENCANARY')
  })
})
