import chalk from 'chalk'

import type { LineMovePlan } from '../../../lines/move'
import { renderMoveOutcome, renderMovePlan, renderMoveRefusal } from '../../../lines/move-render'

// #1439 — what a person reads of `sf workflow line move`: the plan before anything is done, a refusal, and the outcome of each step. What a title, a branch or a
// label holds was written by whoever made it, so it reaches the terminal as plain text.

// Without colour of its own the output can be read as text, and an escape character in it can only be one that came from the data. A run under a
// terminal (the local CI of MoltenTerm is one, `FORCE_COLOR` is another) turns colour on, so the level is pinned, as `sync-render.spec.ts` does.
const colourLevel = chalk.level
beforeAll(() => {
  chalk.level = 0
})
afterAll(() => {
  chalk.level = colourLevel
})

// the escape character, as a code point: the source holds none
const ESC = String.fromCodePoint(0x1b)
const RLO = String.fromCodePoint(0x202e)

const PLAN: LineMovePlan = {
  ticket: { number: '42', title: 'Add the thing', state: 'open', status: 'In progress', issueType: 'sf-task', milestone: 'v1.8.0', labels: [] },
  case: 'cherry-pick',
  target: { milestone: 'v1.7.0', version: '1.7.0', line: 'milestone/1.7.0', lineKind: 'milestone' },
  source: 'milestone/1.8.0',
  work: 'merged as #50 into milestone/1.8.0 on 2026-12-10',
  pullRequest: null,
  replacement: null,
  picks: [{ pullRequest: 50, commit: 'c'.repeat(40) }],
  branch: { name: 'feature/42-thing-1.7.0', exists: false },
  reopen: true,
  reopenStatus: 'AI testing',
  checks: ['milestone/1.8.0 keeps its commit: nothing is reverted there'],
  steps: [
    { id: 'branch', text: 'push feature/42-thing-1.7.0', already: false },
    { id: 'pull-request', text: 'open a draft pull request into milestone/1.7.0', already: false },
    { id: 'milestone', text: '#42 is already in v1.7.0', already: true }
  ],
  children: { moving: [], staying: [{ number: '44', title: 'Own PR', status: 'In progress', bundled: false, milestone: 'v1.8.0' }] },
  warnings: ['pull request #50 is ready for review']
}

// chalk is pinned off above, whatever the terminal says: what is compared is the text
const view = (over: Partial<Parameters<typeof renderMovePlan>[0]> = {}) => ({ plan: PLAN, repository: 'example/lines', targetSha: 'a'.repeat(40), trialSha: 'b'.repeat(40), dryRun: false, ...over })

describe('renderMovePlan (#1439)', () => {
  it('prints the ticket, where its work is, where it goes, the case, the branch, the checks, the steps, the children left and the warnings', () => {
    const text = renderMovePlan(view())
    expect(text).toContain('Line move: #42 to v1.7.0')
    expect(text).toContain('(repository example/lines)')
    expect(text).toContain('ticket    #42 "Add the thing" (open, In progress), in v1.8.0')
    expect(text).toContain('work      merged as #50 into milestone/1.8.0 on 2026-12-10')
    expect(text).toContain('from      milestone/1.8.0')
    expect(text).toContain('to        milestone/1.7.0 @ aaaaaaa (origin)')
    expect(text).toContain('case      the merged work is applied again on the new line, on a new branch with a new draft pull request')
    expect(text).toContain('branch    feature/42-thing-1.7.0   new on origin; created only if it does not exist, at bbbbbbb once the cherry-pick applied cleanly in a scratch repository')
    expect(text).toContain('    milestone/1.8.0 keeps its commit: nothing is reverted there')
    expect(text).toContain('    1. push feature/42-thing-1.7.0')
    expect(text).toContain('    3. #42 is already in v1.7.0   (already in place)')
    expect(text).toContain('children  not moved: each has its own line')
    expect(text).toContain('    #44 "Own PR" (In progress), in v1.8.0')
    expect(text).toContain('Warnings (1)')
    expect(text).toContain('! pull request #50 is ready for review')
    expect(text.endsWith('\n')).toBe(true)
  })

  // #1575: a key is written as it is
  it('names a ticket and a child in key style by their key', () => {
    const text = renderMovePlan(view({ plan: { ...PLAN, ticket: { ...PLAN.ticket, number: 'PROJ-42' }, children: { moving: [], staying: [{ ...PLAN.children.staying[0], number: 'PROJ-44' }] } } }))
    expect(text).toContain('Line move: PROJ-42 to v1.7.0')
    expect(text).toContain('ticket    PROJ-42 "Add the thing"')
    expect(text).toContain('    PROJ-44 "Own PR" (In progress), in v1.8.0')
    expect(text).not.toContain('#PROJ')
  })

  it('says it is a dry run, and leaves the repository out when origin is not one of GitHub', () => {
    expect(renderMovePlan(view({ dryRun: true, repository: null }))).toContain('Line move: #42 to v1.7.0  (dry run)')
    expect(renderMovePlan(view({ repository: null }))).not.toContain('(repository ')
  })

  it('says a ticket with no work and a milestone with no line have none, and a branch that is on origin is not pushed', () => {
    const text = renderMovePlan(
      view({
        plan: {
          ...PLAN,
          case: 'milestone',
          source: null,
          target: { ...PLAN.target, line: null, lineKind: null },
          branch: { name: 'feature/42-thing-1.7.0', exists: true },
          children: { moving: [], staying: [] },
          warnings: []
        },
        targetSha: null,
        trialSha: null
      })
    )
    expect(text).toContain('no line: the ticket has no work')
    expect(text).toContain('no line for this milestone')
    expect(text).toContain('only the milestone changes: there is no work to move')
    expect(text).toContain('already on origin with the work: nothing is pushed')
    expect(text).not.toContain('Warnings')
    expect(text).not.toContain('children')
  })

  it('shows the ticket with no milestone and no status as such', () => {
    const text = renderMovePlan(view({ plan: { ...PLAN, ticket: { ...PLAN.ticket, milestone: null, status: null } } }))
    expect(text).toContain('(open), in no milestone')
  })

  it('lets no escape sequence of a title, a branch or a warning reach the terminal', () => {
    const hostile = `${ESC}[2J${ESC}]0;owned${String.fromCharCode(7)}${RLO}evil`
    const text = renderMovePlan(
      view({
        plan: {
          ...PLAN,
          ticket: { ...PLAN.ticket, title: hostile, milestone: hostile },
          work: hostile,
          branch: { name: hostile, exists: false },
          checks: [hostile],
          steps: [{ id: 'branch', text: hostile, already: false }],
          children: { moving: [], staying: [{ number: '44', title: hostile, status: hostile, bundled: false, milestone: hostile }] },
          warnings: [hostile]
        },
        repository: hostile
      })
    )
    expect(text).not.toContain(ESC)
    expect(text).not.toContain(RLO)
    expect(text).not.toContain(String.fromCharCode(7))
  })
})

