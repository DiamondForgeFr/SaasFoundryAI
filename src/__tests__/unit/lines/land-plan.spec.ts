import type { BranchRef } from '../../../lines/branches'
import {
  LINE_LAND_REFUSALS,
  checkLandingOrder,
  landCommand,
  landingText,
  lineLandRefusal,
  mergeFlagOf,
  planLandTarget,
  planLineLand,
  type LineLandInput,
  type LineLandPlan,
  type LineLandRefusal,
  type LineLandRequest
} from '../../../lines/land'
import type { Milestone, MilestoneRead } from '../../../lines/milestones'
import { resolveLines } from '../../../lines/resolve'
import { readLineSettings } from '../../../lines/settings'
import { milestone, milestonesRead } from '../../helpers/lines-git-fixture'

// #1440 (FR-LINES-009) — what `sf workflow line land` decides before it touches anything, from what was read: no git and no forge. The report is the one the
// resolver makes of the same branches and milestones, so "the milestone before it" is the one `sf workflow line list` shows before it.

const SHIPPED: Milestone[] = [milestone('v1.6.0', '2026-12-31', 'closed'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')]
const OPEN_SIX: Milestone[] = [milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')]

interface Scenario {
  /** Branches on origin and here (the working branch is always there). */
  branches?: string[]
  localOnly?: string[]
  milestones?: MilestoneRead
  manifest?: unknown
}

/** The input of the planner for a repository described by its branches, its milestones and its manifest. */
function scenario(over: Scenario = {}): LineLandInput {
  const manifest = over.manifest ?? {}
  const { settings } = readLineSettings(manifest)
  const refs: BranchRef[] = [
    ...['develop', ...(over.branches ?? [])].map((name): BranchRef => ({ name, where: ['local', 'origin'] })),
    ...(over.localOnly ?? []).map((name): BranchRef => ({ name, where: ['local'] }))
  ].sort((a, b) => (a.name < b.name ? -1 : 1))
  const milestones = over.milestones ?? milestonesRead(...SHIPPED)
  const report = resolveLines({ workingBranch: 'develop', settings, releasePattern: 'rc-{version}', branches: { remote: 'origin', refs }, milestones })
  return { report, milestones, refs, settings, releasePattern: 'rc-{version}', workingBranch: 'develop' }
}

const plan = (result: ReturnType<typeof planLineLand>): LineLandPlan => {
  if (!result.ok) throw new Error(`refused: ${result.refusal.code}: ${result.refusal.message}`)
  return result.plan
}
const refusal = (result: ReturnType<typeof planLineLand>): LineLandRefusal => {
  if (result.ok) throw new Error(`planned: ${JSON.stringify(result.plan)}`)
  return result.refusal
}
const version = (text: string): LineLandRequest => ({ kind: 'milestone', version: text })
const branch = (name: string): LineLandRequest => ({ kind: 'branch', branch: name })
const stream = (name: string): LineLandRequest => ({ kind: 'stream', name })

describe('planLineLand', () => {
  describe('the line a request stands for', () => {
    it('is the milestone line of a version, spelled with or without the v', () => {
      const input = scenario({ branches: ['milestone/1.7.0', 'milestone/1.8.0'] })

      for (const request of [version('1.7.0'), version('v1.7.0'), branch('milestone/1.7.0')]) {
        expect(plan(planLineLand(request, input)).target).toMatchObject({ kind: 'milestone', branch: 'milestone/1.7.0', version: '1.7.0', milestoneTitle: 'v1.7.0', stream: null })
      }
    })

    it('is the branch of a stream, by its name or by its branch', () => {
      const manifest = { workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode' }] } } }
      const input = scenario({ branches: ['stream/skylode'], manifest })

      for (const request of [stream('skylode'), branch('stream/skylode')]) {
        expect(plan(planLineLand(request, input)).target).toMatchObject({ kind: 'stream', branch: 'stream/skylode', version: null, stream: { name: 'skylode', label: 'stream:skylode' } })
      }
    })

    it('follows the branch patterns of the project', () => {
      const manifest = { workflow: { branchNaming: { milestone: 'train/{version}' } } }
      const input = scenario({ branches: ['train/1.7.0'], manifest })

      expect(plan(planLineLand(version('1.7.0'), input)).target.branch).toBe('train/1.7.0')
      expect(plan(planLineLand(branch('train/1.7.0'), input)).target.version).toBe('1.7.0')
    })

    it('refuses a release line, whether it exists or not: it ships through its release pull request', () => {
      const exists = scenario({ branches: ['rc-1.6.0'], milestones: milestonesRead(...OPEN_SIX) })

      for (const input of [exists, scenario()]) {
        const result = refusal(planLineLand(branch('rc-1.6.0'), input))
        expect(result).toMatchObject({ code: 'release-line', exit: 2 })
        expect(result.message).toContain('release pull request')
      }
    })

    it('refuses the working branch, a branch that matches no pattern, and what is no version or stream name', () => {
      const input = scenario({ branches: ['milestone/1.7.0'] })

      expect(refusal(planLineLand(branch('develop'), input))).toMatchObject({ code: 'working-branch', exit: 2 })
      expect(refusal(planLineLand(branch('feature/1433-find-the-lines'), input))).toMatchObject({ code: 'not-a-line', exit: 2 })
      expect(refusal(planLineLand(version('seven'), input))).toMatchObject({ code: 'not-a-line' })
      expect(refusal(planLineLand(stream('Not A Stream'), input))).toMatchObject({ code: 'not-a-line' })
    })
  })

  describe('a line that is not on origin has nothing to check: the command goes and looks for a landing that happened', () => {
    it('answers onOrigin false, localOnly when this clone has the branch', () => {
      const input = scenario({ localOnly: ['milestone/1.7.0'] })

      expect(plan(planLineLand(version('1.7.0'), input))).toMatchObject({ onOrigin: false, localOnly: true })
      expect(plan(planLineLand(version('1.9.0'), input))).toMatchObject({ onOrigin: false, localOnly: false })
    })

    it('does not check the release order of a line that is gone: 1.7.0 may have landed while 1.6.0 is open', () => {
      const input = scenario({ milestones: milestonesRead(...OPEN_SIX) })

      expect(plan(planLineLand(version('1.7.0'), input))).toMatchObject({ onOrigin: false })
    })
  })

  describe('AC-3: landing before the milestone before it is released is refused', () => {
    it('refuses while an earlier milestone is open, naming it and what to wait for', () => {
      const input = scenario({ branches: ['milestone/1.7.0', 'milestone/1.8.0'], milestones: milestonesRead(...OPEN_SIX) })

      const result = refusal(planLineLand(version('1.7.0'), input))

      expect(result).toMatchObject({ code: 'earlier-milestone-open', exit: 2 })
      expect(result.message).toContain('1.6.0 is not released: its milestone "v1.6.0" is open')
      expect(result.remediation).toContain('Land milestone/1.7.0 once 1.6.0 has shipped and its milestone is closed')
    })

    it('says which milestone comes first and how many others there are', () => {
      const input = scenario({ branches: ['milestone/1.7.0', 'milestone/1.8.0'], milestones: milestonesRead(...OPEN_SIX) })

      const result = refusal(planLineLand(version('1.8.0'), input))

      expect(result.code).toBe('earlier-milestone-open')
      expect(result.message).toContain('1.6.0 is not released')
      expect(result.remediation).toContain('1 other milestone comes before it too')
    })

    it('names the release line when the milestone before it has been frozen', () => {
      const input = scenario({ branches: ['milestone/1.7.0', 'rc-1.6.0'], milestones: milestonesRead(...OPEN_SIX) })

      const result = refusal(planLineLand(version('1.7.0'), input))

      expect(result.code).toBe('earlier-milestone-open')
      expect(result.message).toContain('its release line "rc-1.6.0" is not shipped')
    })

    it('reads the release order from the due dates, not from the versions', () => {
      // 1.8.0 is due before 1.7.0: landing 1.7.0 waits for it, landing 1.8.0 does not
      const milestones = milestonesRead(milestone('v1.7.0', '2027-03-01'), milestone('v1.8.0', '2027-01-15'))
      const input = scenario({ branches: ['milestone/1.7.0', 'milestone/1.8.0'], milestones })

      expect(refusal(planLineLand(version('1.7.0'), input))).toMatchObject({ code: 'earlier-milestone-open' })
      expect(refusal(planLineLand(version('1.7.0'), input)).message).toContain('1.8.0 is not released')
      expect(plan(planLineLand(version('1.8.0'), input)).target.version).toBe('1.8.0')
    })

    it('lands the first milestone of the train once the one before it is closed', () => {
      const input = scenario({ branches: ['milestone/1.7.0', 'milestone/1.8.0'] })

      expect(plan(planLineLand(version('1.7.0'), input))).toMatchObject({ onOrigin: true, warnings: [] })
    })

    it('leaves a milestone that a stream owns, and a duplicated one, out of the order', () => {
      const milestones = milestonesRead(...SHIPPED, milestone('v1.6.5', '2027-01-01'))
      const manifest = { workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode', milestones: ['v1.6.5'] }] } } }

      expect(plan(planLineLand(version('1.7.0'), scenario({ branches: ['milestone/1.7.0'], milestones, manifest }))).target.version).toBe('1.7.0')
    })

    it('refuses while a release line is open, even when its milestone is not before the landed one', () => {
      // a hotfix freeze: rc-1.7.1 is the release line, 1.7.1 is due after 1.7.0
      const milestones = milestonesRead(milestone('v1.7.0', '2027-01-31'), milestone('v1.7.1', '2027-02-10'))
      const input = scenario({ branches: ['milestone/1.7.0', 'rc-1.7.1'], milestones })

      const result = refusal(planLineLand(version('1.7.0'), input))

      expect(result).toMatchObject({ code: 'release-line-open', exit: 2 })
      expect(result.message).toContain('"rc-1.7.1" is open')
    })

    it('warns about a release branch that shipped and was not deleted, and goes on', () => {
      const input = scenario({ branches: ['milestone/1.7.0', 'rc-1.6.0'] })

      const planned = plan(planLineLand(version('1.7.0'), input))

      expect(planned.warnings).toEqual(['rc-1.6.0 shipped (its milestone is closed) and its branch was not deleted: delete it once its sync-back is merged.'])
    })
  })

  describe('the release order is a rule of a landing that is still to be prepared, not of one that was merged', () => {
    it("is not applied by the target alone: a release line that is open, and an earlier milestone that is open, stand in no one's way", () => {
      const input = scenario({ branches: ['milestone/1.7.0', 'rc-1.6.0'], milestones: milestonesRead(...OPEN_SIX) })

      const target = planLandTarget(version('1.7.0'), input)

      expect(plan(target)).toMatchObject({ onOrigin: true, localOnly: false, target: { kind: 'milestone', branch: 'milestone/1.7.0', version: '1.7.0', milestoneTitle: null }, warnings: [] })
      expect(refusal(planLineLand(version('1.7.0'), input)).code).toBe('earlier-milestone-open')
    })

    it('is applied by the check, on the target of the request: the same refusals as the whole plan, and the milestone of the line', () => {
      const open = scenario({ branches: ['milestone/1.7.0', 'milestone/1.8.0'], milestones: milestonesRead(...OPEN_SIX) })
      const shipped = scenario({ branches: ['milestone/1.7.0'] })

      expect(refusal(checkLandingOrder(plan(planLandTarget(version('1.7.0'), open)), open))).toMatchObject({ code: 'earlier-milestone-open', exit: 2 })
      expect(plan(checkLandingOrder(plan(planLandTarget(version('1.7.0'), shipped)), shipped)).target.milestoneTitle).toBe('v1.7.0')
    })

    it('checks nothing of a line that is not on origin', () => {
      const input = scenario({ milestones: milestonesRead(...OPEN_SIX) })

      const planned = plan(planLandTarget(version('1.7.0'), input))

      expect(plan(checkLandingOrder(planned, input))).toEqual(planned)
    })

    it('keeps the stream the target named, with its label, once the order is checked', () => {
      const manifest = { workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode' }] } } }
      const input = scenario({ branches: ['stream/skylode'], manifest })

      const checked = plan(checkLandingOrder(plan(planLandTarget(stream('skylode'), input)), input))

      expect(checked.target).toMatchObject({ kind: 'stream', branch: 'stream/skylode', stream: { name: 'skylode', label: 'stream:skylode' } })
    })
  })

  describe('what the ticket tool says', () => {
    it('cannot be read: exit 1, so that a caller tells "no" from "I do not know"', () => {
      const milestones: MilestoneRead = { ok: false, reason: 'failed', detail: 'the ticket tool exited with status 1' }
      const input = scenario({ branches: ['milestone/1.7.0'], milestones })

      expect(refusal(planLineLand(version('1.7.0'), input))).toMatchObject({ code: 'milestones-unreadable', exit: 1 })
    })

    it('has no milestones: exit 2', () => {
      const milestones: MilestoneRead = { ok: false, reason: 'unsupported', detail: 'this tool has no milestones' }
      const input = scenario({ branches: ['milestone/1.7.0'], milestones })

      expect(refusal(planLineLand(version('1.7.0'), input))).toMatchObject({ code: 'milestones-unsupported', exit: 2 })
    })

    it('has two open milestones for the version: the report says so, and nothing is landed', () => {
      const milestones = milestonesRead(...SHIPPED, milestone('1.7.0', '2027-02-01'))
      const input = scenario({ branches: ['milestone/1.7.0'], milestones })

      expect(refusal(planLineLand(version('1.7.0'), input))).toMatchObject({ code: 'error-issue', exit: 2 })
    })
  })

  describe('a stream is outside the release order', () => {
    const manifest = (milestones?: string[]) => ({ workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode', ...(milestones === undefined ? {} : { milestones }) }] } } })

    it('lands whatever milestone is open when it owns none', () => {
      const input = scenario({ branches: ['stream/skylode'], manifest: manifest(), milestones: milestonesRead(...OPEN_SIX) })

      expect(plan(planLineLand(stream('skylode'), input)).target).toMatchObject({ kind: 'stream', branch: 'stream/skylode' })
    })

    it('is refused while a milestone it owns is open: it still has work in flight', () => {
      const input = scenario({ branches: ['stream/skylode'], manifest: manifest(['v1.9.0']), milestones: milestonesRead(...SHIPPED, milestone('v1.9.0', '2027-06-30')) })

      const result = refusal(planLineLand(stream('skylode'), input))

      expect(result).toMatchObject({ code: 'stream-milestone-open', exit: 2 })
      expect(result.message).toContain('owns an open milestone, "v1.9.0"')
    })

    it('lands once the milestones it owns are closed', () => {
      const input = scenario({ branches: ['stream/skylode'], manifest: manifest(['v1.9.0']), milestones: milestonesRead(...SHIPPED, milestone('v1.9.0', '2027-06-30', 'closed')) })

      expect(plan(planLineLand(stream('skylode'), input)).target.kind).toBe('stream')
    })

    it('cannot be judged when the milestones cannot be read and the stream owns some: exit 1', () => {
      const milestones: MilestoneRead = { ok: false, reason: 'offline', detail: 'no network' }
      const input = scenario({ branches: ['stream/skylode'], manifest: manifest(['v1.9.0']), milestones })

      expect(refusal(planLineLand(stream('skylode'), input))).toMatchObject({ code: 'milestones-unreadable', exit: 1 })
    })

    it('does not need the milestones when it owns none', () => {
      const milestones: MilestoneRead = { ok: false, reason: 'offline', detail: 'no network' }
      const input = scenario({ branches: ['stream/skylode'], manifest: manifest(), milestones })

      expect(plan(planLineLand(stream('skylode'), input)).target.kind).toBe('stream')
    })

    it('is undeclared: the branch is no line, and the report says what is wrong', () => {
      const input = scenario({ branches: ['stream/skylode'] })

      expect(refusal(planLineLand(stream('skylode'), input)).code).toBe('not-a-line')
    })
  })
})

describe('the refusals of a landing', () => {
  it('carry the exit code of their code: 2 when a rule said no, 1 when it could not tell', () => {
    for (const [code, exit] of Object.entries(LINE_LAND_REFUSALS)) {
      expect(lineLandRefusal(code as keyof typeof LINE_LAND_REFUSALS, 'm', 'r').exit).toBe(exit)
    }
    for (const unknown of ['git-too-old', 'shallow-clone', 'milestones-unreadable', 'ancestry-unknown', 'forge-unread', 'default-branch-unknown', 'release-sync-unknown'] as const) {
      expect(LINE_LAND_REFUSALS[unknown]).toBe(1)
    }
    for (const rule of [
      'earlier-milestone-open',
      'release-line-open',
      'release-not-synced',
      'stream-milestone-open',
      'protection-refuses',
      'deletion-refused',
      'moved-after-merge',
      'line-not-on-origin'
    ] as const) {
      expect(LINE_LAND_REFUSALS[rule]).toBe(2)
    }
  })
})

describe('the landing pull request', () => {
  it('is named after the line and the working branch, with the ticket when one is given', () => {
    expect(landingText({ line: 'milestone/1.7.0', working: 'develop', what: 'the milestone line 1.7.0', mode: 'merge' }).title).toBe('chore: land milestone/1.7.0 on develop')
    expect(landingText({ line: 'milestone/1.7.0', working: 'develop', what: 'the milestone line 1.7.0', mode: 'merge', ticket: '1440' }).title).toBe('chore(#1440): land milestone/1.7.0 on develop')
    // #1575: a key is written as it is
    expect(landingText({ line: 'milestone/1.7.0', working: 'develop', what: 'the milestone line 1.7.0', mode: 'merge', ticket: 'PROJ-1440' }).title).toBe(
      'chore(PROJ-1440): land milestone/1.7.0 on develop'
    )
  })

  it('names the method to merge with, and holds no closing keyword or reference to a ticket', () => {
    for (const mode of ['merge', 'rebase'] as const) {
      const { body } = landingText({ line: 'milestone/1.7.0', working: 'develop', what: 'the milestone line 1.7.0', mode, ticket: '1440' })

      expect(body).toContain(`gh pr merge --${mode}`)
      expect(body).toContain('never merges')
      expect(body).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b/i)
      expect(body).not.toMatch(/#\d/)
      expect(body).not.toContain('Part of')
    }
    expect(landingText({ line: 'a', working: 'b', what: 'x', mode: 'merge' }).body).toContain('git revert -m 1')
  })

  it('names the flag of the method', () => {
    expect(mergeFlagOf('merge')).toBe('--merge')
    expect(mergeFlagOf('rebase')).toBe('--rebase')
  })

  it('is landed again by the command that opened it, spelled so that a shell reads it as one word', () => {
    const base = { kind: 'milestone', branch: 'milestone/1.7.0', version: '1.7.0', milestoneTitle: 'v1.7.0', stream: null } as const
    expect(landCommand(base)).toBe('sf workflow line land 1.7.0')
    expect(landCommand({ ...base, kind: 'stream', branch: 'stream/skylode', version: null, milestoneTitle: null, stream: { name: 'skylode', label: 'stream:skylode' } })).toBe(
      'sf workflow line land --stream skylode'
    )
  })
})
