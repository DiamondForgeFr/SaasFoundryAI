import {
  CI_COMMITMENT_KEYS,
  CI_MACHINE_KEYS,
  CI_MACHINE_LABEL_MAX_LENGTH,
  CI_MACHINE_LABEL_PATTERN,
  CI_MACHINE_VIAS,
  CI_MACHINE_VIA_DEFAULT,
  CI_PROTECT_KEYS,
  CI_RESERVED_RESOURCE_IDS,
  CI_RESOURCE_GITHUB,
  CI_RESOURCE_LOCAL,
  CI_WHEN_BUSY,
  CI_WHEN_BUSY_DEFAULT,
  declaredResourceIds,
  githubRunnerLabelKind,
  githubRunnerLabelProblem,
  isGithubRunnerLabel,
  isMachineLabel,
  isReservedResourceId,
  isTimeZone,
  readCiResources,
  windowCovers
} from '../../../ci/resources'
import type { CiDay, CiWindow } from '../../../types'

// #1415 (FR-CIP-001, AC-4) — the resources a project declares: GitHub, this computer, and the machines a developer lends, named by a label that
// says which machine and never where it is. The reader never throws, and a machine that does not hold is left out and reported.

const manifest = (resources?: unknown) => ({ version: '1.6.0', structure: 'cli', projectName: 'p', ci: resources === undefined ? {} : { resources } })
const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', trusted: true, ...extra })
const machines = (...list: unknown[]) => manifest({ machines: list })
const read = (value: unknown) => readCiResources(value)

describe('the ids of a resource', () => {
  it('reserves github and local, whatever their case', () => {
    expect(CI_RESOURCE_GITHUB).toBe('github')
    expect(CI_RESOURCE_LOCAL).toBe('local')
    expect(CI_RESERVED_RESOURCE_IDS).toEqual(['github', 'local'])
    for (const id of ['github', 'GitHub', 'GITHUB', 'local', 'Local', 'LOCAL']) expect(isReservedResourceId(id)).toBe(true)
    for (const id of ['github-2', 'locals', 'mac-mini', 'my_local']) expect(isReservedResourceId(id)).toBe(false)
  })

  it('holds a label to letters and digits joined by one underscore or hyphen, never only digits, with no dot', () => {
    for (const label of ['mac-mini', 'runner_2', 'A1', 'x', 'box10', 'a-b_c-d', '10-0-0-1', 'a'.repeat(32)]) expect(isMachineLabel(label)).toBe(true)
    for (const label of ['', ' ', 'mac mini', 'mac--mini', 'mac__mini', '-mac', 'mac-', '_mac', 'mac/mini', 'é', 'a\nb', 'a'.repeat(33)]) expect(isMachineLabel(label)).toBe(false)
    for (const value of [7, null, undefined, ['mac'], {}, true]) expect(isMachineLabel(value)).toBe(false)
    expect(CI_MACHINE_LABEL_MAX_LENGTH).toBe(32)
  })

  // AC-4: the manifest names a machine, it does not locate it
  it.each(['10.0.0.1', '192.168.1.20', '127.0.0.1', 'ci.example.com', 'build.box', '1.2', '12345', '0', '[::1]', 'user@host', 'host:22'])(
    'never takes %s as a label: an address, a host name or a port locates a machine',
    (label) => {
      expect(CI_MACHINE_LABEL_PATTERN.test(label)).toBe(false)
      expect(isMachineLabel(label)).toBe(false)
    }
  )

  it('lists GitHub, this computer, then the labels of the machines', () => {
    expect(declaredResourceIds({ machines: [] })).toEqual(['github', 'local'])
    expect(declaredResourceIds(read(machines(machine(), machine({ label: 'box_2' }))))).toEqual(['github', 'local', 'mac-mini', 'box_2'])
  })
})

// #1420: the labels that GitHub gives to runners itself. A self-hosted runner is selected by `runs-on: [self-hosted, <label>]`, and a job goes to any runner
// that has every label it names, so a machine registered under `linux` is selected by the workflow of every other Linux runner too.
describe('the labels GitHub gives to runners (#1420)', () => {
  it.each(['self-hosted', 'linux', 'macos', 'windows', 'x64', 'arm', 'arm64'])('is the default label %s, in any case', (label) => {
    for (const spelled of [label, label.toUpperCase(), `${label[0].toUpperCase()}${label.slice(1)}`]) {
      expect(githubRunnerLabelKind(spelled)).toBe('default')
      expect(isGithubRunnerLabel(spelled)).toBe(true)
    }
  })

  // The labels of the runners GitHub hosts, as the page "GitHub-hosted runners" lists them (Supported runners and hardware resources) and as the page "Larger
  // runners" lists the macOS ones. A machine label never holds a dot, so the dotted versions are no label of a machine; the rule is about the names themselves.
  it.each([
    'ubuntu-latest',
    'ubuntu-slim',
    'ubuntu-24.04',
    'ubuntu-22.04',
    'ubuntu-26.04',
    'ubuntu-24.04-arm',
    'ubuntu-22.04-arm',
    'ubuntu-26.04-arm',
    'windows-latest',
    'windows-2025',
    'windows-2022',
    'windows-2025-vs2026',
    'windows-11-arm',
    'windows-11-vs2026-arm',
    'macos-latest',
    'macos-15',
    'macos-26',
    'macos-15-intel',
    'macos-26-intel',
    'macos-latest-large',
    'macos-15-large',
    'macos-26-large',
    'macos-latest-xlarge',
    'macos-15-xlarge',
    'macos-26-xlarge',
    'xcode-27',
    'Ubuntu-Latest',
    'MACOS-26',
    'Windows-2025'
  ])('is the name of a GitHub-hosted runner: %s', (label) => {
    expect(githubRunnerLabelKind(label)).toBe('hosted')
    expect(isGithubRunnerLabel(label)).toBe(true)
  })

  // a name that only starts like one: an ordinary name of a machine, which GitHub does not host and a job never asks GitHub for
  it.each([
    'mac-mini',
    'builder',
    'linux-box',
    'build-linux',
    'mini-arm',
    'ubuntu',
    'macos_15',
    'x64box',
    'selfhosted',
    'self_hosted',
    'arm-2',
    'a1',
    'macos-mini',
    'ubuntu-box',
    'windows-laptop',
    'Windows-Laptop',
    'macos-studio',
    'ubuntu-24-04-arm',
    'ubuntu-x',
    'ubuntu-22',
    'ubuntu-latest-box',
    'windows-11',
    'macos-15-box',
    'macos-latest-intel',
    'macos-27-mini',
    'xcode-build',
    'xcode'
  ])('is no label of GitHub: %s', (label) => {
    expect(githubRunnerLabelKind(label)).toBeUndefined()
    expect(isGithubRunnerLabel(label)).toBe(false)
    expect(githubRunnerLabelProblem(label, label)).toBeUndefined()
  })

  it('says why in a sentence, and says the label only when it is asked to', () => {
    expect(githubRunnerLabelProblem('mac-mini')).toBeUndefined()
    expect(githubRunnerLabelProblem('linux')).toBe(
      'this label is one that GitHub gives to every self-hosted runner (self-hosted, the system, the architecture): a job that asks for it can go to any self-hosted runner that has it, not to this machine alone'
    )
    expect(githubRunnerLabelProblem('ubuntu-latest', 'ubuntu-latest')).toContain('the label ubuntu-latest is the name of a runner that GitHub hosts')
    expect(githubRunnerLabelProblem('Ubuntu-Latest')).not.toContain('Ubuntu-Latest')
  })

  it('leaves the reading of a manifest alone: a machine under such a label is read, and reports nothing', () => {
    const reading = read(machines(machine({ label: 'linux' }), machine({ label: 'ubuntu-latest' })))
    expect(reading.issues).toEqual([])
    expect(reading.machines.map((entry) => entry.label)).toEqual(['linux', 'ubuntu-latest'])
  })
})

