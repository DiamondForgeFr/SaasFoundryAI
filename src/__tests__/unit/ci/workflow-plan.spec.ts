import { readCiPlacement, type CiPlacementReading } from '../../../ci/placement'
import {
  GITHUB_ONLY_PLAN,
  NIGHTLY_SCHEDULE,
  NOT_REQUIRED_CHECKS,
  REQUIRED_CHECK,
  WORKFLOW_KINDS,
  hasRunnerCommitment,
  isGateable,
  isGithubOnly,
  planCiWorkflow,
  placeText,
  requiredCheckWarnings,
  runnerCommitmentOf,
  scheduleOutsideWindows,
  serviceContainerOptions,
  type CiWorkflowPlan,
  type WorkflowPlanResult
} from '../../../ci/workflow-plan'
import type { PlacementContext } from '../../../ci/constraints'
import type { LocalCiGateResult } from '../../../local-ci-gate'
import type { CiWindow } from '../../../types'

// #1419 (FR-CIP-005) — where the GitHub workflow runs each kind of work, from the reading of the placement. The plan reads the placement the way
// `sf ci placement --json` does, refuses while it does not hold, and never puts a kind that needs secrets on a resource the constraints refuse.

const base = { version: '1.6.0', structure: 'monorepo', projectName: 'p', mainBranch: 'main' }
const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'linux', arch: 'x64', trusted: true, ...extra })
const DEFAULT_CI = { resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: { agentTests: 'local', prReady: 'local', nightly: 'github', release: 'github' } }
const everywhere = (resource: string) => ({ agentTests: resource, prReady: resource, nightly: resource, release: resource })
const GATE: LocalCiGateResult = { source: 'agent', requiredStatuses: ['AI testing / Local CI'] }

function plan(ci: unknown, options: { context?: PlacementContext; gate?: LocalCiGateResult; edit?: (reading: CiPlacementReading) => CiPlacementReading } = {}): WorkflowPlanResult {
  const context = options.context ?? {}
  const read = readCiPlacement(ci === undefined ? base : { ...base, ci }, { context })
  return planCiWorkflow({ reading: options.edit ? options.edit(read) : read, context, localGate: options.gate ?? GATE })
}

function planned(result: WorkflowPlanResult): CiWorkflowPlan {
  if (!result.ok) throw new Error(`refused: ${result.refusals.map((refusal) => refusal.issue).join(' / ')}`)
  return result.plan
}

function refusals(result: WorkflowPlanResult): string[] {
  if (result.ok) throw new Error('expected a refusal')
  return result.refusals.map((refusal) => `${refusal.path}: ${refusal.issue}`)
}

describe('the plan of a project that chose nothing', () => {
  it.each([
    ['records no ci block', undefined],
    ['records the default', DEFAULT_CI],
    ['chose GitHub for everything', { ...DEFAULT_CI, policy: { mode: 'fixed', resource: 'github' }, placement: everywhere('github') }]
  ])('leaves every kind on GitHub-hosted runners when it %s: the workflow as before the placement existed', (_name, ci) => {
    const result = planned(plan(ci))
    expect(result).toEqual(GITHUB_ONLY_PLAN)
    expect(isGithubOnly(result)).toBe(true)
  })

  it('keeps the pull-request-ready check on GitHub when it is on this computer only by default, and says nothing about a gate it does not need', () => {
    const result = plan(DEFAULT_CI, { gate: { error: 'unreadable' } })
    expect(planned(result).places.prReady).toEqual({ type: 'github' })
  })
})

