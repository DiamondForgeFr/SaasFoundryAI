import { isDeepStrictEqual } from 'node:util'

import type { PlacementContext } from '../../../ci/constraints'
import { planDefinitions } from '../../../ci/definitions'
import { RemovalRefused, parseMoves, planMachineRemoval, type RemovalPlan } from '../../../ci/machine/remove-plan'
import { nextCiBlock, planFixedPolicy, readCiPlacement } from '../../../ci/placement'
import { CiPlacementError } from '../../../ci/placement-record'
import { WORKFLOW_KINDS } from '../../../ci/workflow-plan'
import { reportSandbox, withoutGitEnv, type ReportSandbox } from '../../helpers/report-sandbox'

// #1421 (FR-CIP-007), third review, M2: removing a machine never moves work that was not on it, whatever the project. Where the generated workflow runs a kind that did not run
// on the machine is the same before and after, and a project that `sf ci generate` plans before is one it plans after. Checked over a small matrix (one or two machines, a
// Linux computer or a Mac, what each kind needs, every policy, with and without --move), so that a case nobody wrote down is still looked at. A removal that cannot keep the
// work where it is refuses, and the matrix counts those too: a matrix in which nothing is ever refused would prove nothing.

const vault = { label: 'vault', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }
const SECOND_MACHINES: Record<string, Array<Record<string, unknown>>> = {
  alone: [],
  'with a trusted Linux runner': [{ label: 'other', platform: 'linux', arch: 'x64', trusted: true, via: 'runner' }],
  'with a Linux executor that is not trusted': [{ label: 'other', platform: 'linux', arch: 'x64', trusted: false, via: 'executor' }],
  'with a trusted Mac an executor drives': [{ label: 'other', platform: 'macos', arch: 'arm64', trusted: true, via: 'executor' }]
}
const COMPUTERS = { linux: { platform: 'linux', arch: 'x64' }, mac: { platform: 'macos', arch: 'arm64' } } as const
const NEEDS: Record<string, Record<string, unknown>> = {
  nothing: {},
  'secrets for the nightly suites': { nightly: { secrets: true } },
  'secrets for the pull-request-ready check': { prReady: { secrets: true } },
  'Linux for the nightly suites': { nightly: { platform: 'linux' } },
  'secrets and Linux for the nightly suites': { nightly: { secrets: true, platform: 'linux' } }
}
/**
 * `undefined`: no policy and nothing recorded; `recorded`: no policy, and two kinds recorded on the machine; `spread`: no policy, the kinds recorded one by one on the machine, this
 * computer and GitHub; otherwise the resource `sf ci policy set fixed <resource>` fixes.
 */
const POLICIES = [undefined, 'recorded', 'spread', 'github', 'local', 'vault', 'other'] as const
const MOVES: Record<string, string[]> = {
  'no --move': [],
  '--move nightly=github': ['nightly=github'],
  '--move nightly=local': ['nightly=local'],
  '--move prReady=github': ['prReady=github'],
  '--move prReady=local': ['prReady=local'],
  '--move release=github': ['release=github'],
  '--move nightly=other': ['nightly=other']
}

