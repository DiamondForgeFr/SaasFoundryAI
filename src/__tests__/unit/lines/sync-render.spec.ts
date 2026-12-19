import chalk from 'chalk'

import { renderSyncOutcome, renderSyncPlan, renderSyncRefusal, type SyncStepResult } from '../../../lines/sync-render'
import { lineSyncRefusal, type LineSyncPlan, type LineSyncStep } from '../../../lines/sync'

// #1438 (FR-LINES-007) — what `sf workflow line sync` prints: the plan before it acts, the outcome of each line after, and a refusal. The text
// of a branch, a title or a message of git reaches a terminal only through `plainText`.

// Without colour of its own the output can be read as text, and an escape character in it can only be one that came from the data. A run under a
// terminal (the local CI of MoltenTerm is one, `FORCE_COLOR` is another) turns colour on, so the level is pinned, as `render.spec.ts` does.
const colourLevel = chalk.level
beforeAll(() => {
  chalk.level = 0
})
afterAll(() => {
  chalk.level = colourLevel
})

const ESC = String.fromCodePoint(0x1b)
const RLO = String.fromCodePoint(0x202e)
const sha = (seed: string): string => seed.repeat(40).slice(0, 40)

const step = (over: Partial<LineSyncStep> & Pick<LineSyncStep, 'line' | 'kind' | 'action'>): LineSyncStep => ({
  before: null,
  oldSha: sha('a'),
  beforeSha: sha('b'),
  replay: null,
  tickets: [],
  byHand: [],
  ...over
})

const rebasePlan = (over: Partial<LineSyncPlan> = {}): LineSyncPlan => ({
  mode: 'rebase',
  steps: [
    step({ line: 'rc-1.6.0', kind: 'release', action: 'never' }),
    step({ line: 'develop', kind: 'working', action: 'check', before: 'rc-1.6.0' }),
    step({
      line: 'milestone/1.7.0',
      kind: 'milestone',
      action: 'rebase',
      before: 'develop',
      replay: 3,
      tickets: [{ pr: 11, head: 'feature/11-a', sha: sha('c'), draft: true, title: 'Add the export' }]
    }),
    step({ line: 'milestone/1.8.0', kind: 'milestone', action: 'already', before: 'milestone/1.7.0' })
  ],
  rewrites: ['milestone/1.7.0', 'feature/11-a'],
  warnings: [],
  notes: [],
  ...over
})

const view = (plan: LineSyncPlan, over: { repository?: string | null; releaseMissing?: number | null; localNotes?: string[] } = {}) => ({
  plan,
  repository: over.repository === undefined ? 'example/lines' : over.repository,
  releaseMissing: over.releaseMissing === undefined ? 0 : over.releaseMissing,
  localNotes: over.localNotes ?? []
})

