import type { BranchRef } from '../../../lines/branches'
import type { Milestone, MilestoneRead } from '../../../lines/milestones'
import type { LinePullRequest, PullRequestRead } from '../../../lines/pull-requests'
import { resolveLines, type LinesReport } from '../../../lines/resolve'
import { readLineSettings } from '../../../lines/settings'
import { LINE_SYNC_REFUSALS, lineSyncRefusal, planLineSync, type LineProtectionFact, type LineSyncInput, type LineSyncPlan, type LineSyncRefusal, type LineSyncStep } from '../../../lines/sync'
import { milestone, milestonesRead } from '../../helpers/lines-git-fixture'

// #1438 (FR-LINES-007) — what `sf workflow line sync` decides, from what was read: no git and no forge. The report is the one the
// resolver makes of the same branches and milestones, so "the line before" is the line `sf workflow line list` shows before it.

const TRAIN: Milestone[] = [milestone('v1.6.0', '2026-12-31'), milestone('v1.7.0', '2027-01-31'), milestone('v1.8.0', '2027-02-28')]

/** A commit id that is only a name: 40 hex digits, the seed repeated. */
const sha = (seed: string): string => seed.repeat(40).slice(0, 40)

const STREAM_MANIFEST = { workflow: { lines: { streams: [{ name: 'skylode', label: 'stream:skylode' }] } } }

interface Scenario {
  /** Branches on origin and here besides `develop`. */
  branches?: string[]
  localOnly?: string[]
  milestones?: MilestoneRead
  manifest?: unknown
  mode?: 'rebase' | 'merge'
  /** Lines (by branch) whose line before is already contained; every other line needs a rewrite. */
  contained?: Record<string, boolean | null>
  replays?: Record<string, number | null>
  releaseMissing?: number | null
  pullRequests?: PullRequestRead | null
  protection?: Record<string, LineProtectionFact>
  worktrees?: LineSyncInput['worktrees']
  /** Branches origin does not have a commit for. */
  absent?: string[]
  /** Extra commits origin has, by branch. */
  extraTips?: Record<string, string>
  /** Ticket heads that are on the old commits of their line (the commit they were built on), by head. */
  restacks?: Record<string, string>
  isTicketBranch?: (branch: string) => boolean
}

const FULL = ['rc-1.6.0', 'milestone/1.7.0', 'milestone/1.8.0', 'stream/skylode']

function scenario(over: Scenario = {}): LineSyncInput {
  const manifest = over.manifest ?? STREAM_MANIFEST
  const { settings } = readLineSettings(manifest)
  const names = ['develop', ...(over.branches ?? FULL)]
  const refs: BranchRef[] = [...names.map((name): BranchRef => ({ name, where: ['local', 'origin'] })), ...(over.localOnly ?? []).map((name): BranchRef => ({ name, where: ['local'] }))].sort(
    (a, b) => (a.name < b.name ? -1 : 1)
  )
  const report = resolveLines({
    workingBranch: 'develop',
    settings,
    releasePattern: 'rc-{version}',
    branches: { remote: 'origin', refs },
    milestones: over.milestones ?? milestonesRead(...TRAIN)
  })
  const tips = new Map<string, string>()
  names.forEach((name, index) => {
    if (!(over.absent ?? []).includes(name)) tips.set(name, sha(index.toString(16)))
  })
  for (const [branch, value] of Object.entries(over.extraTips ?? {})) tips.set(branch, value)
  return {
    report,
    mode: over.mode ?? 'rebase',
    policy: { workingBranch: 'develop', prTargetBranch: 'develop', releaseBranch: 'master', releasePattern: 'rc-{version}', defaultBranch: 'develop' },
    tips,
    contained: new Map(Object.entries(over.contained ?? {})),
    replays: new Map(Object.entries(over.replays ?? {})),
    releaseMissing: over.releaseMissing ?? 0,
    pullRequests: over.pullRequests === undefined ? { ok: true, pullRequests: [] } : over.pullRequests,
    protection: new Map(Object.entries(over.protection ?? {})),
    worktrees: over.worktrees ?? [],
    ...(over.restacks === undefined ? {} : { restacks: new Map(Object.entries(over.restacks)) }),
    ...(over.isTicketBranch === undefined ? {} : { isTicketBranch: over.isTicketBranch })
  }
}

const pr = (number: number, base: string, head: string, over: Partial<LinePullRequest> = {}): LinePullRequest => ({
  number,
  title: `Ticket ${number}`,
  base,
  head,
  headSha: sha('e'),
  crossRepository: false,
  draft: false,
  url: `https://example.test/pull/${number}`,
  ...over
})

const read = (...pullRequests: LinePullRequest[]): PullRequestRead => ({ ok: true, pullRequests })

