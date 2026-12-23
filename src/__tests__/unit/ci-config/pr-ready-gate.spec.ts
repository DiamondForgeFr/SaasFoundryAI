import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { readCiPlacement, type CiPlacementReading } from '../../../ci/placement'
import { prReadyGateRemedy, prReadyGateSummary, resolvePrReadyGate } from '../../../ci/pr-ready-gate'

// #1417 (FR-CIP-003) — which check makes a pull request ready is read from `ci.placement.prReady`. The shell gate reads the same placement
// through the CLI (`sf ci placement --json`, `resolve_pr_ready_placement`, run against this one in
// github-projects-cli.pr-ready-placement.spec.ts); this spec is the contract of the TypeScript side, which `sf status`, `sf workflow show` and
// `sf ci placement` print.

const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', trusted: true, ...extra })
const placed = (prReady: unknown, rest: Record<string, unknown> = {}) => ({ ci: { placement: { prReady }, ...rest } })
const onMachine = (extra: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => placed('mac-mini', { resources: { github: {}, local: {}, machines: [machine(extra)] }, ...rest })
/** A self-hosted runner is a Linux machine (#1423): a Mac or a Windows machine recorded as one takes no work, so the runner of these tests is not one. */
const onRunner = () => placed('build-box', { resources: { github: {}, local: {}, machines: [{ label: 'build-box', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }] } })
const withStatuses = (manifest: Record<string, unknown>, requiredStatuses: unknown = ['local-unit', 'local-lint']) => ({ ...manifest, workflow: { localCi: { requiredStatuses } } })

describe('resolvePrReadyGate (#1417)', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sf-pr-ready-gate-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  describe('where the check is placed decides what the gate reads', () => {
    it('reads the local statuses of a project that records nothing, as before the placement existed', () => {
      const gate = resolvePrReadyGate(root, withStatuses({}))
      expect(gate).toMatchObject({ resource: 'local', mode: 'statuses', overflow: null, allowedProvenance: ['local'], recorded: false })
      expect(gate.fallback).toBeUndefined()
      expect(gate.via).toBeUndefined()
      expect(gate.statuses).toMatchObject({ source: 'manifest', requiredStatuses: ['local-unit', 'local-lint'] })
    })

    it('reads them for a check placed on this computer, and says the placement was recorded', () => {
      const gate = resolvePrReadyGate(root, withStatuses(placed('local')))
      expect(gate).toMatchObject({ resource: 'local', mode: 'statuses', recorded: true, allowedProvenance: ['local'] })
    })

    it('reads the required checks of the base branch for a check placed on GitHub, and no local statuses', () => {
      const gate = resolvePrReadyGate(root, withStatuses(placed('github')))
      expect(gate).toMatchObject({ resource: 'github', mode: 'forge', recorded: true, allowedProvenance: [] })
      expect(gate.statuses).toBeUndefined()
    })

    it('reads the local statuses for a machine an executor drives, published from that machine only', () => {
      const gate = resolvePrReadyGate(root, withStatuses(onMachine()))
      expect(gate).toMatchObject({ resource: 'mac-mini', mode: 'statuses', via: 'executor', recorded: true, allowedProvenance: ['mac-mini'] })
      expect(gate.statuses).toMatchObject({ source: 'manifest' })
    })

    it('reads a machine whose via is executor the same', () => {
      expect(resolvePrReadyGate(root, onMachine({ via: 'executor' }))).toMatchObject({ mode: 'statuses', via: 'executor' })
    })

    it('reads the required checks of GitHub for a machine registered as a self-hosted runner', () => {
      const gate = resolvePrReadyGate(root, withStatuses(onRunner()))
      expect(gate).toMatchObject({ resource: 'build-box', mode: 'forge', via: 'runner', recorded: true, allowedProvenance: [] })
      expect(gate.statuses).toBeUndefined()
    })

    it('never reads workflow.localCi.requiredStatuses in forge mode, however it is written', () => {
      const gate = resolvePrReadyGate(root, withStatuses(placed('github'), 'not a list'))
      expect(gate.mode).toBe('forge')
      expect(gate.statuses).toBeUndefined()
    })

    it('reads the same statuses as the local gate does, a Molten pipeline included', () => {
      mkdirSync(path.join(root, '.molten'))
      writeFileSync(path.join(root, '.molten', 'project.json'), JSON.stringify({ ci: { statuses: 'github', jobs: [{ name: 'unit' }, { name: 'lint' }] } }))
      const gate = resolvePrReadyGate(root, placed('local'))
      expect(gate.statuses).toEqual({ source: 'molten', requiredStatuses: ['local-unit', 'local-lint'] })
    })

    it('keeps an unreadable declaration as the error of the statuses, never as a weaker gate', () => {
      const gate = resolvePrReadyGate(root, withStatuses(placed('local'), 'nope'))
      expect(gate.statuses).toEqual({ error: expect.stringContaining('workflow.localCi.requiredStatuses') })
    })
  })

  describe('where a status may say it ran (rule P)', () => {
    it('is this computer and the overflow target, for a check placed on this computer', () => {
      const gate = resolvePrReadyGate(root, placed('local', { overflow: { to: 'github', when: 'loaded' } }))
      expect(gate).toMatchObject({ overflow: 'github', allowedProvenance: ['local', 'github'] })
    })

    it('is a machine the overflow names, in the label it was declared with', () => {
      const gate = resolvePrReadyGate(root, placed('local', { resources: { machines: [machine()] }, overflow: { to: 'mac-mini', when: 'loaded' } }))
      expect(gate).toMatchObject({ overflow: 'mac-mini', allowedProvenance: ['local', 'mac-mini'] })
    })

    it('is that machine only, for a check placed on a machine, whatever the overflow says', () => {
      const gate = resolvePrReadyGate(root, onMachine({}, { overflow: { to: 'github', when: 'loaded' } }))
      expect(gate.allowedProvenance).toEqual(['mac-mini'])
      expect(gate.overflow).toBe('github')
    })

    it('ignores an overflow that does not hold, as the reader does: nothing overflows', () => {
      for (const overflow of [{ to: 'GitHub', when: 'loaded' }, { to: 'box', when: 'loaded' }, { to: 'github' }, { to: 'github', when: 'always' }, 'github', null]) {
        expect(resolvePrReadyGate(root, placed('local', { overflow }))).toMatchObject({ overflow: null, allowedProvenance: ['local'] })
      }
    })
  })

  describe('a placement that cannot be used falls back to the local statuses, the stricter gate, and says why', () => {
    it.each([
      ['a prReady that names no declared resource', placed('mac-mini')],
      ['a prReady in another case than the declared resource', placed('GitHub')],
      ['a prReady that is a number', placed(7)],
      ['a prReady that is null', placed(null)],
      ['a prReady that is a list', placed(['github'])],
      ['a machine the reader drops (no platform)', onMachine({ platform: undefined })],
      ['a machine whose via is neither value', onMachine({ via: 'ssh' })],
      ['a machine whose via is null', onMachine({ via: null })],
      ['a ci block that is a string', { ci: 'github' }],
      ['a ci block that is null', { ci: null }],
      ['a ci block that is a list', { ci: [] }],
      ['a placement that is a list', { ci: { placement: ['github'] } }],
      ['a placement that is a string', { ci: { placement: 'github' } }]
    ])('for %s', (_name, manifest) => {
      const gate = resolvePrReadyGate(root, withStatuses(manifest))
      expect(gate).toMatchObject({ resource: 'local', mode: 'statuses', recorded: false })
      expect(gate.fallback).toEqual(expect.any(String))
      expect(gate.fallback).not.toBe('')
      expect(gate.statuses).toMatchObject({ source: 'manifest' })
    })

    it.each([
      ['no ci block', {}],
      ['an empty ci block', { ci: {} }],
      ['a ci block with no placement', { ci: { overflow: { to: 'github', when: 'loaded' } } }],
      ['a placement without prReady', { ci: { placement: { nightly: 'github' } } }],
      ['a prReady on this computer', placed('local')],
      ['a prReady on GitHub', placed('github')],
      ['a prReady on a machine', onMachine()]
    ])('does not for %s', (_name, manifest) => {
      expect(resolvePrReadyGate(root, manifest).fallback).toBeUndefined()
    })

    it('reads a manifest that is not an object as a project that records nothing', () => {
      for (const manifest of [null, undefined, 'x', 7, []]) {
        expect(resolvePrReadyGate(root, manifest)).toMatchObject({ resource: 'local', mode: 'statuses', recorded: false })
      }
    })

    it('never produces a forge gate for a placement it cannot use', () => {
      for (const prReady of ['mac-mini', 'GitHub', 7, null, ['github'], {}, '']) {
        expect(resolvePrReadyGate(root, placed(prReady)).mode).toBe('statuses')
      }
    })
  })
})