describe('readCiResources — a manifest that declares none', () => {
  it.each([
    ['no ci block', { version: '1.6.0', structure: 'cli', projectName: 'p' }],
    ['an empty ci block', manifest()],
    ['a ci block that records only an overflow', { ci: { overflow: { to: 'github', when: 'loaded' } } }],
    ['a manifest that is a string', 'cli'],
    ['a manifest that is null', null],
    ['a manifest that is a list', []],
    ['a ci block that is not an object', { ci: 'github' }]
  ])('reads %s as GitHub and this computer, with no issue', (_name, value) => {
    expect(read(value)).toEqual({ github: {}, machines: [], source: 'default', issues: [] })
  })

  it('leaves the manifest as it was', () => {
    const value = machines(machine())
    const before = JSON.stringify(value)
    read(value)
    expect(JSON.stringify(value)).toBe(before)
  })
})

describe('readCiResources — what a manifest declares', () => {
  it('reads the plan of GitHub, an empty local, and a machine with everything it commits', () => {
    const reading = read(
      manifest({
        github: { plan: 'free' },
        local: {},
        machines: [
          machine({
            arch: 'arm64',
            commitment: { maxCores: 4, maxMemoryGb: 8, maxDiskGb: 40, windows: [{ days: ['mon', 'tue'], from: '20:00', to: '07:00' }], lowPriority: true }
          })
        ]
      })
    )
    expect(reading).toEqual({
      github: { plan: 'free' },
      source: 'manifest',
      issues: [],
      machines: [
        {
          label: 'mac-mini',
          platform: 'macos',
          arch: 'arm64',
          trusted: true,
          commitment: { maxCores: 4, maxMemoryGb: 8, maxDiskGb: 40, windows: [{ days: ['mon', 'tue'], from: '20:00', to: '07:00' }], lowPriority: true }
        }
      ]
    })
  })

  it.each(['free', 'pro', 'team', 'enterprise'])('reads the GitHub plan %s', (plan) => {
    expect(read(manifest({ github: { plan } })).github).toEqual({ plan })
  })

  // #1416 (D2): GitHub keeps secrets only when the project says so, and saying nothing is saying no
  it.each([true, false])('reads github.trusted %s next to the plan, and leaves it out when it is not stated', (trusted) => {
    expect(read(manifest({ github: { plan: 'pro', trusted } })).github).toEqual({ plan: 'pro', trusted })
    expect(read(manifest({ github: { trusted } })).issues).toEqual([])
    expect(read(manifest({ github: { plan: 'pro' } })).github).toEqual({ plan: 'pro' })
    expect('trusted' in read(manifest({ github: {} })).github).toBe(false)
  })

  it('reads a machine with no architecture and no commitment: both are optional', () => {
    const reading = read(machines(machine({ trusted: false })))
    expect(reading.machines).toEqual([{ label: 'mac-mini', platform: 'macos', trusted: false }])
    expect(reading.issues).toEqual([])
  })

  it.each(['linux', 'macos', 'windows'])('reads the platform %s', (platform) => {
    expect(read(machines(machine({ platform }))).machines[0].platform).toBe(platform)
  })

  it.each(['x64', 'arm64'])('reads the architecture %s', (arch) => {
    expect(read(machines(machine({ arch }))).machines[0].arch).toBe(arch)
  })

  it('keeps the order of the machines, and reads one commitment key without the others', () => {
    const reading = read(machines(machine({ label: 'b', commitment: { lowPriority: false } }), machine({ label: 'a', commitment: { maxCores: 1 } })))
    expect(reading.machines.map((entry) => entry.label)).toEqual(['b', 'a'])
    expect(reading.machines[0].commitment).toEqual({ lowPriority: false })
    expect(reading.machines[1].commitment).toEqual({ maxCores: 1 })
  })

  it('reports a key of the block, of GitHub, of local and of a commitment that a later release adds, and reads the rest without it', () => {
    const reading = read(manifest({ github: { plan: 'free', runners: 3 }, local: { cores: 8 }, farm: [], machines: [machine({ commitment: { maxCores: 2, sites: ['x'] } })] }))
    expect(reading.issues.map((issue) => issue.path).sort()).toEqual(
      ['ci.resources.farm', 'ci.resources.github.runners', 'ci.resources.local.cores', 'ci.resources.machines[0].commitment.sites'].sort()
    )
    expect(reading.github).toEqual({ plan: 'free' })
    expect(reading.machines).toEqual([{ label: 'mac-mini', platform: 'macos', trusted: true, commitment: { maxCores: 2 } }])
  })

  it('returns copies: the caller cannot change the manifest through the reading', () => {
    const days = ['mon']
    const reading = read(machines(machine({ commitment: { windows: [{ days, from: '08:00', to: '09:00' }] } })))
    reading.machines[0].commitment!.windows![0].days.push('tue' as never)
    expect(days).toEqual(['mon'])
  })
})

