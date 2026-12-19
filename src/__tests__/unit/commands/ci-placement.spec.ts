import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readCiPlacement } from '../../../ci/placement'
import { CiPlacementError } from '../../../ci/placement-record'
import { issueLines, machineText, placementJson, placementLines, policyJson, previewLines, resourcesJsonView, resourcesLines } from '../../../ci/placement-view'
import { setCiPolicy, type PolicySetDeps, type PolicySetOptions } from '../../../ci/policy-set'

// #1415 (FR-CIP-001, AC-1, AC-2) — what `sf ci placement`, `sf ci resources list` and `sf ci policy set` print, and the paths of the validation:
// `--yes`, the prompt, `--dry-run`, and the refusal without a terminal. The terminal, the prompt and the output are injected.

const base = { version: '1.6.0', structure: 'cli', projectName: 'p' }
const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', arch: 'arm64', trusted: true, ...extra })
const DEFAULT_CI = { resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' } }

describe('sf ci placement — the text', () => {
  it('prints, for each kind of work, the resource it runs on and why, and says nothing is recorded when nothing is', () => {
    expect(placementLines(readCiPlacement(base)).join('\n')).toBe(
      [
        'CI placement (policy: fixed, default placement; the default, nothing is recorded in .saasfoundry.json)',
        '',
        '  agent tests while coding  local   default: as before the placement existed',
        '  pull-request-ready check  local   default: as before the placement existed',
        '  nightly full suites       github  default: as before the placement existed',
        '  release builds            github  default: as before the placement existed',
        '',
        'Resources: github, local (this computer)',
        'Overflow: none declared (the jobs stay where the placement puts them)'
      ].join('\n')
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
})

describe('sf ci placement --json', () => {
  it('is versioned, and carries the policy, the resources, each kind with its reason, the overflow and the issues', () => {
    const json = placementJson(readCiPlacement({ ...base, ci: { ...DEFAULT_CI, overflow: { to: 'github', when: 'loaded' } } }))
    expect(json).toEqual({
      placementVersion: 1,
      source: 'manifest',
      policy: { mode: 'fixed' },
      resources: { github: {}, local: {}, machines: [] },
      kinds: [
        { kind: 'agentTests', label: 'agent tests while coding', resource: 'local', reason: { type: 'default', detail: 'as before the placement existed' } },
        { kind: 'prReady', label: 'pull-request-ready check', resource: 'local', reason: { type: 'default', detail: 'as before the placement existed' } },
        { kind: 'nightly', label: 'nightly full suites', resource: 'github', reason: { type: 'default', detail: 'as before the placement existed' } },
        { kind: 'release', label: 'release builds', resource: 'github', reason: { type: 'default', detail: 'as before the placement existed' } }
      ],
      overflow: { to: 'github', when: 'loaded' },
      issues: []
    })
  })

  it('says default as its source and null as its overflow when nothing is recorded, and lists the issues', () => {
    const json = placementJson(readCiPlacement({ ...base, ci: { overflow: 'github' } })) as { source: string; overflow: unknown; issues: { path: string }[] }
    expect(json.source).toBe('default')
    expect(json.overflow).toBeNull()
    expect(json.issues.map((issue) => issue.path)).toEqual(['ci.overflow'])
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
      issues: []
    })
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
    ]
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

  it('has a preview and a JSON that come from the same changes', () => {
    const reading = readCiPlacement(base)
    const changes = [{ kind: 'agentTests' as const, label: 'agent tests while coding', from: 'local', to: 'github', changed: true }]
    expect(previewLines(reading, 'github', changes)[2]).toBe('  agent tests while coding  local  -> github')
    expect(policyJson({ resource: 'github', changes, written: false }).changes).toEqual(changes)
  })
})