describe('the plan of a project that chose where its checks run', () => {
  it('puts every kind off the workflow when the policy is this computer, and waits for the statuses the local CI publishes', () => {
    const result = planned(plan({ ...DEFAULT_CI, policy: { mode: 'fixed', resource: 'local' }, placement: everywhere('local') }))
    for (const kind of WORKFLOW_KINDS) expect(result.places[kind]).toEqual({ type: 'elsewhere', resource: 'local' })
    expect(result.localStatuses).toEqual(['AI testing / Local CI'])
    expect(isGithubOnly(result)).toBe(false)
  })

  it('reads the statuses of the local CI from the gate, whatever it is built from', () => {
    const gate: LocalCiGateResult = { source: 'molten', requiredStatuses: ['local-lint', 'local-unit'] }
    const result = planned(plan({ ...DEFAULT_CI, policy: { mode: 'fixed', resource: 'local' }, placement: everywhere('local') }, { gate }))
    expect(result.localStatuses).toEqual(['local-lint', 'local-unit'])
  })

  it('puts a kind on a machine an executor drives off the workflow too, and a runner on its label', () => {
    const ci = {
      resources: { github: {}, local: {}, machines: [machine({ label: 'mac-mini', via: 'executor' }), machine({ label: 'build-box', via: 'runner' })] },
      policy: { mode: 'fixed' },
      placement: { agentTests: 'local', prReady: 'mac-mini', nightly: 'build-box', release: 'github' }
    }
    const result = planned(plan(ci, { context: { visibility: 'private' } }))
    expect(result.places).toEqual({ prReady: { type: 'elsewhere', resource: 'mac-mini' }, nightly: { type: 'runner', label: 'build-box' }, release: { type: 'github' } })
    expect(result.localStatuses).toEqual(['AI testing / Local CI'])
  })

  it('describes each place for the report', () => {
    expect(placeText({ type: 'github' })).toBe('GitHub-hosted runners')
    expect(placeText({ type: 'runner', label: 'build-box' })).toBe('build-box (self-hosted runner)')
    expect(placeText({ type: 'elsewhere', resource: 'local' })).toBe('this computer (not in the workflow)')
    expect(placeText({ type: 'elsewhere', resource: 'mac-mini' })).toBe('mac-mini (not in the workflow)')
  })

  it('warns that the release builds are off GitHub, and what still runs there', () => {
    const result = plan({ ...DEFAULT_CI, policy: { mode: 'fixed', resource: 'local' }, placement: everywhere('local') })
    if (!result.ok) throw new Error('refused')
    expect(result.warnings.join('\n')).toContain('no longer validates the pull-request-ready check, nightly full suites and release builds')
    expect(result.warnings.join('\n')).toContain('merge queue, a manual run and the pull requests from a fork still run on GitHub-hosted runners')
    expect(result.warnings.join('\n')).toContain('release builds are off GitHub')
  })
})

