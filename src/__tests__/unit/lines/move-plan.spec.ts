import type { BranchRef } from '../../../lines/branches'
import type { Milestone, MilestoneRead } from '../../../lines/milestones'
import {
  LINE_MOVE_REFUSALS,
  MOVE_STEPS,
  conflictRefusal,
  deliveryPatterns,
  lineTicketPattern,
  moveBranchName,
  planLineMove,
  releaseOrder,
  ticketBranchMatcherOf,
  ticketBranchName,
  ticketStreams,
  type LineMoveInput,
  type LineMovePlan,
  type LineMoveRefusal,
  type MoveChild,
  type MoveGitReads,
  type MoveMergedPullRequest,
  type MoveOpenPullRequest,
  type MoveTicket
} from '../../../lines/move'
import { resolveLines } from '../../../lines/resolve'
import { readLineSettings } from '../../../lines/settings'
import { milestone, milestonesRead } from '../../helpers/lines-git-fixture'

// #1439 (FR-LINES-008) — what `sf workflow line move` decides, from what was read: no git, no forge and no ticket tool. The report is the one the
// resolver makes of the same branches and milestones, so "the line of a milestone" is the line `sf workflow line list` shows for it.

const TRAIN: Milestone[] = [milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')]

/** A commit id that is only a name: 40 hex digits, the seed repeated. */
const sha = (seed: string): string => seed.repeat(40).slice(0, 40)

const STREAM_MANIFEST = { workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode', milestones: ['Skylode 1'] }] } } }

const TICKET: MoveTicket = { number: '42', title: 'Add the thing', state: 'open', status: 'In progress', issueType: 'sf-task', milestone: 'v1.8.0', labels: [] }

const openPr = (number: number, base: string, over: Partial<MoveOpenPullRequest> = {}): MoveOpenPullRequest => ({
  number,
  title: 'feat(#42): add the thing',
  head: 'feature/42-add-the-thing',
  base,
  draft: true,
  crossRepository: false,
  url: `https://github.com/example/lines/pull/${number}`,
  ...over
})

const mergedPr = (number: number, base: string, over: Partial<MoveMergedPullRequest> = {}): MoveMergedPullRequest => ({
  number,
  head: 'feature/42-add-the-thing',
  base,
  mergedAt: '2026-12-10T09:00:00Z',
  mergeCommit: sha('e'),
  patchId: sha('d'),
  ...over
})

const fakeGit = (over: Partial<MoveGitReads> = {}): MoveGitReads => ({
  forkCheck: () => ({ fork: sha('a'), head: sha('b'), onTarget: true }),
  pickable: () => ({ ok: true, commit: sha('c') }),
  holds: () => true,
  ...over
})

interface Scenario {
  version?: string
  /** Lines on origin besides `develop`. */
  branches?: string[]
  localOnly?: string[]
  /** Whether `master` (the release branch) is on origin. */
  released?: boolean
  milestones?: MilestoneRead
  manifest?: unknown
  ticket?: Partial<MoveTicket>
  open?: MoveOpenPullRequest[]
  merged?: MoveMergedPullRequest[]
  children?: MoveChild[]
  /** `work-present` for each line, by branch; a line not named is absent. `null`: it was not asked. */
  present?: string | null | Array<[string, 'present' | 'absent' | 'unknown']>
  extraRefs?: BranchRef[]
  git?: Partial<MoveGitReads>
}

const FULL = ['milestone/1.7.0', 'milestone/1.8.0']

function scenario(over: Scenario = {}): LineMoveInput {
  const manifest = over.manifest ?? STREAM_MANIFEST
  const { settings } = readLineSettings(manifest)
  const names = ['develop', ...(over.branches ?? FULL), ...(over.released === false ? [] : ['master'])]
  const refs: BranchRef[] = [
    ...names.map((name): BranchRef => ({ name, where: ['local', 'origin'] })),
    ...(over.localOnly ?? []).map((name): BranchRef => ({ name, where: ['local'] })),
    ...(over.extraRefs ?? [])
  ].sort((a, b) => (a.name < b.name ? -1 : 1))
  const report = resolveLines({
    workingBranch: 'develop',
    settings,
    releasePattern: 'rc-{version}',
    branches: { remote: 'origin', refs },
    milestones: over.milestones ?? milestonesRead(...TRAIN)
  })
  const order = releaseOrder(report, 'master', refs)
  const present = over.present
  const presence =
    present === null
      ? null
      : Array.isArray(present)
        ? present.map(([branch, verdict]) => ({ branch, verdict }))
        : order.map((branch) => ({ branch, verdict: branch === present ? ('present' as const) : ('absent' as const) })).slice(0, present === undefined ? 0 : order.indexOf(present) + 1)
  const patterns = deliveryPatterns(manifest)
  return {
    version: over.version ?? '1.7.0',
    report,
    milestones: over.milestones ?? milestonesRead(...TRAIN),
    settings,
    workingBranch: 'develop',
    releaseBranch: 'master',
    prTargetBranch: 'develop',
    releasePattern: 'rc-{version}',
    facts: { ticket: { ...TICKET, ...over.ticket }, openPullRequests: over.open ?? [], mergedPullRequests: over.merged ?? [], children: over.children ?? [] },
    presence,
    refs,
    aiTestingStatus: 'AI testing',
    isTicketBranch: ticketBranchMatcherOf(patterns, '42'),
    fallbackBranch: (description) => ticketBranchName(patterns[0], '42', description),
    git: fakeGit(over.git)
  }
}

const plan = (over: Scenario = {}): LineMovePlan => {
  const planned = planLineMove(scenario(over))
  if (!planned.ok) throw new Error(`refused: ${planned.refusal.code}: ${planned.refusal.message}`)
  return planned.plan
}

const refusal = (over: Scenario = {}): LineMoveRefusal => {
  const planned = planLineMove(scenario(over))
  if (planned.ok) throw new Error(`planned a ${planned.plan.case}`)
  return planned.refusal
}

const stepIds = (p: LineMovePlan): string[] => p.steps.map((step) => step.id)

describe('planLineMove (#1439)', () => {
  describe('the refusals that come before any case', () => {
    it('refuses an Epic: it owns no work (exit 2)', () => {
      const r = refusal({ ticket: { issueType: 'sf-epic' } })
      expect(r).toMatchObject({ code: 'epic', exit: 2 })
      expect(r.remediation).toContain('sf workflow line move <child> <milestone>')
    })

    it('refuses what is not a version', () => {
      expect(refusal({ version: 'next' })).toMatchObject({ code: 'unknown', exit: 1 })
    })

    it('says it cannot tell when the milestones were not read (exit 1), and that the tool has none when it says so (exit 2)', () => {
      expect(refusal({ milestones: { ok: false, reason: 'failed', detail: 'the call did not answer' } })).toMatchObject({ code: 'milestones-unreadable', exit: 1 })
      expect(refusal({ milestones: { ok: false, reason: 'offline', detail: '--no-network was given' } }).remediation).toContain('network')
      expect(refusal({ milestones: { ok: false, reason: 'unsupported', detail: 'the tool has none' } })).toMatchObject({ code: 'milestones-unsupported', exit: 2 })
      // an unsupported answer that carries a remediation is the adapter being older than this CLI: it can be fixed
      expect(refusal({ milestones: { ok: false, reason: 'unsupported', detail: 'old adapter', remediation: 'Run `sf update`.' } })).toMatchObject({ code: 'milestones-unreadable', exit: 1 })
    })

    it('refuses a version with no open milestone, and names the command that makes it', () => {
      const r = refusal({ version: '1.9.0' })
      expect(r).toMatchObject({ code: 'target-missing', exit: 2 })
      expect(r.remediation).toContain('workflow-cli.sh milestone create v1.9.0')
    })

    it('refuses a version that has two open milestones', () => {
      const r = refusal({ milestones: milestonesRead(...TRAIN, milestone('1.7.0', '2027-02-01')) })
      expect(r).toMatchObject({ code: 'target-duplicate', exit: 2 })
      expect(r.message).toContain('"v1.7.0", "1.7.0"')
    })

    it('refuses a ticket of a stream, by its label or by its milestone, and a milestone a stream owns', () => {
      expect(refusal({ ticket: { labels: ['stream:skylode'] } })).toMatchObject({ code: 'stream', exit: 2 })
      expect(refusal({ ticket: { milestone: 'Skylode 1' } })).toMatchObject({ code: 'stream', exit: 2 })
      const owned = refusal({ version: '1.8.0', manifest: { workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode', milestones: ['v1.8.0'] }] } } } })
      expect(owned).toMatchObject({ code: 'stream', exit: 2 })
      expect(owned.message).toContain('belongs to the stream "skylode"')
    })

    it('gives every refusal code an exit code of 1 or 2, and 1 only for what could not be told', () => {
      expect(Object.values(LINE_MOVE_REFUSALS).every((exit) => exit === 1 || exit === 2)).toBe(true)
      expect(
        Object.entries(LINE_MOVE_REFUSALS)
          .filter(([, exit]) => exit === 1)
          .map(([code]) => code)
      ).toEqual(['milestones-unreadable', 'unknown'])
    })
  })

  describe('AC-1: an open pull request is retargeted to the line of the new milestone', () => {
    it('retargets a pull request into milestone/1.7.0 to milestone/1.8.0, and sets the milestone', () => {
      const p = plan({ version: '1.8.0', ticket: { milestone: 'v1.7.0' }, open: [openPr(50, 'milestone/1.7.0')] })
      expect(p.case).toBe('retarget')
      expect(p.source).toBe('milestone/1.7.0')
      expect(p.target).toMatchObject({ milestone: 'v1.8.0', line: 'milestone/1.8.0', lineKind: 'milestone' })
      expect(p.pullRequest?.number).toBe(50)
      expect(stepIds(p)).toEqual(['retarget', 'milestone', 'comment'])
      expect(p.steps[0].text).toBe('retarget pull request #50 to milestone/1.8.0')
      expect(p.steps[1]).toMatchObject({ id: 'milestone', already: false })
      expect(p.checks[0]).toContain('is an ancestor of milestone/1.8.0')
    })

    it('retargets a pull request into the working branch to the line of a later milestone', () => {
      const p = plan({ version: '1.7.0', open: [openPr(50, 'develop')] })
      expect(p).toMatchObject({ case: 'retarget', source: 'develop' })
      expect(p.target.line).toBe('milestone/1.7.0')
    })

    it('only sets the milestone when the pull request goes into that line already', () => {
      const p = plan({ version: '1.7.0', open: [openPr(50, 'milestone/1.7.0')] })
      expect(p.case).toBe('milestone')
      expect(stepIds(p)).toEqual(['milestone', 'comment'])
    })

    it('reads a ticket that is in the milestone already as a plan whose milestone step is already', () => {
      const p = plan({ version: '1.8.0', ticket: { milestone: 'v1.8.0' }, open: [openPr(50, 'milestone/1.8.0')] })
      expect(p.steps.find((step) => step.id === 'milestone')).toMatchObject({ already: true, text: '#42 is already in v1.8.0' })
    })

    it('refuses when the line it would go into does not hold what the branch was cut from, to a line after it: update the lines first', () => {
      const r = refusal({ version: '1.8.0', open: [openPr(50, 'milestone/1.7.0')], git: { forkCheck: () => ({ fork: sha('a'), head: sha('b'), onTarget: false }) } })
      expect(r).toMatchObject({ code: 'line-behind', exit: 2 })
      expect(r.remediation).toContain('sf workflow line sync')
    })

    it('refuses a move to an earlier line when the branch carries the work of the line it was cut from, and prints the rebase for the developer', () => {
      const r = refusal({ version: '1.7.0', open: [openPr(50, 'milestone/1.8.0')], git: { forkCheck: () => ({ fork: sha('a'), head: sha('b'), onTarget: false }) } })
      expect(r).toMatchObject({ code: 'needs-rebase', exit: 2 })
      expect(r.remediation).toContain('git rebase --onto origin/milestone/1.7.0 aaaaaaa feature/42-add-the-thing')
      expect(r.remediation).toContain(`--force-with-lease=refs/heads/feature/42-add-the-thing:${sha('b')}`)
      expect(r.remediation).toContain('The command never rewrites a ticket branch')
    })

    it('quotes the whole --force-with-lease word of the push, whatever the name of the branch: it is the developer who runs it', () => {
      // a branch name can hold `$`, `;`, `&`, `(` and `'`: the lease is one word, quoted as a whole
      const head = "feature/42-a$b;touch x&(y)'z"
      const r = refusal({ version: '1.7.0', open: [openPr(50, 'milestone/1.8.0', { head })], git: { forkCheck: () => ({ fork: sha('a'), head: sha('b'), onTarget: false }) } })
      expect(r.code).toBe('needs-rebase')
      const lease = `'--force-with-lease=refs/heads/feature/42-a$b;touch x&(y)'\\''z:${sha('b')}'`
      expect(r.remediation).toContain(`git push ${lease} origin 'feature/42-a$b;touch x&(y)'\\''z'.`)
      // no unquoted `--force-with-lease=` is left for the shell to cut at the first special character
      expect(r.remediation.replace(lease, '')).not.toContain('--force-with-lease=')
    })

    it('says it cannot tell when git cannot read the fork point (exit 1)', () => {
      expect(refusal({ version: '1.8.0', open: [openPr(50, 'milestone/1.7.0')], git: { forkCheck: () => ({ fork: null, head: null, onTarget: null }) } })).toMatchObject({ code: 'unknown', exit: 1 })
    })

    it('asks git for the head, the line it goes into now and the line it would go into', () => {
      const asked: string[][] = []
      plan({
        version: '1.8.0',
        open: [openPr(50, 'milestone/1.7.0', { head: 'feature/42-x' })],
        git: { forkCheck: (...args) => (asked.push(args), { fork: sha('a'), head: sha('b'), onTarget: true }) }
      })
      expect(asked).toEqual([['feature/42-x', 'milestone/1.7.0', 'milestone/1.8.0']])
    })

    it('warns that a ready pull request keeps the checks that ran against its old base', () => {
      expect(plan({ version: '1.8.0', open: [openPr(50, 'milestone/1.7.0', { draft: false })] }).warnings[0]).toContain('is ready for review')
      expect(plan({ version: '1.8.0', open: [openPr(50, 'milestone/1.7.0')] }).warnings).toEqual([])
    })

    it('refuses a pull request stacked on another ticket branch, or into the release branch', () => {
      expect(refusal({ version: '1.8.0', open: [openPr(50, 'feature/41-other')] })).toMatchObject({ code: 'stacked', exit: 2 })
      expect(refusal({ version: '1.8.0', open: [openPr(50, 'master')] })).toMatchObject({ code: 'stacked', exit: 2 })
    })

    it('refuses several pull requests, and a pull request from a fork', () => {
      expect(refusal({ version: '1.8.0', open: [openPr(50, 'milestone/1.7.0'), openPr(51, 'milestone/1.7.0', { head: 'feature/42-again' })] })).toMatchObject({
        code: 'several-pull-requests',
        exit: 2
      })
      expect(refusal({ version: '1.8.0', open: [openPr(50, 'milestone/1.7.0')], merged: [mergedPr(40, 'develop')] })).toMatchObject({ code: 'several-pull-requests' })
      expect(refusal({ version: '1.8.0', open: [openPr(50, 'milestone/1.7.0', { crossRepository: true })] })).toMatchObject({ code: 'cross-repository', exit: 2 })
    })

    it('refuses a milestone with no line, and says to cut it (D3)', () => {
      const r = refusal({ version: '1.9.0', open: [openPr(50, 'milestone/1.7.0')], milestones: milestonesRead(...TRAIN, milestone('v1.9.0', '2027-04-30')) })
      expect(r).toMatchObject({ code: 'target-no-line', exit: 2 })
      expect(r.remediation).toContain('sf workflow line create --milestone 1.9.0')
    })

    it('refuses a milestone whose line is only in this clone: a pull request needs it on origin', () => {
      const r = refusal({ version: '1.9.0', open: [openPr(50, 'milestone/1.7.0')], milestones: milestonesRead(...TRAIN, milestone('v1.9.0', '2027-04-30')), localOnly: ['milestone/1.9.0'] })
      expect(r).toMatchObject({ code: 'target-no-line', exit: 2 })
      expect(r.message).toContain('only in this clone')
      expect(r.remediation).toContain('git push -u origin milestone/1.9.0')
    })
  })

  describe('AC-2: merged work is applied again on an earlier line', () => {
    const squashed = (over: Scenario = {}): Scenario => ({
      version: '1.7.0',
      ticket: { milestone: 'v1.8.0', state: 'open' },
      merged: [mergedPr(50, 'milestone/1.8.0')],
      present: 'milestone/1.8.0',
      ...over
    })

    it('cherry-picks the squash commit onto a new branch of milestone/1.7.0, with a new draft pull request', () => {
      const p = plan(squashed())
      expect(p.case).toBe('cherry-pick')
      expect(p.source).toBe('milestone/1.8.0')
      expect(p.target.line).toBe('milestone/1.7.0')
      expect(p.picks).toEqual([{ pullRequest: 50, commit: sha('c') }])
      expect(p.branch).toEqual({ name: 'feature/42-add-the-thing-1.7.0', exists: false })
      expect(stepIds(p)).toEqual(['branch', 'pull-request', 'milestone', 'comment'])
      expect(p.reopen).toBe(false)
      expect(p.checks[0]).toContain('stays on milestone/1.8.0')
    })

    it('asks git for the commit of the line that holds the pull request, on the earliest line that has the work', () => {
      const asked: Array<[number, string]> = []
      plan(squashed({ git: { pickable: (pr, line) => (asked.push([pr.number, line]), { ok: true, commit: sha('c') }) } }))
      expect(asked).toEqual([[50, 'milestone/1.8.0']])
    })

    it('reopens a ticket that is closed or Done, so that the milestone gate counts it again (D1)', () => {
      for (const ticket of [{ state: 'closed' as const }, { status: 'Done' }]) {
        const p = plan(squashed({ ticket }))
        expect(p.reopen).toBe(true)
        // the milestone first: the guards of AI testing may refuse the reopening, and the milestone is not theirs to hold back
        expect(stepIds(p)).toEqual(['branch', 'pull-request', 'milestone', 'ticket', 'comment'])
        expect(p.steps.find((step) => step.id === 'ticket')?.text).toBe('reopen #42 and move it to AI testing: its work is in a pull request again, and the milestone gate counts open tickets only')
        expect(p.reopenStatus).toBe('AI testing')
      }
    })

    it('puts the bundled children between the milestone and the reopening, and the reopening last but for the comment', () => {
      const child: MoveChild = { number: '43', title: 'Child 43', status: 'In progress', bundled: true, milestone: 'v1.8.0' }
      const p = plan(squashed({ ticket: { state: 'closed' as const }, children: [child] }))
      expect(stepIds(p)).toEqual(['branch', 'pull-request', 'milestone', 'children', 'ticket', 'comment'])
      expect(stepIds(p)).toEqual(MOVE_STEPS.filter((id) => stepIds(p).includes(id)))
    })

    it('applies several merged pull requests in the order they were merged, on one branch', () => {
      const p = plan(
        squashed({
          merged: [mergedPr(52, 'milestone/1.8.0', { mergedAt: '2026-12-12T09:00:00Z' }), mergedPr(50, 'milestone/1.8.0', { head: 'feature/42-first' })],
          git: { pickable: (pr) => ({ ok: true, commit: sha(pr.number === 50 ? 'c' : 'f') }) }
        })
      )
      expect(p.picks).toEqual([
        { pullRequest: 50, commit: sha('c') },
        { pullRequest: 52, commit: sha('f') }
      ])
      expect(p.branch?.name).toBe('feature/42-first-1.7.0')
    })

    it('takes the work as already made when its branch is on origin with the patches, and its pull request is open (a rerun)', () => {
      const p = plan(squashed({ extraRefs: [{ name: 'feature/42-add-the-thing-1.7.0', where: ['origin'] }], open: [openPr(60, 'milestone/1.7.0', { head: 'feature/42-add-the-thing-1.7.0' })] }))
      expect(p.branch?.exists).toBe(true)
      expect(p.replacement?.number).toBe(60)
      expect(p.steps.find((step) => step.id === 'branch')?.already).toBe(true)
      expect(p.steps.find((step) => step.id === 'pull-request')).toMatchObject({ already: true, text: 'pull request #60 already goes from feature/42-add-the-thing-1.7.0 into milestone/1.7.0' })
    })

    it('makes the pull request only when the branch is there and the pull request is not', () => {
      const p = plan(squashed({ extraRefs: [{ name: 'feature/42-add-the-thing-1.7.0', where: ['origin'] }] }))
      expect(p.steps.find((step) => step.id === 'branch')?.already).toBe(true)
      expect(p.steps.find((step) => step.id === 'pull-request')?.already).toBe(false)
    })

    it('refuses a branch of that name that does not hold the work on top of the line, and says it cannot tell when git cannot', () => {
      const extraRefs: BranchRef[] = [{ name: 'feature/42-add-the-thing-1.7.0', where: ['origin'] }]
      expect(refusal(squashed({ extraRefs, git: { holds: () => false } }))).toMatchObject({ code: 'branch-taken', exit: 2 })
      expect(refusal(squashed({ extraRefs, git: { holds: () => null } }))).toMatchObject({ code: 'unknown', exit: 1 })
    })

    it('refuses a pull request that is not one squash commit (a merge commit, or several commits), exit 2', () => {
      const r = refusal(squashed({ git: { pickable: () => ({ ok: false, code: 'not-squashed', detail: 'no commit of milestone/1.8.0 has the patch of the whole diff of #50' }) } }))
      expect(r).toMatchObject({ code: 'not-squashed', exit: 2 })
      expect(r.remediation).toContain('git cherry-pick -x')
    })

    it('says it cannot tell when the patch of the pull request cannot be read (exit 1)', () => {
      expect(refusal(squashed({ git: { pickable: () => ({ ok: false, code: 'unknown', detail: 'the diff of pull request #50 could not be read' }) } }))).toMatchObject({ code: 'unknown', exit: 1 })
    })

    it('says it cannot tell when work-present was not asked, answered unknown before the line that has the work, or found the work nowhere', () => {
      expect(refusal(squashed({ present: null }))).toMatchObject({ code: 'unknown', exit: 1 })
      expect(refusal(squashed({ present: [['master', 'unknown']] }))).toMatchObject({ code: 'unknown', exit: 1 })
      expect(
        refusal(
          squashed({
            present: [
              ['master', 'absent'],
              ['develop', 'absent'],
              ['milestone/1.7.0', 'absent'],
              ['milestone/1.8.0', 'absent']
            ]
          })
        )
      ).toMatchObject({ code: 'unknown', exit: 1 })
    })

    it('finds a pull request merged into an earlier line and carried to a later one by the cascade, on the line that has it', () => {
      const p = plan(squashed({ merged: [mergedPr(50, 'milestone/1.7.0')], present: 'milestone/1.8.0', version: '1.7.0' }))
      expect(p.source).toBe('milestone/1.8.0')
      expect(p.case).toBe('cherry-pick')
    })

    it('uses the delivery pattern with a description when the head of the pull request gives no ticket branch', () => {
      const p = plan(squashed({ merged: [mergedPr(50, 'milestone/1.8.0', { head: 'dependabot/npm/lodash' })] }))
      expect(p.branch?.name).toBe('feature/42-move-1.7.0')
    })
  })

  describe('AC-3: work that would ship earlier than its milestone is refused', () => {
    it('refuses work merged into the working branch, moved to a later milestone, and says why', () => {
      const r = refusal({ version: '1.8.0', merged: [mergedPr(50, 'develop')], present: 'develop' })
      expect(r).toMatchObject({ code: 'shipped-earlier', exit: 2 })
      expect(r.message).toContain('#42 cannot move to v1.8.0: its work is on develop, the active milestone v1.6.0, which ships before v1.8.0')
      expect(r.message).toContain('#50 (merged 2026-12-10)')
      expect(r.message).toContain('Moving it later means reverting it on develop and applying it again on milestone/1.8.0')
      expect(r.remediation).toBe('Do that through tickets: a revert pull request into develop, then the work again into milestone/1.8.0.')
    })

    it('refuses work on the release branch, as shipped', () => {
      const r = refusal({ version: '1.8.0', merged: [mergedPr(50, 'master')], present: 'master' })
      expect(r.code).toBe('shipped-earlier')
      expect(r.message).toContain('its work is on master, the release branch, which shipped it')
    })

    it('refuses work on milestone/1.7.0 moved to 1.8.0', () => {
      const r = refusal({ version: '1.8.0', merged: [mergedPr(50, 'milestone/1.7.0')], present: 'milestone/1.7.0' })
      expect(r.code).toBe('shipped-earlier')
      expect(r.message).toContain('the line of v1.7.0, which ships before v1.8.0')
    })

    it('only sets the milestone when the work is on the line of that milestone already', () => {
      const p = plan({ version: '1.8.0', merged: [mergedPr(50, 'milestone/1.8.0')], present: 'milestone/1.8.0' })
      expect(p.case).toBe('milestone')
      expect(p.source).toBe('milestone/1.8.0')
      expect(stepIds(p)).toEqual(['milestone', 'comment'])
    })

    it('reads the order from the release order, not from the due dates alone: the working branch is first among the lines', () => {
      // v1.7.0 is due after v1.8.0: the line of v1.8.0 comes first among the milestone lines
      const milestones = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-03-01'), milestone('v1.8.0', '2027-02-01'))
      const p = plan({ version: '1.8.0', milestones, merged: [mergedPr(50, 'milestone/1.7.0')], present: 'milestone/1.7.0' })
      expect(p.case).toBe('cherry-pick')
    })
  })

  describe('a ticket with no pull request', () => {
    it('only gets its milestone', () => {
      const p = plan({ version: '1.8.0' })
      expect(p).toMatchObject({ case: 'milestone', source: null, work: 'no pull request, open or merged' })
      expect(stepIds(p)).toEqual(['milestone', 'comment'])
    })

    it('needs no line for it: a milestone with no line only has its milestone set', () => {
      const p = plan({ version: '1.9.0', milestones: milestonesRead(...TRAIN, milestone('v1.9.0', '2027-04-30')) })
      expect(p.case).toBe('milestone')
      expect(p.target.line).toBeNull()
    })

    it('warns when a pushed ticket branch carries the commits of the line it was cut from, and prints the rebase', () => {
      const p = plan({
        version: '1.8.0',
        ticket: { milestone: 'v1.7.0' },
        extraRefs: [{ name: 'feature/42-add-the-thing', where: ['origin'] }],
        git: { forkCheck: () => ({ fork: sha('a'), head: sha('b'), onTarget: false }) }
      })
      expect(p.warnings[0]).toContain('git rebase --onto origin/milestone/1.8.0 aaaaaaa feature/42-add-the-thing')
    })

    it('warns when git cannot tell, and stays silent when the branch is clean', () => {
      const extraRefs: BranchRef[] = [{ name: 'feature/42-add-the-thing', where: ['origin'] }]
      expect(plan({ version: '1.8.0', ticket: { milestone: 'v1.7.0' }, extraRefs, git: { forkCheck: () => ({ fork: null, head: null, onTarget: null }) } }).warnings[0]).toContain(
        'could not be checked'
      )
      expect(plan({ version: '1.8.0', ticket: { milestone: 'v1.7.0' }, extraRefs }).warnings).toEqual([])
    })
  })

  describe('the children of the ticket (D8)', () => {
    const child = (number: string, over: Partial<MoveChild> = {}): MoveChild => ({ number, title: `Child ${number}`, status: 'In progress', bundled: true, milestone: 'v1.7.0', ...over })

    it('moves the milestone of the open children that land on the branch of the ticket, and lists the others', () => {
      const p = plan({ version: '1.8.0', ticket: { milestone: 'v1.7.0' }, children: [child('43'), child('44', { bundled: false })] })
      expect(stepIds(p)).toEqual(['milestone', 'children', 'comment'])
      expect(p.steps[1].text).toBe('set the milestone of the bundled child #43 to v1.8.0: its commit is on the branch of #42')
      expect(p.children.moving.map((entry) => entry.number)).toEqual(['43'])
      expect(p.children.staying.map((entry) => entry.number)).toEqual(['44'])
    })

    it('reads a child that is in the milestone already as already', () => {
      const p = plan({ version: '1.8.0', children: [child('43', { milestone: 'v1.8.0' })] })
      expect(p.steps.find((step) => step.id === 'children')).toMatchObject({ already: true })
    })

    it('adds no step for a ticket with no bundled child', () => {
      expect(stepIds(plan({ version: '1.8.0', children: [child('44', { bundled: false })] }))).toEqual(['milestone', 'comment'])
    })
  })

  describe('the words it reads a ticket branch by', () => {
    it('names the branch of a move with the version after the head, so that every guard finds it as the ticket branch', () => {
      expect(moveBranchName('feature/42-thing', '1.7.0')).toBe('feature/42-thing-1.7.0')
      expect(ticketBranchMatcherOf(deliveryPatterns(undefined), '42')('feature/42-thing-1.7.0')).toBe(true)
      expect(ticketBranchMatcherOf(deliveryPatterns(undefined), '42')('feature/43-thing')).toBe(false)
      expect(ticketBranchMatcherOf(deliveryPatterns(undefined), '4')('feature/42-thing')).toBe(false)
    })

    it('reads the delivery patterns of the manifest, feature first, and the defaults when it names none', () => {
      expect(deliveryPatterns(undefined)).toEqual(['feature/{N}-{description}', 'fix/{N}-{description}'])
      expect(deliveryPatterns({ workflow: { branchNaming: { fix: 'bugfix/{N}-{description}', feature: 'work/{N}/{description}', release: 'rc-{version}' } } })).toEqual([
        'work/{N}/{description}',
        'bugfix/{N}-{description}'
      ])
    })

    it('makes a branch from a pattern with exactly one number', () => {
      expect(ticketBranchName('feature/{N}-{description}', '42', 'move-1.7.0')).toBe('feature/42-move-1.7.0')
      expect(ticketBranchName('feature/{description}', '42', 'x')).toBeNull()
    })

    it('puts the release branch first in the release order only when origin has it', () => {
      const withMaster = scenario()
      expect(releaseOrder(withMaster.report, 'master', withMaster.refs)).toEqual(['master', 'develop', 'milestone/1.7.0', 'milestone/1.8.0'])
      const without = scenario({ released: false })
      expect(releaseOrder(without.report, 'master', without.refs)).toEqual(['develop', 'milestone/1.7.0', 'milestone/1.8.0'])
    })

    it('finds the streams of a ticket by label, case and spaces ignored, or by milestone', () => {
      const { settings } = readLineSettings(STREAM_MANIFEST)
      expect(ticketStreams(settings, null, [' Stream:Skylode '])).toEqual(['skylode'])
      expect(ticketStreams(settings, 'Skylode 1', [])).toEqual(['skylode'])
      expect(ticketStreams(settings, 'v1.7.0', ['bug'])).toEqual([])
    })
  })

  // #1575 — the same plan for a ticket and children named by a key: the names are written as they are, and pull requests keep their number
  describe('a ticket in key style', () => {
    const child = (number: string, over: Partial<MoveChild> = {}): MoveChild => ({ number, title: `Child ${number}`, status: 'In progress', bundled: true, milestone: 'v1.8.0', ...over })
    const words = (p: LineMovePlan): string => [...p.steps.map((step) => step.text), ...p.checks, ...p.warnings].join('\n')

    it('is named by its key in every step, and so are its children', () => {
      const p = plan({ ticket: { number: 'PROJ-42', state: 'closed' }, merged: [mergedPr(50, 'milestone/1.8.0')], present: 'milestone/1.8.0', children: [child('PROJ-43'), child('PROJ-44')] })
      expect(p.steps.find((step) => step.id === 'children')?.text).toBe('set the milestone of the bundled children PROJ-43, PROJ-44 to v1.7.0: their commits are on the branch of PROJ-42')
      expect(p.steps.find((step) => step.id === 'ticket')?.text).toContain('reopen PROJ-42 and move it to AI testing')
      expect(words(p)).not.toContain('#PROJ')
      expect(p.work).toContain('#50')
    })

    it('is named by its key where only the milestone changes, and a child that is there already too', () => {
      const p = plan({ version: '1.8.0', ticket: { number: 'PROJ-42' }, children: [child('PROJ-43')] })
      expect(p.checks).toContain('PROJ-42 has no work on a line: only the milestone changes')
      expect(p.steps.find((step) => step.id === 'children')?.text).toBe('the bundled child PROJ-43 is in v1.8.0 already')
      expect(plan({ version: '1.8.0' }).checks).toContain('#42 has no work on a line: only the milestone changes')
    })

    it('is named by its key in a refusal', () => {
      expect(refusal({ ticket: { number: 'PROJ-42', issueType: 'sf-epic' } }).message).toContain('PROJ-42')
      expect(refusal({ ticket: { number: 'PROJ-42', issueType: 'sf-epic' } }).message).not.toContain('#PROJ')
      expect(conflictRefusal('PROJ-42', 'milestone/1.7.0', ['a.ts'], ['abcdef0']).message).toContain('The work of PROJ-42 does not apply on milestone/1.7.0')
    })

    it('has its branch found by its whole key, whatever the pattern puts after it', () => {
      const matches = ticketBranchMatcherOf(deliveryPatterns(undefined), 'PROJ-4')
      expect(matches('feature/PROJ-4-thing')).toBe(true)
      for (const branch of ['feature/PROJ-42-thing', 'feature/4-thing', 'feature/XPROJ-4-thing', 'feature/OTHER-4-thing', 'feature/proj-4-thing']) expect(matches(branch)).toBe(false)
      // a pattern with nothing between the ticket and the description: PROJ-42 is not PROJ-4 with a description of "2-x"
      const tight = ticketBranchMatcherOf(['feature/{N}{description}'], 'PROJ-4')
      expect(tight('feature/PROJ-4x')).toBe(true)
      expect(tight('feature/PROJ-42-x')).toBe(false)
      // nor is A_PROJ-4 or XPROJ-4, where nothing but a placeholder comes before the key
      const open = ticketBranchMatcherOf(['{description}{N}'], 'PROJ-4')
      expect(open('fix-PROJ-4')).toBe(true)
      for (const branch of ['fix-A_PROJ-4', 'fix-XPROJ-4', 'fix-9PROJ-4']) expect(open(branch)).toBe(false)
      // text of the pattern itself before the key is what the pattern says it is, and a `_` there is the documented limit
      expect(ticketBranchMatcherOf(['T{N}-{description}'], 'PROJ-4')('TPROJ-4-x')).toBe(true)
      expect(ticketBranchMatcherOf(['{description}_{N}'], 'PROJ-4')('fix-A_PROJ-4')).toBe(true)
      // a number has no such end to protect: it matches as it always did
      expect(ticketBranchMatcherOf(['{description}{N}'], '4')('fix-A4')).toBe(true)
      expect(ticketBranchName('feature/{N}-{description}', 'PROJ-42', 'move-1.7.0')).toBe('feature/PROJ-42-move-1.7.0')
    })

    it('is matched whole by the pattern of its style', () => {
      const number = lineTicketPattern({ style: 'number' })
      const key = lineTicketPattern({ style: 'key', projectKey: 'PROJ' })
      expect(['1', '123456789'].every((ticket) => number.test(ticket))).toBe(true)
      expect(['0', '01', '1234567890', 'PROJ-1', '1x', 'x1'].some((ticket) => number.test(ticket))).toBe(false)
      expect(['PROJ-1', 'PROJ-1234567890'].every((ticket) => key.test(ticket))).toBe(true)
      expect(['1', 'PROJ-0', 'PROJ-01', 'XPROJ-1', 'PROJ-1x', 'OTHER-1'].some((ticket) => key.test(ticket))).toBe(false)
    })
  })

  it('words a conflict as a refusal that says nothing was pushed, with the commands to do it by hand', () => {
    const r = conflictRefusal('42', 'milestone/1.7.0', ['src/a.ts', 'src/b.ts'], ['abcdef0'])
    expect(r).toMatchObject({ code: 'conflict', exit: 2 })
    expect(r.message).toBe('The work of #42 does not apply on milestone/1.7.0: src/a.ts, src/b.ts conflict when its commit is cherry-picked. Nothing was pushed or changed.')
    expect(r.remediation).toContain('git cherry-pick -x abcdef0')
  })
})