describe('the manifest is not authoritative on its own: the gate follows the reader (#1417)', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sf-pr-ready-gate-state-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const stale = {
    path: 'ci.placement.prReady',
    issue: 'ci.placement.prReady is "mac-mini", which a constraint refuses (secrets-trusted: mac-mini is not trusted): the pull-request-ready check runs on github.',
    remediation: 'Set ci.placement.prReady to github in .saasfoundry.json, or choose where the work runs with sf ci policy set fixed <resource>.',
    kind: 'state'
  }
  /** The reading of a manifest, with what a reader that knows the constraints says on top of it. */
  const reading = (manifest: unknown, issues: unknown[] = [], placement: Record<string, unknown> = {}): CiPlacementReading => {
    const base = readCiPlacement(manifest)
    return { ...base, issues: [...base.issues, ...(issues as CiPlacementReading['issues'])], placement: { ...base.placement, ...placement } as CiPlacementReading['placement'] }
  }

  it('reports no state issue for a manifest the reader finds consistent', () => {
    for (const manifest of [{}, placed('local'), placed('github'), onMachine(), onRunner()]) {
      expect(resolvePrReadyGate(root, withStatuses(manifest)).stateIssues).toEqual([])
    }
  })

  it('lists what the reader reports of where the placement of the check stands, with how to fix it, and refuses', () => {
    const manifest = withStatuses(onMachine())
    const gate = resolvePrReadyGate(root, manifest, reading(manifest, [stale, { ...stale, issue: 'A second thing about the check no longer holds.' }]))
    expect(gate.stateIssues).toEqual([
      { path: stale.path, issue: stale.issue, remediation: stale.remediation },
      { path: stale.path, issue: 'A second thing about the check no longer holds.', remediation: stale.remediation }
    ])
    expect(prReadyGateSummary(gate)).toBe('refused: the placement recorded in .saasfoundry.json no longer holds against the constraints of the CI (sf ci placement says why)')
  })

  // The issues about another kind of work, and the one about the pull requests of a fork (which depends on a visibility read over the
  // network, and which this gate never serves: a fork's pull request is refused before it), do not stop every pull request of the project.
  describe('only the state issues about the check itself concern the gate', () => {
    const nightly = { ...stale, path: 'ci.placement.nightly', issue: 'The nightly full suites cannot be placed.' }
    const fork = { ...stale, path: 'ci.placement.forkPullRequests', issue: 'Pull requests from a fork cannot be placed.' }

    it.each([
      ['another kind of work', nightly],
      ['the pull requests of a fork', fork]
    ])('does not refuse for a state issue about %s', (_name, other) => {
      const manifest = withStatuses(placed('local'))
      const gate = resolvePrReadyGate(root, manifest, reading(manifest, [other]))
      expect(gate.stateIssues).toEqual([])
      expect(prReadyGateSummary(gate)).not.toMatch(/^refused/)
    })

    it('keeps the issue of the check beside them, and no other', () => {
      const manifest = withStatuses(placed('local'))
      const gate = resolvePrReadyGate(root, manifest, reading(manifest, [nightly, fork, stale]))
      expect(gate.stateIssues).toEqual([{ path: stale.path, issue: stale.issue, remediation: stale.remediation }])
    })

    it('still says a check no resource can take has no resource, when the reader only reports other issues', () => {
      const manifest = withStatuses(placed('github'))
      const gate = resolvePrReadyGate(root, manifest, reading(manifest, [nightly, fork], { prReady: null }))
      expect(gate.stateIssues).toEqual([
        { path: 'ci.placement.prReady', issue: 'The pull-request-ready check cannot be placed: no resource can take it.', remediation: 'Run sf ci placement to see which constraint leaves it none.' }
      ])
    })

    it('does not fall back for a shape issue about another kind of work either: only the paths of the check do', () => {
      const manifest = withStatuses(placed('local'))
      const gate = resolvePrReadyGate(root, manifest, reading(manifest, [{ ...nightly, kind: 'shape' }]))
      expect(gate.fallback).toBeUndefined()
    })
  })

  it('does not mistake a state issue about the pull-request-ready check for a value that does not hold: nothing falls back', () => {
    const manifest = withStatuses(placed('local'))
    const gate = resolvePrReadyGate(root, manifest, reading(manifest, [stale]))
    expect(gate.fallback).toBeUndefined()
    expect(gate.recorded).toBe(true)
    expect(gate.stateIssues).toHaveLength(1)
  })

  it('still falls back for a value that does not hold, which the reader reports as a shape issue', () => {
    const manifest = withStatuses(placed('local'))
    const gate = resolvePrReadyGate(root, manifest, reading(manifest, [{ ...stale, kind: 'shape' }]))
    expect(gate.fallback).toBe(stale.issue)
    expect(gate.recorded).toBe(false)
    expect(gate.stateIssues).toEqual([])
  })

  it('refuses a check the reader leaves no resource, and reads it as local meanwhile', () => {
    const manifest = withStatuses(placed('github'))
    const gate = resolvePrReadyGate(root, manifest, reading(manifest, [], { prReady: null }))
    expect(gate).toMatchObject({ resource: 'local', mode: 'statuses' })
    expect(gate.stateIssues).toEqual([
      { path: 'ci.placement.prReady', issue: 'The pull-request-ready check cannot be placed: no resource can take it.', remediation: 'Run sf ci placement to see which constraint leaves it none.' }
    ])
    expect(prReadyGateSummary(gate)).toMatch(/^refused: /)
  })

  it('says it once when the reader already says why the check has no resource', () => {
    const manifest = withStatuses(placed('github'))
    const unplaced = { ...stale, issue: 'The pull-request-ready check cannot be placed: this work needs secrets, and no declared resource is trusted.' }
    const gate = resolvePrReadyGate(root, manifest, reading(manifest, [unplaced], { prReady: null }))
    expect(gate.stateIssues).toEqual([{ path: unplaced.path, issue: unplaced.issue, remediation: unplaced.remediation }])
  })

  it('reads the placement of the reading it is given, not the one the manifest records', () => {
    const manifest = withStatuses(placed('local'))
    expect(resolvePrReadyGate(root, manifest, reading(manifest, [], { prReady: 'github' }))).toMatchObject({ resource: 'github', mode: 'forge' })
  })
})