describe('renderMoveRefusal (#1439)', () => {
  it('prints what was found and what to do about it, as plain text', () => {
    const text = renderMoveRefusal({ code: 'needs-rebase', exit: 2, message: `#42 cannot move${ESC}[2J`, remediation: 'Run the rebase.' })
    // the escape character is shown as a question mark: it cannot recolour, move or erase what is around it
    expect(text).toBe('\n❌ #42 cannot move?[2J\n   → Run the rebase.\n')
    expect(text).not.toContain(ESC)
  })
})

describe('renderMoveOutcome (#1439)', () => {
  const ok = { ticket: '42', milestone: 'v1.7.0', warnings: [], rerun: 'sf workflow line move 42 1.7.0', todo: [] }

  it('prints each step with its state, in the order they ran', () => {
    const text = renderMoveOutcome({
      ...ok,
      results: [
        { id: 'branch', state: 'done', detail: 'feature/42-thing-1.7.0 created on origin at bbbbbbb' },
        { id: 'pull-request', state: 'done', detail: 'draft pull request opened: https://github.com/example/lines/pull/60' },
        { id: 'milestone', state: 'already', detail: '#42 is in v1.7.0 already' },
        { id: 'comment', state: 'skipped', detail: 'the comment was not posted' }
      ]
    })
    expect(text).toContain('Line move: #42 to v1.7.0')
    expect(text).not.toContain('NOT completely moved')
    expect(text).toContain('  branch        done     feature/42-thing-1.7.0 created on origin at bbbbbbb')
    expect(text).toContain('  pull-request  done     draft pull request opened: https://github.com/example/lines/pull/60')
    expect(text).toContain('  milestone     already  #42 is in v1.7.0 already')
    expect(text).toContain('  comment       skipped  the comment was not posted')
    expect(text).not.toContain('idempotent')
  })

  it('names a ticket in key style by its key, moved or not', () => {
    const key = { ...ok, ticket: 'PROJ-42' }
    expect(renderMoveOutcome({ ...key, results: [{ id: 'milestone', state: 'done', detail: 'x' }] })).toContain('Line move: PROJ-42 to v1.7.0')
    expect(renderMoveOutcome({ ...key, results: [{ id: 'milestone', state: 'failed', detail: 'x' }] })).toContain('Line move: PROJ-42 is NOT completely moved to v1.7.0')
  })

  it('says a ticket is not completely moved when a step failed, what to do by hand, and that a rerun finishes the rest', () => {
    const text = renderMoveOutcome({
      ...ok,
      results: [
        { id: 'branch', state: 'done', detail: 'feature/42-thing-1.7.0 created' },
        { id: 'pull-request', state: 'failed', detail: 'create-pr refused' },
        { id: 'milestone', state: 'skipped', detail: 'not attempted: pull-request failed' }
      ],
      todo: ['Open the pull request yourself.'],
      warnings: ['the branch exists']
    })
    expect(text).toContain('Line move: #42 is NOT completely moved to v1.7.0')
    expect(text).toContain('Open the pull request yourself.')
    expect(text).toContain('Every step is idempotent: run sf workflow line move 42 1.7.0 again once that is fixed, and each step already done answers "already".')
    expect(text).toContain('Warnings (1)')
  })
})