describe('readCiResources — a block that does not hold', () => {
  const issuesOf = (value: unknown) => read(value).issues

  it.each([
    ['resources that is a string', manifest('github'), 'ci.resources'],
    ['resources that is a list', manifest([]), 'ci.resources'],
    ['resources that is null', manifest(null), 'ci.resources']
  ])('reports %s once, and reads the default', (_name, value, path) => {
    const reading = read(value)
    expect(reading.issues).toEqual([expect.objectContaining({ path, issue: expect.stringContaining('which is not an object') })])
    expect(reading).toEqual(expect.objectContaining({ github: {}, machines: [], source: 'default' }))
  })

  it('reports a GitHub that is not an object, a plan that is not one, and a local that is not an object, and keeps GitHub and this computer', () => {
    expect(issuesOf(manifest({ github: 'free' }))).toEqual([expect.objectContaining({ path: 'ci.resources.github', issue: expect.stringContaining('the plan of GitHub is not stated') })])
    const plan = read(manifest({ github: { plan: 'gold' } }))
    expect(plan.github).toEqual({})
    expect(plan.issues).toEqual([expect.objectContaining({ path: 'ci.resources.github.plan', issue: expect.stringContaining('which is not free, pro, team, enterprise') })])
    expect(issuesOf(manifest({ local: 'this' }))).toEqual([expect.objectContaining({ path: 'ci.resources.local', issue: expect.stringContaining('this computer is still a resource') })])
  })

  it.each([
    ['a string', 'yes'],
    ['a number', 1],
    ['null', null],
    ['a list', [true]]
  ])('reports a github.trusted that is %s, leaves it out (GitHub is then not trusted) and keeps the plan', (_name, trusted) => {
    const reading = read(manifest({ github: { plan: 'free', trusted } }))
    expect(reading.github).toEqual({ plan: 'free' })
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.resources.github.trusted', issue: expect.stringContaining('which is not true or false') })])
  })

  it.each([
    ['a string', 'mac-mini'],
    ['an object', { label: 'mac-mini' }],
    ['null', null]
  ])('reports machines that is %s, and reads no machine', (_name, list) => {
    const reading = read(manifest({ machines: list }))
    expect(reading.machines).toEqual([])
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.resources.machines', issue: expect.stringContaining('which is not a list') })])
  })

  it.each([
    ['a string', 'mac-mini'],
    ['a number', 7],
    ['null', null],
    ['a list', []]
  ])('drops a machine that is %s', (_name, entry) => {
    const reading = read(machines(entry, machine({ label: 'ok' })))
    expect(reading.machines.map((one) => one.label)).toEqual(['ok'])
    expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.resources.machines[0]', issue: expect.stringContaining('which is not an object: this machine is not used') })])
  })

  describe('a label', () => {
    it('is required', () => {
      const reading = read(machines({ platform: 'linux', trusted: false }))
      expect(reading.machines).toEqual([])
      expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.resources.machines[0].label', issue: expect.stringContaining('label is missing: this machine is not used') })])
    })

    it.each(['10.0.0.1', 'ci.example.com', 'mac mini', 'mac--mini', '12345', '', 'a'.repeat(33), 7, null])('drops a machine labelled %p, and says what a label is', (label) => {
      const reading = read(machines(machine({ label })))
      expect(reading.machines).toEqual([])
      expect(reading.issues).toHaveLength(1)
      expect(reading.issues[0].path).toBe('ci.resources.machines[0].label')
      expect(reading.issues[0].issue).toContain('which is not a machine label (at most 32 letters and digits, joined by one "_" or "-", and not only digits)')
      expect(reading.issues[0].remediation).toContain('A label never locates a machine: no dot, no address.')
    })

    it.each(['github', 'GitHub', 'GITHUB', 'local', 'Local'])('drops a machine labelled %s: the id is reserved', (label) => {
      const reading = read(machines(machine({ label })))
      expect(reading.machines).toEqual([])
      expect(reading.issues).toEqual([expect.objectContaining({ path: 'ci.resources.machines[0].label', issue: expect.stringContaining('which is reserved: github and local name the repository') })])
    })

    it('drops the second machine of a label, with or without regard to case, and keeps the first', () => {
      const reading = read(machines(machine(), machine({ platform: 'linux' }), machine({ label: 'MAC-MINI' })))
      expect(reading.machines).toEqual([{ label: 'mac-mini', platform: 'macos', trusted: true }])
      expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.resources.machines[1].label', 'ci.resources.machines[2].label'])
      expect(reading.issues[0].issue).toContain('which another machine already has (labels are compared without regard to case)')
    })
  })

  describe('a platform, an architecture and the trust flag', () => {
    it.each([
      ['platform', 'platform', undefined, 'platform is missing'],
      ['platform', 'platform', 'freebsd', 'which is not linux, macos, windows'],
      ['platform', 'platform', 'Linux', 'which is not linux, macos, windows'],
      ['arch', 'arch', 'arm', 'which is not x64 or arm64'],
      ['trusted', 'trusted', undefined, 'trusted is missing'],
      ['trusted', 'trusted', 'yes', 'which is not true or false'],
      ['trusted', 'trusted', 1, 'which is not true or false']
    ])('drops a machine whose %s is %p', (key, _field, value, text) => {
      const entry = { ...machine(), [key]: value }
      if (value === undefined) delete (entry as Record<string, unknown>)[key]
      const reading = read(machines(entry))
      expect(reading.machines).toEqual([])
      expect(reading.issues).toEqual([expect.objectContaining({ path: `ci.resources.machines[0].${key}`, issue: expect.stringContaining(`${text}: this machine is not used`) })])
    })
  })

  // #1417: how a machine is driven decides which check the pull-request-ready gate reads (statuses an executor publishes, or the forge's own
  // checks of a self-hosted runner). It is optional, additive, and read as an executor when it is not there.
  describe('how a machine is driven', () => {
    it.each(['executor', 'runner'])('reads the via %s, and carries it', (via) => {
      const reading = read(machines(machine({ via })))
      expect(reading.issues).toEqual([])
      expect(reading.machines).toEqual([{ label: 'mac-mini', platform: 'macos', trusted: true, via }])
    })

    it('reads a machine with no via as before: no via is carried, and the default is an executor', () => {
      const reading = read(machines(machine()))
      expect(reading.machines).toEqual([{ label: 'mac-mini', platform: 'macos', trusted: true }])
      expect(CI_MACHINE_VIA_DEFAULT).toBe('executor')
      expect(CI_MACHINE_VIAS).toEqual(['executor', 'runner'])
    })

    it.each([
      ['ssh', '"ssh"'],
      ['Runner', '"Runner"'],
      ['', '""'],
      [null, 'null'],
      [7, '7'],
      [['runner'], '["runner"]'],
      [{ kind: 'runner' }, '{"kind":"runner"}']
    ])('drops a machine whose via is %p, and says it is not executor or runner', (via, shown) => {
      const reading = read(machines(machine({ via })))
      expect(reading.machines).toEqual([])
      expect(reading.issues).toEqual([
        expect.objectContaining({ path: 'ci.resources.machines[0].via', issue: expect.stringContaining(`ci.resources.machines[0].via is ${shown}, which is not executor or runner`) })
      ])
    })

    it('holds via among the keys a machine may carry, so that it is not reported as one a later release adds', () => {
      expect(CI_MACHINE_KEYS).toContain('via')
      expect(read(machines(machine({ via: 'runner' }))).issues).toEqual([])
    })
  })

  describe('a commitment', () => {
    it.each([
      ['maxCores', 0, 'which is not a whole number of 1 or more'],
      ['maxCores', 1.5, 'which is not a whole number of 1 or more'],
      ['maxCores', '4', 'which is not a whole number of 1 or more'],
      ['maxMemoryGb', 0, 'which is not a number above 0'],
      ['maxMemoryGb', -1, 'which is not a number above 0'],
      ['maxDiskGb', '40', 'which is not a number above 0'],
      ['maxDiskGb', null, 'which is not a number above 0'],
      ['lowPriority', 'yes', 'which is not true or false']
    ])('drops a machine whose %s is %p, never half-read: a machine must not be used past what its owner commits', (key, value, text) => {
      const reading = read(machines(machine({ commitment: { [key]: value } })))
      expect(reading.machines).toEqual([])
      expect(reading.issues).toEqual([expect.objectContaining({ path: `ci.resources.machines[0].commitment.${key}`, issue: expect.stringContaining(`${text}: this machine is not used`) })])
    })

    it('accepts a fraction of a gigabyte and a hundred cores', () => {
      const reading = read(machines(machine({ commitment: { maxMemoryGb: 0.5, maxDiskGb: 0.25, maxCores: 100 } })))
      expect(reading.issues).toEqual([])
      expect(reading.machines[0].commitment).toEqual({ maxMemoryGb: 0.5, maxDiskGb: 0.25, maxCores: 100 })
    })

    it.each([
      ['a string', 'always'],
      ['a list', []],
      ['null', null]
    ])('drops a machine whose commitment is %s', (_name, commitment) => {
      const reading = read(machines(machine({ commitment })))
      expect(reading.machines).toEqual([])
      expect(reading.issues[0].path).toBe('ci.resources.machines[0].commitment')
    })

    it.each([
      ['windows that is empty', []],
      ['windows that is a string', 'nights'],
      ['a window with no days', [{ days: [], from: '20:00', to: '07:00' }]],
      ['a window with a day that is not one', [{ days: ['monday'], from: '20:00', to: '07:00' }]],
      ['a window that names a day twice', [{ days: ['mon', 'mon'], from: '20:00', to: '07:00' }]],
      ['a window with no from', [{ days: ['mon'], to: '07:00' }]],
      ['a window with a time that is not HH:MM', [{ days: ['mon'], from: '8pm', to: '07:00' }]],
      ['a window with an hour past 23', [{ days: ['mon'], from: '24:00', to: '07:00' }]],
      ['a window with a minute past 59', [{ days: ['mon'], from: '20:60', to: '07:00' }]],
      ['a window that is a string', ['mon 20:00-07:00']]
    ])('drops a machine with %s', (_name, windows) => {
      const reading = read(machines(machine({ commitment: { windows } })))
      expect(reading.machines).toEqual([])
      expect(reading.issues[0].path).toMatch(/^ci\.resources\.machines\[0\]\.commitment\.windows/)
    })

    it('drops a machine whose window has the same from and to: it is not clear whether that is no time or the whole day', () => {
      const reading = read(machines(machine({ commitment: { windows: [{ days: ['sat'], from: '10:00', to: '10:00' }] } })))
      expect(reading.machines).toEqual([])
      expect(reading.issues[0].issue).toContain('the same from and to')
    })

    it('accepts a window that crosses midnight, and one with every day', () => {
      const windows = [{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '22:00', to: '06:30' }]
      expect(read(machines(machine({ commitment: { windows } }))).machines[0].commitment).toEqual({ windows })
    })
  })

  // AC-4: no address, no credentials
  describe('an address or a credential', () => {
    it.each(['host', 'hostname', 'address', 'ip', 'port', 'user', 'sshKey', 'token', 'password', 'url'])(
      'reports a machine that carries %s, names the key and never echoes the value, and keeps the machine usable',
      (key) => {
        const secret = 'value-that-must-not-be-echoed-0123456789'
        const reading = read(machines(machine({ [key]: secret })))
        expect(reading.machines).toEqual([{ label: 'mac-mini', platform: 'macos', trusted: true }])
        expect(reading.issues).toHaveLength(1)
        expect(reading.issues[0].path).toBe(`ci.resources.machines[0].${key}`)
        expect(reading.issues[0].issue).toContain(`carries "${key}", which the manifest never holds (a machine is named, it is not located or unlocked)`)
        expect(reading.issues[0].remediation).toContain('stays on your computer')
        expect(JSON.stringify(reading.issues)).not.toContain(secret)
      }
    )

    it('reports an address on a machine that is dropped for another reason too', () => {
      const reading = read(machines({ label: 'mac-mini', host: '10.0.0.5', trusted: true }))
      expect(reading.machines).toEqual([])
      expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.resources.machines[0].host', 'ci.resources.machines[0].platform'])
    })

    it('keeps a control character of the key out of the message', () => {
      const [issue] = read(machines(machine({ '\u009bhost': 'x' }))).issues
      expect(issue.issue).not.toContain('\u009b')
    })

    // the same rule in every other object of the block (the reviewer of #1477 found `local`, `github` and a commitment accepting them silently)
    describe('beside the resources, GitHub, this computer, a commitment and a window', () => {
      const secret = 'value-that-must-not-be-echoed-0123456789'
      const window = { days: ['mon'], from: '20:00', to: '07:00' }
      const hostOf = (key: string) => ({ [key]: secret })

      it.each([
        ['the resources', 'host', manifest(hostOf('host')), 'ci.resources', 'ci.resources.host'],
        ['GitHub', 'token', manifest({ github: { plan: 'pro', ...hostOf('token') } }), 'ci.resources.github', 'ci.resources.github.token'],
        ['this computer', 'host', manifest({ local: hostOf('host') }), 'ci.resources.local', 'ci.resources.local.host'],
        ['this computer', 'sshKey', manifest({ local: hostOf('sshKey') }), 'ci.resources.local', 'ci.resources.local.sshKey'],
        ['a commitment', 'sshHost', machines(machine({ commitment: { maxCores: 2, ...hostOf('sshHost') } })), 'ci.resources.machines[0].commitment', 'ci.resources.machines[0].commitment.sshHost'],
        ['a commitment', 'password', machines(machine({ commitment: hostOf('password') })), 'ci.resources.machines[0].commitment', 'ci.resources.machines[0].commitment.password'],
        [
          'a window of a commitment',
          'password',
          machines(machine({ commitment: { windows: [{ ...window, ...hostOf('password') }] } })),
          'ci.resources.machines[0].commitment.windows[0]',
          'ci.resources.machines[0].commitment.windows[0].password'
        ]
      ])('reports %s that carries %s: the key is named, the value never echoed, and the object is read without it', (_where, key, value, where, path) => {
        const reading = read(value)
        expect(reading.issues).toHaveLength(1)
        expect(reading.issues[0].path).toBe(path)
        expect(reading.issues[0].issue).toContain(`${where} carries "${key}", which the manifest never holds (`)
        expect(reading.issues[0].issue).toContain('the key is ignored.')
        expect(reading.issues[0].remediation).toContain('stays on your computer')
        expect(JSON.stringify(reading)).not.toContain(secret)
      })

      it('keeps the machine usable, with the commitment it holds, and the plan of GitHub, when a key is reported beside them', () => {
        const reading = read(
          manifest({
            github: { plan: 'team', ...hostOf('token') },
            machines: [machine({ commitment: { maxCores: 2, windows: [{ ...window, ...hostOf('password') }], ...hostOf('sshHost') } })]
          })
        )
        expect(reading.issues.map((issue) => issue.path).sort()).toEqual(
          ['ci.resources.github.token', 'ci.resources.machines[0].commitment.sshHost', 'ci.resources.machines[0].commitment.windows[0].password'].sort()
        )
        expect(reading.github).toEqual({ plan: 'team' })
        expect(reading.machines).toEqual([{ label: 'mac-mini', platform: 'macos', trusted: true, commitment: { maxCores: 2, windows: [window] } }])
        expect(JSON.stringify(reading)).not.toContain(secret)
      })

      it('reports each key, in the order they are written, and nothing for the keys that are listed', () => {
        const reading = read(manifest({ local: { first: 1, second: 2 }, github: { plan: 'free' }, machines: [] }))
        expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.resources.local.first', 'ci.resources.local.second'])
      })

      it('keeps a control character of the key out of the message and the path, wherever the key is', () => {
        for (const value of [
          manifest({ '\u009bhost': 'x' }),
          manifest({ github: { '\u009bhost': 'x' } }),
          manifest({ local: { '\u009bhost': 'x' } }),
          machines(machine({ commitment: { '\u009bhost': 'x' } }))
        ]) {
          const [issue] = read(value).issues
          expect(issue.issue).not.toContain('\u009b')
          expect(issue.path).not.toContain('\u009b')
          expect(issue.remediation).not.toContain('\u009b')
        }
      })
    })
  })

  it('reports a problem in each of several machines and keeps the usable ones', () => {
    const reading = read(machines(machine({ label: 'a' }), machine({ label: 'b', platform: 'amiga' }), machine({ label: 'c' })))
    expect(reading.machines.map((one) => one.label)).toEqual(['a', 'c'])
    expect(reading.issues).toHaveLength(1)
  })

  it('never throws on what a hand edit can leave in the file', () => {
    for (const value of [
      undefined,
      0,
      '',
      true,
      { ci: { resources: { machines: [{ label: { label: 'x' }, commitment: { windows: [null, 3, {}] } }, [], null] } } },
      { ci: { resources: { github: [], local: [], machines: [{ commitment: [] }] } } }
    ]) {
      expect(() => read(value)).not.toThrow()
    }
  })
})

