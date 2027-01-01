import chalk from 'chalk'

import { lineLandRefusal, type LandTarget } from '../../../lines/land'
import { landingMethodText, renderLandOutcome, renderLandPlan, renderLandRefusal, type LandOutcomeView, type LandPlanView } from '../../../lines/land-render'

// #1440 — what a person reads of `sf workflow line land`: the plan before anything is done, a refusal, and the outcome of each step. What a title, a branch or a
// message of the forge holds was written by whoever made it, so it reaches the terminal as plain text.

// Without colour of its own the output can be read as text, and an escape character in it can only be one that came from the data. A run under a terminal
// (the local CI of MoltenTerm is one, `FORCE_COLOR` is another) turns colour on, so the level is pinned, as `move-render.spec.ts` does.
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

const MILESTONE: LandTarget = { kind: 'milestone', branch: 'milestone/1.7.0', version: '1.7.0', milestoneTitle: 'v1.7.0', stream: null }
const STREAM: LandTarget = { kind: 'stream', branch: 'stream/skylode', version: null, milestoneTitle: null, stream: { name: 'skylode', label: 'stream:skylode' } }

const plan = (over: Partial<LandPlanView> = {}): LandPlanView => ({
  target: MILESTONE,
  working: 'develop',
  repository: 'example/lines',
  landMode: 'merge',
  syncMode: 'rebase',
  lineTip: 'a'.repeat(40),
  workTip: 'b'.repeat(40),
  lineText: 'holds develop, 12 commits ahead',
  updateText: null,
  into: [],
  steps: ['open a draft landing pull request from milestone/1.7.0 into develop', 'wait for its merge'],
  warnings: [],
  ...over
})

const outcome = (over: Partial<LandOutcomeView> = {}): LandOutcomeView => ({
  branch: 'milestone/1.7.0',
  working: 'develop',
  results: [{ step: 'pull request', state: 'done', detail: 'opened #200 as a draft' }],
  waiting: null,
  landed: false,
  how: null,
  warnings: [],
  notes: [],
  order: null,
  rerun: 'sf workflow line land 1.7.0',
  ...over
})

describe('landingMethodText', () => {
  it('names the merge commit and how to undo it, or the linear history of a rebase', () => {
    expect(landingMethodText('merge', 'develop')).toBe('merge (workflow.lines.land): one merge commit on develop, undone at once with git revert -m 1')
    expect(landingMethodText('rebase', 'develop')).toBe('rebase (workflow.lines.land): develop takes the commits of the line, linear history')
  })
})

describe('renderLandPlan', () => {
  it('prints the line, the working branch, the landing method, the steps and the repository', () => {
    const text = renderLandPlan(plan())

    expect(text).toContain('Line land: milestone 1.7.0 (milestone/1.7.0) onto develop  (repository example/lines)')
    expect(text).toContain('line        milestone/1.7.0 @ aaaaaaa (origin)   holds develop, 12 commits ahead')
    expect(text).toContain('working     develop @ bbbbbbb (origin)')
    expect(text).toContain('landing     merge (workflow.lines.land)')
    expect(text).toContain('1. open a draft landing pull request from milestone/1.7.0 into develop')
    expect(text).toContain('2. wait for its merge')
    expect(text).not.toContain('Warnings')
  })

  it('names a stream by its name, and leaves out the commit of a line that is gone from origin', () => {
    const text = renderLandPlan(plan({ target: STREAM, lineTip: null, lineText: 'is gone from origin' }))

    expect(text).toContain('Line land: stream skylode (stream/skylode) onto develop')
    expect(text).toContain('line        stream/skylode   is gone from origin')
  })

  it('prints the final update when there is one, and the pull requests that go into the line with what happens to them', () => {
    const text = renderLandPlan(
      plan({
        updateText: 'rebase on develop (4 commits), pushed with a lease',
        into: [
          { number: 11, title: 'Ticket 11', draft: false },
          { number: 14, title: 'Ticket 14', draft: true }
        ]
      })
    )

    expect(text).toContain('update      rebase on develop (4 commits), pushed with a lease')
    expect(text).toContain('into the line')
    expect(text).toContain('#11   Ticket 11   retargeted to develop after the merge; their branches need a rebase')
    expect(text).toContain('#14 (draft)   Ticket 14   retargeted to develop after the merge')
  })

  it('counts the warnings', () => {
    const text = renderLandPlan(plan({ warnings: ['one', 'two'] }))

    expect(text).toContain('Warnings (2)')
    expect(text).toContain('  ! one')
    expect(text).toContain('  ! two')
  })

  it('writes what a person named as plain text: no escape sequence and no right-to-left override reaches the terminal', () => {
    const text = renderLandPlan(
      plan({
        target: { ...MILESTONE, branch: `milestone/1.7.0${ESC}[31m` },
        working: `develop${RLO}`,
        into: [{ number: 11, title: `${ESC}[2Jwiped`, draft: false }],
        warnings: [`${ESC}]0;title${String.fromCodePoint(7)}`],
        steps: [`step${ESC}[0m`]
      })
    )

    expect(text).not.toContain(ESC)
    expect(text).not.toContain(RLO)
  })
})

