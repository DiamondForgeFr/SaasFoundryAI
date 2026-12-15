import { resolveLines, type LineIssue, type LinesReport, type ResolveInput } from '../../../lines/resolve'
import type { MilestoneRead } from '../../../lines/milestones'
import { readLineSettings } from '../../../lines/settings'
import { branchesRead, milestone, milestonesRead } from '../../helpers/lines-git-fixture'

// #1433 (FR-LINES-002) — the rule that finds the lines and their release order, on the shapes the readers return: no git, no
// forge. AC-1 to AC-4 are the first four groups; the rest is what the plan decided for the cases around them.

const DEFAULTS = readLineSettings({}).settings

const resolve = (over: Omit<Partial<ResolveInput>, 'branches' | 'milestones'> & { branches: string[] | ResolveInput['branches']; milestones: MilestoneRead }): LinesReport =>
  resolveLines({
    workingBranch: 'develop',
    settings: DEFAULTS,
    releasePattern: 'rc-{version}',
    ...over,
    branches: Array.isArray(over.branches) ? branchesRead(over.branches) : over.branches
  })

const shape = (report: LinesReport) => report.lines.map((line) => `${line.order ?? '-'} ${line.kind} ${line.branch}${line.milestone === null ? '' : ` ${line.milestone.version}`}`)
const codes = (report: LinesReport) => report.issues.map((entry) => entry.code)
const issueOf = (report: LinesReport, code: LineIssue['code']): LineIssue => {
  const found = report.issues.find((entry) => entry.code === code)
  if (found === undefined) throw new Error(`no ${code} issue in ${JSON.stringify(codes(report))}`)
  return found
}

const RELEASE_TRAIN = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28'))

describe('AC-1 — the release line, the working branch, then the milestone lines in release order', () => {
  const branches = ['develop', 'feature/1433-find-the-lines', 'milestone/1.8.0', 'milestone/1.7.0', 'master', 'rc-1.6.0']

  it('prints rc-1.6.0, develop, then 1.7.0 and 1.8.0, whatever order the branches come in', () => {
    const report = resolve({ branches, milestones: RELEASE_TRAIN })

    expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop', '2 milestone milestone/1.7.0 1.7.0', '3 milestone milestone/1.8.0 1.8.0'])
    expect(report.issues).toEqual([])
    expect(report.lines.every((line) => line.confirmed)).toBe(true)
  })

  it('leaves the ticket branches and the other branches out: they are no line and no stray', () => {
    const report = resolve({ branches, milestones: RELEASE_TRAIN })

    expect(report.lines.map((line) => line.branch)).not.toContain('feature/1433-find-the-lines')
    expect(report.lines.map((line) => line.branch)).not.toContain('master')
    expect(report.issues).toEqual([])
  })

  it('has no active milestone while every open milestone has a line: the working branch carries none', () => {
    const working = resolve({ branches, milestones: RELEASE_TRAIN }).lines[1]

    expect(working).toMatchObject({ kind: 'working', branch: 'develop', milestone: null, confirmed: true })
  })

  it('gives each line the milestone it is for, as the forge titles it, with its due date', () => {
    const [release, , seventh] = resolve({ branches, milestones: RELEASE_TRAIN }).lines

    expect(release.milestone).toEqual({ title: 'v1.6.0', version: '1.6.0', dueOn: '2026-12-31' })
    expect(seventh.milestone).toEqual({ title: 'v1.7.0', version: '1.7.0', dueOn: '2027-01-31' })
  })

  it('reads a branch named with a leading v the same: rc-v1.6.0 is the release 1.6.0', () => {
    expect(shape(resolve({ branches: ['develop', 'rc-v1.6.0'], milestones: milestonesRead(milestone('1.6.0', '2026-12-31')) }))).toEqual(['0 release rc-v1.6.0 1.6.0', '1 working develop'])
  })
})