describe('what stops the workflow from being generated', () => {
  const local = { ...DEFAULT_CI, policy: { mode: 'fixed', resource: 'local' }, placement: everywhere('local') }

  it('refuses while the placement reports a state issue: a recorded value that is not what the policy gives now', () => {
    const stale = { ...DEFAULT_CI, policy: { mode: 'fixed', resource: 'github' }, placement: { ...everywhere('github'), prReady: 'local' } }
    const lines = refusals(plan(stale))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('ci.placement.prReady')
    expect(lines[0]).toContain('not what fixed on github gives now')
  })

  it('refuses while a key the manifest never holds is there, wherever it is', () => {
    const lines = refusals(plan({ ...DEFAULT_CI, resources: { github: {}, local: {}, machines: [machine({ host: 'build.example.org' })] } }))
    expect(lines.join('\n')).toContain('host')
  })

  it('refuses while a value of the block does not hold', () => {
    expect(refusals(plan({ ...DEFAULT_CI, placement: { ...DEFAULT_CI.placement, prReady: 'nowhere' } })).join('\n')).toContain('ci.placement.prReady')
  })

  it('does not stop for a value of ci.overflow, which the workflow never reads', () => {
    expect(plan({ ...DEFAULT_CI, overflow: { to: 'nowhere', when: 'loaded' } }).ok).toBe(true)
  })

  it('refuses a kind that no declared resource can take, and says why', () => {
    const ci = { ...DEFAULT_CI, needs: { release: { secrets: true } } }
    const lines = refusals(plan(ci))
    expect(lines.join('\n')).toContain('ci.placement.release')
    expect(lines.join('\n')).toContain('cannot be placed')
  })

  it('never renders a kind that needs secrets onto a resource the constraints refuse, whatever the reading says', () => {
    const ci = {
      resources: { github: {}, local: {}, machines: [machine({ label: 'mac-mini', trusted: false, via: 'runner' })] },
      needs: { release: { secrets: true } },
      policy: { mode: 'fixed' },
      placement: { ...DEFAULT_CI.placement, release: 'mac-mini' }
    }
    const lies = (reading: CiPlacementReading): CiPlacementReading => ({
      ...reading,
      kinds: reading.kinds.map((placed) => (placed.kind === 'release' ? { ...placed, resource: 'mac-mini', reason: { type: 'policy' as const, detail: 'recorded in ci.placement' } } : placed))
    })
    const result = plan(ci, { context: { visibility: 'private' }, edit: lies })
    expect(refusals(result).join('\n')).toContain('The release builds cannot run on mac-mini: secrets-trusted')
  })

  it('refuses a machine whose label is not a machine label, because the label is written into the workflow', () => {
    const ci = { resources: { github: {}, local: {}, machines: [machine({ via: 'runner' })] }, policy: { mode: 'fixed' }, placement: { ...DEFAULT_CI.placement, nightly: 'mac-mini' } }
    const bent = (reading: CiPlacementReading): CiPlacementReading => ({
      ...reading,
      resources: { ...reading.resources, machines: reading.resources.machines.map((candidate) => ({ ...candidate, label: 'mac mini: "x"' })) },
      kinds: reading.kinds.map((placed) => (placed.kind === 'nightly' ? { ...placed, resource: 'mac mini: "x"' } : placed))
    })
    expect(refusals(plan(ci, { context: { visibility: 'private' }, edit: bent })).join('\n')).toContain('not a machine label')
  })

  it('refuses a pull-request-ready check on this computer when the local CI cannot be read, or declares nothing, or names a status that cannot be written', () => {
    expect(refusals(plan(local, { gate: { error: 'it is not a JSON object' } })).join('\n')).toContain('cannot be read: it is not a JSON object')
    expect(refusals(plan(local, { gate: { source: 'manifest-none', requiredStatuses: [] } })).join('\n')).toContain('GitHub would validate nothing')
    for (const name of ["it's", '${{ secrets.TOKEN }}', 'café', 'a'.repeat(201)])
      expect(refusals(plan(local, { gate: { source: 'manifest', requiredStatuses: [name] } })).join('\n')).toContain('cannot be written into a workflow')
  })

  it('does not read the local CI when the pull-request-ready check stays on GitHub', () => {
    expect(plan(DEFAULT_CI, { gate: { error: 'unreadable' } }).ok).toBe(true)
  })
})