describe('renderSyncPlan', () => {
  it('names the mode, the repository and what each line does, nearest first', () => {
    const text = renderSyncPlan(view(rebasePlan()))

    expect(text).toContain('Line sync: rebase')
    expect(text).toContain('(repository example/lines)')
    expect(text).toMatch(/rc-1\.6\.0\s+release line, never rewritten/)
    expect(text).toMatch(/develop\s+working branch, never rewritten; holds every fix of rc-1\.6\.0 \(by content\)/)
    expect(text).toMatch(/milestone\/1\.7\.0\s+rebase onto develop\s+aaaaaaa -> new; 3 commits replayed/)
    expect(text).toMatch(/milestone\/1\.8\.0\s+already on milestone\/1\.7\.0/)
    expect(text.indexOf('milestone/1.7.0  ')).toBeLessThan(text.indexOf('milestone/1.8.0  '))
  })

  it('lists the ticket branches that move with a line, with their pull request and whether it is a draft', () => {
    expect(renderSyncPlan(view(rebasePlan()))).toMatch(/moves\s+#11 feature\/11-a \(draft\)\s+ccccccc -> new\s+"Add the export"/)
  })

  it('says each push carries its own lease on the commit it read, never --force, and that it is atomic per line', () => {
    const text = renderSyncPlan(view(rebasePlan()))

    expect(text).toContain('Rewrites on origin')
    expect(text).toContain('--force-with-lease=<branch>:<commit read above>')
    expect(text).toContain('a line and its tickets together or not at all')
    expect(text).toContain('milestone/1.7.0, feature/11-a')
    expect(text).not.toMatch(/--force(?!-with-lease)/)
  })

  it('says the work is done in a scratch repository, and what other clones do afterwards', () => {
    const text = renderSyncPlan(view(rebasePlan()))

    expect(text).toContain('scratch repository')
    expect(text).toContain('this checkout, its branch and its local branches are not touched')
    expect(text).toContain('Other clones')
    expect(text).toContain('git reset --hard origin/<branch>')
  })

  it('says a merge is a fast-forward under the lease of the commit it read, and does not tell other clones to reset', () => {
    const plan = rebasePlan({
      mode: 'merge',
      steps: [step({ line: 'develop', kind: 'working', action: 'check' }), step({ line: 'milestone/1.7.0', kind: 'milestone', action: 'merge', before: 'develop' })],
      rewrites: ['milestone/1.7.0'],
      notes: ['sync is merge: each line gets a merge commit.']
    })
    const text = renderSyncPlan(view(plan))

    expect(text).toContain('Line sync: merge')
    expect(text).toMatch(/milestone\/1\.7\.0\s+merge develop\s+aaaaaaa -> new merge commit/)
    expect(text).toContain('as a fast-forward, with no force, and with the lease of the commit read above')
    expect(text).not.toContain('Other clones')
    expect(text).not.toContain('--force-with-lease=<branch>:<commit read above>')
    expect(text).toContain('sync is merge: each line gets a merge commit.')
  })

  // #1438 L2 — a line that holds the line before it, whose tickets are on its old commits, is a restack: the line is not rewritten, its tickets are
  it('plans a restack for a line that is current and whose ticket branches are on its old commits, and a stacked pull request by hand', () => {
    const plan = rebasePlan({
      steps: [
        step({ line: 'develop', kind: 'working', action: 'check' }),
        step({
          line: 'milestone/1.7.0',
          kind: 'milestone',
          action: 'restack',
          before: 'develop',
          tickets: [{ pr: 11, head: 'feature/11-a', sha: sha('c'), draft: false, title: 'Add the export', builtOn: sha('7') }],
          byHand: [{ pr: 13, head: 'feature/13-c', reason: 'stacked', detail: 'its pull request is into feature/11-a, not into milestone/1.7.0: restack it yourself after feature/11-a moved' }]
        })
      ],
      rewrites: ['feature/11-a']
    })
    const text = renderSyncPlan(view(plan))

    expect(text).toMatch(/milestone\/1\.7\.0\s+already on develop; 1 ticket branch built on its old commits moves onto it/)
    expect(text).toMatch(/moves\s+#11 feature\/11-a\s+ccccccc -> new/)
    expect(text).toMatch(/by hand\s+#13 feature\/13-c\s+its pull request is into feature\/11-a/)
    expect(text).toContain('feature/11-a')
  })

  it('prints nothing about rewrites when every line is current', () => {
    const plan = rebasePlan({
      steps: [step({ line: 'develop', kind: 'working', action: 'check' }), step({ line: 'milestone/1.7.0', kind: 'milestone', action: 'already', before: 'develop' })],
      rewrites: []
    })

    expect(renderSyncPlan(view(plan))).not.toContain('Rewrites on origin')
  })

  it('lists the tickets left by hand, with why', () => {
    const plan = rebasePlan()
    plan.steps[2].byHand = [{ pr: 21, head: 'feature/21-x', reason: 'fork', detail: 'its head is in a fork: restack it on milestone/1.7.0 yourself' }]
    const text = renderSyncPlan(view(plan))

    expect(text).toMatch(/by hand\s+#21 feature\/21-x\s+its head is in a fork/)
  })

  it('prints the warnings last, and what this clone holds that a rewrite leaves alone', () => {
    const text = renderSyncPlan(
      view(rebasePlan({ warnings: ['rc-1.6.0 holds 2 commits that develop lacks.'] }), { localNotes: ['your local milestone/1.7.0 holds 1 commit that origin does not have.'] })
    )

    expect(text).toContain('In this clone: your local milestone/1.7.0 holds 1 commit that origin does not have.')
    expect(text).toContain('Warnings (1)')
    expect(text.indexOf('Warnings (1)')).toBeGreaterThan(text.indexOf('In this clone'))
  })

  it('says how many fixes of the release line the working branch lacks', () => {
    expect(renderSyncPlan(view(rebasePlan(), { releaseMissing: 2 }))).toMatch(/develop\s+working branch, never rewritten; lacks 2 commits of rc-1\.6\.0 \(by content\)/)
    expect(renderSyncPlan(view(rebasePlan(), { releaseMissing: 1 }))).toContain('lacks 1 commit of rc-1.6.0')
    expect(renderSyncPlan(view(rebasePlan(), { releaseMissing: null }))).not.toContain('(by content)')
  })

  it('prints a branch, a title and a path that hold a control character as plain text', () => {
    const plan = rebasePlan()
    plan.steps[2].tickets = [{ pr: 11, head: `feature/${ESC}[31m-a`, sha: sha('c'), draft: false, title: `${RLO}evil ${ESC}[0m` }]
    plan.steps[2].byHand = [{ pr: 12, head: 'feature/12', reason: 'checked-out', detail: `checked out in /work/${ESC}[2Jwt` }]
    const text = renderSyncPlan(view(plan, { localNotes: [`your local ${ESC}[1mmilestone`] }))

    expect(text).not.toContain(ESC)
    expect(text).not.toContain(RLO)
    expect(text).toContain('feature/?[31m-a')
    expect(text).toContain('?evil ?[0m')
    expect(text).toContain('/work/?[2Jwt')
  })

  it('cuts a long title', () => {
    const plan = rebasePlan()
    plan.steps[2].tickets = [{ pr: 11, head: 'feature/11-a', sha: sha('c'), draft: false, title: 'x'.repeat(200) }]

    expect(renderSyncPlan(view(plan))).toContain(`"${'x'.repeat(49)}…"`)
  })
})

describe('renderSyncRefusal', () => {
  it('says what was found and what to do, and prints a control character as plain text', () => {
    const text = renderSyncRefusal(lineSyncRefusal('protection-refuses', `milestone/1.7.0 refuses ${ESC}[31mforce pushes`, 'Exclude it from that rule.'))

    expect(text).toContain('❌ milestone/1.7.0 refuses ?[31mforce pushes')
    expect(text).toContain('→ Exclude it from that rule.')
    expect(text).not.toContain(ESC)
  })
})

describe('renderSyncOutcome', () => {
  const done: SyncStepResult[] = [
    { line: 'rc-1.6.0', state: 'never', detail: 'release line, never rewritten', pushed: [] },
    { line: 'develop', state: 'checked', detail: 'working branch, never rewritten', pushed: [] },
    { line: 'milestone/1.7.0', state: 'rebased', detail: 'rebased onto develop, with 1 ticket branch', pushed: [{ branch: 'milestone/1.7.0', from: sha('a'), to: sha('d') }] },
    { line: 'milestone/1.8.0', state: 'already', detail: 'already on milestone/1.7.0', pushed: [] }
  ]

  it('says done, one row per line, what was pushed, and the command that puts each branch back under its lease', () => {
    const text = renderSyncOutcome({ mode: 'rebase', results: done })

    expect(text).toContain('Line sync: done')
    expect(text).toMatch(/milestone\/1\.7\.0\s+rebased\s+rebased onto develop, with 1 ticket branch/)
    expect(text).toMatch(/milestone\/1\.8\.0\s+already\s+already on milestone\/1\.7\.0/)
    expect(text).toContain('milestone/1.7.0   aaaaaaa -> ddddddd')
    expect(text).toContain(`git push --force-with-lease=refs/heads/milestone/1.7.0:${sha('d')} origin ${sha('a')}:refs/heads/milestone/1.7.0`)
    expect(text).toContain('Other clones')
  })

  it('does not offer to force anything back after a merge: a merge only moves a line forward', () => {
    const text = renderSyncOutcome({
      mode: 'merge',
      results: [{ line: 'milestone/1.7.0', state: 'merged', detail: 'develop merged into it', pushed: [{ branch: 'milestone/1.7.0', from: sha('a'), to: sha('d') }] }]
    })

    expect(text).toContain('Pushed to origin')
    expect(text).not.toContain('--force-with-lease')
    expect(text).not.toContain('Other clones')
  })

  it('says stopped, names the conflict with its files and its commit, and what to do before the rerun', () => {
    const results: SyncStepResult[] = [
      ...done.slice(0, 3),
      {
        line: 'milestone/1.8.0',
        state: 'conflict',
        detail: 'milestone/1.8.0 conflicts when replayed onto milestone/1.7.0: a.txt, b.txt',
        pushed: [],
        conflict: { branch: 'milestone/1.8.0', onto: 'milestone/1.7.0', files: ['a.txt', 'b.txt'], commit: sha('e'), subject: 'feat: the eighth', oldSha: sha('f') }
      },
      { line: 'stream/skylode', state: 'not-attempted', detail: 'not tried: an earlier line stopped the cascade', pushed: [] }
    ]
    const text = renderSyncOutcome({ mode: 'rebase', results })

    expect(text).toContain('Line sync: stopped, the lines below it are NOT current')
    expect(text).toMatch(/milestone\/1\.8\.0\s+conflict/)
    expect(text).toMatch(/stream\/skylode\s+not tried/)
    expect(text).toContain('Conflict on milestone/1.8.0 (replayed onto milestone/1.7.0)')
    expect(text).toContain('commit  eeeeeee feat: the eighth')
    expect(text).toContain('files   a.txt, b.txt')
    expect(text).toContain('Nothing of milestone/1.8.0 was pushed, and the lines after it were not tried.')
    expect(text).toContain(`git rebase --onto origin/milestone/1.7.0 ${sha('f')}`)
    expect(text).toContain('the lines before this one answer "already"')
  })

  it('says it does not know the file or the commit when git did not say', () => {
    const results: SyncStepResult[] = [
      { line: 'milestone/1.7.0', state: 'conflict', detail: 'x', pushed: [], conflict: { branch: 'milestone/1.7.0', onto: 'develop', files: [], commit: null, subject: null, oldSha: null } }
    ]
    const text = renderSyncOutcome({ mode: 'rebase', results })

    expect(text).toContain('commit  unknown')
    expect(text).toContain('files   unknown')
    expect(text).toContain('git rebase origin/develop')
  })

  it('says a failed step is finished by a rerun', () => {
    const text = renderSyncOutcome({ mode: 'rebase', results: [{ line: 'milestone/1.7.0', state: 'failed', detail: 'the push was refused', pushed: [] }] })

    expect(text).toContain('Line sync: stopped')
    expect(text).toContain('A rerun finishes the rest')
  })

  // #1438 L3 — the instructions of a merge conflict are the ones of a merge: merge origin/<line before>, commit, push it as a fast-forward
  it('tells a merge conflict to merge, commit and push the merge, never to rebase or to continue a rebase', () => {
    const results: SyncStepResult[] = [
      {
        line: 'milestone/1.7.0',
        state: 'conflict',
        detail: 'milestone/1.7.0 conflicts when develop is merged into it: a.txt',
        pushed: [],
        conflict: { branch: 'milestone/1.7.0', onto: 'develop', files: ['a.txt'], commit: sha('e'), subject: 'fix: the develop fix', oldSha: null }
      }
    ]
    const text = renderSyncOutcome({ mode: 'merge', results })

    expect(text).toContain('Conflict on milestone/1.7.0 (develop merged into it)')
    expect(text).toContain('merging eeeeeee fix: the develop fix  (the tip of develop)')
    expect(text).toContain('git merge origin/develop')
    expect(text).toContain('git commit (the merge)')
    expect(text).toContain('git push origin HEAD:milestone/1.7.0')
    expect(text).not.toContain('git rebase')
    expect(text).not.toContain('reflog')
    expect(text).not.toContain('--force-with-lease')
  })

  // #1438 L1 — a ticket branch that conflicts does not stop the line: the line and the other tickets are pushed, and the person is told what is left,
  // with a command that is valid now (the line is on origin, so origin/<line> is the new one)
  it('says done but a ticket branch is left, with the command that moves it onto the line that is on origin now', () => {
    const results: SyncStepResult[] = [
      {
        line: 'milestone/1.7.0',
        state: 'rebased',
        detail: 'rebased onto develop, with 1 ticket branch; 1 left for you (conflict)',
        pushed: [
          { branch: 'milestone/1.7.0', from: sha('a'), to: sha('d') },
          { branch: 'feature/11-a', from: sha('c'), to: sha('9') }
        ],
        left: [{ pr: 12, branch: 'feature/12-b', onto: 'milestone/1.7.0', files: ['a.txt'], commit: sha('e'), subject: 'feat: the twelfth', oldSha: sha('a') }]
      }
    ]
    const text = renderSyncOutcome({ mode: 'rebase', results })

    expect(text).toContain('Line sync: done, but a ticket branch is left for you')
    expect(text).not.toContain('Line sync: stopped')
    expect(text).toContain('Left for you: feature/12-b (#12) conflicts when replayed onto milestone/1.7.0')
    expect(text).toContain('files   a.txt')
    expect(text).toContain('milestone/1.7.0 and its other ticket branches are on origin')
    // the old commit the ticket was built on is the one before the line was rewritten: the replay is by that base, so only the ticket's own commits move
    expect(text).toContain(`git rebase --onto origin/milestone/1.7.0 ${sha('a')}`)
    expect(text).toContain('git worktree add <path> -b fix-feature-12-b origin/feature/12-b')
    expect(text).not.toContain('Nothing of milestone/1.7.0 was pushed')
  })

  // #1438 L2 — the restack of the tickets of a line that is already current
  it('says restacked for a line that was already current and whose ticket branches moved onto it', () => {
    const results: SyncStepResult[] = [
      {
        line: 'milestone/1.7.0',
        state: 'restacked',
        detail: 'already on develop; 1 ticket branch moved onto it',
        pushed: [{ branch: 'feature/11-a', from: sha('c'), to: sha('9') }]
      }
    ]
    const text = renderSyncOutcome({ mode: 'rebase', results })

    expect(text).toMatch(/milestone\/1\.7\.0\s+restacked\s+already on develop; 1 ticket branch moved onto it/)
    expect(text).toContain('feature/11-a   ccccccc -> 9999999')
  })

  it('prints a branch, a file and a commit subject that hold a control character as plain text', () => {
    const results: SyncStepResult[] = [
      {
        line: 'milestone/1.7.0',
        state: 'conflict',
        detail: `x ${ESC}[31m`,
        pushed: [],
        conflict: { branch: 'milestone/1.7.0', onto: 'develop', files: [`a${ESC}[2J.txt`], commit: sha('e'), subject: `${RLO}subject`, oldSha: null }
      }
    ]
    const text = renderSyncOutcome({ mode: 'rebase', results })

    expect(text).not.toContain(ESC)
    expect(text).not.toContain(RLO)
    expect(text).toContain('a?[2J.txt')
  })
})