// #1420 (FR-CIP-006, DS-CIP-004) — what the onboarding of a machine records beside the caps: the time zone the windows are written in, the load per
// core above which no job starts, and the sites to protect with their response-time threshold. Each key is optional with a default equal to what held
// before it, the flat names shipped by #1415 stay, and a site is named by a label because its URL resolves to the machine.
describe('the commitment of a machine — a time zone, a load threshold and the sites to protect (#1420)', () => {
  const committed = (value: unknown) => read(machines(machine({ commitment: value })))
  const secret = 'value-that-must-not-be-echoed-0123456789'

  it('lists the keys of a commitment and of a protected site, the shipped flat names first and in the order the schema holds them', () => {
    expect(CI_COMMITMENT_KEYS).toEqual(['maxCores', 'maxMemoryGb', 'maxDiskGb', 'windows', 'timezone', 'lowPriority', 'maxLoadPerCore', 'protect', 'whenBusy'])
    expect(CI_PROTECT_KEYS).toEqual(['label', 'maxResponseMs'])
    // whenBusy (#1423, D9) is the last key added: what an executor does with a job when the machine is busy
    expect(CI_WHEN_BUSY).toEqual(['wait', 'next'])
    expect(CI_WHEN_BUSY_DEFAULT).toBe('wait')
  })

  it('reads a commitment with everything at once, and carries each new key as it was written', () => {
    const value = {
      maxCores: 4,
      maxMemoryGb: 8,
      maxDiskGb: 40,
      windows: [{ days: ['fri'], from: '20:00', to: '07:00' }],
      timezone: 'Europe/Paris',
      lowPriority: true,
      maxLoadPerCore: 0.7,
      protect: [
        { label: 'blog', maxResponseMs: 800 },
        { label: 'shop_2', maxResponseMs: 50 }
      ]
    }
    const reading = committed(value)
    expect(reading.issues).toEqual([])
    expect(reading.machines[0].commitment).toEqual(value)
  })

  it('reads each new key without the others, and a commitment with none of them as it was read before them', () => {
    expect(committed({ timezone: 'UTC' }).machines[0].commitment).toEqual({ timezone: 'UTC' })
    expect(committed({ maxLoadPerCore: 2 }).machines[0].commitment).toEqual({ maxLoadPerCore: 2 })
    expect(committed({ protect: [{ label: 'blog', maxResponseMs: 800 }] }).machines[0].commitment).toEqual({ protect: [{ label: 'blog', maxResponseMs: 800 }] })
    const before = { maxCores: 4, maxMemoryGb: 8, maxDiskGb: 40, windows: [{ days: ['mon', 'tue'], from: '20:00', to: '07:00' }], lowPriority: true }
    const reading = committed(before)
    expect(reading.issues).toEqual([])
    expect(reading.machines[0].commitment).toEqual(before)
    for (const key of ['timezone', 'maxLoadPerCore', 'protect']) expect(key in reading.machines[0].commitment!).toBe(false)
  })

  describe('a time zone', () => {
    it.each(['UTC', 'Europe/Paris', 'America/New_York', 'Asia/Kolkata', 'America/Argentina/Buenos_Aires', 'America/Port-au-Prince', 'Pacific/Auckland', 'US/Pacific', 'Etc/GMT+5'])(
      'is read as %s: a name in daily use is never dropped for being absent from a list of the runtime',
      (zone) => {
        expect(isTimeZone(zone)).toBe(true)
        expect(committed({ timezone: zone }).machines[0].commitment).toEqual({ timezone: zone })
      }
    )

    it.each([
      ['an empty name', ''],
      ['a name that is not a zone', 'Mars/Olympus_Mons'],
      ['a city with no region', 'Paris'],
      ['a name with a space', 'Europe/Paris '],
      ['a name that starts with a space', ' Europe/Paris'],
      ['a name that ends with a line break', 'Europe/Paris\n'],
      ['a name with an empty part', 'Europe//Paris'],
      ['a name that ends with a slash', 'Europe/'],
      ['a name that starts with a slash', '/Paris'],
      ['a name of four parts', 'America/Argentina/Buenos_Aires/Extra'],
      ['an offset', 'UTC+1'],
      ['an offset written as a zone', 'GMT+01:00'],
      ['a legacy name with digits in its first part', 'EST5EDT'],
      ['a name that only differs by its case', 'europe/paris'],
      ['a name in capitals', 'EUROPE/PARIS'],
      ['utc in lowercase', 'utc'],
      ['a name of 65 characters', `Europe/${'a'.repeat(58)}`],
      ['an address', '10.0.0.1'],
      ['a host name', 'ci.example.com'],
      ['a shell fragment', 'Europe/Paris;rm']
    ])('is refused when it is %s', (_name, zone) => {
      expect(isTimeZone(zone)).toBe(false)
      const reading = committed({ timezone: zone })
      expect(reading.machines).toEqual([])
      expect(reading.issues).toEqual([
        expect.objectContaining({
          path: 'ci.resources.machines[0].commitment.timezone',
          issue: expect.stringContaining('which is not an IANA time zone name such as Europe/Paris'),
          remediation: expect.stringContaining('the windows then follow the clock of the machine')
        })
      ])
    })

    it.each([[7], [null], [true], [['UTC']], [{ zone: 'UTC' }]])('is refused when it is %p, and drops the machine', (zone) => {
      expect(isTimeZone(zone)).toBe(false)
      const reading = committed({ timezone: zone })
      expect(reading.machines).toEqual([])
      expect(reading.issues[0].path).toBe('ci.resources.machines[0].commitment.timezone')
    })
  })

  describe('a load threshold', () => {
    it.each([0.01, 0.7, 1, 4, 16])('reads %s per core', (value) => {
      expect(committed({ maxLoadPerCore: value }).machines[0].commitment).toEqual({ maxLoadPerCore: value })
    })

    it.each([[0], [-1], [16.01], [100], ['0.7'], [null], [true], [Infinity], [[0.7]]])('drops a machine whose maxLoadPerCore is %p, never half-read', (value) => {
      const reading = committed({ maxCores: 2, maxLoadPerCore: value })
      expect(reading.machines).toEqual([])
      expect(reading.issues).toEqual([
        expect.objectContaining({
          path: 'ci.resources.machines[0].commitment.maxLoadPerCore',
          issue: expect.stringContaining('which is not a number above 0 and at most 16: this machine is not used')
        })
      ])
    })
  })

  describe('the sites to protect', () => {
    const sites = (...list: unknown[]) => committed({ protect: list })

    it('reads the sites in the order they are written, each with its label and its threshold, at the bounds', () => {
      const reading = sites({ label: 'b', maxResponseMs: 60000 }, { label: 'a', maxResponseMs: 50 }, { label: 'A1_b-c', maxResponseMs: 800 })
      expect(reading.issues).toEqual([])
      expect(reading.machines[0].commitment?.protect).toEqual([
        { label: 'b', maxResponseMs: 60000 },
        { label: 'a', maxResponseMs: 50 },
        { label: 'A1_b-c', maxResponseMs: 800 }
      ])
    })

    it.each([
      ['a list that is empty', []],
      ['a string', 'blog'],
      ['an object', { label: 'blog', maxResponseMs: 800 }],
      ['null', null],
      ['a number', 3]
    ])('drops a machine whose protect is %s', (_name, protect) => {
      const reading = committed({ protect })
      expect(reading.machines).toEqual([])
      expect(reading.issues).toEqual([
        expect.objectContaining({ path: 'ci.resources.machines[0].commitment.protect', issue: expect.stringContaining('which is not a list of at least one protected site: this machine is not used') })
      ])
    })

    it.each([
      ['a string', 'blog'],
      ['null', null],
      ['a number', 3],
      ['a list', []]
    ])('drops a machine with a protected site that is %s', (_name, site) => {
      const reading = sites({ label: 'ok', maxResponseMs: 800 }, site)
      expect(reading.machines).toEqual([])
      expect(reading.issues).toEqual([
        expect.objectContaining({ path: 'ci.resources.machines[0].commitment.protect[1]', issue: expect.stringContaining('which is not an object: this machine is not used') })
      ])
    })

    it.each(['blog.example.com', '10.0.0.1', 'https://blog.example.com', '12345', '', 'mon blog', 'blog--x', 'a'.repeat(33), 7, null])(
      'drops a machine with a site labelled %p, and says what a label is',
      (label) => {
        const reading = sites({ label, maxResponseMs: 800 })
        expect(reading.machines).toEqual([])
        expect(reading.issues).toHaveLength(1)
        expect(reading.issues[0].path).toBe('ci.resources.machines[0].commitment.protect[0].label')
        expect(reading.issues[0].issue).toContain('which is not a site label (at most 32 letters and digits, joined by one "_" or "-", and not only digits): this machine is not used')
        expect(reading.issues[0].remediation).toContain('A label never locates a site: no dot, no address.')
      }
    )

    it('drops a machine with a site that has no label, and one that names a site twice whatever the case', () => {
      const missing = sites({ maxResponseMs: 800 })
      expect(missing.machines).toEqual([])
      expect(missing.issues).toEqual([
        expect.objectContaining({ path: 'ci.resources.machines[0].commitment.protect[0].label', issue: expect.stringContaining('label is missing: this machine is not used') })
      ])
      const twice = sites({ label: 'blog', maxResponseMs: 800 }, { label: 'BLOG', maxResponseMs: 500 })
      expect(twice.machines).toEqual([])
      expect(twice.issues).toEqual([
        expect.objectContaining({
          path: 'ci.resources.machines[0].commitment.protect[1].label',
          issue: expect.stringContaining('which another protected site already has (labels are compared without regard to case)')
        })
      ])
    })

    it('lets two machines name a site of the same label: the sites of one machine are a list of their own', () => {
      const reading = read(
        machines(machine({ label: 'a', commitment: { protect: [{ label: 'blog', maxResponseMs: 800 }] } }), machine({ label: 'b', commitment: { protect: [{ label: 'blog', maxResponseMs: 500 }] } }))
      )
      expect(reading.issues).toEqual([])
      expect(reading.machines.map((one) => one.commitment?.protect)).toEqual([[{ label: 'blog', maxResponseMs: 800 }], [{ label: 'blog', maxResponseMs: 500 }]])
    })

    it.each([
      ['below the lower bound', 49],
      ['zero', 0],
      ['negative', -800],
      ['above the upper bound', 60001],
      ['a fraction', 800.5],
      ['a string', '800'],
      ['null', null],
      ['a boolean', true],
      ['infinite', Infinity]
    ])('drops a machine with a threshold that is %s', (_name, maxResponseMs) => {
      const reading = sites({ label: 'blog', maxResponseMs })
      expect(reading.machines).toEqual([])
      expect(reading.issues).toEqual([
        expect.objectContaining({
          path: 'ci.resources.machines[0].commitment.protect[0].maxResponseMs',
          issue: expect.stringContaining('which is not a whole number of milliseconds from 50 to 60000: this machine is not used')
        })
      ])
    })

    it('drops a machine with a site that has no threshold', () => {
      const reading = sites({ label: 'blog' })
      expect(reading.machines).toEqual([])
      expect(reading.issues[0].path).toBe('ci.resources.machines[0].commitment.protect[0].maxResponseMs')
    })

    // a site is named, never located: its URL resolves to the machine (NFR-CIP-001, the repository is public)
    it.each(['url', 'host', 'hostname', 'address', 'endpoint', 'healthCheck', 'path', 'token', 'user', 'password'])(
      'reports a protected site that carries %s: the key is named and its value never echoed, and the site is read without it',
      (key) => {
        const reading = sites({ label: 'blog', maxResponseMs: 800, [key]: secret })
        expect(reading.machines[0].commitment?.protect).toEqual([{ label: 'blog', maxResponseMs: 800 }])
        expect(reading.issues).toHaveLength(1)
        expect(reading.issues[0]).toEqual(
          expect.objectContaining({
            path: `ci.resources.machines[0].commitment.protect[0].${key}`,
            kind: 'key',
            issue: expect.stringContaining(
              `ci.resources.machines[0].commitment.protect[0] carries "${key}", which the manifest never holds (a protected site is named by a label with a threshold, it is not located): the key is ignored.`
            ),
            remediation: expect.stringContaining('resolves to the machine, so it stays on your computer, in the local configuration of this clone, never in the repository.')
          })
        )
        expect(JSON.stringify(reading)).not.toContain(secret)
      }
    )

    it('reports a key of a site that is dropped for another reason too, and keeps a control character of the key out of the message', () => {
      const reading = sites({ label: 'blog.example.com', maxResponseMs: 800, '\u009burl': secret })
      expect(reading.machines).toEqual([])
      // plainText turns the control character into a "?": the key is still named, and the path holds nothing a terminal would act on
      expect(reading.issues.map((issue) => issue.path).sort()).toEqual(['ci.resources.machines[0].commitment.protect[0].?url', 'ci.resources.machines[0].commitment.protect[0].label'].sort())
      for (const issue of reading.issues) {
        expect(JSON.stringify(issue)).not.toContain('\u009b')
        expect(JSON.stringify(issue)).not.toContain(secret)
      }
    })

    it('returns copies: the caller cannot change the manifest through the reading', () => {
      const protect = [{ label: 'blog', maxResponseMs: 800 }]
      const reading = read(machines(machine({ commitment: { protect } })))
      reading.machines[0].commitment!.protect![0].maxResponseMs = 1
      expect(protect).toEqual([{ label: 'blog', maxResponseMs: 800 }])
    })
  })

  // #1423 (D9): what an executor does with a job when the machine is busy. Optional, and absent is `wait`, which is what held before the key
  describe('whenBusy: what an executor does with a job when the machine is busy (#1423)', () => {
    it.each(['wait', 'next'])('reads %s as it was written', (value) => {
      const reading = committed({ maxCores: 2, whenBusy: value })
      expect(reading.machines[0].commitment).toEqual({ maxCores: 2, whenBusy: value })
      expect(reading.issues).toEqual([])
    })

    it('reads a commitment without it as before: the key is not added, and absent means wait', () => {
      const reading = committed({ maxCores: 2 })
      expect(reading.machines[0].commitment).toEqual({ maxCores: 2 })
      expect(reading.machines[0].commitment).not.toHaveProperty('whenBusy')
    })

    it.each([['later'], ['Wait'], [true], [1], [null], [['wait']], [{ when: 'wait' }], ['']])('drops the machine whole for %p, and says which two values hold', (value) => {
      const reading = committed({ maxCores: 2, whenBusy: value })
      expect(reading.machines).toEqual([])
      expect(reading.issues).toHaveLength(1)
      // a value that does not hold is a plain issue (neither a key nor a state), which blocks `sf ci policy set` as the other values of a commitment do
      expect(reading.issues[0]).toEqual({
        path: 'ci.resources.machines[0].commitment.whenBusy',
        issue: expect.stringContaining('which is not wait or next'),
        remediation: expect.stringContaining('wait (the default) or next')
      })
    })

    it('says what a commitment that does not hold costs: the machine is not used at all, and never with the part of it that holds', () => {
      const reading = committed({ maxCores: 2, whenBusy: 'later' })
      expect(reading.issues[0].issue).toBe(
        'ci.resources.machines[0].commitment.whenBusy is "later", which is not wait or next: this machine is not used at all until its commitment holds, and is never lent with only the part of it that does.'
      )
      expect(reading.issues[0].remediation).toBe(
        'Set ci.resources.machines[0].commitment.whenBusy to wait (the default) or next in .saasfoundry.json, or remove it (the machine then waits when busy, as it did before the key existed).'
      )
      // the same words for any value of a commitment that does not hold
      expect(committed({ maxCores: 0 }).issues[0].issue).toMatch(/: this machine is not used at all until its commitment holds, and is never lent with only the part of it that does\.$/)
      expect(committed({ windows: [] }).issues[0].issue).toMatch(/never lent with only the part of it that does\.$/)
      expect(committed({ protect: [] }).issues[0].issue).toMatch(/never lent with only the part of it that does\.$/)
    })

    it('keeps the key on a machine registered as a runner, and says that nothing reads it, without refusing the machine', () => {
      const reading = read(machines(machine({ via: 'runner', platform: 'linux', commitment: { maxCores: 2, whenBusy: 'next' } })))
      expect(reading.machines[0].commitment).toEqual({ maxCores: 2, whenBusy: 'next' })
      expect(reading.issues).toEqual([
        expect.objectContaining({
          path: 'ci.resources.machines[0].commitment.whenBusy',
          kind: 'state',
          issue: expect.stringContaining('self-hosted runner, which GitHub queues and no executor reschedules: it is ignored')
        })
      ])
    })

    it('says nothing on a machine an executor drives, whether the via is written or left to its default', () => {
      for (const via of [{ via: 'executor' }, {}]) {
        expect(read(machines(machine({ ...via, commitment: { whenBusy: 'next' } }))).issues).toEqual([])
      }
    })

    it('never takes a value for an address: the one that does not hold is cut and printed plain', () => {
      const reading = committed({ whenBusy: `${secret}\u001b[31m` })
      expect(reading.machines).toEqual([])
      expect(JSON.stringify(reading.issues)).not.toContain('\u001b')
    })
  })

  it('reports a problem in the new keys of each of several machines and keeps the usable ones', () => {
    const reading = read(
      machines(
        machine({ label: 'a', commitment: { timezone: 'Europe/Paris' } }),
        machine({ label: 'b', commitment: { timezone: 'Nowhere/Land' } }),
        machine({ label: 'c', commitment: { maxLoadPerCore: 0 } }),
        machine({ label: 'd', commitment: { protect: [{ label: 'blog', maxResponseMs: 800 }] } })
      )
    )
    expect(reading.machines.map((one) => one.label)).toEqual(['a', 'd'])
    expect(reading.issues.map((issue) => issue.path)).toEqual(['ci.resources.machines[1].commitment.timezone', 'ci.resources.machines[2].commitment.maxLoadPerCore'])
  })

  it('never throws on what a hand edit can leave in the new keys', () => {
    for (const commitment of [
      { timezone: { a: 1 }, maxLoadPerCore: [], protect: [null, 3, {}, [], { label: {}, maxResponseMs: {} }] },
      { protect: [{ label: 'a', maxResponseMs: 800, '\u0000': 1 }] },
      { timezone: 'Europe/Paris', maxLoadPerCore: 0.5, protect: 'x' }
    ]) {
      expect(() => committed(commitment)).not.toThrow()
    }
  })
})