describe('a self-hosted runner and a public repository', () => {
  const runnerCi = { resources: { github: {}, local: {}, machines: [machine({ via: 'runner' })] }, policy: { mode: 'fixed' }, placement: { ...DEFAULT_CI.placement, prReady: 'mac-mini' } }

  it('refuses a runner when the repository is public: a fork edits the workflow it carries and can name the runner in it', () => {
    const lines = refusals(plan(runnerCi, { context: { visibility: 'public' } }))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('mac-mini is a self-hosted runner and the repository is public')
  })

  it.each(['private', 'internal'] as const)('allows a runner when the repository is %s', (visibility) => {
    expect(plan(runnerCi, { context: { visibility } }).ok).toBe(true)
  })

  // fail closed, as the constraints do: a repository whose visibility nobody read is treated as public
  it.each([
    ['nothing was asked', {}],
    ['the visibility was asked and not answered', { visibilityAsked: true }]
  ] as const)('refuses a runner when the visibility was not read (%s), saying it is treated as public', (_name, context) => {
    const lines = refusals(plan(runnerCi, { context }))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('ci.resources.machines')
    expect(lines[0]).toContain('mac-mini is a self-hosted runner and the visibility of the repository could not be read, so it is treated as public')
    expect(lines[0]).not.toContain('the repository is public')
  })

  it('tells how to go on when the visibility was not read: let the CLI read it, or leave the runner', () => {
    const result = plan(runnerCi)
    if (result.ok) throw new Error('expected a refusal')
    expect(result.refusals[0].remediation).toContain('gh must be signed in')
    expect(result.refusals[0].remediation).toContain('sf ci policy set fixed github')
    expect(result.refusals[0].remediation).toContain('via: executor')
  })

  it('does not ask for the visibility when no kind is on a runner', () => {
    expect(plan(DEFAULT_CI).ok).toBe(true)
    expect(plan({ ...DEFAULT_CI, policy: { mode: 'fixed', resource: 'local' }, placement: everywhere('local') }).ok).toBe(true)
  })

  it('warns that a Linux runner needs Docker for the service container of the lifecycle job', () => {
    const linux = plan(runnerCi, { context: { visibility: 'private' } })
    if (!linux.ok) throw new Error('refused')
    expect(linux.warnings.join('\n')).toContain('mac-mini needs Docker')
  })

  // #1423 (D2, D10): a Mac or a Windows machine joins through an executor only, so no workflow is written that puts a kind on one as a runner
  it.each(['macos', 'windows'])('refuses a %s machine recorded as a runner, whatever the visibility, and says to drive it through an executor', (platform) => {
    const ci = { ...runnerCi, resources: { ...runnerCi.resources, machines: [machine({ via: 'runner', platform, arch: 'arm64' })] } }
    const lines = refusals(plan(ci, { context: { visibility: 'private' } })).join('\n')
    expect(lines).toContain('runner-limits: mac-mini is recorded as a self-hosted runner')
    expect(lines).toContain('sf ci machine join mac-mini --as executor')
  })

  it('refuses it even when the reading is edited to say a policy put the work there: the constraints are looked at again on the place', () => {
    const ci = { ...runnerCi, resources: { ...runnerCi.resources, machines: [machine({ via: 'runner', platform: 'macos', arch: 'arm64' })] } }
    const lies = (reading: CiPlacementReading): CiPlacementReading => ({
      ...reading,
      kinds: reading.kinds.map((placed) => (placed.kind === 'prReady' ? { ...placed, resource: 'mac-mini', reason: { type: 'policy' as const, detail: 'recorded in ci.placement' } } : placed))
    })
    expect(refusals(plan(ci, { context: { visibility: 'private' }, edit: lies })).join('\n')).toContain('The pull-request-ready check cannot run on mac-mini: runner-limits')
  })

  it('does not refuse a Mac driven by an executor: it runs nothing in the workflow, and its caps are kept in its commitment', () => {
    const ci = {
      resources: { github: {}, local: {}, machines: [machine({ via: 'executor', platform: 'macos', arch: 'arm64', commitment: { maxCores: 2 } })] },
      policy: { mode: 'fixed' },
      placement: { ...DEFAULT_CI.placement, prReady: 'mac-mini' }
    }
    const result = plan(ci, { context: { visibility: 'private' } })
    expect(planned(result).places.prReady).toEqual({ type: 'elsewhere', resource: 'mac-mini' })
  })
})

describe('what the gate rests on when GitHub runs no validation', () => {
  const local = { ...DEFAULT_CI, policy: { mode: 'fixed', resource: 'local' }, placement: everywhere('local') }
  const warningsOf = (result: WorkflowPlanResult): string => {
    if (!result.ok) throw new Error('refused')
    return result.warnings.join('\n')
  }

  it('warns, in the plan, that a gate made of the status the agent posts rests on whoever can write commit statuses', () => {
    const warnings = warningsOf(plan(local))
    expect(warnings).toContain('GitHub runs no validation of the pull-request-ready check')
    expect(warnings).toContain('AI testing / Local CI')
    expect(warnings).toContain('anyone who can write commit statuses')
    expect(warnings).toContain('statuses: write')
  })

  it('warns when the manifest lists only that status, as well as when it is derived', () => {
    expect(warningsOf(plan(local, { gate: { source: 'manifest', requiredStatuses: ['AI testing / Local CI'] } }))).toContain('anyone who can write commit statuses')
  })

  it('warns when a Molten pipeline exists whose verdicts the gate cannot read, the agent status standing alone', () => {
    const gate: LocalCiGateResult = { source: 'agent', requiredStatuses: ['AI testing / Local CI'], moltenNote: '.molten/project.json declares a pipeline but not "ci": { "statuses": "github" }' }
    expect(warningsOf(plan(local, { gate }))).toContain('anyone who can write commit statuses')
  })

  it('says nothing of it when the statuses are the ones a pipeline publishes', () => {
    const gate: LocalCiGateResult = { source: 'molten', requiredStatuses: ['local-lint', 'local-unit'] }
    expect(warningsOf(plan(local, { gate }))).not.toContain('anyone who can write commit statuses')
  })

  it('says nothing of it when the pull-request-ready check stays on GitHub, which waits for no status', () => {
    expect(warningsOf(plan(DEFAULT_CI))).not.toContain('anyone who can write commit statuses')
    const nightlyOffGithub = { ...DEFAULT_CI, placement: { ...DEFAULT_CI.placement, prReady: 'github', nightly: 'local' } }
    expect(warningsOf(plan(nightlyOffGithub))).not.toContain('anyone who can write commit statuses')
  })

  it('warns about the jobs of the Molten pipeline that the recorded list does not require, once the check is off GitHub', () => {
    const gate: LocalCiGateResult = { source: 'manifest', requiredStatuses: ['local-lint'], unrequiredMoltenStatuses: ['local-unit', 'local-e2e'] }
    const warnings = warningsOf(plan(local, { gate }))
    expect(warnings).toContain('.molten/project.json also runs local-unit and local-e2e, which workflow.localCi.requiredStatuses does not require')
    expect(warnings).toContain('sf workflow set-local-ci --from-molten')
  })

  it('does not warn about unrequired jobs when the check stays on GitHub, where the list is not read', () => {
    const gate: LocalCiGateResult = { source: 'manifest', requiredStatuses: ['local-lint'], unrequiredMoltenStatuses: ['local-unit'] }
    expect(warningsOf(plan(DEFAULT_CI, { gate }))).not.toContain('does not require')
  })
})

