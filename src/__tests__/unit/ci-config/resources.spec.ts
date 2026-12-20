import {
  CI_MACHINE_KEYS,
  CI_MACHINE_LABEL_MAX_LENGTH,
  CI_MACHINE_LABEL_PATTERN,
  CI_MACHINE_VIAS,
  CI_MACHINE_VIA_DEFAULT,
  CI_RESERVED_RESOURCE_IDS,
  CI_RESOURCE_GITHUB,
  CI_RESOURCE_LOCAL,
  declaredResourceIds,
  isMachineLabel,
  isReservedResourceId,
  readCiResources
} from '../../../ci/resources'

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