const planned = (result: ReturnType<typeof planLineSync>): LineSyncPlan => {
  if (!result.ok) throw new Error(`refused: ${result.refusal.code}: ${result.refusal.message}`)
  return result.plan
}
const refused = (result: ReturnType<typeof planLineSync>): LineSyncRefusal => {
  if (result.ok) throw new Error(`planned: ${JSON.stringify(result.plan.steps.map((step) => [step.line, step.action]))}`)
  return result.refusal
}
const step = (plan: LineSyncPlan, line: string): LineSyncStep => {
  const found = plan.steps.find((entry) => entry.line === line)
  if (found === undefined) throw new Error(`no step for ${line}: ${plan.steps.map((entry) => entry.line).join(', ')}`)
  return found
}

/** The tip a branch has in `scenario`: its index among the branch names, in hex. */
const tipOf = (input: LineSyncInput, branch: string): string => input.tips.get(branch) ?? ''

describe('planLineSync', () => {
  describe('AC-1: the order, and the line before', () => {
    it('is the release line, the working branch, the milestone lines in release order, then the streams', () => {
      const input = scenario()
      const plan = planned(planLineSync(input))

      expect(plan.steps.map((entry) => [entry.line, entry.kind, entry.before, entry.action])).toEqual([
        ['rc-1.6.0', 'release', null, 'never'],
        ['develop', 'working', 'rc-1.6.0', 'check'],
        ['milestone/1.7.0', 'milestone', 'develop', 'rebase'],
        ['milestone/1.8.0', 'milestone', 'milestone/1.7.0', 'rebase'],
        ['stream/skylode', 'stream', 'develop', 'rebase']
      ])
      expect(plan.mode).toBe('rebase')
    })

    it('rebases a stream onto the working branch, not onto the last milestone line', () => {
      const plan = planned(planLineSync(scenario()))

      expect(step(plan, 'stream/skylode').before).toBe('develop')
    })

    it('has no line before the working branch when the project has no release line', () => {
      const plan = planned(planLineSync(scenario({ branches: ['milestone/1.7.0'], manifest: {} })))

      expect(plan.steps.map((entry) => [entry.line, entry.before, entry.action])).toEqual([
        ['develop', null, 'check'],
        ['milestone/1.7.0', 'develop', 'rebase']
      ])
    })

    it('says, for each line, the commit origin has for it and for the line before it, as they were read', () => {
      const input = scenario()
      const plan = planned(planLineSync(input))

      expect(step(plan, 'milestone/1.8.0')).toMatchObject({ oldSha: tipOf(input, 'milestone/1.8.0'), beforeSha: tipOf(input, 'milestone/1.7.0') })
      expect(step(plan, 'rc-1.6.0')).toMatchObject({ before: null, beforeSha: null })
    })

    it('carries the number of commits a rebase replays, by content, and null when it was not told', () => {
      const plan = planned(planLineSync(scenario({ replays: { 'milestone/1.7.0': 4, 'stream/skylode': null } })))

      expect(step(plan, 'milestone/1.7.0').replay).toBe(4)
      expect(step(plan, 'stream/skylode').replay).toBeNull()
      expect(step(plan, 'milestone/1.8.0').replay).toBeNull()
    })

    it('names, in push order, each rewritten line and then the tickets that move with it', () => {
      const input = scenario({
        pullRequests: read(pr(11, 'milestone/1.7.0', 'feature/11-a', { headSha: sha('a') }), pr(12, 'milestone/1.8.0', 'feature/12-b', { headSha: sha('b') })),
        extraTips: { 'feature/11-a': sha('a'), 'feature/12-b': sha('b') }
      })
      const plan = planned(planLineSync(input))

      expect(plan.rewrites).toEqual(['milestone/1.7.0', 'feature/11-a', 'milestone/1.8.0', 'feature/12-b', 'stream/skylode'])
    })
  })

  describe('AC-1: a line that is already on the line before it', () => {
    it('is left alone, and so is everything when every line is', () => {
      const plan = planned(planLineSync(scenario({ contained: { 'milestone/1.7.0': true, 'milestone/1.8.0': true, 'stream/skylode': true } })))

      expect(plan.steps.map((entry) => entry.action)).toEqual(['never', 'check', 'already', 'already', 'already'])
      expect(plan.rewrites).toEqual([])
    })

    it('rewrites a line even when it holds the old line before, once the line before is rewritten in this run', () => {
      const plan = planned(planLineSync(scenario({ contained: { 'milestone/1.7.0': false, 'milestone/1.8.0': true, 'stream/skylode': true } })))

      expect(plan.steps.map((entry) => entry.action)).toEqual(['never', 'check', 'rebase', 'rebase', 'already'])
    })

    it('does not touch the stream when only a milestone line is behind: a stream follows the working branch', () => {
      const plan = planned(planLineSync(scenario({ contained: { 'milestone/1.7.0': true, 'milestone/1.8.0': false, 'stream/skylode': true } })))

      expect(plan.steps.map((entry) => entry.action)).toEqual(['never', 'check', 'already', 'rebase', 'already'])
      expect(plan.rewrites).toEqual(['milestone/1.8.0'])
    })

    it('refuses when git could not tell whether a line holds the line before it, and the line before is not rewritten', () => {
      const refusal = refused(planLineSync(scenario({ contained: { 'milestone/1.7.0': null, 'milestone/1.8.0': true } })))

      expect(refusal).toMatchObject({ code: 'ancestry-unknown', exit: 1 })
      expect(refusal.message).toContain('milestone/1.7.0')
    })

    it('does not need the answer for a line whose line before is rewritten anyway', () => {
      const plan = planned(planLineSync(scenario({ contained: { 'milestone/1.7.0': false, 'milestone/1.8.0': null, 'stream/skylode': true } })))

      expect(step(plan, 'milestone/1.8.0').action).toBe('rebase')
    })
  })

  describe('NFR-LINES-003: what is never rewritten', () => {
    it('lists neither the release line nor the working branch, whatever the pull requests name as their head', () => {
      const input = scenario({
        pullRequests: read(
          pr(1, 'milestone/1.7.0', 'develop'),
          pr(2, 'milestone/1.7.0', 'rc-1.6.0'),
          pr(3, 'milestone/1.7.0', 'master'),
          pr(4, 'milestone/1.7.0', 'rc-9.9.9', { headSha: sha('9') }),
          pr(5, 'milestone/1.7.0', 'main', { headSha: sha('8') }),
          pr(6, 'milestone/1.7.0', 'feature/6-ok', { headSha: sha('6') })
        ),
        extraTips: { master: sha('f'), 'rc-9.9.9': sha('9'), main: sha('8'), 'feature/6-ok': sha('6') }
      })
      const plan = planned(planLineSync(input))

      expect(plan.rewrites).toEqual(['milestone/1.7.0', 'feature/6-ok', 'milestone/1.8.0', 'stream/skylode'])
      expect(plan.rewrites).not.toEqual(expect.arrayContaining(['develop']))
      expect(plan.rewrites).not.toEqual(expect.arrayContaining(['rc-1.6.0']))
      expect(plan.rewrites).not.toEqual(expect.arrayContaining(['master']))
      expect(plan.rewrites).not.toEqual(expect.arrayContaining(['main']))
      expect(plan.rewrites).not.toEqual(expect.arrayContaining(['rc-9.9.9']))
    })

    it('lists a head the policy denies as by hand, with the reason, and never as a ticket', () => {
      const input = scenario({ pullRequests: read(pr(4, 'milestone/1.7.0', 'rc-9.9.9', { headSha: sha('9') })), extraTips: { 'rc-9.9.9': sha('9') } })
      const plan = planned(planLineSync(input))

      expect(step(plan, 'milestone/1.7.0').tickets).toEqual([])
      expect(step(plan, 'milestone/1.7.0').byHand).toEqual([expect.objectContaining({ pr: 4, head: 'rc-9.9.9', reason: 'not-rewritable' })])
    })

    it('is true of merge mode too: the working branch and the release line are checked or never, and no ticket is looked at', () => {
      const plan = planned(planLineSync(scenario({ mode: 'merge', pullRequests: null })))

      expect(plan.steps.map((entry) => entry.action)).toEqual(['never', 'check', 'merge', 'merge', 'merge'])
      expect(plan.rewrites).toEqual(['milestone/1.7.0', 'milestone/1.8.0', 'stream/skylode'])
    })
  })

  describe('AC-3: sync merge', () => {
    it('merges each line, moves no ticket and explains it', () => {
      const input = scenario({ mode: 'merge', pullRequests: read(pr(11, 'milestone/1.7.0', 'feature/11-a')) })
      const plan = planned(planLineSync(input))

      expect(plan.mode).toBe('merge')
      expect(plan.steps.flatMap((entry) => entry.tickets)).toEqual([])
      expect(plan.steps.flatMap((entry) => entry.byHand)).toEqual([])
      expect(plan.notes.join('\n')).toContain('No ticket branch is touched')
    })

    it('does not need the pull requests, and does not protect against a force push it never makes', () => {
      const plan = planned(planLineSync(scenario({ mode: 'merge', pullRequests: null, protection: { 'milestone/1.7.0': { refuses: 'ruleset "no-force"', unknown: null } } })))

      expect(plan.rewrites).toContain('milestone/1.7.0')
    })

    it('has nothing to say when every line is current', () => {
      const plan = planned(planLineSync(scenario({ mode: 'merge', contained: { 'milestone/1.7.0': true, 'milestone/1.8.0': true, 'stream/skylode': true } })))

      expect(plan.notes).toEqual([])
      expect(plan.rewrites).toEqual([])
    })
  })

  describe('the ticket branches that move with their line', () => {
    const onLine = (over: Partial<LinePullRequest> & { number: number; head: string }): LinePullRequest => pr(over.number, over.base ?? 'milestone/1.7.0', over.head, { headSha: sha('c'), ...over })
    const withTips = (heads: string[]): Record<string, string> => Object.fromEntries(heads.map((head) => [head, sha('c')]))

    it('takes the head of an open pull request of this repository into the line, a draft included', () => {
      const input = scenario({
        pullRequests: read(onLine({ number: 11, head: 'feature/11-a' }), onLine({ number: 12, head: 'feature/12-b', draft: true })),
        extraTips: withTips(['feature/11-a', 'feature/12-b'])
      })
      const tickets = step(planned(planLineSync(input)), 'milestone/1.7.0').tickets

      expect(tickets).toEqual([
        { pr: 11, head: 'feature/11-a', sha: sha('c'), draft: false, title: 'Ticket 11' },
        { pr: 12, head: 'feature/12-b', sha: sha('c'), draft: true, title: 'Ticket 12' }
      ])
    })

    it('takes them in the order of their pull request number, whatever order the forge listed them in', () => {
      const input = scenario({ pullRequests: read(onLine({ number: 30, head: 'feature/30-c' }), onLine({ number: 9, head: 'feature/9-a' })), extraTips: withTips(['feature/30-c', 'feature/9-a']) })

      expect(step(planned(planLineSync(input)), 'milestone/1.7.0').tickets.map((ticket) => ticket.pr)).toEqual([9, 30])
    })

    it('groups them by the line they go into, and ignores a pull request into any other branch', () => {
      const input = scenario({
        pullRequests: read(
          onLine({ number: 11, head: 'feature/11-a' }),
          onLine({ number: 12, head: 'feature/12-b', base: 'milestone/1.8.0' }),
          onLine({ number: 13, head: 'feature/13-c', base: 'develop' }),
          onLine({ number: 14, head: 'feature/14-d', base: 'master' })
        ),
        extraTips: withTips(['feature/11-a', 'feature/12-b', 'feature/13-c', 'feature/14-d'])
      })
      const plan = planned(planLineSync(input))

      expect(step(plan, 'milestone/1.7.0').tickets.map((ticket) => ticket.head)).toEqual(['feature/11-a'])
      expect(step(plan, 'milestone/1.8.0').tickets.map((ticket) => ticket.head)).toEqual(['feature/12-b'])
      expect(plan.steps.flatMap((entry) => entry.byHand)).toEqual([])
      expect(plan.rewrites).not.toEqual(expect.arrayContaining(['feature/13-c']))
      expect(plan.rewrites).not.toEqual(expect.arrayContaining(['feature/14-d']))
    })

    it('moves the tickets of a line that is rebased only, not those of a line that is already current', () => {
      const input = scenario({
        contained: { 'milestone/1.7.0': true, 'milestone/1.8.0': true, 'stream/skylode': false },
        pullRequests: read(onLine({ number: 11, head: 'feature/11-a' }), onLine({ number: 12, head: 'feature/12-b', base: 'stream/skylode' })),
        extraTips: withTips(['feature/11-a', 'feature/12-b'])
      })
      const plan = planned(planLineSync(input))

      expect(step(plan, 'milestone/1.7.0').tickets).toEqual([])
      expect(plan.rewrites).toEqual(['stream/skylode', 'feature/12-b'])
    })

    it('lists a head in a fork as by hand: this repository holds no such branch', () => {
      const input = scenario({ pullRequests: read(onLine({ number: 21, head: 'feature/21-x', crossRepository: true })), extraTips: withTips(['feature/21-x']) })
      const entry = step(planned(planLineSync(input)), 'milestone/1.7.0')

      expect(entry.tickets).toEqual([])
      expect(entry.byHand).toEqual([expect.objectContaining({ pr: 21, head: 'feature/21-x', reason: 'fork' })])
    })

    it('lists a head that origin has moved since the list as by hand, and says so', () => {
      const input = scenario({ pullRequests: read(onLine({ number: 22, head: 'feature/22-x', headSha: sha('d') })), extraTips: { 'feature/22-x': sha('c') } })
      const entry = step(planned(planLineSync(input)), 'milestone/1.7.0')

      expect(entry.tickets).toEqual([])
      expect(entry.byHand).toEqual([expect.objectContaining({ pr: 22, reason: 'head-moved' })])
      expect(entry.byHand[0].detail).toContain('moved')
    })

    it('lists a head that origin does not have as by hand', () => {
      const input = scenario({ pullRequests: read(onLine({ number: 23, head: 'feature/23-x' })) })
      const entry = step(planned(planLineSync(input)), 'milestone/1.7.0')

      expect(entry.byHand).toEqual([expect.objectContaining({ pr: 23, reason: 'head-moved' })])
      expect(entry.byHand[0].detail).toContain('not on origin')
    })

    it('D3: lists a head that is checked out in a worktree as by hand, with where', () => {
      const input = scenario({
        pullRequests: read(onLine({ number: 24, head: 'feature/24-x' }), onLine({ number: 25, head: 'feature/25-y' })),
        extraTips: withTips(['feature/24-x', 'feature/25-y']),
        worktrees: [
          { path: '/work/clone', branch: 'develop' },
          { path: '/work/ticket-24', branch: 'feature/24-x' },
          { path: '/work/detached', branch: null }
        ]
      })
      const entry = step(planned(planLineSync(input)), 'milestone/1.7.0')

      expect(entry.tickets.map((ticket) => ticket.head)).toEqual(['feature/25-y'])
      expect(entry.byHand).toEqual([expect.objectContaining({ pr: 24, reason: 'checked-out' })])
      expect(entry.byHand[0].detail).toContain('/work/ticket-24')
    })

    it('counts a head that two pull requests share once, and skips a head that is itself a line', () => {
      const input = scenario({
        pullRequests: read(
          onLine({ number: 11, head: 'feature/11-a' }),
          onLine({ number: 12, head: 'feature/11-a' }),
          onLine({ number: 13, head: 'milestone/1.8.0' }),
          onLine({ number: 14, head: 'stream/skylode' })
        ),
        extraTips: withTips(['feature/11-a'])
      })
      const plan = planned(planLineSync(input))

      expect(step(plan, 'milestone/1.7.0').tickets.map((ticket) => ticket.pr)).toEqual([11])
      expect(plan.steps.flatMap((entry) => entry.byHand)).toEqual([])
    })

    it('adds a warning for each ticket left by hand', () => {
      const input = scenario({ pullRequests: read(onLine({ number: 21, head: 'feature/21-x', crossRepository: true })), extraTips: withTips(['feature/21-x']) })
      const plan = planned(planLineSync(input))

      expect(plan.warnings).toEqual([expect.stringContaining('#21 feature/21-x is not moved with milestone/1.7.0')])
    })

    // #1438 L4 — a pull request stacked on a ticket branch (its base is the head of another pull request) is moved with the branch it is stacked on,
    // the base first: the line it follows is the line that branch follows
    describe('L4: the pull requests stacked on a ticket branch', () => {
      it('moves a pull request stacked on a ticket branch with it, the base first, whatever their numbers', () => {
        const input = scenario({
          pullRequests: read(onLine({ number: 9, head: 'feature/9-top', base: 'feature/30-base' }), onLine({ number: 30, head: 'feature/30-base' })),
          extraTips: withTips(['feature/9-top', 'feature/30-base'])
        })
        const plan = planned(planLineSync(input))

        expect(step(plan, 'milestone/1.7.0').tickets.map((ticket) => ticket.head)).toEqual(['feature/30-base', 'feature/9-top'])
        // push order: the line, then its tickets, the base of a stack before what is stacked on it
        expect(plan.rewrites.slice(0, 3)).toEqual(['milestone/1.7.0', 'feature/30-base', 'feature/9-top'])
        expect(plan.steps.flatMap((entry) => entry.byHand)).toEqual([])
      })

      it('follows a chain of several, down to the line, and lists nothing for them when they all move', () => {
        const input = scenario({
          pullRequests: read(
            onLine({ number: 11, head: 'feature/11-a' }),
            onLine({ number: 12, head: 'feature/12-b', base: 'feature/11-a' }),
            onLine({ number: 13, head: 'feature/13-c', base: 'feature/12-b' })
          ),
          extraTips: withTips(['feature/11-a', 'feature/12-b', 'feature/13-c'])
        })

        expect(step(planned(planLineSync(input)), 'milestone/1.7.0').tickets.map((ticket) => ticket.head)).toEqual(['feature/11-a', 'feature/12-b', 'feature/13-c'])
      })

      it('lists a pull request stacked on a branch that is not moved as by hand, with the branch it waits for', () => {
        const input = scenario({
          pullRequests: read(onLine({ number: 11, head: 'feature/11-a' }), onLine({ number: 12, head: 'feature/12-b', base: 'feature/11-a' })),
          extraTips: withTips(['feature/11-a', 'feature/12-b']),
          worktrees: [{ path: '/work/ticket-11', branch: 'feature/11-a' }]
        })
        const entry = step(planned(planLineSync(input)), 'milestone/1.7.0')

        expect(entry.tickets).toEqual([])
        expect(entry.byHand).toEqual([expect.objectContaining({ pr: 11, reason: 'checked-out' }), expect.objectContaining({ pr: 12, reason: 'stacked' })])
        expect(entry.byHand[1].detail).toContain('feature/11-a')
      })

      it('does not take a pull request stacked on a branch no pull request into a line has: it is not on a line at all', () => {
        const input = scenario({ pullRequests: read(onLine({ number: 12, head: 'feature/12-b', base: 'feature/elsewhere' })), extraTips: withTips(['feature/12-b']) })
        const plan = planned(planLineSync(input))

        expect(plan.steps.flatMap((entry) => entry.tickets)).toEqual([])
        expect(plan.steps.flatMap((entry) => entry.byHand)).toEqual([])
      })

      it('does not loop on pull requests that are stacked on each other', () => {
        const input = scenario({
          pullRequests: read(onLine({ number: 11, head: 'feature/11-a', base: 'feature/12-b' }), onLine({ number: 12, head: 'feature/12-b', base: 'feature/11-a' })),
          extraTips: withTips(['feature/11-a', 'feature/12-b'])
        })

        expect(planned(planLineSync(input)).steps.flatMap((entry) => entry.tickets)).toEqual([])
      })

      it('does not take the head of a pull request from a fork for the base another branch is stacked on', () => {
        const input = scenario({
          pullRequests: read(onLine({ number: 11, head: 'feature/11-a', crossRepository: true }), onLine({ number: 12, head: 'feature/12-b', base: 'feature/11-a' })),
          extraTips: withTips(['feature/11-a', 'feature/12-b'])
        })
        const entry = step(planned(planLineSync(input)), 'milestone/1.7.0')

        expect(entry.tickets).toEqual([])
        expect(entry.byHand).toEqual([expect.objectContaining({ pr: 11, reason: 'fork' })])
      })
    })

    // #1438 S3 — a head is rewritten only when it is named like the branch of a ticket: a bot's branch or a person's own is listed, never pushed
    describe('S3: only the branches named like a ticket branch are rewritten', () => {
      it('lists a head that does not match the naming of the tickets as by hand, and never as a ticket', () => {
        const input = scenario({
          pullRequests: read(onLine({ number: 11, head: 'feature/11-a' }), onLine({ number: 12, head: 'dependabot/npm_and_yarn/lodash-4.17.21' }), onLine({ number: 13, head: 'alice/experiment' })),
          extraTips: withTips(['feature/11-a', 'dependabot/npm_and_yarn/lodash-4.17.21', 'alice/experiment'])
        })
        const plan = planned(planLineSync(input))
        const entry = step(plan, 'milestone/1.7.0')

        expect(entry.tickets.map((ticket) => ticket.head)).toEqual(['feature/11-a'])
        expect(entry.byHand).toEqual([expect.objectContaining({ pr: 12, reason: 'not-ticket-branch' }), expect.objectContaining({ pr: 13, reason: 'not-ticket-branch' })])
        expect(plan.rewrites).not.toContain('dependabot/npm_and_yarn/lodash-4.17.21')
        expect(plan.rewrites).not.toContain('alice/experiment')
      })

      it('takes the matcher it is given, so that the naming of the project decides', () => {
        const input = scenario({
          pullRequests: read(onLine({ number: 11, head: 'task/11-a' }), onLine({ number: 12, head: 'feature/12-b' })),
          extraTips: withTips(['task/11-a', 'feature/12-b']),
          isTicketBranch: (branch) => branch.startsWith('task/')
        })
        const entry = step(planned(planLineSync(input)), 'milestone/1.7.0')

        expect(entry.tickets.map((ticket) => ticket.head)).toEqual(['task/11-a'])
        expect(entry.byHand).toEqual([expect.objectContaining({ pr: 12, reason: 'not-ticket-branch' })])
      })

      it('puts a branch a pull request stacked on a by-hand branch on the by-hand list too', () => {
        const input = scenario({
          pullRequests: read(onLine({ number: 12, head: 'alice/experiment' }), onLine({ number: 13, head: 'feature/13-c', base: 'alice/experiment' })),
          extraTips: withTips(['alice/experiment', 'feature/13-c'])
        })
        const entry = step(planned(planLineSync(input)), 'milestone/1.7.0')

        expect(entry.tickets).toEqual([])
        expect(entry.byHand).toEqual([expect.objectContaining({ pr: 12, reason: 'not-ticket-branch' }), expect.objectContaining({ pr: 13, reason: 'stacked' })])
      })
    })

    // #1438 L2 — a line that holds the line before it, whose tickets are on the commits it had before it was rewritten
    describe('L2: the tickets of a line that is already current', () => {
      const current = { 'milestone/1.7.0': true, 'milestone/1.8.0': true, 'stream/skylode': true }

      it('restacks the tickets that are on the old commits of their line, and writes nothing else', () => {
        const input = scenario({
          contained: current,
          pullRequests: read(onLine({ number: 11, head: 'feature/11-a' }), onLine({ number: 12, head: 'feature/12-b' })),
          extraTips: withTips(['feature/11-a', 'feature/12-b']),
          restacks: { 'feature/11-a': sha('7') }
        })
        const plan = planned(planLineSync(input))
        const entry = step(plan, 'milestone/1.7.0')

        expect(entry.action).toBe('restack')
        expect(entry.tickets).toEqual([{ pr: 11, head: 'feature/11-a', sha: sha('c'), draft: false, title: 'Ticket 11', builtOn: sha('7') }])
        expect(plan.rewrites).toEqual(['feature/11-a'])
      })

      it('lists as by hand the ticket of a line that is current, on the old commits, that cannot be moved', () => {
        const input = scenario({
          contained: current,
          pullRequests: read(onLine({ number: 11, head: 'feature/11-a' }), onLine({ number: 12, head: 'feature/12-b', crossRepository: true })),
          extraTips: withTips(['feature/11-a', 'feature/12-b']),
          worktrees: [{ path: '/work/ticket-11', branch: 'feature/11-a' }],
          restacks: { 'feature/11-a': sha('7') }
        })
        const entry = step(planned(planLineSync(input)), 'milestone/1.7.0')

        expect(entry.action).toBe('already')
        expect(entry.byHand).toEqual([expect.objectContaining({ pr: 11, reason: 'checked-out' })])
      })

      it('is "already" when no ticket is on the old commits, as it was', () => {
        const input = scenario({ contained: current, pullRequests: read(onLine({ number: 11, head: 'feature/11-a' })), extraTips: withTips(['feature/11-a']), restacks: {} })
        const plan = planned(planLineSync(input))

        expect(step(plan, 'milestone/1.7.0').action).toBe('already')
        expect(plan.rewrites).toEqual([])
      })

      it('restacks nothing in merge mode: a merge touches no ticket branch', () => {
        const input = scenario({
          mode: 'merge',
          contained: current,
          pullRequests: read(onLine({ number: 11, head: 'feature/11-a' })),
          extraTips: withTips(['feature/11-a']),
          restacks: { 'feature/11-a': sha('7') }
        })
        const plan = planned(planLineSync(input))

        expect(step(plan, 'milestone/1.7.0').action).toBe('already')
        expect(plan.rewrites).toEqual([])
      })

      it('moves the ticket branches of a line that is rebased with the commit its line had, not the restack', () => {
        const input = scenario({
          contained: { 'milestone/1.7.0': false, 'milestone/1.8.0': true, 'stream/skylode': true },
          pullRequests: read(onLine({ number: 11, head: 'feature/11-a' })),
          extraTips: withTips(['feature/11-a']),
          restacks: { 'feature/11-a': sha('7') }
        })
        const entry = step(planned(planLineSync(input)), 'milestone/1.7.0')

        expect(entry.action).toBe('rebase')
        expect(entry.tickets).toEqual([{ pr: 11, head: 'feature/11-a', sha: sha('c'), draft: false, title: 'Ticket 11' }])
      })
    })
  })

  describe('D1: the fixes of the release line', () => {
    it('warns when the working branch lacks commits of the release line, and says how to fix it without writing either', () => {
      const plan = planned(planLineSync(scenario({ releaseMissing: 3 })))

      expect(plan.warnings).toHaveLength(1)
      expect(plan.warnings[0]).toContain('rc-1.6.0 holds 3 commits that develop lacks')
      expect(plan.warnings[0]).toContain('this command never writes either of them')
    })

    it('says "1 commit"', () => {
      expect(planned(planLineSync(scenario({ releaseMissing: 1 }))).warnings[0]).toContain('holds 1 commit that develop lacks')
    })

    it.each([[0], [null]])('says nothing when the count is %s', (releaseMissing) => {
      expect(planned(planLineSync(scenario({ releaseMissing }))).warnings).toEqual([])
    })

    it('says nothing when the project has no release line, whatever the count', () => {
      expect(planned(planLineSync(scenario({ branches: ['milestone/1.7.0'], manifest: {}, releaseMissing: 5 }))).warnings).toEqual([])
    })
  })

  describe('protection', () => {
    it('refuses (exit 2) when a rule refuses a force push on a line that is about to be rebased, before anything is rewritten', () => {
      const refusal = refused(planLineSync(scenario({ protection: { 'milestone/1.8.0': { refuses: 'ruleset "no-force" (id 7)', unknown: null } } })))

      expect(refusal).toMatchObject({ code: 'protection-refuses', exit: 2 })
      expect(refusal.message).toContain('milestone/1.8.0')
      expect(refusal.message).toContain('ruleset "no-force" (id 7)')
      expect(refusal.remediation).toContain('sync to merge')
    })

    it('does not ask about a line that is already current', () => {
      const plan = planned(
        planLineSync(
          scenario({ contained: { 'milestone/1.7.0': true, 'milestone/1.8.0': true, 'stream/skylode': true }, protection: { 'milestone/1.7.0': { refuses: 'ruleset "no-force"', unknown: null } } })
        )
      )

      expect(plan.rewrites).toEqual([])
    })

    it('goes on with a warning when what protects a line could not be read: origin refuses the push if a rule says no', () => {
      const plan = planned(planLineSync(scenario({ protection: { 'milestone/1.7.0': { refuses: null, unknown: 'gh: HTTP 403' } } })))

      expect(plan.warnings).toEqual([expect.stringMatching(/could not be read \(gh: HTTP 403\).*origin refuses the push/)])
    })
  })

  describe('the refusals', () => {
    it('refuses when the report holds an error issue, with its remediation', () => {
      const input = scenario()
      const report: LinesReport = {
        ...input.report,
        issues: [
          {
            code: 'release-line-conflict',
            severity: 'error',
            message: 'Two release lines.',
            remediation: 'Delete one.',
            branches: ['rc-1.6.0', 'rc-1.7.0'],
            milestones: [],
            byDueDate: null,
            byVersion: null,
            reason: null
          }
        ]
      }
      const refusal = refused(planLineSync({ ...input, report }))

      expect(refusal).toMatchObject({ code: 'error-issue', exit: 2, remediation: 'Delete one.' })
      expect(refusal.message).toContain('Two release lines.')
    })

    it('refuses when a milestone line is out of order, because rebasing it onto the wrong line imports another milestone', () => {
      const input = scenario()
      const report: LinesReport = {
        ...input.report,
        issues: [
          {
            code: 'line-out-of-order',
            severity: 'warning',
            message: 'milestone/1.8.0 is before milestone/1.7.0.',
            remediation: 'Fix the due dates.',
            branches: ['milestone/1.8.0'],
            milestones: [],
            byDueDate: null,
            byVersion: null,
            reason: null
          }
        ]
      }

      expect(refused(planLineSync({ ...input, report }))).toMatchObject({ code: 'line-out-of-order', exit: 2, remediation: 'Fix the due dates.' })
    })

    it('does not refuse an out-of-order release line or stream: only the milestone lines are rebased by that order', () => {
      const input = scenario()
      const report: LinesReport = {
        ...input.report,
        issues: [{ code: 'line-out-of-order', severity: 'warning', message: 'x', remediation: 'y', branches: ['stream/skylode'], milestones: [], byDueDate: null, byVersion: null, reason: null }]
      }

      expect(planLineSync({ ...input, report }).ok).toBe(true)
    })

    it('refuses with exit 2 when the ticket tool lists no milestones: the order of the milestone lines is not confirmed', () => {
      const refusal = refused(planLineSync(scenario({ milestones: { ok: false, reason: 'unsupported', detail: 'no milestones here' } })))

      expect(refusal).toMatchObject({ code: 'milestones-unsupported', exit: 2 })
    })

    it.each([['offline'], ['failed']] as const)('refuses with exit 1 when the milestones were not read (%s): not knowing is not a no', (reason) => {
      const refusal = refused(planLineSync(scenario({ milestones: { ok: false, reason, detail: 'x' } })))

      expect(refusal).toMatchObject({ code: 'milestones-unreadable', exit: 1 })
    })

    it('does not need the milestones when the project has no milestone line', () => {
      const plan = planned(planLineSync(scenario({ branches: ['stream/skylode'], milestones: { ok: false, reason: 'unsupported', detail: 'no milestones here' } })))

      expect(plan.steps.map((entry) => entry.action)).toEqual(['check', 'rebase'])
    })

    it('refuses a line that is in this clone only, and says how to publish it', () => {
      const refusal = refused(planLineSync(scenario({ branches: ['milestone/1.7.0'], localOnly: ['milestone/1.8.0'], absent: ['milestone/1.8.0'] })))

      expect(refusal).toMatchObject({ code: 'line-not-on-origin', exit: 2 })
      expect(refusal.message).toContain('milestone/1.8.0 exists in this clone only')
      expect(refusal.remediation).toBe('Publish it first: git push -u origin milestone/1.8.0')
    })

    it('refuses a working branch that is nowhere', () => {
      const refusal = refused(planLineSync(scenario({ absent: ['develop'] })))

      expect(refusal).toMatchObject({ code: 'line-not-on-origin', exit: 2 })
      expect(refusal.message).toContain('develop')
    })

    it('has nothing to refuse for a project with no line to write', () => {
      const plan = planned(planLineSync(scenario({ branches: [], manifest: {}, absent: ['develop'] })))

      expect(plan.steps.map((entry) => entry.action)).toEqual(['check'])
    })

    it.each([[null], [{ ok: false, reason: 'failed', detail: 'gh: not signed in' } as PullRequestRead]])(
      'refuses (exit 1) to rebase when the open pull requests were not read (%j): its tickets would be left on the old line',
      (pullRequests) => {
        const refusal = refused(planLineSync(scenario({ pullRequests })))

        expect(refusal).toMatchObject({ code: 'tickets-unread', exit: 1 })
      }
    )

    it('does not need the pull requests when nothing is rewritten', () => {
      const plan = planned(planLineSync(scenario({ contained: { 'milestone/1.7.0': true, 'milestone/1.8.0': true, 'stream/skylode': true }, pullRequests: null })))

      expect(plan.rewrites).toEqual([])
    })

    it('gives every code an exit of 1 (could not tell) or 2 (a rule), and each refusal the exit of its code', () => {
      for (const [code, exit] of Object.entries(LINE_SYNC_REFUSALS)) {
        expect([1, 2]).toContain(exit)
        expect(lineSyncRefusal(code as keyof typeof LINE_SYNC_REFUSALS, 'm', 'r')).toEqual({ code, exit, message: 'm', remediation: 'r' })
      }
      expect(LINE_SYNC_REFUSALS['git-too-old']).toBe(1)
      expect(LINE_SYNC_REFUSALS['worktrees-unknown']).toBe(1)
      expect(LINE_SYNC_REFUSALS['protection-refuses']).toBe(2)
    })
  })
})