// #1420: `runs-on: [self-hosted, linux]` goes to any self-hosted runner of that system, so a machine registered under a label that GitHub gives to runners
// could receive work meant for another, and another could receive its work. The manifest stays readable (nothing here changes what it reads); the workflow is
// never written with such a label.
describe('a self-hosted runner under a label GitHub already gives to runners', () => {
  const under = (label: string) => ({
    resources: { github: {}, local: {}, machines: [machine({ label, via: 'runner' })] },
    policy: { mode: 'fixed' },
    placement: { ...DEFAULT_CI.placement, prReady: label }
  })

  it.each(['linux', 'Linux', 'self-hosted', 'macos', 'windows', 'x64', 'x86', 'arm', 'arm64', 'ubuntu-latest', 'macos-15', 'Windows-2025', 'macos-latest', 'xcode-27', 'windows-11-arm'])(
    'refuses %s, so that nothing is written with it, and says how to go on',
    (label) => {
      const ci = under(label)
      expect(readCiPlacement({ ...base, ci }).issues).toEqual([])
      const result = plan(ci, { context: { visibility: 'private' } })
      const lines = refusals(result)
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('ci.placement.prReady')
      expect(lines[0]).toContain(`the label ${label}`)
      if (result.ok) throw new Error('expected a refusal')
      expect(result.refusals[0].remediation).toContain('via: executor')
    }
  )

  it('refuses it whatever the visibility, which is a rule about the label and not about the repository', () => {
    for (const context of [{ visibility: 'private' as const }, { visibility: 'public' as const }, {}]) expect(refusals(plan(under('linux'), { context })).join('\n')).toContain('the label linux')
  })

  it("writes the workflow for a label of the project's own, even one that contains such a word", () => {
    for (const label of ['linux-box', 'mini-arm', 'ubuntu', 'macos_15', 'build-linux', 'x64box', 'selfhosted', 'macos-mini', 'ubuntu-box', 'windows-laptop', 'ubuntu-24-04-arm']) {
      expect(plan(under(label), { context: { visibility: 'private' } }).ok).toBe(true)
    }
  })

  it('does not refuse a machine under such a label that an executor drives: its label is a name, never a runs-on', () => {
    const ci = { ...under('linux'), resources: { github: {}, local: {}, machines: [machine({ label: 'linux', via: 'executor' })] } }
    expect(plan(ci, { context: { visibility: 'public' } }).ok).toBe(true)
  })
})