// #1420: a window belongs to the day it opens. The rule is the one the runner's gate, an executor and the views share, so it is pinned here once.
describe('a window belongs to the day it opens (#1420)', () => {
  const window = (days: CiDay[], from: string, to: string): CiWindow => ({ days, from, to })
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3))
  const covers = (windows: CiWindow[] | undefined, day: CiDay, time: string) => windowCovers(windows, day, minutes(time))

  describe('fri 20:00-07:00, which crosses midnight', () => {
    const friday = [window(['fri'], '20:00', '07:00')]

    it.each([
      ['fri', '20:00', true],
      ['fri', '23:59', true],
      ['sat', '00:00', true],
      ['sat', '03:00', true],
      ['sat', '06:59', true]
    ] as const)('covers %s %s: the window opened on Friday', (day, time, expected) => {
      expect(covers(friday, day, time)).toBe(expected)
    })

    it.each([
      ['fri', '19:59'],
      ['fri', '03:00'],
      ['fri', '00:00'],
      ['sat', '07:00'],
      ['sat', '12:00'],
      ['sat', '20:30'],
      ['sun', '03:00'],
      ['thu', '23:00'],
      ['thu', '03:00']
    ] as const)('does not cover %s %s: Friday morning is not the Thursday window, and Saturday night opens nothing', (day, time) => {
      expect(covers(friday, day, time)).toBe(false)
    })
  })

  it('opens on the day it is listed for, whatever the next day lists: sat 20:00-07:00 does not cover Saturday 03:00', () => {
    const saturday = [window(['sat'], '20:00', '07:00')]
    expect(covers(saturday, 'sat', '03:00')).toBe(false)
    expect(covers(saturday, 'sat', '21:00')).toBe(true)
    expect(covers(saturday, 'sun', '03:00')).toBe(true)
  })

  it('crosses the end of the week: sun 22:00-06:00 covers Monday 05:00, and mon 22:00-06:00 does not', () => {
    expect(covers([window(['sun'], '22:00', '06:00')], 'mon', '05:00')).toBe(true)
    expect(covers([window(['sun'], '22:00', '06:00')], 'sun', '05:00')).toBe(false)
    expect(covers([window(['mon'], '22:00', '06:00')], 'mon', '05:00')).toBe(false)
    expect(covers([window(['mon'], '22:00', '06:00')], 'tue', '05:00')).toBe(true)
  })

  it('keeps a window that does not cross midnight on its own day, `from` inside and `to` outside', () => {
    const office = [window(['mon', 'tue'], '08:00', '12:00')]
    expect(covers(office, 'mon', '08:00')).toBe(true)
    expect(covers(office, 'mon', '11:59')).toBe(true)
    expect(covers(office, 'mon', '12:00')).toBe(false)
    expect(covers(office, 'mon', '07:59')).toBe(false)
    expect(covers(office, 'wed', '09:00')).toBe(false)
    expect(covers(office, 'tue', '23:00')).toBe(false)
  })

  it('takes the union of several windows', () => {
    const windows = [window(['mon', 'tue', 'wed', 'thu', 'fri'], '20:00', '07:00'), window(['sat', 'sun'], '00:00', '23:59')]
    expect(covers(windows, 'sat', '12:00')).toBe(true)
    expect(covers(windows, 'mon', '03:00')).toBe(false)
    expect(covers(windows, 'tue', '03:00')).toBe(true)
    expect(covers(windows, 'sat', '03:00')).toBe(true)
    expect(covers(windows, 'wed', '12:00')).toBe(false)
  })

  it('covers every moment of the week for a window of every day that crosses midnight, and any moment when there is no window', () => {
    const always = [window(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], '22:00', '06:00')]
    for (const day of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const) {
      expect(covers(always, day, '23:00')).toBe(true)
      expect(covers(always, day, '03:00')).toBe(true)
      expect(covers(always, day, '12:00')).toBe(false)
    }
    expect(covers(undefined, 'wed', '12:00')).toBe(true)
  })

  it('reads the windows that the reader returns', () => {
    const [lent] = read(machines(machine({ commitment: { windows: [{ days: ['fri'], from: '20:00', to: '07:00' }] } }))).machines
    expect(windowCovers(lent.commitment?.windows, 'sat', 3 * 60)).toBe(true)
    expect(windowCovers(lent.commitment?.windows, 'fri', 3 * 60)).toBe(false)
  })
})