describe('the working branch is the active milestone', () => {
  it('is the earliest open milestone that has no line of its own', () => {
    const report = resolve({ branches: ['develop', 'rc-1.6.0', 'milestone/1.8.0'], milestones: RELEASE_TRAIN })

    expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop 1.7.0', '2 milestone milestone/1.8.0 1.8.0'])
    expect(report.lines[1].milestone).toEqual({ title: 'v1.7.0', version: '1.7.0', dueOn: '2027-01-31' })
  })

  it('is the first milestone when there is no release line and no milestone line', () => {
    expect(shape(resolve({ branches: ['develop'], milestones: RELEASE_TRAIN }))).toEqual(['0 working develop 1.6.0'])
  })

  it('carries no milestone when the project has none open', () => {
    const report = resolve({ branches: ['develop'], milestones: milestonesRead() })

    expect(shape(report)).toEqual(['0 working develop'])
    expect(report.lines[0].milestone).toBeNull()
    expect(report.issues).toEqual([])
  })

  it('skips a closed milestone, and a milestone that is not a version, such as next', () => {
    const report = resolve({ branches: ['develop'], milestones: milestonesRead(milestone('v1.5.0', '2026-11-27', 'closed'), milestone('next'), milestone('v1.7.0', '2027-01-31')) })

    expect(shape(report)).toEqual(['0 working develop 1.7.0'])
    expect(report.issues).toEqual([])
  })

  it('does not take a milestone a stream owns', () => {
    const settings = readLineSettings({ workflow: { lines: { streams: [{ name: 'skylode', label: 'Skylode', milestones: ['v1.7.0'] }] } } }).settings
    const report = resolve({ settings, branches: ['develop'], milestones: milestonesRead(milestone('v1.7.0', '2026-12-01'), milestone('v1.8.0', '2027-02-28')) })

    expect(shape(report)).toEqual(['0 working develop 1.8.0'])
  })

  it('names the working branch of the manifest, whatever it is called', () => {
    const report = resolve({ workingBranch: 'main', branches: ['main', 'develop', 'rc-1.6.0'], milestones: RELEASE_TRAIN })

    expect(report.workingBranch).toBe('main')
    expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working main 1.7.0'])
    // develop is then a branch like another, which no pattern matches
    expect(report.issues).toEqual([])
  })

  it('is a line even when its branch exists nowhere yet, with nowhere to be found', () => {
    const report = resolve({ branches: ['rc-1.6.0'], milestones: RELEASE_TRAIN })

    expect(report.lines.find((line) => line.kind === 'working')).toMatchObject({ branch: 'develop', where: [] })
  })

  it('is never read as a milestone or a release line, even when its name matches a pattern', () => {
    const report = resolve({ workingBranch: 'rc-1.6.0', branches: ['rc-1.6.0'], milestones: RELEASE_TRAIN })

    expect(shape(report)).toEqual(['0 working rc-1.6.0 1.6.0'])
  })
})

