import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { prReadyGateRemedy, prReadyGateSummary, resolvePrReadyGate } from '../../../ci/pr-ready-gate'

// #1417 (FR-CIP-003) — which check makes a pull request ready is read from `ci.placement.prReady`. The shell gate has its own reader of the
// manifest (`resolve_pr_ready_placement`, run against this one in github-projects-cli.pr-ready-placement.spec.ts); this spec is the contract
// of the TypeScript side, which `sf status`, `sf workflow show` and `sf ci placement` print.

const machine = (extra: Record<string, unknown> = {}) => ({ label: 'mac-mini', platform: 'macos', trusted: true, ...extra })
const placed = (prReady: unknown, rest: Record<string, unknown> = {}) => ({ ci: { placement: { prReady }, ...rest } })
const onMachine = (extra: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => placed('mac-mini', { resources: { github: {}, local: {}, machines: [machine(extra)] }, ...rest })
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
      const gate = resolvePrReadyGate(root, withStatuses(onMachine({ via: 'runner' })))
      expect(gate).toMatchObject({ resource: 'mac-mini', mode: 'forge', via: 'runner', recorded: true, allowedProvenance: [] })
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
    expect(summary(onMachine({ via: 'runner' }))).toBe('the required checks of the base branch on GitHub, run on mac-mini, a self-hosted runner (ci.placement.prReady: mac-mini)')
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
    expect(remedy(onMachine({ via: 'runner' }), 'feature/42-work')).toBe('gh workflow run <workflow> --ref feature/42-work')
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
