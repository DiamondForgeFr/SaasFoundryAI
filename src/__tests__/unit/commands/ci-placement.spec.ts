import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readCiPlacement } from '../../../ci/placement'
import { CiPlacementError } from '../../../ci/placement-record'
import { prReadyGateSummary, resolvePrReadyGate } from '../../../ci/pr-ready-gate'
import { issueLines, machineText, placementJson, placementLines, policyJson, previewLines, resourcesJsonView, resourcesLines } from '../../../ci/placement-view'
import { setCiPolicy, type PolicySetDeps, type PolicySetOptions } from '../../../ci/policy-set'

// #1415 (FR-CIP-001, AC-1, AC-2) — what `sf ci placement`, `sf ci resources list` and `sf ci policy set` print, and the paths of the validation:
// `--yes`, the prompt, `--dry-run`, and the refusal without a terminal. The terminal, the prompt and the output are injected.

const base = { version: '1.6.0', structure: 'cli', projectName: 'p' }
const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: true, ...extra })
const DEFAULT_CI = { resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' } }

const FORK_RULE = 'a pull request from a fork of a public repository runs code from outside the project, so it runs on GitHub-hosted runners only'

describe('sf ci placement — the text', () => {
  // the repository was not read, so the fork rule treats it as public: the pull requests from a fork stay on GitHub (#1416)
  it('prints, for each kind of work, the resource it runs on and why, and says nothing is recorded when nothing is', () => {
    expect(placementLines(readCiPlacement(base)).join('\n')).toBe(
      [
        'CI placement (policy: fixed, default placement; the default, nothing is recorded in .saasfoundry.json)',
        '',
        '  agent tests while coding  local   default: as before the placement existed',
        '  pull-request-ready check  local   default: as before the placement existed',
        `    from a fork             github  constraint: fork-pr-public: ${FORK_RULE}, visibility not read: treated as public; moved from local`,
        '  nightly full suites       github  default: as before the placement existed',
        '  release builds            github  default: as before the placement existed',
        '',
        'Resources: github, local (this computer)',
        'Overflow: none declared (the jobs stay where the placement puts them)'
      ].join('\n')
    )
  })

  it('shows no row for a fork when the repository is known not to be public, and none when the check already runs on GitHub', () => {
    const lines = (ci: unknown, visibility?: 'public' | 'private' | 'internal') =>
      placementLines(readCiPlacement({ ...base, ci }, { context: { visibility } })).filter((line) => line.includes('from a fork'))
    expect(lines(DEFAULT_CI, 'private')).toEqual([])
    expect(lines(DEFAULT_CI, 'internal')).toEqual([])
    expect(lines({ ...DEFAULT_CI, placement: { ...DEFAULT_CI.placement, prReady: 'github' } }, 'public')).toEqual([])
    expect(lines(DEFAULT_CI, 'public')).toEqual([`    from a fork             github  constraint: fork-pr-public: ${FORK_RULE}; moved from local`])
  })

  it('says where the repository stands and what this computer is, when it was read', () => {
    const reading = readCiPlacement(base, { context: { visibility: 'public', localPlatform: { platform: 'macos', arch: 'arm64' } } })
    const lines = placementLines(reading, undefined, { visibility: 'public', source: 'github', localPlatform: { platform: 'macos', arch: 'arm64' } })
    expect(lines).toContain('Resources: github, local (this computer, macos arm64)')
    expect(lines).toContain('Repository: public (read from GitHub)')
    const unread = placementLines(readCiPlacement(base), undefined, { source: 'unknown' })
    expect(unread).toContain('Repository: visibility not read (treated as public for fork pull requests)')
    expect(placementLines(readCiPlacement(base))).not.toContainEqual(expect.stringContaining('Repository:'))
  })

  it('lists what each kind needs, only when one does, and GitHub as a place for the secrets', () => {
    const ci = {
      resources: { github: { plan: 'free', trusted: true }, machines: [machine()] },
      needs: { release: { secrets: true, platform: 'macos', arch: 'arm64' }, nightly: { platform: 'linux' } }
    }
    const lines = placementLines(readCiPlacement({ ...base, ci }))
    expect(lines).toContain('Resources: github (plan free, trusted), local (this computer), mac-mini (macos arm64, trusted)')
    expect(lines).toContain('Needs: nightly full suites: linux; release builds: secrets, macos, arm64')
    expect(placementLines(readCiPlacement(base)).filter((line) => line.startsWith('Needs:'))).toEqual([])
  })

  it('names the constraint that moved a kind, and shows a kind no resource can take as none, with the reason', () => {
    const ci = {
      resources: { machines: [machine({ label: 'mac-mini', trusted: false }), machine({ label: 'mac-studio' })] },
      needs: { release: { secrets: true, platform: 'macos' } },
      policy: { mode: 'fixed', resource: 'mac-mini' },
      placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-studio' }
    }
    const lines = placementLines(readCiPlacement({ ...base, ci }, { context: { visibility: 'public' } }))
    expect(lines).toContain('  release builds            mac-studio  constraint: secrets-trusted: this work needs secrets, and mac-mini is not trusted; moved from mac-mini')
    expect(lines).toContain('  agent tests while coding  mac-mini    policy: fixed on mac-mini')
    const unplaced = placementLines(
      readCiPlacement({
        ...base,
        ci: { ...ci, resources: { machines: [machine({ label: 'mac-mini', trusted: false })] }, placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-mini' } }
      })
    )
    expect(unplaced.find((line) => line.includes('release builds'))).toBe(
      '  release builds            none      unplaced: secrets-trusted: this work needs secrets, and mac-mini is not trusted; no declared resource is trusted and macos'
    )
  })

  it('says recorded, and shows the policy as its reason, once a policy chose a resource', () => {
    const ci = { ...DEFAULT_CI, policy: { mode: 'fixed', resource: 'github' }, placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' } }
    const lines = placementLines(readCiPlacement({ ...base, ci }))
    expect(lines[0]).toBe('CI placement (policy: fixed on github; recorded in .saasfoundry.json)')
    expect(lines[2]).toBe('  agent tests while coding  github  policy: fixed on github')
  })

  it('shows the pull-request-ready gate beside that kind, and only that kind', () => {
    const lines = placementLines(readCiPlacement(base), '2 statuses from workflow.localCi.requiredStatuses')
    expect(lines.filter((line) => line.includes('(gate: '))).toEqual([
      '  pull-request-ready check  local   default: as before the placement existed (gate: 2 statuses from workflow.localCi.requiredStatuses)'
    ])
  })

  it('lists the resources with what each machine is, and the overflow', () => {
    const ci = { resources: { github: { plan: 'free' }, machines: [machine({ commitment: { maxCores: 4 } })] }, overflow: { to: 'mac-mini', when: 'loaded' } }
    const lines = placementLines(readCiPlacement({ ...base, ci }))
    expect(lines).toContain('Resources: github (plan free), local (this computer), mac-mini (macos arm64, trusted, 4 cores at most)')
    expect(lines).toContain('Overflow: when this computer is loaded, the work of this computer may run on mac-mini (ci.overflow)')
  })

  it('shows a kind on a machine, and a kind no resource can take as none', () => {
    const ci = { resources: { machines: [machine()] }, placement: { nightly: 'mac-mini' } }
    const reading = readCiPlacement({ ...base, ci })
    expect(placementLines(reading).find((line) => line.includes('nightly'))).toBe('  nightly full suites       mac-mini  policy: recorded in ci.placement')
    const unplaced = {
      ...reading,
      kinds: reading.kinds.map((placed) => (placed.kind === 'release' ? { ...placed, resource: null, reason: { type: 'unplaced' as const, detail: 'no resource is trusted' } } : placed))
    }
    expect(placementLines(unplaced).find((line) => line.includes('release'))).toContain('none')
    expect(placementLines(unplaced).find((line) => line.includes('release'))).toContain('unplaced: no resource is trusted')
  })

  it('prints each issue with its remediation, as sf ci queue status does', () => {
    const reading = readCiPlacement({ ...base, ci: { placement: { prReady: 'mac-mini' } } })
    const lines = issueLines(reading.issues)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^ {2}ci\.placement\.prReady is "mac-mini", which is not a declared resource .* Set ci\.placement\.prReady to github or local/)
  })

  it('describes a machine on one line: platform, trust, and what its owner commits', () => {
    expect(machineText({ label: 'a', platform: 'linux', trusted: false })).toBe('linux, not trusted')
    expect(
      machineText({
        label: 'a',
        platform: 'macos',
        arch: 'arm64',
        trusted: true,
        commitment: {
          maxCores: 1,
          maxMemoryGb: 8,
          maxDiskGb: 40,
          lowPriority: true,
          windows: [
            { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' },
            { days: ['sat', 'sun'], from: '00:00', to: '23:59' }
          ]
        }
      })
    ).toBe('macos arm64, trusted, 1 core at most, 8 GB memory at most, 40 GB disk at most, only mon-fri 20:00-07:00 and sat,sun 00:00-23:59, low priority')
  })

  // #1420: a commitment that holds none of the new keys prints as it always did; the keys it adds are shown by what they say, and the sites by label
  describe('a commitment with a time zone, a load threshold and sites to protect', () => {
    const windows = [{ days: ['mon' as const, 'tue' as const, 'wed' as const, 'thu' as const, 'fri' as const], from: '20:00', to: '07:00' }]
    const lent = (commitment: Record<string, unknown>) => ({ label: 'a', platform: 'linux' as const, trusted: false, commitment })

    it('states the time zone beside the windows it belongs to, and on its own when there is no window', () => {
      expect(machineText(lent({ windows, timezone: 'Europe/Paris' }))).toBe('linux, not trusted, only mon-fri 20:00-07:00 (Europe/Paris)')
      expect(machineText(lent({ timezone: 'UTC' }))).toBe('linux, not trusted, time zone UTC')
    })

    it('states the load threshold per core', () => {
      expect(machineText(lent({ maxLoadPerCore: 0.7 }))).toBe('linux, not trusted, no job above a load of 0.7 per core')
    })

    it('shows each protected site by its label and its threshold, and never an address', () => {
      expect(machineText(lent({ protect: [{ label: 'blog', maxResponseMs: 800 }] }))).toBe('linux, not trusted, protects blog (under 800 ms)')
      expect(
        machineText(
          lent({
            protect: [
              { label: 'blog', maxResponseMs: 800 },
              { label: 'shop', maxResponseMs: 500 }
            ]
          })
        )
      ).toBe('linux, not trusted, protects blog (under 800 ms) and shop (under 500 ms)')
    })

    it('puts the caps first and the new keys after what a commitment said before them', () => {
      expect(
        machineText({
          label: 'a',
          platform: 'macos',
          arch: 'arm64',
          trusted: true,
          commitment: {
            maxCores: 2,
            windows: [{ days: ['sat'], from: '08:00', to: '10:00' }],
            timezone: 'Europe/Paris',
            lowPriority: true,
            maxLoadPerCore: 1,
            protect: [{ label: 'blog', maxResponseMs: 800 }]
          }
        })
      ).toBe('macos arm64, trusted, 2 cores at most, only sat 08:00-10:00 (Europe/Paris), low priority, no job above a load of 1 per core, protects blog (under 800 ms)')
    })

    it('lists such a machine in sf ci resources list and in the resources line of sf ci placement', () => {
      const ci = { resources: { machines: [machine({ commitment: { timezone: 'Europe/Paris', maxLoadPerCore: 0.7, protect: [{ label: 'blog', maxResponseMs: 800 }] } })] } }
      const expected = 'macos arm64, trusted, time zone Europe/Paris, no job above a load of 0.7 per core, protects blog (under 800 ms)'
      expect(resourcesLines(readCiPlacement({ ...base, ci }).resources)).toContain(`  mac-mini      ${expected}`)
      expect(placementLines(readCiPlacement({ ...base, ci }))).toContain(`Resources: github, local (this computer), mac-mini (${expected})`)
    })
  })
})

describe('sf ci placement --json', () => {
  it('is versioned, and carries the policy, the resources, the needs, what the constraints were read against, each kind with its reason, the pull requests from a fork, the overflow and the issues', () => {
    const json = placementJson(readCiPlacement({ ...base, ci: { ...DEFAULT_CI, overflow: { to: 'github', when: 'loaded' } } }, { context: { visibility: 'private' } }), {
      visibility: 'private',
      source: 'github',
      localPlatform: { platform: 'linux', arch: 'x64' }
    })
    expect(json).toEqual({
      placementVersion: 1,
      source: 'manifest',
      policy: { mode: 'fixed' },
      resources: { github: {}, local: {}, machines: [] },
      machineViews: [],
      needs: {},
      context: { visibility: 'private', visibilitySource: 'github', localPlatform: { platform: 'linux', arch: 'x64' } },
      forkPullRequests: null,
      kinds: [
        { kind: 'agentTests', label: 'agent tests while coding', resource: 'local', reason: { type: 'default', detail: 'as before the placement existed' }, allowed: ['github'] },
        { kind: 'prReady', label: 'pull-request-ready check', resource: 'local', reason: { type: 'default', detail: 'as before the placement existed' }, allowed: ['github'] },
        { kind: 'nightly', label: 'nightly full suites', resource: 'github', reason: { type: 'default', detail: 'as before the placement existed' }, allowed: ['github'] },
        { kind: 'release', label: 'release builds', resource: 'github', reason: { type: 'default', detail: 'as before the placement existed' }, allowed: ['github'] }
      ],
      overflow: { to: 'github', when: 'loaded' },
      issues: []
    })
  })

  it('says where the pull requests from a fork run, a kind that no resource can take as a null resource, and that the repository was not read', () => {
    const ci = {
      resources: { machines: [machine({ trusted: false })] },
      needs: { release: { secrets: true } },
      policy: { mode: 'fixed', resource: 'mac-mini' },
      placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-mini' }
    }
    const json = placementJson(readCiPlacement({ ...base, ci }), { source: 'unknown' }) as {
      needs: unknown
      context: unknown
      forkPullRequests: unknown
      kinds: { kind: string; resource: string | null; reason: { type: string } }[]
      issues: { path: string; kind?: string }[]
    }
    expect(json.needs).toEqual({ release: { secrets: true } })
    expect(json.context).toEqual({ visibility: null, visibilitySource: 'unknown', localPlatform: null })
    expect(json.forkPullRequests).toEqual({
      kind: 'prReady',
      label: 'from a fork',
      resource: 'github',
      reason: { type: 'constraint', detail: `fork-pr-public: ${FORK_RULE}, visibility not read: treated as public; moved from mac-mini` },
      allowed: ['github']
    })
    // a kind no resource can take accepts none: the list is what the constraints accept, never a wish
    expect(json.kinds.find((one) => one.kind === 'release')).toMatchObject({ resource: null, reason: { type: 'unplaced' }, allowed: [] })
    expect(json.issues.filter((issue) => issue.kind === 'state').map((issue) => issue.path)).toEqual(['ci.placement.release'])
  })

  it('says default as its source and null as its overflow when nothing is recorded, and lists the issues', () => {
    const json = placementJson(readCiPlacement({ ...base, ci: { overflow: 'github' } })) as { source: string; overflow: unknown; issues: { path: string }[] }
    expect(json.source).toBe('default')
    expect(json.overflow).toBeNull()
    expect(json.issues.map((issue) => issue.path)).toEqual(['ci.overflow'])
  })

  // #1425 (AC-3): the text prints the gate beside the pull-request-ready check, so the JSON carries it too, with the same line: nothing is derived by who reads it
  it('carries the gate of the pull-request-ready check, with the line the text prints', () => {
    const manifest = { ...base, ci: { ...DEFAULT_CI, placement: { ...DEFAULT_CI.placement, prReady: 'github' } } }
    const reading = readCiPlacement(manifest, { context: { visibility: 'private' } })
    const gate = resolvePrReadyGate('/nowhere', manifest, reading)

    const json = placementJson(reading, undefined, gate) as { gate: { resource: string; mode: string; summary: string } }

    expect(json.gate).toEqual({ ...gate, summary: prReadyGateSummary(gate) })
    expect(json.gate.mode).toBe('forge')
    expect(placementLines(reading, json.gate.summary).join('\n')).toContain(`(gate: ${json.gate.summary})`)
    // a reader checks the version before anything else: it comes first, whatever the JSON carries beside it
    expect(Object.keys(json)[0]).toBe('placementVersion')
  })

  // #1425: what an interface shows of a machine without knowing the defaults, the same as `sf ci resources list --json`
  it('carries the views of the machines, as the resources list does', () => {
    const resources = { machines: [machine({ label: 'box', platform: 'linux' }), machine({ label: 'runner-box', platform: 'linux', via: 'runner' })] }
    const reading = readCiPlacement({ ...base, ci: { resources } })

    const views = (placementJson(reading) as { machineViews: unknown }).machineViews

    expect(views).toEqual((resourcesJsonView(reading.resources) as { machineViews: unknown }).machineViews)
    expect(views).toMatchObject([
      { label: 'box', via: 'executor', whenBusy: 'wait' },
      { label: 'runner-box', via: 'runner', whenBusy: null }
    ])
  })
})

describe('sf ci resources list', () => {
  it('lists GitHub, this computer and each machine, and says nobody is lent when none is', () => {
    expect(resourcesLines(readCiPlacement(base).resources)).toEqual([
      'CI resources (the default, nothing is recorded in .saasfoundry.json)',
      '',
      "  github        the repository's own runners (plan not stated)",
      '  local         this computer, whichever one drives the ticket',
      '',
      'No machine is lent to the CI.'
    ])
  })

  it('shows the plan and the machines, and the JSON is versioned', () => {
    const resources = readCiPlacement({ ...base, ci: { resources: { github: { plan: 'team' }, machines: [machine({ label: 'box', platform: 'linux', trusted: false })] } } }).resources
    const lines = resourcesLines(resources)
    expect(lines[0]).toBe('CI resources (recorded in .saasfoundry.json)')
    expect(lines).toContain("  github        the repository's own runners (plan team)")
    expect(lines).toContain('  box           linux arm64, not trusted')
    expect(resourcesJsonView(resources)).toEqual({
      resourcesVersion: 1,
      source: 'manifest',
      github: { plan: 'team' },
      local: {},
      machines: [{ label: 'box', platform: 'linux', arch: 'arm64', trusted: false }],
      machineViews: [{ label: 'box', via: 'executor', whenBusy: 'wait', summary: 'linux arm64, not trusted' }],
      issues: []
    })
  })

  // #1425 (AC-3): an interface shows a machine without knowing the defaults: how it is driven and what it does when busy are said, and the line the text prints
  it('says for each machine how it is driven, what it does when busy and the line the text prints, so that nothing has to be derived', () => {
    const resources = readCiPlacement({
      ...base,
      ci: {
        resources: {
          machines: [machine({ label: 'build-box', platform: 'linux', trusted: false, via: 'runner' }), machine({ label: 'mac-mini', commitment: { maxCores: 2, whenBusy: 'next' } })]
        }
      }
    }).resources
    const json = resourcesJsonView(resources) as { machineViews: Array<{ label: string; via: string; whenBusy: string | null; summary: string }> }

    expect(json.machineViews.map(({ label, via, whenBusy }) => ({ label, via, whenBusy }))).toEqual([
      // a runner is queued by GitHub: no executor reschedules its jobs, so it has no behaviour when busy
      { label: 'build-box', via: 'runner', whenBusy: null },
      { label: 'mac-mini', via: 'executor', whenBusy: 'next' }
    ])
    for (const view of json.machineViews) expect(resourcesLines(resources).join('\n')).toContain(view.summary)
  })

  // #1420: an executor reads the commitment from this JSON, so a key the reader holds reaches it as it was recorded, labels and thresholds only
  it('carries the time zone, the load threshold and the protected sites to an executor as recorded, in the same version, and no address', () => {
    const commitment = {
      maxCores: 2,
      windows: [{ days: ['fri'], from: '20:00', to: '07:00' }],
      timezone: 'Europe/Paris',
      lowPriority: true,
      maxLoadPerCore: 0.7,
      protect: [{ label: 'blog', maxResponseMs: 800 }]
    }
    const resources = readCiPlacement({ ...base, ci: { resources: { machines: [machine({ commitment })] } } }).resources
    const json = resourcesJsonView(resources) as { resourcesVersion: number; machines: Array<{ commitment: unknown }>; issues: unknown[] }
    expect(json.resourcesVersion).toBe(1)
    expect(json.issues).toEqual([])
    expect(json.machines[0].commitment).toEqual(commitment)
    expect(JSON.stringify(json)).not.toMatch(/https?:|\.example|host|url/i)
  })

  it('reads a site address that someone wrote by hand as an issue by its key, and the JSON still carries the label and the threshold only', () => {
    const resources = readCiPlacement({
      ...base,
      ci: { resources: { machines: [machine({ commitment: { protect: [{ label: 'blog', maxResponseMs: 800, url: 'https://blog.invalid/secret-path' }] } })] } }
    }).resources
    const json = JSON.stringify(resourcesJsonView(resources))
    expect(json).toContain('"protect":[{"label":"blog","maxResponseMs":800}]')
    expect(json).toContain('ci.resources.machines[0].commitment.protect[0].url')
    expect(json).not.toContain('secret-path')
    expect(issueLines(resources.issues).join('\n')).not.toContain('secret-path')
  })
})

describe('sf ci policy set', () => {
  let root: string
  let output: string[]
  let errors: string[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-ci-policy-'))
    output = []
    errors = []
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const manifestPath = () => join(root, '.saasfoundry.json')
  const writeManifest = (value: unknown) => writeFile(manifestPath(), `${JSON.stringify(value, null, 2)}\n`)
  const manifestText = () => readFile(manifestPath(), 'utf8')
  const manifest = async () => JSON.parse(await manifestText()) as { ci?: Record<string, unknown> }

  const deps = (interactive: boolean, answer = true): PolicySetDeps & { asked: string[] } => {
    const asked: string[] = []
    return {
      interactive,
      asked,
      confirm: async (message) => {
        asked.push(message)
        return answer
      },
      out: (text) => output.push(text),
      err: (text) => errors.push(text)
    }
  }
  const set = (resource: string | undefined, options: PolicySetOptions, dependencies: PolicySetDeps, mode = 'fixed') => setCiPolicy({ root, mode, resource, options }, dependencies)
  const refusal = async (promise: Promise<unknown>): Promise<CiPlacementError> => {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(CiPlacementError)
    return error as CiPlacementError
  }

  const PREVIEW_ON_GITHUB = [
    'Policy: fixed on github (was: fixed, default placement)',
    '',
    '  agent tests while coding  local   -> github',
    '  pull-request-ready check  local   -> github',
    '  nightly full suites       github     (unchanged)',
    '  release builds            github     (unchanged)',
    '',
    'Writes ci.policy and ci.placement in .saasfoundry.json.'
  ].join('\n')

  it('shows the placement and writes it on --yes: the validation is the flag', async () => {
    await writeManifest({ ...base, manifestVersion: 5, ci: DEFAULT_CI })
    expect(await set('github', { yes: true }, deps(false))).toBe('written')
    expect(output).toEqual([PREVIEW_ON_GITHUB, 'Recorded in .saasfoundry.json.'])
    expect((await manifest()).ci).toEqual({
      resources: { github: {}, local: {} },
      policy: { mode: 'fixed', resource: 'github' },
      placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' }
    })
  })

  it('asks at a terminal, and writes only on yes', async () => {
    await writeManifest({ ...base, ci: DEFAULT_CI })
    const yes = deps(true, true)
    expect(await set('local', {}, yes)).toBe('written')
    expect(yes.asked).toEqual(['Record this placement in .saasfoundry.json?'])
    expect((await manifest()).ci?.policy).toEqual({ mode: 'fixed', resource: 'local' })
  })

  it('writes nothing on no, and says so', async () => {
    await writeManifest({ ...base, ci: DEFAULT_CI })
    const before = await manifestText()
    const no = deps(true, false)
    expect(await set('github', {}, no)).toBe('declined')
    expect(output[output.length - 1]).toBe('Nothing written.')
    expect(await manifestText()).toBe(before)
  })

  it('shows the placement and writes nothing on --dry-run, even with --yes, at a terminal or not', async () => {
    await writeManifest({ ...base, ci: DEFAULT_CI })
    const before = await manifestText()
    for (const interactive of [true, false]) {
      output.length = 0
      const dependencies = deps(interactive)
      expect(await set('github', { dryRun: true, yes: true }, dependencies)).toBe('previewed')
      expect(output).toEqual([PREVIEW_ON_GITHUB])
      expect(dependencies.asked).toEqual([])
    }
    expect(await manifestText()).toBe(before)
  })

  it('refuses without a terminal and without --yes (exit 2), after showing the placement, and writes nothing', async () => {
    await writeManifest({ ...base, ci: DEFAULT_CI })
    const before = await manifestText()
    const error = await refusal(set('github', {}, deps(false)))
    expect(error.exitCode).toBe(2)
    expect(error.message).toBe('not written: the developer validates the placement above.')
    expect(error.remediation).toContain('run it again with --yes')
    expect(output).toEqual([PREVIEW_ON_GITHUB])
    expect(await manifestText()).toBe(before)
  })

  it('says it is already the placement, and leaves the file as it is', async () => {
    const ci = { ...DEFAULT_CI, policy: { mode: 'fixed', resource: 'github' }, placement: { agentTests: 'github', prReady: 'github', nightly: 'github', release: 'github' } }
    await writeManifest({ ...base, ci })
    const before = await manifestText()
    expect(await set('github', { yes: true }, deps(false))).toBe('unchanged')
    expect(output).toEqual(['Already the placement; .saasfoundry.json is unchanged.'])
    expect(await manifestText()).toBe(before)
  })

  it('still writes when no kind moves but the policy had no resource: the choice is recorded', async () => {
    await writeManifest({ ...base, ci: { ...DEFAULT_CI, placement: { agentTests: 'local', prReady: 'local', nightly: 'local', release: 'local' } } })
    expect(await set('local', { yes: true }, deps(false))).toBe('written')
    expect(output[0]).toContain('(unchanged)')
    expect((await manifest()).ci?.policy).toEqual({ mode: 'fixed', resource: 'local' })
  })

  it('writes a project that has no ci block yet, with the default resources, so that migration 005 leaves it alone', async () => {
    await writeManifest({ ...base, manifestVersion: 4 })
    await set('github', { yes: true }, deps(false))
    const written = await manifest()
    expect(written.ci?.resources).toEqual({ github: {}, local: {} })
    expect(written.ci?.policy).toEqual({ mode: 'fixed', resource: 'github' })
    expect((written as { manifestVersion: number }).manifestVersion).toBe(4)
  })

  it('keeps the overflow, the resources as recorded and every key outside ci', async () => {
    const ci = { resources: { github: { plan: 'pro' }, machines: [machine()] }, overflow: { to: 'mac-mini', when: 'loaded' } }
    await writeManifest({ ...base, modules: { harness: { version: 5 } }, ci })
    await set('mac-mini', { yes: true }, deps(false))
    const written = await manifest()
    expect(written).toEqual({
      ...base,
      modules: { harness: { version: 5 } },
      ci: { ...ci, policy: { mode: 'fixed', resource: 'mac-mini' }, placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-mini' } }
    })
  })

  it('refuses a resource that is not declared (exit 2), and lists the declared ones', async () => {
    await writeManifest({ ...base, ci: DEFAULT_CI })
    const error = await refusal(set('mac-mini', { yes: true }, deps(false)))
    expect(error.exitCode).toBe(2)
    expect(error.message).toBe('mac-mini is not a declared resource (declared: github, local).')
    expect(error.remediation).toContain('declare the machine in ci.resources.machines first')
    expect(output).toEqual([])
  })

  it.each([
    ['auto', 'auto comes with a later release; fixed is the policy of this release.'],
    ['sometimes', 'the mode is fixed (auto comes with a later release), not sometimes.']
  ])('refuses the mode %s (exit 2), before it reads anything', async (mode, message) => {
    const error = await refusal(set('github', { yes: true }, deps(false), mode))
    expect(error.exitCode).toBe(2)
    expect(error.message).toBe(message)
  })

  it('refuses fixed without a resource (exit 2)', async () => {
    await writeManifest({ ...base, ci: DEFAULT_CI })
    const error = await refusal(set(undefined, { yes: true }, deps(false)))
    expect(error.exitCode).toBe(2)
    expect(error.message).toBe('fixed needs the resource every kind of work runs on.')
  })

  it('refuses a ci block that does not hold (exit 2), names what is wrong, and writes nothing', async () => {
    await writeManifest({ ...base, ci: { resources: { machines: [{ label: 'a', trusted: true }] } } })
    const before = await manifestText()
    const error = await refusal(set('github', { yes: true }, deps(false)))
    expect(error.exitCode).toBe(2)
    expect(error.message).toContain('ci.resources.machines[0].platform is missing')
    expect(error.remediation).toContain('sf workflow validate')
    expect(await manifestText()).toBe(before)
  })

  // AC-4, found by the review of #1477: an address or a credential beside the resources used to be accepted, and written back with the placement
  it.each([
    ['the resources', { resources: { host: 'SECRET' } }, 'ci.resources carries "host"'],
    ['GitHub', { resources: { github: { token: 'SECRET' } } }, 'ci.resources.github carries "token"'],
    ['this computer', { resources: { local: { host: 'SECRET' } } }, 'ci.resources.local carries "host"'],
    ['a commitment', { resources: { machines: [machine({ commitment: { sshHost: 'SECRET', password: 'SECRET' } })] } }, 'ci.resources.machines[0].commitment carries "sshHost"'],
    [
      'a window',
      { resources: { machines: [machine({ commitment: { windows: [{ days: ['mon'], from: '20:00', to: '07:00', password: 'SECRET' }] } })] } },
      'ci.resources.machines[0].commitment.windows[0] carries "password"'
    ],
    // #1479: the rest of the block, written back as recorded, the overflow included although the command does not change it
    ['ci itself', { ...DEFAULT_CI, token: 'SECRET' }, 'ci carries "token"'],
    ['the policy', { ...DEFAULT_CI, policy: { mode: 'fixed', host: 'SECRET' } }, 'ci.policy carries "host"'],
    ['the overflow', { ...DEFAULT_CI, overflow: { to: 'github', when: 'loaded', host: 'SECRET' } }, 'ci.overflow carries "host"']
  ])('refuses a ci block with a key beside %s that the manifest never holds (exit 2): the key is named, the value is not echoed, nothing is written', async (_where, ci, expected) => {
    await writeManifest({ ...base, ci })
    const before = await manifestText()
    const error = await refusal(set('github', { yes: true }, deps(false)))
    expect(error.exitCode).toBe(2)
    expect(error.message).toContain(expected)
    expect(error.message).not.toContain('SECRET')
    expect(error.remediation).toContain('sf workflow validate')
    expect(output).toEqual([])
    expect(await manifestText()).toBe(before)
  })

  it('refuses a ci that is not an object (exit 2)', async () => {
    await writeManifest({ ...base, ci: 'github' })
    const error = await refusal(set('github', { yes: true }, deps(false)))
    expect(error.exitCode).toBe(2)
  })

  it('is not stopped by an overflow that does not hold: it is not what this command changes', async () => {
    await writeManifest({ ...base, ci: { overflow: { to: 'nowhere', when: 'loaded' } } })
    expect(await set('github', { yes: true }, deps(false))).toBe('written')
    expect((await manifest()).ci?.overflow).toEqual({ to: 'nowhere', when: 'loaded' })
  })

  it('fails with exit 1 when there is no manifest, or when it is not JSON, and never reads a default', async () => {
    const missing = await refusal(set('github', { yes: true }, deps(false)))
    expect(missing.exitCode).toBe(1)
    expect(missing.message).toBe('there is no .saasfoundry.json in this checkout.')
    await writeFile(manifestPath(), '{ not json')
    const broken = await refusal(set('github', { yes: true }, deps(false)))
    expect(broken.exitCode).toBe(1)
    expect(broken.message).toBe('.saasfoundry.json is not valid JSON.')
  })

  describe('--json', () => {
    const lastJson = () => JSON.parse(output[output.length - 1]) as Record<string, unknown>

    it('prints the versioned preview and whether it was written, and nothing else', async () => {
      await writeManifest({ ...base, ci: DEFAULT_CI })
      await set('github', { yes: true, json: true }, deps(false))
      expect(output).toHaveLength(1)
      expect(lastJson()).toEqual({
        policyVersion: 1,
        policy: { mode: 'fixed', resource: 'github' },
        changes: [
          { kind: 'agentTests', label: 'agent tests while coding', from: 'local', to: 'github', changed: true },
          { kind: 'prReady', label: 'pull-request-ready check', from: 'local', to: 'github', changed: true },
          { kind: 'nightly', label: 'nightly full suites', from: 'github', to: 'github', changed: false },
          { kind: 'release', label: 'release builds', from: 'github', to: 'github', changed: false }
        ],
        forkPullRequests: null,
        written: true
      })
    })

    it('says refused, and written false, when it is not validated', async () => {
      await writeManifest({ ...base, ci: DEFAULT_CI })
      await refusal(set('github', { json: true }, deps(false)))
      expect(lastJson()).toEqual(expect.objectContaining({ written: false, refused: true }))
    })

    // review of #1477: at a terminal, `--json` asked for a confirmation before it showed anything
    it('never asks at a terminal: without --yes it prints the preview as refused, exits 2 and writes nothing', async () => {
      await writeManifest({ ...base, ci: DEFAULT_CI })
      const before = await manifestText()
      const dependencies = deps(true, true)
      const error = await refusal(set('github', { json: true }, dependencies))
      expect(error.exitCode).toBe(2)
      expect(error.message).toBe('not written: --json does not ask for a confirmation, so nobody validated the placement above.')
      expect(error.remediation).toContain('--yes')
      expect(error.remediation).toContain('without --json to be asked')
      expect(dependencies.asked).toEqual([])
      expect(output).toHaveLength(1)
      expect(lastJson()).toEqual(expect.objectContaining({ written: false, refused: true }))
      expect(await manifestText()).toBe(before)
    })

    it('shows the preview with --dry-run, and writes with --yes, at a terminal, without a question', async () => {
      await writeManifest({ ...base, ci: DEFAULT_CI })
      const before = await manifestText()
      const dryRun = deps(true, true)
      expect(await set('github', { json: true, dryRun: true }, dryRun)).toBe('previewed')
      expect(lastJson()).toEqual(expect.objectContaining({ written: false }))
      expect(lastJson().refused).toBeUndefined()
      expect(await manifestText()).toBe(before)
      output.length = 0
      const yes = deps(true, true)
      expect(await set('github', { json: true, yes: true }, yes)).toBe('written')
      expect(lastJson()).toEqual(expect.objectContaining({ written: true }))
      expect(dryRun.asked).toEqual([])
      expect(yes.asked).toEqual([])
    })

    it('says unchanged when nothing changes', async () => {
      await writeManifest({ ...base, ci: DEFAULT_CI })
      await set('local', { json: true, yes: true }, deps(false))
      await set('local', { json: true, yes: true }, deps(false))
      expect(lastJson()).toEqual(expect.objectContaining({ written: false, unchanged: true }))
    })
  })

  // #1418 (FR-CIP-004, AC-2): the instructions an agent reads follow the placement through `sf agents refresh`; the command says which ones do not yet
  describe('the agent instructions that follow the placement', () => {
    const SOLO_DOC = '.claude/skills/sf-workflow/statuses/3-ai-testing.md'
    const withStale = (stale: string[] | (() => Promise<string[]>)): PolicySetDeps & { asked: string[] } => ({
      ...deps(false),
      staleInstructions: typeof stale === 'function' ? stale : async () => stale
    })
    const REFRESH = `The agent instructions follow the placement: run sf agents refresh to update ${SOLO_DOC}.`

    it('names the documents the refresh updates, once the placement is recorded', async () => {
      await writeManifest({ ...base, manifestVersion: 5, ci: DEFAULT_CI })
      expect(await set('github', { yes: true }, withStale([SOLO_DOC]))).toBe('written')
      expect(output).toEqual([PREVIEW_ON_GITHUB, 'Recorded in .saasfoundry.json.', REFRESH])
    })

    it('says it as well when the placement was already the recorded one, since the documents may still lag it', async () => {
      await writeManifest({ ...base, manifestVersion: 5, ci: DEFAULT_CI })
      await set('github', { yes: true }, deps(false))
      output.length = 0
      expect(await set('github', { yes: true }, withStale([SOLO_DOC]))).toBe('unchanged')
      expect(output).toEqual(['Already the placement; .saasfoundry.json is unchanged.', REFRESH])
    })

    it('says nothing when no document lags, or when it was given no way to look', async () => {
      await writeManifest({ ...base, manifestVersion: 5, ci: DEFAULT_CI })
      await set('github', { yes: true }, withStale([]))
      expect(output).toEqual([PREVIEW_ON_GITHUB, 'Recorded in .saasfoundry.json.'])
      output.length = 0
      await set('local', { yes: true }, deps(false))
      expect(output.join('\n')).not.toContain('sf agents refresh')
    })

    it('lists every document the refresh updates, in the order it found them', async () => {
      await writeManifest({ ...base, manifestVersion: 5, ci: DEFAULT_CI })
      await set('github', { yes: true }, withStale([SOLO_DOC, '.claude/skills/sf-workflow/statuses/4-ai-testing.md']))
      expect(output[output.length - 1]).toBe(`The agent instructions follow the placement: run sf agents refresh to update ${SOLO_DOC}, .claude/skills/sf-workflow/statuses/4-ai-testing.md.`)
    })

    it('is never a reason for the command to fail: a document that cannot be looked at is not mentioned', async () => {
      await writeManifest({ ...base, manifestVersion: 5, ci: DEFAULT_CI })
      expect(
        await set(
          'github',
          { yes: true },
          withStale(async () => {
            throw new Error('unreadable')
          })
        )
      ).toBe('written')
      expect(output).toEqual([PREVIEW_ON_GITHUB, 'Recorded in .saasfoundry.json.'])
      expect((await manifest()).ci).toEqual(expect.objectContaining({ policy: { mode: 'fixed', resource: 'github' } }))
    })

    it('never looks before the placement is recorded: a refused or previewed run says nothing of the documents', async () => {
      await writeManifest({ ...base, manifestVersion: 5, ci: DEFAULT_CI })
      const lookedAt = jest.fn(async () => [SOLO_DOC])
      await set('github', { dryRun: true }, { ...deps(false), staleInstructions: lookedAt })
      const no = deps(true, false)
      await set('github', {}, { ...no, staleInstructions: lookedAt })
      expect(lookedAt).not.toHaveBeenCalled()
      expect(output.join('\n')).not.toContain('sf agents refresh')
    })

    it('adds them to the JSON as instructionsStale, only when there are some', async () => {
      await writeManifest({ ...base, manifestVersion: 5, ci: DEFAULT_CI })
      await set('github', { yes: true, json: true }, withStale([SOLO_DOC]))
      expect(JSON.parse(output[output.length - 1])).toEqual(expect.objectContaining({ written: true, instructionsStale: [SOLO_DOC] }))
      output.length = 0
      await set('local', { yes: true, json: true }, withStale([]))
      expect(JSON.parse(output[output.length - 1]).instructionsStale).toBeUndefined()
    })

    it('adds them to the JSON of an unchanged placement too', async () => {
      await writeManifest({ ...base, manifestVersion: 5, ci: DEFAULT_CI })
      await set('github', { yes: true, json: true }, deps(false))
      output.length = 0
      await set('github', { yes: true, json: true }, withStale([SOLO_DOC]))
      expect(JSON.parse(output[output.length - 1])).toEqual(expect.objectContaining({ written: false, unchanged: true, instructionsStale: [SOLO_DOC] }))
    })
  })

  // #1416 (FR-CIP-002): the hard constraints in the preview and in what is written
  describe('the hard constraints', () => {
    const MOVED = 'constraint: secrets-trusted: this work needs secrets, and mac-mini is not trusted; moved from mac-mini'
    const resources = { machines: [machine({ trusted: false }), machine({ label: 'mac-studio' })] }
    const needs = { release: { secrets: true, platform: 'macos' } }
    // the release is kept on this computer (a macOS one, which `facts` says it is): it holds the signing identity, and the constraints let it stay
    const onThisComputer = { ...DEFAULT_CI.placement, release: 'local' }
    const facts =
      (visibility?: 'public' | 'private' | 'internal'): PolicySetDeps['readFacts'] =>
      async () => ({ ...(visibility ? { visibility } : {}), source: visibility ? 'github' : 'unknown', localPlatform: { platform: 'macos', arch: 'arm64' } })
    const withFacts = (visibility?: 'public' | 'private' | 'internal', interactive = false): PolicySetDeps & { asked: string[] } => ({ ...deps(interactive), readFacts: facts(visibility) })

    it('moves a kind that a constraint refuses to the resource that meets it, shows the constraint beside the move, and writes the placement as resolved', async () => {
      await writeManifest({ ...base, ci: { ...DEFAULT_CI, placement: onThisComputer, resources, needs } })
      expect(await set('mac-mini', { yes: true }, withFacts('public'))).toBe('written')
      expect(output[0]).toBe(
        [
          'Policy: fixed on mac-mini (was: fixed, default placement)',
          '',
          '  agent tests while coding  local   -> mac-mini',
          '  pull-request-ready check  local   -> mac-mini',
          `    from a fork             github     (constraint: fork-pr-public: ${FORK_RULE}; moved from mac-mini)`,
          '  nightly full suites       github  -> mac-mini',
          `  release builds            local   -> mac-studio (${MOVED})`,
          '',
          'Writes ci.policy and ci.placement in .saasfoundry.json.',
          '',
          // #1425: no need says whether the other kinds use secrets, and they move to a machine not trusted with them
          'Nothing says whether these kinds need secrets, and they move to a machine not trusted with them. Say it first:',
          '  agent tests while coding  -> mac-mini  sf ci policy set-needs agentTests --secrets (or --no-secrets)',
          '  pull-request-ready check  -> mac-mini  sf ci policy set-needs prReady --secrets (or --no-secrets)',
          '  nightly full suites       -> mac-mini  sf ci policy set-needs nightly --secrets (or --no-secrets)'
        ].join('\n')
      )
      const written = (await manifest()).ci as { placement: unknown; needs: unknown; policy: unknown }
      expect(written.placement).toEqual({ agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-studio' })
      expect(written.policy).toEqual({ mode: 'fixed', resource: 'mac-mini' })
      expect(written.needs).toEqual(needs)
    })

    it('says every constraint that moved a kind again, once written: sf ci placement names it, and the manifest has no issue', async () => {
      await writeManifest({ ...base, ci: { ...DEFAULT_CI, placement: onThisComputer, resources, needs } })
      await set('mac-mini', { yes: true }, withFacts('public'))
      const reading = readCiPlacement(await manifest(), { context: { visibility: 'public' } })
      expect(reading.issues).toEqual([])
      expect(reading.kinds.find((placed) => placed.kind === 'release')).toMatchObject({
        resource: 'mac-studio',
        reason: { type: 'constraint', detail: expect.stringContaining('secrets-trusted: this work needs secrets') }
      })
      expect(reading.forkPullRequests).toMatchObject({ resource: 'github', reason: { type: 'constraint' } })
      // and it is already the placement, so the same command has nothing to write
      output.length = 0
      expect(await set('mac-mini', { yes: true }, withFacts('public'))).toBe('unchanged')
    })

    it('leaves the fork pull requests where they are on a private repository, and still shows them when the visibility was not read', async () => {
      await writeManifest({ ...base, ci: DEFAULT_CI })
      await set('local', { dryRun: true }, withFacts('private'))
      expect(output[0]).not.toContain('from a fork')
      output.length = 0
      await set('local', { dryRun: true }, withFacts(undefined))
      expect(output[0]).toContain(`    from a fork             github     (constraint: fork-pr-public: ${FORK_RULE}, visibility not read: treated as public; moved from local)`)
    })

    it('sends a release that signs to GitHub when the project says GitHub keeps its secrets, and says so even though it was already there', async () => {
      await writeManifest({ ...base, ci: { ...DEFAULT_CI, resources: { github: { trusted: true }, machines: [machine({ trusted: false })] }, needs: { release: { secrets: true } } } })
      await set('mac-mini', { yes: true }, withFacts('private'))
      expect((await manifest()).ci?.placement).toEqual({ agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'github' })
      expect(output[0]).toContain('  release builds            github     (unchanged; constraint: secrets-trusted: this work needs secrets, and mac-mini is not trusted; moved from mac-mini)')
    })

    it('refuses to write a placement that leaves a kind no resource (exit 2), after the preview, with --yes as without, and names what to declare', async () => {
      await writeManifest({ ...base, ci: { ...DEFAULT_CI, placement: onThisComputer, resources: { machines: [machine({ trusted: false })] }, needs } })
      const before = await manifestText()
      const error = await refusal(set('mac-mini', { yes: true }, withFacts('public')))
      expect(error.exitCode).toBe(2)
      expect(error.message).toBe('not written: release builds cannot be placed: secrets-trusted: this work needs secrets, and mac-mini is not trusted; no declared resource is trusted and macos.')
      expect(error.remediation).toBe('Declare a trusted macos machine in ci.resources.machines, or set ci.resources.github.trusted to true when the secrets are kept in GitHub, then run it again.')
      expect(output).toHaveLength(1)
      expect(output[0]).toContain('release builds            local   -> none (unplaced: secrets-trusted:')
      expect(output[0]).not.toContain('Writes ci.policy')
      expect(await manifestText()).toBe(before)
    })

    it('refuses it with --dry-run too, and as JSON with refused and the kinds that cannot be placed', async () => {
      await writeManifest({ ...base, ci: { ...DEFAULT_CI, placement: onThisComputer, resources: { machines: [machine({ trusted: false })] }, needs } })
      const before = await manifestText()
      expect((await refusal(set('mac-mini', { dryRun: true }, withFacts('public')))).exitCode).toBe(2)
      output.length = 0
      const error = await refusal(set('mac-mini', { json: true, yes: true }, withFacts('public')))
      expect(error.exitCode).toBe(2)
      expect(output).toHaveLength(1)
      expect(JSON.parse(output[0])).toMatchObject({
        policyVersion: 1,
        written: false,
        refused: true,
        unplaced: ['release'],
        changes: expect.arrayContaining([expect.objectContaining({ kind: 'release', to: null, changed: true, reason: expect.objectContaining({ type: 'unplaced' }) })]),
        forkPullRequests: expect.objectContaining({ resource: 'github' })
      })
      expect(await manifestText()).toBe(before)
    })

    it('refuses an unplaceable kind even when the policy was already recorded, and never says "already the placement"', async () => {
      const ci = {
        ...DEFAULT_CI,
        resources: { machines: [machine({ trusted: false })] },
        needs,
        policy: { mode: 'fixed', resource: 'mac-mini' },
        placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-mini' }
      }
      await writeManifest({ ...base, ci })
      expect((await refusal(set('mac-mini', { yes: true }, withFacts('public')))).exitCode).toBe(2)
    })

    it('does not let what describes the recorded placement block it (the command fixes that), and still lets a shape that does not hold block it', async () => {
      // a machine that is no longer trusted: the recorded release is stale, which is the state this command repairs
      const stale = { resources, needs, policy: { mode: 'fixed', resource: 'mac-mini' }, placement: { agentTests: 'mac-mini', prReady: 'mac-mini', nightly: 'mac-mini', release: 'mac-mini' } }
      await writeManifest({ ...base, ci: stale })
      expect(readCiPlacement(await manifest()).issues.map((issue) => issue.kind)).toEqual(['state'])
      expect(await set('mac-studio', { yes: true }, withFacts('private'))).toBe('written')
      expect((await manifest()).ci?.placement).toEqual({ agentTests: 'mac-studio', prReady: 'mac-studio', nightly: 'mac-studio', release: 'mac-studio' })

      await writeManifest({ ...base, ci: { ...DEFAULT_CI, needs: { release: { secrets: 'yes' } } } })
      const before = await manifestText()
      const error = await refusal(set('github', { yes: true }, withFacts('private')))
      expect(error.exitCode).toBe(2)
      expect(error.message).toContain('ci.needs.release.secrets is "yes"')
      expect(await manifestText()).toBe(before)
    })

    it('reads nothing about the repository when the command is given no way to, and treats it as public', async () => {
      await writeManifest({ ...base, ci: DEFAULT_CI })
      await set('local', { dryRun: true }, deps(false))
      expect(output[0]).toContain('visibility not read: treated as public')
    })

    it('asks about the repository only once the cheap refusals are past', async () => {
      await writeManifest({ ...base, ci: { resources: { machines: [{ label: 'a', trusted: true }] } } })
      const readFacts = jest.fn(async () => ({ source: 'unknown' as const }))
      await refusal(set('github', { yes: true }, { ...deps(false), readFacts }))
      await refusal(set('nowhere', { yes: true }, { ...deps(false), readFacts }))
      expect(readFacts).toHaveBeenCalledTimes(0)
    })
  })

  it('has a preview and a JSON that come from the same changes', () => {
    const reading = readCiPlacement(base)
    const changes = [{ kind: 'agentTests' as const, label: 'agent tests while coding', from: 'local', to: 'github', changed: true }]
    expect(previewLines(reading, 'github', changes)[2]).toBe('  agent tests while coding  local  -> github')
    expect(policyJson({ resource: 'github', changes, written: false }).changes).toEqual(changes)
  })
})