describe('a removal does not move work that was not on the machine, over a matrix of projects (#1421)', () => {
  let restoreEnv: () => void
  let sandbox: ReportSandbox
  beforeAll(() => {
    restoreEnv = withoutGitEnv()
    sandbox = reportSandbox(undefined)
  })
  afterAll(() => {
    sandbox.cleanup()
    restoreEnv()
  })

  it('keeps the place of every kind of the workflow that did not run on the machine, or refuses', () => {
    const failures: string[] = []
    const seen = { projects: 0, accepted: 0, refused: 0, keptWorkRefusals: 0, unplaced: 0, policyKept: 0, policyDropped: 0, placedByThePolicyThatStays: 0, compared: 0 }
    const resourceOfPolicy = (block: Record<string, unknown> | undefined): unknown => (block?.policy as { resource?: unknown } | undefined)?.resource

    for (const [machines, second] of Object.entries(SECOND_MACHINES)) {
      for (const [computer, platform] of Object.entries(COMPUTERS)) {
        for (const [need, needs] of Object.entries(NEEDS)) {
          for (const policy of POLICIES) {
            if (policy === 'other' && second.length === 0) continue
            const context: PlacementContext = { localPlatform: platform }
            const base: Record<string, unknown> = { resources: { github: {}, local: {}, machines: [vault, ...second] }, needs }
            const header = { version: '1.0.0', structure: 'monorepo', projectName: 'external', manifestVersion: 5 }
            let ci: Record<string, unknown>
            if (policy === undefined) ci = base
            else if (policy === 'recorded') ci = { ...base, placement: { nightly: 'vault', prReady: 'vault' } }
            else if (policy === 'spread') ci = { ...base, placement: { agentTests: 'vault', prReady: 'local', nightly: 'vault', release: 'github' } }
            else {
              const planned = planFixedPolicy(readCiPlacement({ ...header, ci: base }, { context }), policy, context)
              if (!planned.ok) continue
              ci = nextCiBlock(base, planned)
            }
            const manifest = { ...header, ci }

            for (const [move, moves] of Object.entries(MOVES)) {
              const name = `${machines}, on ${computer}, needs ${need}, policy ${policy ?? 'none'}, ${move}`
              seen.projects++
              let removal: RemovalPlan
              try {
                removal = planMachineRemoval({ manifest, label: 'vault', moves: parseMoves(moves), context, root: sandbox.root })
              } catch (error) {
                if (!(error instanceof CiPlacementError)) throw error
                seen.refused++
                if (error instanceof RemovalRefused && error.message.includes('a removal does not move work that was not on the machine')) seen.keptWorkRefusals++
                continue
              }
              if (removal.next === null) {
                seen.unplaced++
                continue
              }
              seen.accepted++
              if (removal.policyDropped !== null) seen.policyDropped++
              else if (typeof resourceOfPolicy(removal.next) === 'string') seen.policyKept++
              if (typeof resourceOfPolicy(removal.next) === 'string' && removal.kinds.some((entry) => entry.displaced && !entry.chosen && entry.after !== null)) seen.placedByThePolicyThatStays++

              const asked: PlacementContext = { ...context, visibility: 'private' }
              const before = planDefinitions(manifest, sandbox.root, asked)
              const after = planDefinitions({ ...manifest, ci: removal.next }, sandbox.root, asked)
              if (!before.ok) continue
              if (!after.ok) {
                failures.push(`${name}: the project generated, and the one that is left is refused (${after.refusals.map((refusal) => refusal.path).join(', ')})`)
                continue
              }
              seen.compared++
              for (const kind of WORKFLOW_KINDS) {
                if (removal.kinds.find((entry) => entry.kind === kind)?.displaced === true) continue
                if (!isDeepStrictEqual(before.plan.places[kind], after.plan.places[kind])) {
                  failures.push(`${name}: ${kind} ran on ${JSON.stringify(before.plan.places[kind])} and would run on ${JSON.stringify(after.plan.places[kind])}`)
                }
              }
            }
          }
        }
      }
    }

    expect(failures.slice(0, 8)).toEqual([])
    // the matrix is not empty: removals are accepted, refused (some of them to keep the work where it is) and left unplaced, the policy is kept and dropped, and a kind is placed
    // by the policy that stays
    expect(seen.projects).toBeGreaterThan(1500)
    expect(seen.accepted).toBeGreaterThan(300)
    expect(seen.compared).toBeGreaterThan(300)
    expect(seen.refused).toBeGreaterThan(50)
    expect(seen.keptWorkRefusals).toBeGreaterThan(0)
    expect(seen.unplaced).toBeGreaterThan(10)
    expect(seen.policyKept).toBeGreaterThan(50)
    expect(seen.policyDropped).toBeGreaterThan(5)
    expect(seen.placedByThePolicyThatStays).toBeGreaterThan(10)
  })
})