describe('AC-2 — a due date that contradicts the version order is reported, with the two orders', () => {
  const contradicting = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-03-01'), milestone('v1.8.0', '2027-02-01'))

  it('orders the lines by due date and says that the versions say otherwise', () => {
    const report = resolve({ branches: ['develop', 'rc-1.6.0', 'milestone/1.7.0', 'milestone/1.8.0'], milestones: contradicting })

    expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop', '2 milestone milestone/1.8.0 1.8.0', '3 milestone milestone/1.7.0 1.7.0'])
    expect(issueOf(report, 'order-disagreement')).toMatchObject({
      severity: 'warning',
      byDueDate: ['1.6.0', '1.8.0', '1.7.0'],
      byVersion: ['1.6.0', '1.7.0', '1.8.0'],
      milestones: ['v1.6.0', 'v1.8.0', 'v1.7.0']
    })
  })

  it('says to fix the due date on the forge, and in the message names both orders', () => {
    const entry = issueOf(resolve({ branches: ['develop', 'milestone/1.7.0', 'milestone/1.8.0'], milestones: contradicting }), 'order-disagreement')

    expect(entry.message).toContain('1.6.0, 1.8.0, 1.7.0')
    expect(entry.message).toContain('1.6.0, 1.7.0, 1.8.0')
    expect(entry.remediation).toContain('due date')
    expect(entry.remediation).toContain('forge')
  })

  it('says nothing when the due dates and the versions agree', () => {
    expect(codes(resolve({ branches: ['develop', 'milestone/1.7.0'], milestones: RELEASE_TRAIN }))).not.toContain('order-disagreement')
  })

  it('compares the milestones that have a date, and leaves the undated to their own information', () => {
    const report = resolve({ branches: ['develop'], milestones: milestonesRead(milestone('v1.6.0'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')) })

    expect(codes(report)).not.toContain('order-disagreement')
  })

  it('breaks a tie of due dates by version, which is no disagreement', () => {
    const report = resolve({ branches: ['develop'], milestones: milestonesRead(milestone('v1.7.0', '2027-01-31'), milestone('v1.6.0', '2027-01-31')) })

    expect(codes(report)).not.toContain('order-disagreement')
    expect(shape(report)).toEqual(['0 working develop 1.6.0'])
  })

  it('places a prerelease before its release when they share a due date', () => {
    const report = resolve({ branches: ['develop', 'milestone/1.6.0'], milestones: milestonesRead(milestone('v1.6.0', '2027-01-31'), milestone('v1.6.0-rc.1', '2027-01-31')) })

    expect(shape(report)).toEqual(['0 working develop 1.6.0-rc.1', '1 milestone milestone/1.6.0 1.6.0'])
  })
})

describe('a milestone line that comes before the working milestone', () => {
  const milestones = milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28'))

  it('keeps the release order and is reported as out of order', () => {
    const report = resolve({ branches: ['develop', 'rc-1.6.0', 'milestone/1.7.0'], milestones })

    expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop 1.8.0', '2 milestone milestone/1.7.0 1.7.0'])
    expect(issueOf(report, 'line-out-of-order')).toMatchObject({ severity: 'warning', branches: ['milestone/1.7.0'], milestones: ['v1.7.0', 'v1.8.0'] })
  })

  it('is not reported for a milestone line that comes after the working milestone', () => {
    expect(codes(resolve({ branches: ['develop', 'rc-1.6.0', 'milestone/1.8.0'], milestones }))).not.toContain('line-out-of-order')
  })

  it('is not reported when no milestone is active', () => {
    expect(codes(resolve({ branches: ['develop', 'rc-1.6.0', 'milestone/1.7.0', 'milestone/1.8.0'], milestones }))).not.toContain('line-out-of-order')
  })
})

describe('AC-3 — two release lines open at once is an error naming both', () => {
  const both = ['develop', 'rc-1.7.0', 'rc-1.6.0']

  it('names both branches and both milestones, as an error', () => {
    const report = resolve({ branches: both, milestones: RELEASE_TRAIN })

    expect(issueOf(report, 'release-line-conflict')).toMatchObject({ severity: 'error', branches: ['rc-1.6.0', 'rc-1.7.0'], milestones: ['v1.6.0', 'v1.7.0'] })
    expect(issueOf(report, 'release-line-conflict').message).toContain('"rc-1.6.0", "rc-1.7.0"')
  })

  it('still lists both as release lines, the earlier version first, ahead of the working branch', () => {
    expect(shape(resolve({ branches: both, milestones: RELEASE_TRAIN }))).toEqual(['0 release rc-1.6.0 1.6.0', '1 release rc-1.7.0 1.7.0', '2 working develop 1.8.0'])
  })

  it('is no conflict for a second release branch whose milestone is closed: that one is stray', () => {
    const report = resolve({ branches: both, milestones: milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31', 'closed')) })

    expect(codes(report)).toEqual(['stray-branch'])
    expect(issueOf(report, 'stray-branch')).toMatchObject({ branches: ['rc-1.7.0'], reason: 'milestone-closed' })
  })

  it('is a warning when the milestones could not be read, because the two branches may be a release that shipped', () => {
    const report = resolve({ branches: both, milestones: { ok: false, reason: 'offline', detail: 'x' } })

    expect(issueOf(report, 'release-line-conflict')).toMatchObject({ severity: 'warning', branches: ['rc-1.6.0', 'rc-1.7.0'], milestones: [] })
  })

  it('counts three', () => {
    const report = resolve({ branches: [...both, 'rc-1.8.0'], milestones: RELEASE_TRAIN })

    expect(issueOf(report, 'release-line-conflict').branches).toEqual(['rc-1.6.0', 'rc-1.7.0', 'rc-1.8.0'])
  })
})

describe('AC-4 — a branch that matches a pattern with no open milestone of that version is stray', () => {
  it('reports a branch whose version has no milestone at all, and it is no line', () => {
    const report = resolve({ branches: ['develop', 'milestone/1.9.0'], milestones: RELEASE_TRAIN })

    expect(shape(report)).toEqual(['0 working develop 1.6.0'])
    expect(report.issues).toHaveLength(1)
    expect(report.issues[0]).toMatchObject({ code: 'stray-branch', severity: 'warning', reason: 'milestone-missing', branches: ['milestone/1.9.0'] })
    expect(report.issues[0].message).toContain('no milestone is titled 1.9.0')
  })

  it('reports a branch whose milestone is closed', () => {
    const report = resolve({ branches: ['develop', 'rc-1.5.0'], milestones: milestonesRead(milestone('v1.5.0', '2026-11-27', 'closed'), milestone('v1.6.0', '2026-12-31')) })

    expect(shape(report)).toEqual(['0 working develop 1.6.0'])
    expect(report.issues).toEqual([expect.objectContaining({ code: 'stray-branch', reason: 'milestone-closed', branches: ['rc-1.5.0'] })])
    expect(report.issues[0].remediation).toContain('delete the branch')
  })

  it('reports milestone/next: it matches the pattern and is not a version', () => {
    const report = resolve({ branches: ['develop', 'milestone/next'], milestones: milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('next')) })

    expect(shape(report)).toEqual(['0 working develop 1.6.0'])
    expect(report.issues).toEqual([expect.objectContaining({ code: 'stray-branch', reason: 'not-a-version', branches: ['milestone/next'] })])
  })

  it('reports rc-feature and the like, a release branch named after no version', () => {
    const report = resolve({ branches: ['develop', 'rc-feature', 'rc-1.6'], milestones: RELEASE_TRAIN })

    expect(report.issues.map((entry) => [entry.reason, entry.branches[0]])).toEqual([
      ['not-a-version', 'rc-1.6'],
      ['not-a-version', 'rc-feature']
    ])
  })

  it('reports a stream branch that no stream declares', () => {
    const report = resolve({ branches: ['develop', 'stream/ghost'], milestones: RELEASE_TRAIN })

    expect(shape(report)).toEqual(['0 working develop 1.6.0'])
    expect(report.issues).toEqual([expect.objectContaining({ code: 'stray-branch', reason: 'stream-undeclared', branches: ['stream/ghost'] })])
  })

  it('takes a milestone line and a release line alike', () => {
    const report = resolve({ branches: ['develop', 'rc-1.9.0', 'milestone/1.9.0'], milestones: RELEASE_TRAIN })

    expect(report.issues.map((entry) => entry.branches[0])).toEqual(['milestone/1.9.0', 'rc-1.9.0'])
    expect(new Set(report.issues.map((entry) => entry.reason))).toEqual(new Set(['milestone-missing']))
  })

  it('does not make a stray branch the owner of the working milestone', () => {
    // 1.6.0 has only a stray branch: the working branch is still its milestone
    const report = resolve({ branches: ['develop', 'milestone/1.6'], milestones: RELEASE_TRAIN })

    expect(shape(report)).toEqual(['0 working develop 1.6.0'])
  })
})

describe('the milestones', () => {
  it('ignores a title that is not a version, with no issue', () => {
    const report = resolve({ branches: ['develop'], milestones: milestonesRead(milestone('next'), milestone('Backlog'), milestone('1.6'), milestone('v1.6.0', '2026-12-31')) })

    expect(report.issues).toEqual([])
    expect(shape(report)).toEqual(['0 working develop 1.6.0'])
  })

  it('reports two open milestones of one version as an error, whatever their titles', () => {
    const report = resolve({ branches: ['develop', 'rc-1.6.0'], milestones: milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2027-01-15')) })

    expect(issueOf(report, 'milestone-duplicate-version')).toMatchObject({ severity: 'error', milestones: ['v1.6.0', '1.6.0'] })
    expect(issueOf(report, 'milestone-duplicate-version').message).toContain('"v1.6.0" and "1.6.0"')
    // the earlier of the two stands for the version, so that the lines are still found
    expect(report.lines[0].milestone).toEqual({ title: 'v1.6.0', version: '1.6.0', dueOn: '2026-12-31' })
  })

  it('reports an open milestone and a closed one of one version too, and uses the open one', () => {
    const report = resolve({ branches: ['develop', 'rc-1.6.0'], milestones: milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('1.6.0', '2026-10-01', 'closed')) })

    expect(issueOf(report, 'milestone-duplicate-version').milestones).toEqual(['v1.6.0', '1.6.0'])
    expect(report.lines[0].milestone?.title).toBe('v1.6.0')
  })

  it('does not report two closed milestones of one version: that is history', () => {
    const report = resolve({ branches: ['develop'], milestones: milestonesRead(milestone('v1.5.0', null, 'closed'), milestone('1.5.0', null, 'closed')) })

    expect(codes(report)).toEqual([])
  })

  it('reads build metadata as no part of the version', () => {
    const report = resolve({ branches: ['develop', 'rc-1.6.0'], milestones: milestonesRead(milestone('v1.6.0+a', '2026-12-31'), milestone('v1.6.0+b', '2026-12-31')) })

    expect(codes(report)).toContain('milestone-duplicate-version')
  })

  it('orders a milestone without a due date after the dated ones, by version, and says so', () => {
    const report = resolve({
      branches: ['develop', 'milestone/1.9.0', 'milestone/1.8.0', 'milestone/1.7.0'],
      milestones: milestonesRead(milestone('v1.9.0'), milestone('v1.8.0'), milestone('v1.7.0', '2027-01-31'), milestone('v1.6.0', '2026-12-31'))
    })

    expect(shape(report)).toEqual(['0 working develop 1.6.0', '1 milestone milestone/1.7.0 1.7.0', '2 milestone milestone/1.8.0 1.8.0', '3 milestone milestone/1.9.0 1.9.0'])
    expect(issueOf(report, 'milestone-without-due-date')).toMatchObject({ severity: 'info', milestones: ['v1.8.0', 'v1.9.0'] })
  })

  it('is silent about a single milestone without a due date, since nothing is ordered against it', () => {
    expect(codes(resolve({ branches: ['develop'], milestones: milestonesRead(milestone('v1.6.0')) }))).toEqual([])
  })

  it('keeps the dates as the UTC day the adapter gave', () => {
    expect(resolve({ branches: ['develop'], milestones: milestonesRead(milestone('v1.6.0', '2026-12-31')) }).lines[0].milestone?.dueOn).toBe('2026-12-31')
  })
})

describe('the streams', () => {
  const settings = readLineSettings({
    workflow: {
      branchNaming: { stream: 'stream/{name}' },
      lines: {
        streams: [
          { name: 'skylode', label: 'Skylode', milestones: ['Skylode 1'] },
          { name: 'platform', label: 'Platform' }
        ]
      }
    }
  }).settings

  it('are the declared ones whose branch exists, outside the release order', () => {
    const report = resolve({ settings, branches: ['develop', 'rc-1.6.0', 'stream/skylode', 'stream/platform'], milestones: RELEASE_TRAIN })

    expect(shape(report)).toEqual(['0 release rc-1.6.0 1.6.0', '1 working develop 1.7.0', '- stream stream/skylode', '- stream stream/platform'])
    expect(report.lines[2]).toEqual({
      kind: 'stream',
      branch: 'stream/skylode',
      where: ['local', 'origin'],
      order: null,
      confirmed: true,
      milestone: null,
      stream: { name: 'skylode', label: 'Skylode', milestones: ['Skylode 1'] },
      ahead: null,
      behind: null
    })
    expect(report.lines[3].stream).toEqual({ name: 'platform', label: 'Platform', milestones: [] })
  })

  it('keep the order of the manifest, not the one of the branches', () => {
    const report = resolve({ settings, branches: ['develop', 'stream/skylode', 'stream/platform'], milestones: RELEASE_TRAIN })

    expect(report.lines.slice(1).map((line) => line.stream?.name)).toEqual(['skylode', 'platform'])
  })

  it('say when a declared stream has no branch, as information', () => {
    const report = resolve({ settings, branches: ['develop', 'stream/skylode'], milestones: RELEASE_TRAIN })

    expect(shape(report)).toEqual(['0 working develop 1.6.0', '- stream stream/skylode'])
    expect(report.issues).toEqual([expect.objectContaining({ code: 'stream-branch-missing', severity: 'info', branches: ['stream/platform'] })])
  })

  it('use the stream pattern of the manifest', () => {
    const custom = readLineSettings({ workflow: { branchNaming: { stream: 'work/{name}' }, lines: { streams: [{ name: 'skylode', label: 'Skylode' }] } } }).settings
    const report = resolve({ settings: custom, branches: ['develop', 'work/skylode', 'stream/skylode'], milestones: RELEASE_TRAIN })

    expect(report.lines.filter((line) => line.kind === 'stream').map((line) => line.branch)).toEqual(['work/skylode'])
    expect(report.issues).toEqual([])
  })

  it('are confirmed by their declaration, with the milestones read or not', () => {
    const report = resolve({ settings, branches: ['develop', 'stream/skylode'], milestones: { ok: false, reason: 'failed', detail: 'x' } })

    expect(report.lines.find((line) => line.kind === 'stream')?.confirmed).toBe(true)
  })
})

describe('without the milestones, the lines are deduced from the branch names', () => {
  const branches = ['develop', 'milestone/1.8.0', 'rc-1.6.0', 'milestone/1.7.0', 'milestone/next', 'milestone/1.5.0']

  it.each([
    ['offline', 'the milestones were not asked for (no network)'],
    ['unsupported', 'the jira adapter has no milestone list'],
    ['failed', 'HTTP 403: rate limit exceeded']
  ] as const)('is the same for %s: ordered by version, none confirmed, no milestone', (reason, detail) => {
    const report = resolve({ branches, milestones: { ok: false, reason, detail } })

    expect(shape(report)).toEqual(['0 release rc-1.6.0', '1 working develop', '2 milestone milestone/1.5.0', '3 milestone milestone/1.7.0', '4 milestone milestone/1.8.0'])
    expect(report.lines.every((line) => !line.confirmed && line.milestone === null)).toBe(true)
    expect(report.sources.milestones).toBe(reason)
    expect(issueOf(report, 'milestones-unavailable')).toMatchObject({ severity: 'warning', reason })
    expect(issueOf(report, 'milestones-unavailable').message).toContain(detail)
    // milestone/next is still no version; nothing else can be said stray without the milestones
    expect(report.issues.filter((entry) => entry.code === 'stray-branch').map((entry) => [entry.reason, entry.branches[0]])).toEqual([['not-a-version', 'milestone/next']])
  })

  it('has no due date, no disagreement and no out-of-order line to report', () => {
    expect(codes(resolve({ branches, milestones: { ok: false, reason: 'offline', detail: 'x' } }))).toEqual(['milestones-unavailable', 'stray-branch'])
  })

  it('tells each reason what to do about it', () => {
    const remediation = (reason: 'offline' | 'unsupported' | 'failed') => issueOf(resolve({ branches, milestones: { ok: false, reason, detail: 'x' } }), 'milestones-unavailable').remediation
    expect(remediation('offline')).toContain('without --no-network')
    expect(remediation('unsupported')).toContain('no milestone list')
    expect(remediation('failed')).toContain('Fix the call')
  })
})

describe('branches that match two patterns', () => {
  it('are no line, and an error that names the patterns', () => {
    const settings = { ...DEFAULTS, branchNaming: { ...DEFAULTS.branchNaming, milestone: 'rc-{version}' } }
    const report = resolve({ settings, branches: ['develop', 'rc-1.6.0'], milestones: RELEASE_TRAIN })

    expect(shape(report)).toEqual(['0 working develop 1.6.0'])
    expect(issueOf(report, 'pattern-overlap')).toMatchObject({ severity: 'error', branches: ['rc-1.6.0'] })
    expect(issueOf(report, 'pattern-overlap').message).toContain('the release pattern (rc-{version}) and the milestone pattern (rc-{version})')
  })

  it('are not reported a second time as a declared stream whose branch is missing', () => {
    // under x/ every branch matches the milestone pattern and the stream pattern, the branch of the stream a-1 included
    const settings = readLineSettings({ workflow: { branchNaming: { milestone: 'x/{version}', stream: 'x/{name}' }, lines: { streams: [{ name: 'a-1', label: 'A' }] } } }).settings
    const report = resolve({ settings, branches: ['develop', 'x/1.7.0', 'x/a-1'], milestones: RELEASE_TRAIN })

    expect(codes(report)).toEqual(['pattern-overlap', 'pattern-overlap'])
    expect(report.issues.map((entry) => entry.branches[0])).toEqual(['x/1.7.0', 'x/a-1'])
    expect(report.lines.map((line) => line.kind)).toEqual(['working'])
  })
})

describe('what was read of the repository', () => {
  it('says there is no origin, and keeps the lines local', () => {
    const report = resolve({ branches: branchesRead(['develop', 'rc-1.6.0'], ['local'], null), milestones: RELEASE_TRAIN })

    expect(report.sources.branches).toEqual({ remote: null })
    expect(report.lines.map((line) => line.where)).toEqual([['local'], ['local']])
    expect(issueOf(report, 'no-remote')).toMatchObject({ severity: 'info' })
  })

  it('says where each branch is', () => {
    const report = resolve({
      branches: {
        remote: 'origin',
        refs: [
          { name: 'develop', where: ['local', 'origin'] },
          { name: 'rc-1.6.0', where: ['origin'] },
          { name: 'milestone/1.7.0', where: ['local'] }
        ]
      },
      milestones: RELEASE_TRAIN
    })

    expect(report.lines.map((line) => [line.branch, line.where])).toEqual([
      ['rc-1.6.0', ['origin']],
      ['develop', ['local', 'origin']],
      ['milestone/1.7.0', ['local']]
    ])
  })

  it('carries a failed fetch as a warning', () => {
    const report = resolve({ branches: { ...branchesRead(['develop']), fetchError: 'could not resolve host' }, milestones: RELEASE_TRAIN })

    expect(issueOf(report, 'fetch-failed')).toMatchObject({ severity: 'warning' })
    expect(issueOf(report, 'fetch-failed').message).toContain('could not resolve host')
  })

  it('carries a setting of the manifest that did not hold, with its path', () => {
    const report = resolve({ branches: ['develop'], milestones: RELEASE_TRAIN, settingIssues: [{ path: 'workflow.lines.sync', issue: 'workflow.lines.sync is "x"', remediation: 'Set it.' }] })

    expect(issueOf(report, 'setting-invalid')).toMatchObject({ severity: 'warning', reason: 'workflow.lines.sync', message: 'workflow.lines.sync is "x"', remediation: 'Set it.' })
  })

  it('lists the errors first, then the warnings, then the information', () => {
    const report = resolve({
      branches: { ...branchesRead(['develop', 'rc-1.6.0', 'rc-1.7.0', 'milestone/next'], ['local'], null), fetchError: 'x' },
      milestones: milestonesRead(milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'))
    })

    expect(report.issues.map((entry) => entry.severity)).toEqual(['error', 'warning', 'warning', 'info'])
    expect(codes(report)).toEqual(['release-line-conflict', 'fetch-failed', 'stray-branch', 'no-remote'])
  })
})

describe('the contract MoltenTerm reads', () => {
  const full = resolve({ branches: ['develop', 'rc-1.6.0', 'milestone/1.7.0', 'milestone/next'], milestones: RELEASE_TRAIN })

  it('names the fields of the report as the plan does, in that order', () => {
    expect(Object.keys(full)).toEqual(['schemaVersion', 'workingBranch', 'sources', 'lines', 'issues'])
    expect(full.schemaVersion).toBe(1)
    expect(full.sources).toEqual({ branches: { remote: 'origin' }, milestones: 'read' })
  })

  it('names the fields of a line, in that order', () => {
    for (const line of full.lines) expect(Object.keys(line)).toEqual(['kind', 'branch', 'where', 'order', 'confirmed', 'milestone', 'stream', 'ahead', 'behind'])
    expect(Object.keys(full.lines[0].milestone ?? {})).toEqual(['title', 'version', 'dueOn'])
  })

  it('names the fields of an issue, in that order', () => {
    for (const entry of full.issues) expect(Object.keys(entry)).toEqual(['code', 'severity', 'message', 'remediation', 'branches', 'milestones', 'byDueDate', 'byVersion', 'reason'])
  })

  it('leaves ahead and behind null until the content comparison exists', () => {
    expect(full.lines.every((line) => line.ahead === null && line.behind === null)).toBe(true)
  })

  it('serialises as JSON without losing a field: null stays null', () => {
    expect(JSON.parse(JSON.stringify(full))).toEqual(full)
  })

  it('is a fresh object: resolving twice gives equal reports that share nothing', () => {
    const again = resolve({ branches: ['develop', 'rc-1.6.0', 'milestone/1.7.0', 'milestone/next'], milestones: RELEASE_TRAIN })
    expect(again).toEqual(full)
    expect(again.lines).not.toBe(full.lines)
  })
})