describe('renderLandRefusal', () => {
  it('prints what was found and what to do about it', () => {
    const text = renderLandRefusal(lineLandRefusal('earlier-milestone-open', 'milestone v1.6.0 is still open, so milestone/1.7.0 cannot land yet.', 'Release v1.6.0 first, then run this again.'))

    expect(text).toContain('❌ milestone v1.6.0 is still open, so milestone/1.7.0 cannot land yet.')
    expect(text).toContain('→ Release v1.6.0 first, then run this again.')
  })

  it('writes both lines as plain text', () => {
    const text = renderLandRefusal(lineLandRefusal('earlier-milestone-open', `bad${ESC}[31m`, `worse${RLO}`))

    expect(text).not.toContain(ESC)
    expect(text).not.toContain(RLO)
  })
})

describe('renderLandOutcome', () => {
  it('says the landing pull request waits for the merge, and gives the command with the method the configuration names', () => {
    const text = renderLandOutcome(outcome({ waiting: { number: 200, url: 'https://github.com/example/lines/pull/200', mode: 'merge', working: 'develop' } }))

    expect(text).toContain('Line land: milestone/1.7.0 waits for the merge of #200')
    expect(text).toContain('pull request  done     opened #200 as a draft')
    expect(text).toContain('https://github.com/example/lines/pull/200 is a draft, and nothing here merges it.')
    expect(text).toContain('  gh pr merge 200 --merge')
    expect(text).toContain('The GitHub button keeps the last method used: name it.')
    expect(text).toContain('run sf workflow line land 1.7.0 again')
  })

  it('names --rebase for land: rebase', () => {
    const text = renderLandOutcome(outcome({ waiting: { number: 200, url: '', mode: 'rebase', working: 'develop' } }))

    expect(text).toContain('Pull request #200 is a draft')
    expect(text).toContain('  gh pr merge 200 --rebase')
  })

  it('says the line landed and is deleted, how it landed, the order of the lines left and the notes', () => {
    const text = renderLandOutcome(
      outcome({
        results: [
          { step: 'retarget', state: 'done', detail: '#11 goes to develop now' },
          { step: 'delete', state: 'done', detail: 'milestone/1.7.0 deleted on origin' }
        ],
        landed: true,
        how: 'by merge commit (#200)',
        order: 'The lines are now: develop (1.7.0) → milestone/1.8.0. Bring the next one current with sf workflow line sync.',
        notes: ['Your local milestone/1.7.0 is left as it is.']
      })
    )

    expect(text).toContain('Line land: milestone/1.7.0 landed on develop and is deleted')
    expect(text).toContain('retarget  done     #11 goes to develop now')
    expect(text).toContain('delete    done     milestone/1.7.0 deleted on origin')
    expect(text).toContain('It landed by merge commit (#200).')
    expect(text).toContain('The lines are now: develop (1.7.0) → milestone/1.8.0.')
    expect(text).toContain('Your local milestone/1.7.0 is left as it is.')
    expect(text).not.toContain('gh pr merge')
  })

  it('says it is not complete when a step failed, and that a rerun finishes the rest', () => {
    const text = renderLandOutcome(
      outcome({
        results: [
          { step: 'retarget', state: 'done', detail: '#11 goes to develop now' },
          { step: 'retarget', state: 'failed', detail: '#14 could not be retargeted' },
          { step: 'delete', state: 'skipped', detail: 'a pull request is still open into the line' }
        ]
      })
    )

    expect(text).toContain('Line land: milestone/1.7.0 is NOT complete')
    expect(text).toContain('failed')
    expect(text).toContain('Every step is idempotent: run sf workflow line land 1.7.0 again once that is fixed')
  })

  it('counts the warnings', () => {
    expect(renderLandOutcome(outcome({ warnings: ['landed by a squash'] }))).toContain('Warnings (1)')
  })

  it('writes what a person named as plain text: no escape sequence and no right-to-left override reaches the terminal', () => {
    const text = renderLandOutcome(
      outcome({
        branch: `milestone/1.7.0${ESC}[31m`,
        results: [{ step: 'retarget', state: 'failed', detail: `${ESC}[2J${RLO}the forge said` }],
        waiting: { number: 200, url: `https://example.test/${ESC}[0m`, mode: 'merge', working: `develop${RLO}` },
        warnings: [`w${ESC}[0m`],
        notes: [`n${RLO}`],
        order: `o${ESC}[0m`,
        rerun: `sf workflow line land 1.7.0${ESC}[0m`
      })
    )

    expect(text).not.toContain(ESC)
    expect(text).not.toContain(RLO)
  })
})
