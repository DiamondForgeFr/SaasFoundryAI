import type { BranchRef } from '../../../lines/branches'
import {
  defaultStreamLabel,
  gateRefusal,
  LINE_CREATE_REFUSALS,
  memoisedMilestoneSource,
  planFreeze,
  planLineCreate,
  planMilestoneLine,
  planStreamLine,
  releaseTrain,
  streamLabelError,
  type LineCreateInput,
  type LineCreatePlan,
  type LineCreateRefusal
} from '../../../lines/create'
import { judgeMilestoneGate } from '../../../lines/gate'
import type { Milestone, MilestoneRead } from '../../../lines/milestones'
import { resolveLines } from '../../../lines/resolve'
import { readLineSettings } from '../../../lines/settings'
import { milestone, milestonesRead } from '../../helpers/lines-git-fixture'

// #1437 (FR-LINES-006) — what `sf workflow line create` decides, from what was read: no git and no forge. The report is the one the
// resolver makes of the same branches and milestones, so "the line before" is the line `sf workflow line list` shows before it.

const TRAIN: Milestone[] = [milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28'), milestone('v1.9.0', '2027-03-31')]

interface Scenario {
  /** Branches on origin and here (the working branch is always there). */
  branches?: string[]
  /** Branches only in this clone. */
  localOnly?: string[]
  /** Branches only on origin. */
  originOnly?: string[]
  milestones?: MilestoneRead
  manifest?: unknown
}

/** The input of the planner for a repository described by its branches, its milestones and its manifest. */
function scenario(over: Scenario = {}): LineCreateInput {
  const manifest = over.manifest ?? {}
  const { settings } = readLineSettings(manifest)
  const refs: BranchRef[] = [
    ...['develop', ...(over.branches ?? [])].map((name): BranchRef => ({ name, where: ['local', 'origin'] })),
    ...(over.localOnly ?? []).map((name): BranchRef => ({ name, where: ['local'] })),
    ...(over.originOnly ?? []).map((name): BranchRef => ({ name, where: ['origin'] }))
  ].sort((a, b) => (a.name < b.name ? -1 : 1))
  const milestones = over.milestones ?? milestonesRead(...TRAIN)
  const report = resolveLines({
    workingBranch: 'develop',
    settings,
    releasePattern: 'rc-{version}',
    branches: { remote: 'origin', refs },
    milestones
  })
  return { report, milestones, refs, settings, releasePattern: 'rc-{version}', workingBranch: 'develop' }
}

const plan = (result: ReturnType<typeof planLineCreate>): LineCreatePlan => {
  if (!result.ok) throw new Error(`refused: ${result.refusal.code}: ${result.refusal.message}`)
  return result.plan
}
const refusal = (result: ReturnType<typeof planLineCreate>): LineCreateRefusal => {
  if (result.ok) throw new Error(`planned: ${JSON.stringify(result.plan)}`)
  return result.refusal
}

describe('planMilestoneLine', () => {
  describe('AC-1: the base', () => {
    it('is the line before it in release order when that milestone has a line', () => {
      const result = plan(planMilestoneLine('1.8.0', scenario({ branches: ['milestone/1.7.0'] })))

      expect(result).toMatchObject({
        kind: 'milestone',
        lineKind: 'milestone',
        branch: 'milestone/1.8.0',
        base: 'milestone/1.7.0',
        branchExists: false,
        version: '1.8.0',
        milestoneTitle: 'v1.8.0',
        gate: 'not-needed'
      })
      expect(result.baseReason).toContain('the line before 1.8.0 in release order (v1.7.0)')
    })

    it('is the working branch when the milestone before it has no line', () => {
      const result = plan(planMilestoneLine('1.8.0', scenario()))

      expect(result).toMatchObject({ base: 'develop', branch: 'milestone/1.8.0' })
      expect(result.baseReason).toContain('v1.7.0, the milestone before 1.8.0, has no milestone line')
    })

    it('is the working branch when the milestone before it is held by the release line', () => {
      const result = plan(planMilestoneLine('1.8.0', scenario({ branches: ['rc-1.7.0'] })))

      expect(result).toMatchObject({ base: 'develop' })
    })

    it('is the working branch when no open milestone comes before it, the active one being the line it is cut after', () => {
      // 1.6.0 shipped: 1.7.0 is the active milestone, so 1.8.0 is the first milestone after it, cut from the working branch
      const milestones = milestonesRead(milestone('v1.6.0', '2026-12-31', 'closed'), ...TRAIN.slice(1))

      expect(plan(planMilestoneLine('1.8.0', scenario({ milestones })))).toMatchObject({ base: 'develop' })
      expect(refusal(planMilestoneLine('1.7.0', scenario({ milestones }))).code).toBe('not-after-active')
    })

    it('follows the due dates, not the versions, when they disagree', () => {
      const milestones = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-03-01'), milestone('v1.8.0', '2027-01-15'))

      // by due date 1.8.0 ships before 1.7.0: the line before 1.7.0 is milestone/1.8.0
      expect(plan(planMilestoneLine('1.7.0', scenario({ milestones, branches: ['milestone/1.8.0'] })))).toMatchObject({ base: 'milestone/1.8.0' })
      expect(plan(planMilestoneLine('1.8.0', scenario({ milestones, branches: ['milestone/1.7.0'] })))).toMatchObject({ base: 'develop' })
    })

    it('leaves a stream milestone and a duplicated version out of the order', () => {
      const milestones = milestonesRead(...TRAIN, milestone('v1.75.0', '2027-02-01'), milestone('v1.7.5', '2027-02-02'), milestone('1.7.5', '2027-02-03'))
      const manifest = { workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode', milestones: ['v1.75.0'] }] } } }

      // 1.7.5 has two open milestones and 1.75.0 belongs to a stream: neither is "the line before 1.8.0"
      expect(plan(planMilestoneLine('1.8.0', scenario({ milestones, manifest, branches: ['milestone/1.7.0'] })))).toMatchObject({ base: 'milestone/1.7.0' })
    })

    it('says what is wrong when the base is only in this clone, and never cuts from a local branch', () => {
      const result = refusal(planMilestoneLine('1.8.0', scenario({ localOnly: ['milestone/1.7.0'] })))

      expect(result).toMatchObject({ code: 'base-not-on-origin', exit: 2 })
      expect(result.message).toContain('exists in this clone only')
      expect(result.remediation).toBe('Publish it first: git push -u origin milestone/1.7.0')
    })

    it('says the working branch is nowhere when origin does not have it', () => {
      const input = scenario()
      input.refs = input.refs.filter((ref) => ref.name !== 'develop')

      expect(refusal(planMilestoneLine('1.8.0', input))).toMatchObject({ code: 'base-not-on-origin', exit: 2, message: 'The base "develop" exists nowhere yet.' })
    })

    it('names the branch after the version without its leading v', () => {
      expect(plan(planMilestoneLine('v1.8.0', scenario()))).toMatchObject({ branch: 'milestone/1.8.0', version: '1.8.0' })
      expect(plan(planMilestoneLine('1.8.0-beta.1', scenario({ milestones: milestonesRead(...TRAIN, milestone('v1.8.0-beta.1', '2027-02-27')) })))).toMatchObject({ branch: 'milestone/1.8.0-beta.1' })
    })

    it('uses the pattern of the manifest', () => {
      const manifest = { workflow: { branchNaming: { milestone: 'line/m-{version}' } } }

      expect(plan(planMilestoneLine('1.8.0', scenario({ manifest })))).toMatchObject({ branch: 'line/m-1.8.0' })
    })
  })

  describe('refusals, exit 2: a rule says no and nothing is changed', () => {
    it('refuses a version that is the active milestone: its work belongs on the working branch', () => {
      const result = refusal(planMilestoneLine('1.6.0', scenario()))

      expect(result).toMatchObject({ code: 'not-after-active', exit: 2 })
      expect(result.message).toContain('is the active milestone of the working branch (v1.6.0)')
      expect(result.remediation).toContain('Work on "develop"')
    })

    it('refuses a version that comes before the active milestone', () => {
      const milestones = milestonesRead(milestone('v1.5.0', '2026-10-31'), ...TRAIN)
      // 1.5.0 is open and unnamed, so it is the active one; 1.6.0 is after it: the version before the active one is refused
      expect(refusal(planMilestoneLine('1.5.0', scenario({ milestones })))).toMatchObject({ code: 'not-after-active' })
      expect(refusal(planMilestoneLine('1.5.0', scenario({ milestones, branches: ['milestone/1.6.0'] }))).message).toContain('is the active milestone')
    })

    it('does not move the active milestone: it checks against the milestone the working branch is on, once a release line is open', () => {
      // rc-1.6.0 is open, so the working branch is on 1.7.0: 1.7.0 is refused and 1.8.0 is cut from the working branch
      const open = scenario({ branches: ['rc-1.6.0'] })

      expect(refusal(planMilestoneLine('1.7.0', open))).toMatchObject({ code: 'not-after-active' })
      expect(plan(planMilestoneLine('1.8.0', open))).toMatchObject({ base: 'develop' })
    })

    it('refuses a version that has no open milestone, and says how to create it', () => {
      const result = refusal(planMilestoneLine('2.0.0', scenario()))

      expect(result).toMatchObject({ code: 'milestone-missing', exit: 2 })
      expect(result.remediation).toContain('workflow-cli.sh milestone create v2.0.0 --due <YYYY-MM-DD>')
    })

    it('refuses a milestone that is closed: a milestone line stands for an open one', () => {
      expect(refusal(planMilestoneLine('1.8.0', scenario({ milestones: milestonesRead(...TRAIN.slice(0, 2), milestone('v1.8.0', '2027-02-28', 'closed')) }))).code).toBe('milestone-missing')
    })

    it('refuses a version with two open milestones, naming both', () => {
      const result = refusal(planMilestoneLine('1.8.0', scenario({ milestones: milestonesRead(...TRAIN, milestone('1.8.0', '2027-03-01')) })))

      expect(result).toMatchObject({ code: 'milestone-duplicate', exit: 2 })
      expect(result.message).toContain('"v1.8.0", "1.8.0"')
    })

    it('refuses a milestone that a stream owns', () => {
      const manifest = { workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode', milestones: ['v1.8.0'] }] } } }
      const result = refusal(planMilestoneLine('1.8.0', scenario({ manifest })))

      expect(result).toMatchObject({ code: 'milestone-of-stream', exit: 2 })
      expect(result.message).toContain('belongs to the stream "skylode"')
    })

    it('refuses a version that its release line holds: a version has one line', () => {
      expect(refusal(planMilestoneLine('1.8.0', scenario({ branches: ['rc-1.8.0'] })))).toMatchObject({ code: 'version-has-release-line', exit: 2 })
    })

    it('refuses a version that another branch already names, even spelled otherwise', () => {
      const result = refusal(planMilestoneLine('1.8.0', scenario({ branches: ['milestone/v1.8.0'] })))

      expect(result).toMatchObject({ code: 'version-has-branch', exit: 2 })
      expect(result.message).toContain('"milestone/v1.8.0"')
    })

    it('refuses a branch that exists in this clone only', () => {
      const result = refusal(planMilestoneLine('1.8.0', scenario({ localOnly: ['milestone/1.8.0'] })))

      expect(result).toMatchObject({ code: 'branch-local-only', exit: 2 })
      expect(result.remediation).toContain('git push -u origin milestone/1.8.0')
    })

    it('refuses a name that matches two patterns: it would be none of the lines', () => {
      const manifest = { workflow: { branchNaming: { milestone: 'rc-m{version}' } } }
      const result = refusal(planMilestoneLine('1.8.0', scenario({ manifest })))

      expect(result).toMatchObject({ code: 'pattern-overlap', exit: 2 })
      expect(result.message).toContain('the release and milestone patterns')
    })

    it('refuses a ticket tool that has no milestones, since a milestone line stands for one', () => {
      const result = refusal(planMilestoneLine('1.8.0', scenario({ milestones: { ok: false, reason: 'unsupported', detail: 'no workflow skill in this project' } })))

      expect(result).toMatchObject({ code: 'milestones-unsupported', exit: 2 })
      expect(result.remediation).toContain('A release line (--freeze) does not need one')
    })
  })

  describe('refusals, exit 1: it cannot tell, or it was misused', () => {
    it.each([
      ['next', 'invalid-version'],
      ['1.8', 'invalid-version'],
      ['', 'invalid-version']
    ])('refuses %j: it is not a version', (version, code) => {
      expect(refusal(planMilestoneLine(version, scenario()))).toMatchObject({ code, exit: 1 })
    })

    it('refuses when the milestones could not be read, with the remediation of the source', () => {
      const result = refusal(planMilestoneLine('1.8.0', scenario({ milestones: { ok: false, reason: 'failed', detail: 'HTTP 403', remediation: 'Run it again with --timeout 60.' } })))

      expect(result).toMatchObject({ code: 'milestones-unreadable', exit: 1, remediation: 'Run it again with --timeout 60.' })
      expect(result.message).toContain('HTTP 403')
    })

    it('refuses a skill older than this CLI as unreadable, not as "no milestones": the tool has them', () => {
      const result = refusal(
        planMilestoneLine('1.8.0', scenario({ milestones: { ok: false, reason: 'unsupported', detail: 'does not know "milestone list --json"', remediation: 'Run `sf update`.' } }))
      )

      expect(result).toMatchObject({ code: 'milestones-unreadable', exit: 1, remediation: 'Run `sf update`.' })
    })

    it('refuses offline: the order cannot be told without the milestones', () => {
      expect(refusal(planMilestoneLine('1.8.0', scenario({ milestones: { ok: false, reason: 'offline', detail: '--no-network was given' } })))).toMatchObject({
        code: 'milestones-unreadable',
        exit: 1
      })
    })
  })

  describe('idempotence', () => {
    it('plans no cut for a line already on origin, and keeps its protection to be checked', () => {
      const result = plan(planMilestoneLine('1.8.0', scenario({ branches: ['milestone/1.8.0'] })))

      expect(result).toMatchObject({ branch: 'milestone/1.8.0', branchExists: true, base: null, lineKind: 'milestone' })
    })

    it('is not asked for the order of a line that exists', () => {
      // the line of the active milestone is the working branch: a rerun after the milestone was landed must not be refused for it
      expect(plan(planMilestoneLine('1.6.0', scenario({ branches: ['milestone/1.6.0'] })))).toMatchObject({ branchExists: true })
    })

    it('refuses a branch that two spellings of one version make no line, and one whose milestone shipped', () => {
      expect(refusal(planMilestoneLine('1.8.0', scenario({ branches: ['milestone/1.8.0', 'milestone/v1.8.0'] }))).code).toBe('version-has-branch')

      const shipped = milestonesRead(...TRAIN.slice(0, 2), milestone('v1.8.0', '2027-02-28', 'closed'))
      expect(refusal(planMilestoneLine('1.8.0', scenario({ branches: ['milestone/1.8.0'], milestones: shipped }))).code).toBe('milestone-missing')
    })
  })
})

describe('planStreamLine', () => {
  it('AC-2: cuts stream/<name> from the working branch, with the label stream:<name>', () => {
    const result = plan(planStreamLine({ name: 'skylode' }, scenario()))

    expect(result).toMatchObject({
      kind: 'stream',
      lineKind: 'stream',
      branch: 'stream/skylode',
      base: 'develop',
      branchExists: false,
      stream: { name: 'skylode', label: 'stream:skylode', labelFromOption: false, declared: false },
      gate: 'not-needed'
    })
    expect(defaultStreamLabel('skylode')).toBe('stream:skylode')
  })

  it('takes --label over the default, and says so', () => {
    expect(plan(planStreamLine({ name: 'skylode', label: 'area: skylode' }, scenario())).stream).toEqual({ name: 'skylode', label: 'area: skylode', labelFromOption: true, declared: false })
  })

  it('uses the stream pattern of the manifest', () => {
    const manifest = { workflow: { branchNaming: { stream: 'work/{name}' } } }

    expect(plan(planStreamLine({ name: 'skylode' }, scenario({ manifest }))).branch).toBe('work/skylode')
  })

  it('is idempotent: a declared stream with the same label, and a branch on origin, plan nothing to do', () => {
    const manifest = { workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode' }] } } }
    const result = plan(planStreamLine({ name: 'skylode' }, scenario({ manifest, branches: ['stream/skylode'] })))

    expect(result).toMatchObject({ branchExists: true, base: null, stream: { declared: true } })
  })

  it('declares a stream whose branch already exists on origin and no manifest names: the case this command repairs', () => {
    const result = plan(planStreamLine({ name: 'skylode' }, scenario({ branches: ['stream/skylode'] })))

    expect(result).toMatchObject({ branchExists: true, stream: { declared: false } })
  })

  it('refuses the same name with another label: changing a declared stream is a ticket of its own', () => {
    const manifest = { workflow: { lines: { streams: [{ name: 'skylode', label: 'Skylode' }] } } }
    const result = refusal(planStreamLine({ name: 'skylode' }, scenario({ manifest })))

    expect(result).toMatchObject({ code: 'stream-label-mismatch', exit: 2 })
    expect(result.message).toBe('The stream "skylode" is declared with the label "Skylode", and this run would give it "stream:skylode".')
    expect(result.remediation).toContain('--label Skylode')
    expect(refusal(planStreamLine({ name: 'skylode', label: 'Other' }, scenario({ manifest }))).remediation).toContain('or drop --label')
  })

  it('accepts the declared label given explicitly', () => {
    const manifest = { workflow: { lines: { streams: [{ name: 'skylode', label: 'Skylode' }] } } }

    expect(plan(planStreamLine({ name: 'skylode', label: 'Skylode' }, scenario({ manifest }))).stream).toMatchObject({ declared: true, label: 'Skylode' })
  })

  it.each([['Skylode'], ['sky lode'], ['sky/lode'], ['-sky'], ['sky--lode'], ['']])('refuses the name %j with exit 1', (name) => {
    expect(refusal(planStreamLine({ name }, scenario()))).toMatchObject({ code: 'invalid-stream-name', exit: 1 })
  })

  it.each([[''], [' a'], ['a '], ['a,b'], ['x'.repeat(51)], [`tab\there`], [`rlo${String.fromCodePoint(0x202e)}`], [`ls${String.fromCodePoint(0x2028)}`]])(
    'refuses the label %j with exit 1',
    (label) => {
      expect(refusal(planStreamLine({ name: 'skylode', label }, scenario()))).toMatchObject({ code: 'invalid-label', exit: 1 })
      expect(streamLabelError(label)).not.toBeNull()
    }
  )

  it('takes a label of exactly 50 characters, emoji counted once', () => {
    expect(streamLabelError('x'.repeat(50))).toBeNull()
    expect(streamLabelError('🚀'.repeat(50))).toBeNull()
  })

  it('refuses a branch that exists in this clone only', () => {
    expect(refusal(planStreamLine({ name: 'skylode' }, scenario({ localOnly: ['stream/skylode'] })))).toMatchObject({ code: 'branch-local-only', exit: 2 })
  })

  it('refuses a stream pattern that a milestone branch would match too', () => {
    const manifest = { workflow: { branchNaming: { stream: 'milestone/{name}' } } }

    expect(refusal(planStreamLine({ name: 'skylode' }, scenario({ manifest })))).toMatchObject({ code: 'pattern-overlap', exit: 2 })
  })

  it('refuses a working branch that origin does not have', () => {
    const input = scenario()
    input.refs = input.refs.filter((ref) => ref.name !== 'develop')

    expect(refusal(planStreamLine({ name: 'skylode' }, input))).toMatchObject({ code: 'base-not-on-origin' })
  })

  it('needs no milestone: the ticket tool may have none', () => {
    expect(plan(planStreamLine({ name: 'skylode' }, scenario({ milestones: { ok: false, reason: 'offline', detail: '--no-network was given' } })))).toMatchObject({ branch: 'stream/skylode' })
  })
})

describe('planFreeze', () => {
  it('AC-3: cuts rc-<version> from the working branch, and asks the gate', () => {
    const result = plan(planFreeze({ version: '1.6.0' }, scenario()))

    expect(result).toMatchObject({ kind: 'freeze', lineKind: 'release', branch: 'rc-1.6.0', base: 'develop', branchExists: false, version: '1.6.0', milestoneTitle: 'v1.6.0', gate: 'required' })
  })

  it('takes the active milestone of the working branch when no version is named', () => {
    expect(plan(planFreeze({}, scenario()))).toMatchObject({ branch: 'rc-1.6.0', version: '1.6.0' })
  })

  it('takes the next milestone when a release line is open, and refuses it for that line', () => {
    const open = scenario({ branches: ['rc-1.6.0'] })

    expect(refusal(planFreeze({}, open))).toMatchObject({ code: 'release-line-open', exit: 2 })
  })

  it('names no version when the working branch has no active milestone', () => {
    const result = refusal(planFreeze({}, scenario({ milestones: milestonesRead() })))

    expect(result).toMatchObject({ code: 'no-version-to-freeze', exit: 1 })
    expect(result.remediation).toBe('Name the version to freeze: sf workflow line create --freeze <version>.')
  })

  it('freezes a version for a project whose ticket tool has no milestones, when it is named', () => {
    const input = scenario({ milestones: { ok: false, reason: 'unsupported', detail: 'no workflow skill in this project' } })

    expect(plan(planFreeze({ version: 'v1.6.0' }, input))).toMatchObject({ branch: 'rc-1.6.0', milestoneTitle: null, gate: 'required' })
    expect(refusal(planFreeze({}, input)).code).toBe('no-version-to-freeze')
  })

  it.each([['next'], ['1.6'], ['rc-1.6.0']])('refuses %j: it is not a version', (version) => {
    expect(refusal(planFreeze({ version }, scenario()))).toMatchObject({ code: 'invalid-version', exit: 1 })
  })

  it('AC-3d: refuses while another release line is open: one at a time', () => {
    const result = refusal(planFreeze({ version: '1.7.0' }, scenario({ branches: ['rc-1.6.0'] })))

    expect(result).toMatchObject({ code: 'release-line-open', exit: 2 })
    expect(result.message).toContain('"rc-1.6.0" is already open as a release branch')
  })

  it('refuses a release branch that is no line either: it would leave the new one stray', () => {
    // 1.5.0 shipped (closed milestone) and nobody deleted its branch
    const milestones = milestonesRead(milestone('v1.5.0', '2026-09-30', 'closed'), ...TRAIN)

    expect(refusal(planFreeze({ version: '1.6.0' }, scenario({ branches: ['rc-1.5.0'], milestones })))).toMatchObject({ code: 'release-line-open', exit: 2 })
  })

  it('does not mistake a branch named after something else for a release branch', () => {
    expect(plan(planFreeze({ version: '1.6.0' }, scenario({ branches: ['rc-feature'] })))).toMatchObject({ branch: 'rc-1.6.0' })
  })

  it('refuses a version that has its own milestone line: land it on the working branch first', () => {
    const result = refusal(planFreeze({ version: '1.7.0' }, scenario({ branches: ['milestone/1.7.0'] })))

    expect(result).toMatchObject({ code: 'version-has-milestone-line', exit: 2 })
    expect(result.remediation).toContain('Land "milestone/1.7.0" on "develop" first')
  })

  it('is idempotent: the release line of this version is open on origin, so no gate and no cut', () => {
    const result = plan(planFreeze({ version: '1.6.0' }, scenario({ branches: ['rc-1.6.0'] })))

    expect(result).toMatchObject({ branch: 'rc-1.6.0', branchExists: true, base: null, gate: 'not-needed', lineKind: 'release' })
  })

  it('refuses a release branch of this version that exists in this clone only', () => {
    expect(refusal(planFreeze({ version: '1.6.0' }, scenario({ localOnly: ['rc-1.6.0'] })))).toMatchObject({ code: 'branch-local-only', exit: 2 })
  })

  it('refuses a working branch that origin does not have', () => {
    const input = scenario()
    input.refs = input.refs.filter((ref) => ref.name !== 'develop')

    expect(refusal(planFreeze({ version: '1.6.0' }, input))).toMatchObject({ code: 'base-not-on-origin' })
  })

  it('uses the release pattern of the manifest', () => {
    const input = scenario()

    expect(plan(planFreeze({ version: '1.6.0' }, { ...input, releasePattern: 'release/{version}' }))).toMatchObject({ branch: 'release/1.6.0' })
  })

  it('refuses a release pattern that the milestone pattern also matches', () => {
    const input = scenario()

    expect(refusal(planFreeze({ version: '1.6.0' }, { ...input, releasePattern: 'milestone/{version}' }))).toMatchObject({ code: 'pattern-overlap' })
  })
})

describe('gateRefusal', () => {
  const open = (releaseTicket?: string) =>
    judgeMilestoneGate({
      action: 'freeze',
      target: { branch: null, version: '1.6.0' },
      milestones: milestonesRead(...TRAIN),
      openTickets: { ok: true, tickets: [{ ticket: '1450', title: 'Fix the gate', url: null, parent: null }] },
      releaseTicket
    })

  it('lets a pass go ahead', () => {
    const pass = judgeMilestoneGate({ action: 'freeze', target: { branch: null, version: '1.6.0' }, milestones: milestonesRead(...TRAIN), openTickets: { ok: true, tickets: [] } })

    expect(gateRefusal(pass, false)).toBeNull()
  })

  it('turns a refused gate into exit 2 and says to name the release ticket when none was given', () => {
    const result = gateRefusal(open(), false)

    expect(result).toMatchObject({ code: 'gate-refused', exit: 2 })
    expect(result?.message).toContain('The milestone gate refuses the freeze: The milestone "v1.6.0" still has 1 open ticket.')
    expect(result?.remediation).toContain('If the release ticket is among them, name it: --ticket <id>.')
  })

  it('does not say it when the release ticket was given', () => {
    expect(gateRefusal(open('1436'), true)?.remediation).not.toContain('--ticket <id>.')
  })

  it('turns a gate that cannot tell into exit 1: not knowing refuses', () => {
    const unknown = judgeMilestoneGate({ action: 'freeze', target: { branch: null, version: '1.6.0' }, milestones: { ok: false, reason: 'failed', detail: 'HTTP 403' } })

    expect(gateRefusal(unknown, true)).toMatchObject({ code: 'gate-unknown', exit: 1 })
  })
})

describe('releaseTrain', () => {
  it('is the open milestones that name a version, in release order, a stream and a duplicate left out', () => {
    const settings = readLineSettings({ workflow: { lines: { streams: [{ name: 's', label: 'stream:s', milestones: ['v2.0.0'] }] } } }).settings
    const milestones = [
      milestone('v1.8.0', '2027-02-28'),
      milestone('next'),
      milestone('v1.7.0', '2027-01-31'),
      milestone('v2.0.0', '2027-06-01'),
      milestone('v1.6.0', '2026-12-31', 'closed'),
      milestone('v1.9.0'),
      milestone('1.9.0')
    ]

    expect(releaseTrain(milestones, settings).map((release) => release.milestone.title)).toEqual(['v1.7.0', 'v1.8.0'])
  })
})

describe('memoisedMilestoneSource', () => {
  it('asks the ticket tool once per state, however many readers share it', async () => {
    const asked: string[] = []
    const source = memoisedMilestoneSource({
      list: async (state) => {
        asked.push(state)
        return milestonesRead(...TRAIN)
      }
    })

    await Promise.all([source.list('open'), source.list('open')])
    await source.list('open')
    await source.list('closed')

    expect(asked).toEqual(['open', 'closed'])
  })

  it('keeps a failure: a second reader sees the same one, and a source that throws is a failed read', async () => {
    let calls = 0
    const source = memoisedMilestoneSource({
      list: async () => {
        calls += 1
        throw new Error('socket hang up')
      }
    })

    expect(await source.list('open')).toEqual({ ok: false, reason: 'failed', detail: 'socket hang up' })
    expect(await source.list('open')).toEqual({ ok: false, reason: 'failed', detail: 'socket hang up' })
    expect(calls).toBe(1)
  })
})

describe('LINE_CREATE_REFUSALS', () => {
  it('gives every refusal exit 1 (it could not tell, or misuse) or exit 2 (a rule said no)', () => {
    expect(new Set(Object.values(LINE_CREATE_REFUSALS))).toEqual(new Set([1, 2]))
    expect(LINE_CREATE_REFUSALS['gate-refused']).toBe(2)
    expect(LINE_CREATE_REFUSALS['gate-unknown']).toBe(1)
  })
})

describe('planLineCreate', () => {
  it('dispatches on the request', () => {
    const input = scenario()

    expect(plan(planLineCreate({ kind: 'milestone', version: '1.8.0' }, input)).kind).toBe('milestone')
    expect(plan(planLineCreate({ kind: 'stream', name: 'skylode' }, input)).kind).toBe('stream')
    expect(plan(planLineCreate({ kind: 'freeze', version: '1.6.0' }, input)).kind).toBe('freeze')
  })
})