describe('prReadyGateSummary and prReadyGateRemedy (#1417)', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'sf-pr-ready-gate-summary-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const summary = (manifest: unknown) => prReadyGateSummary(resolvePrReadyGate(root, manifest))
  const remedy = (manifest: unknown, branch?: string) => prReadyGateRemedy(resolvePrReadyGate(root, manifest), root, branch)

  it('keeps the line of a project that records nothing exactly as the local gate wrote it', () => {
    expect(summary(withStatuses({}))).toBe('2 statuses from workflow.localCi.requiredStatuses')
    expect(summary(withStatuses(placed('local')))).toBe('2 statuses from workflow.localCi.requiredStatuses')
  })

  it('says where the statuses are published from, for a machine an executor drives', () => {
    expect(summary(withStatuses(onMachine()))).toBe('2 statuses from workflow.localCi.requiredStatuses, published from mac-mini (ci.placement.prReady: mac-mini)')
  })

  it('names the required checks of the base branch, for GitHub and for a self-hosted runner', () => {
    expect(summary(placed('github'))).toBe('the required checks of the base branch on GitHub (ci.placement.prReady: github)')
    expect(summary(onRunner())).toBe('the required checks of the base branch on GitHub, run on build-box, a self-hosted runner (ci.placement.prReady: build-box)')
  })

  it('shows the local statuses with the reason when the placement cannot be used', () => {
    const line = summary(withStatuses(placed('mac-mini')))
    expect(line).toContain('2 statuses from workflow.localCi.requiredStatuses; the placement cannot be used, so the local CI is checked (')
    expect(line).toContain('mac-mini')
  })

  it('shows an unreadable declaration as such, not as an empty gate', () => {
    expect(summary(withStatuses({}, 'nope'))).toMatch(/^unreadable \(workflow\.localCi\.requiredStatuses must be a list/)
  })

  it('names the command a refusal gives: gh workflow run on GitHub, the pipeline or the suite otherwise', () => {
    expect(remedy(placed('github'), 'feature/42-work')).toBe('gh workflow run <workflow> --ref feature/42-work')
    expect(remedy(onRunner(), 'feature/42-work')).toBe('gh workflow run <workflow> --ref feature/42-work')
    expect(remedy({}, 'feature/42-work')).toBe(`the project's suite, then workflow-cli.sh ai-status <ticket> "Local CI" success`)
    expect(remedy(withStatuses({}), 'feature/42-work')).toBe("the project's local CI")
    expect(remedy(withStatuses(onMachine()), 'feature/42-work')).toBe("the project's local CI, on mac-mini")
    expect(remedy(withStatuses({}, []), 'feature/42-work')).toBe('nothing: no local CI is declared')
    expect(remedy(withStatuses({}, 'nope'), 'feature/42-work')).toBe('sf workflow validate')
  })

  it('names molten ci run when the pipeline publishes the statuses, on the machine when the check is placed on one', () => {
    mkdirSync(path.join(root, '.molten'))
    writeFileSync(path.join(root, '.molten', 'project.json'), JSON.stringify({ ci: { statuses: 'github', jobs: [{ name: 'unit' }] } }))
    expect(remedy({}, 'feature/42-work')).toBe('molten ci run feature/42-work')
    expect(remedy(onMachine(), 'feature/42-work')).toBe('molten ci run feature/42-work, on mac-mini')
    expect(remedy(withStatuses({}), 'feature/42-work')).toBe('molten ci run feature/42-work')
  })

  it('names the branch placeholder when no branch is given', () => {
    expect(remedy(placed('github'))).toBe('gh workflow run <workflow> --ref <branch>')
  })
})