describe('a project that chose nothing is never refused for a need it declared', () => {
  it('keeps the workflow as before for a kind nobody placed, whatever the constraints say of GitHub for that need', () => {
    // the default of the pull-request-ready check is this computer, so the reading puts it there; the legacy workflow runs it on GitHub-hosted
    // runners and uses no secret of the project: a need declared for a place nobody chose yet is not a reason to refuse it
    const ci = { ...DEFAULT_CI, needs: { prReady: { secrets: true } } }
    const result = plan(ci)
    expect(planned(result)).toEqual(GITHUB_ONLY_PLAN)
  })

  it('still checks a kind somebody placed, whatever the need', () => {
    const ci = { ...DEFAULT_CI, needs: { prReady: { secrets: true } }, policy: { mode: 'fixed', resource: 'github' }, placement: everywhere('github') }
    expect(plan(ci).ok).toBe(false)
  })
})

// #1423 (FR-CIP-008) — what a runner commits to goes into the plan, and the plan says what the workflow cannot hold.
describe('the commitment of a lent machine in the plan', () => {
  const NIGHT: CiWindow = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }
  const runnerCi = (commitment: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) => ({
    resources: { github: {}, local: {}, machines: [machine({ via: 'runner', ...(commitment === undefined ? {} : { commitment }), ...extra })] },
    policy: { mode: 'fixed', resource: 'mac-mini' },
    placement: everywhere('mac-mini')
  })
  const NOW = new Date('2026-12-23T10:00:00Z')
  const planAt = (ci: unknown, now: Date = NOW): WorkflowPlanResult => {
    const context: PlacementContext = { visibility: 'private' }
    return planCiWorkflow({ reading: readCiPlacement({ ...base, ci }, { context }), context, localGate: GATE, now })
  }
  const placeOfPrReady = (result: WorkflowPlanResult) => planned(result).places.prReady
  const warningsOf = (result: WorkflowPlanResult): string[] => {
    if (!result.ok) throw new Error('refused')
    return result.warnings
  }

  it('carries what the workflow acts on into the place of the runner, and leaves out what it cannot act on', () => {
    const place = placeOfPrReady(
      planAt(
        runnerCi({ windows: [NIGHT], timezone: 'Europe/Paris', maxLoadPerCore: 0.5, maxDiskGb: 40, maxCores: 4, maxMemoryGb: 8, lowPriority: true, protect: [{ label: 'blog', maxResponseMs: 800 }] })
      )
    )
    expect(place).toEqual({
      type: 'runner',
      label: 'mac-mini',
      commitment: { windows: [NIGHT], timezone: 'Europe/Paris', maxLoadPerCore: 0.5, maxDiskGb: 40, maxCores: 4, maxMemoryGb: 8 }
    })
  })

  it('puts no commitment on the place of a runner that commits to nothing the workflow acts on', () => {
    expect(placeOfPrReady(planAt(runnerCi(undefined)))).toEqual({ type: 'runner', label: 'mac-mini' })
    expect(placeOfPrReady(planAt(runnerCi({ lowPriority: true })))).toEqual({ type: 'runner', label: 'mac-mini' })
    expect(hasRunnerCommitment(planned(planAt(runnerCi(undefined))))).toBe(false)
  })

  it('keeps a time zone only with the windows it reads', () => {
    expect(runnerCommitmentOf({ timezone: 'Europe/Paris' })).toBeUndefined()
    expect(runnerCommitmentOf({ timezone: 'Europe/Paris', maxDiskGb: 10 })).toEqual({ maxDiskGb: 10 })
    expect(runnerCommitmentOf({ windows: [], maxDiskGb: 10 })).toEqual({ maxDiskGb: 10 })
  })

  it('checks before a job only what can be checked there: a window, a load or a disk, and not the caps', () => {
    expect(isGateable({ windows: [NIGHT] } as never)).toBe(true)
    expect(isGateable({ maxLoadPerCore: 1 })).toBe(true)
    expect(isGateable({ maxDiskGb: 1 })).toBe(true)
    expect(isGateable({ maxCores: 2, maxMemoryGb: 4 })).toBe(false)
    expect(isGateable(undefined)).toBe(false)
  })

  describe('the service container of the lifecycle job', () => {
    it.each([
      [{ maxCores: 4, maxMemoryGb: 8 }, '--cpus 2 --memory 4096m'],
      [{ maxCores: 1 }, '--cpus 0.5'],
      [{ maxCores: 3 }, '--cpus 1.5'],
      [{ maxMemoryGb: 0.25 }, '--memory 256m'],
      [{ maxMemoryGb: 3 }, '--memory 1536m'],
      [{ maxDiskGb: 10 }, ''],
      [undefined, '']
    ])('is held to half of the caps of %j: %j', (commitment, options) => {
      expect(serviceContainerOptions(commitment)).toBe(options)
    })
  })

  describe('what it warns about', () => {
    // #1425: with no window, load or disk limit no commitment job runs, and a missing Docker fails at the set-up of the lifecycle job, before any step
    it.each([
      ['a window', { windows: [NIGHT] }],
      ['a load limit', { maxLoadPerCore: 0.5 }],
      ['a disk limit', { maxDiskGb: 40 }]
    ])('says that the commitment job checks Docker on a machine that commits to %s', (_name, commitment) => {
      const text = warningsOf(planAt(runnerCi(commitment))).join('\n')
      expect(text).toContain('The commitment job checks it, and the other tools the jobs need, before the heavy jobs')
      expect(text).not.toContain('No commitment job checks this machine')
    })

    it.each([
      ['nothing', undefined],
      ['caps and a priority only', { maxCores: 4, maxMemoryGb: 8, lowPriority: true }]
    ])('says that no commitment job checks a machine that commits to %s, and how a missing Docker fails', (_name, commitment) => {
      const text = warningsOf(planAt(runnerCi(commitment))).join('\n')
      expect(text).toContain('No commitment job checks this machine (no window, load or disk limit), so a missing Docker fails at "Set up job" with "docker: command not found"')
      expect(text).not.toContain('The commitment job checks it')
    })

    it('warns, on Linux, that only the PostgreSQL container is held to the caps and any other container is not', () => {
      const text = warningsOf(planAt(runnerCi({ maxCores: 4 }))).join('\n')
      expect(text).toContain("mac-mini caps its cores or its memory: the runner's own processes are held to them by the service limits that sf ci machine join renders")
      expect(text).toContain('sf ci machine verify mac-mini says whether they are in effect')
      expect(text).toContain('the PostgreSQL service container of the lifecycle job is held to half of each cap (--cpus, --memory)')
      expect(text).toContain(
        'Any other container a job starts (docker run, docker compose, a container action) runs under the Docker daemon, outside the cgroup of the runner service and so outside its limits'
      )
    })

    it('has no warning about the caps of a Mac or a Windows runner any more: such a runner is refused, never planned', () => {
      for (const platform of ['macos', 'windows']) expect(planAt(runnerCi({ maxMemoryGb: 4 }, { platform, arch: 'arm64' })).ok).toBe(false)
    })

    it('says nothing of caps for a machine that has none, and nothing at all for a project that chose nothing', () => {
      expect(warningsOf(planAt(runnerCi({ windows: [{ days: ['sun'], from: '00:00', to: '23:59' }], timezone: 'UTC' }))).join('\n')).not.toContain('caps')
      expect(warningsOf(planAt(DEFAULT_CI))).toEqual([])
    })

    describe('the nightly schedule against the windows (a warning, and nothing is moved)', () => {
      const text = (commitment: Record<string, unknown>, now?: Date) => warningsOf(planAt(runnerCi(commitment), now)).join('\n')

      it('is Monday 03:00 UTC, which is what the template schedules', () => {
        expect(NIGHTLY_SCHEDULE).toEqual({ cron: '0 3 * * 1', utcDay: 1, hour: 3, minute: 0 })
      })

      it('warns when the schedule is outside every window every week, with its time on the clock of the machine and the way to change a window', () => {
        // Monday 03:00 UTC is Monday 04:00 in Paris in winter and 05:00 in summer: the window of Sunday, which opens nothing, is the only one that could cover it
        const warning = text({ windows: [NIGHT], timezone: 'Europe/Paris' })
        expect(warning).toContain('The nightly full suites run on mac-mini, and the schedule of the workflow (0 3 * * 1, in UTC) is mon 04:00 on its clock')
        expect(warning).toContain('outside its windows (mon-fri 20:00-07:00, Europe/Paris) every week')
        expect(warning).toContain('Nothing was moved. Change a window with sf ci machine commit mac-mini --window, or change the schedule of the workflow by hand.')
      })

      it('says nothing when a window opened the evening before covers the schedule in winter and in summer', () => {
        expect(text({ windows: [{ days: ['sun'], from: '20:00', to: '07:00' }], timezone: 'Europe/Paris' })).not.toContain('nightly full suites')
      })

      it('says on how many weeks it is outside when the change of the clocks moves it out of a window', () => {
        // Sunday 20:00 to Monday 04:30: Monday 03:00 UTC is 04:00 in Paris in winter (inside) and 05:00 in summer (outside)
        const warning = text({ windows: [{ days: ['sun'], from: '20:00', to: '04:30' }], timezone: 'Europe/Paris' })
        expect(warning).toMatch(/outside its windows \(sun 20:00-04:30, Europe\/Paris\) on \d+ of the next 52 weeks \(the clocks change\)/)
      })

      it('checks nothing without a recorded time zone: nobody can tell what the schedule is on the clock of the machine', () => {
        expect(text({ windows: [NIGHT] })).not.toContain('nightly full suites')
      })

      it('checks nothing when the nightly suites are not on that machine', () => {
        const result = planAt({ ...runnerCi({ windows: [NIGHT], timezone: 'Europe/Paris' }), policy: { mode: 'fixed' }, placement: { ...DEFAULT_CI.placement, prReady: 'mac-mini' } })
        expect(planned(result).places.nightly).toEqual({ type: 'github' })
        expect(warningsOf(result).join('\n')).not.toContain('nightly full suites')
      })

      it('reads the schedule from the date it is asked on: the next Monday after now', () => {
        const monday = new Date('2026-12-28T03:00:00Z')
        const same = scheduleOutsideWindows({ windows: [NIGHT], timezone: 'Europe/Paris' }, monday)
        expect(same).toMatchObject({ weeks: 52, outside: 52 })
        expect(scheduleOutsideWindows({ windows: [NIGHT], timezone: 'Europe/Paris' }, new Date('2026-12-28T02:59:00Z'))?.first).toBe('mon 04:00')
        expect(scheduleOutsideWindows({ windows: [{ days: ['sun'], from: '20:00', to: '07:00' }], timezone: 'Europe/Paris' }, NOW)).toBeUndefined()
        expect(scheduleOutsideWindows({ maxDiskGb: 10 }, NOW)).toBeUndefined()
      })
    })
  })

  describe('the required checks of the branches the pull requests go to', () => {
    const committed = planned(planAt(runnerCi({ windows: [NIGHT], timezone: 'Europe/Paris' })))
    const plain = planned(planAt(runnerCi(undefined)))

    it('warns only for a plan whose heavy jobs a commitment can hold back', () => {
      expect(requiredCheckWarnings(plain, [...NOT_REQUIRED_CHECKS])).toEqual([])
      expect(requiredCheckWarnings(GITHUB_ONLY_PLAN, undefined)).toEqual([])
    })

    it('says nothing when the branches require the gate and nothing else', () => {
      expect(requiredCheckWarnings(committed, [REQUIRED_CHECK])).toEqual([])
      expect(requiredCheckWarnings(committed, [])).toEqual([])
      expect(requiredCheckWarnings(committed, ['some other app / check'])).toEqual([])
    })

    it.each(NOT_REQUIRED_CHECKS)('warns that %s is a required check, and which one to require', (name) => {
      const [warning, ...rest] = requiredCheckWarnings(committed, [REQUIRED_CHECK, name])
      expect(rest).toEqual([])
      expect(warning).toContain(`${name} is a required check of a branch the pull requests go to`)
      expect(warning).toContain('GitHub counts a skipped required check as a success')
      expect(warning).toContain(`Require ${REQUIRED_CHECK} only`)
    })

    it('names every one of them in one warning', () => {
      const [warning, ...rest] = requiredCheckWarnings(committed, [...NOT_REQUIRED_CHECKS])
      expect(rest).toEqual([])
      for (const name of NOT_REQUIRED_CHECKS) expect(warning).toContain(name)
      expect(warning).toContain(' are a required check')
    })

    it('says so when GitHub could not be asked, instead of saying nothing', () => {
      const [warning] = requiredCheckWarnings(committed, undefined)
      expect(warning).toContain('could not be read from GitHub')
      expect(warning).toContain(`only ${REQUIRED_CHECK} is required`)
    })
  })
})
