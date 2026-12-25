import { ISSUES_URL, REPO, type FakePr, type GhRule, type NumberStyleWorld, type Scenario } from './number-style-world'

/**
 * What number-style.golden.spec.ts records (#1575): every command of the workflow dispatcher that takes a ticket, the guards with their refusals, the
 * matching of branches and titles, the pull request commands, the review and merge syncs and the board commands.
 */
const run = (name: string, argv: string[], rest: Partial<Scenario> = {}): Scenario => ({ name, argv, ...rest })
const move = (name: string, target: string, rest: Partial<Scenario> = {}, ticket = '42'): Scenario => run(name, ['update-status', ticket, target], rest)

const OWN = 'feature/42-work'
const pr = (rest: Partial<FakePr> = {}): FakePr => ({ number: 100, headRefName: OWN, ...rest })
const OID = 'c'.repeat(40)
const merged = (rest: Partial<FakePr> = {}): FakePr => pr({ state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: OID }, ...rest })
const local = (scripts = '{"scripts":{"test":"jest"}}'): Record<string, string> => ({ 'package.json': scripts })
const statuses = (state: string): GhRule => ({ on: 'commits/[0-9a-f]+/status', out: { statuses: [{ context: 'AI testing / Local CI', state, description: 'npm test' }] } })
const ISSUE: GhRule = { on: '^issue view 42 --json title', out: { title: 'Delivery of the thing' } }
const board = (rest: Partial<Scenario>): Partial<Scenario> => ({ script: 'board', board: 'real', ...rest })

/** Arguments a command receives today: in number style no command but the ones that always checked refuses a spelling. */
const ARGUMENTS = ['42', '#42', '042', '0', 'abc', 'PROJ-12', '--draft']

function argumentScenarios(): Scenario[] {
  const commands: Array<[string, (ticket: string) => string[]]> = [
    ['status', (t) => ['status', t]],
    ['next', (t) => ['next', t]],
    ['retag', (t) => ['retag', t, 'low']],
    ['update-status', (t) => ['update-status', t, 'In progress']],
    ['bootstrap', (t) => ['bootstrap', t]],
    ['base-branch', (t) => ['base-branch', t]],
    ['work-present', (t) => ['work-present', t]],
    ['ticket-facts', (t) => ['ticket-facts', t]],
    ['ai-status', (t) => ['ai-status', t, 'lint', 'success', 'green']],
    ['create-pr', (t) => ['create-pr', t, '--draft']],
    ['ready-pr', (t) => ['ready-pr', t]],
    ['draft-pr', (t) => ['draft-pr', t]],
    ['local-ci-gate', (t) => ['local-ci-gate', t]],
    ['sync-pr-review', (t) => ['sync-pr-review', t]],
    ['transition-drafting', (t) => ['transition-drafting', t, 'human-review']],
    ['get-ticket', (t) => ['get-ticket', t]],
    ['link-subtask', (t) => ['link-subtask', t, '43']],
    ['set-ui', (t) => ['set-ui', t]],
    ['get-labels', (t) => ['get-labels', t]],
    ['comment', (t) => ['comment', t, 'README.md']],
    ['milestone-of', (t) => ['milestone', 'of', t]]
  ]
  return commands.flatMap(([command, argv]) => ARGUMENTS.map((ticket) => run(`${command} ${ticket}`, argv(ticket))))
}

const usage: Scenario[] = [
  'status',
  'next',
  'retag',
  'detect-complexity',
  'prepare',
  'test',
  'update-status',
  'bootstrap',
  'base-branch',
  'work-present',
  'ticket-facts',
  'ai-status',
  'sync-pr-review',
  'transition-drafting',
  'label'
].map((command) => run(`${command} with no argument`, [command]))

const statusCommands: Scenario[] = [
  run('status', ['status', '42']),
  run('status unknown to the board', ['status', '42'], { env: { STATUS: 'Parked' } }),
  run('next from AI testing', ['next', '42'], { env: { STATUS: 'AI testing' } }),
  run('next from AI testing, bundled', ['next', '42'], { env: { STATUS: 'AI testing', LABELS: 'nature:bundled-pr' } }),
  run('next from AI testing, internal, team', ['next', '42'], { statuses: 'team', env: { STATUS: 'AI testing', LABELS: 'nature:internal' } }),
  run('next of a spike', ['next', '42'], { workflow: { issueTypes: [{ name: 'sf-spike' }] }, env: { TYPE: 'sf-spike' } }),
  run('next from Done', ['next', '42'], { env: { STATUS: 'Done' } }),
  run('prepare', ['prepare', '42', 'low']),
  run('test, complex', ['test', '42', 'complex']),
  run('test, low', ['test', '42', 'low']),
  run('transition-drafting without label', ['transition-drafting', '42', 'ai-draft']),
  run('transition-drafting ai-draft guide', ['transition-drafting', '42', 'ai-draft'], { env: { LABELS: 'srs:drafting' } }),
  run('transition-drafting two labels', ['transition-drafting', '42', 'ai-draft'], { env: { LABELS: 'srs:drafting\nsrs:new' } }),
  run('transition-drafting wrong status', ['transition-drafting', '42', 'spawning'], { env: { LABELS: 'srs:drafting', STATUS: 'Backlog' } }),
  run('transition-drafting done', ['transition-drafting', '42', 'done'], { env: { LABELS: 'srs:drafting' } })
]

const simpleGuards: Scenario[] = [
  move('complexity guard', 'In progress', { env: { LABELS: '' } }),
  move('SRS guard', 'AI testing', { env: { LABELS: 'srs:drafting' } }),
  move('SRS guard bypass is announced', 'AI testing', { env: { LABELS: 'srs:drafting', SF_WORKFLOW_BYPASS_SRS_GUARD: '1', SF_WORKFLOW_BYPASS_REASON: 'why' } }),
  move('epic cannot enter testing', 'AI testing', { env: { TYPE: 'sf-epic' } }),
  move('spike cannot enter testing', 'AI testing', { env: { TYPE: 'sf-spike' } }),
  move('spike cannot go to Done', 'Done', { workflow: { issueTypes: [{ name: 'sf-spike' }] }, env: { TYPE: 'sf-spike' } }),
  move('nature guard, internal missing', 'In review', { statuses: 'team', env: { STATUS: 'AI testing' } }),
  move('nature guard, bundled into review', 'In review', { env: { STATUS: 'AI testing', LABELS: 'complexity: low\nnature:bundled-pr' } }),
  move('nature guard, Done from AI testing', 'Done', { env: { STATUS: 'AI testing' } }),
  move('UI guard without record', 'In review', { env: { LABELS: 'complexity: low\nui' }, prs: [pr()] }),
  move('UI guard with record', 'In review', { env: { LABELS: 'complexity: low\nui', UI_RECORD: '{"kind":"mockup"}' }, prs: [pr()] }),
  move('children guard', 'Done', { env: { CHILDREN: '[{"number":43,"title":"child","status":"In progress"}]' } }),
  move('bundled without parent', 'Done', { env: { LABELS: 'complexity: low\nnature:bundled-pr' } }),
  move('bundled under an epic', 'Done', { env: { LABELS: 'complexity: low\nnature:bundled-pr', PARENT: '{"number":7}', TYPE_7: 'sf-epic' } }),
  move('bundled under a story', 'Done', { env: { LABELS: 'complexity: low\nnature:bundled-pr', PARENT: '{"number":7}' } }),
  move('rollup of an epic into In progress', 'In progress', { env: { PARENT: '{"number":7}', TYPE_7: 'sf-epic', STATUS_7: 'Backlog' }, statuses: 'team' }),
  move('rollup of an epic into Done', 'Done', { env: { PARENT: '{"number":7}', TYPE_7: 'sf-epic' }, prs: [merged()] }),
  move('delegated worktree hatch', 'Done', { env: { SF_WORKFLOW_BYPASS_PR_MERGED_GUARD: '1' } })
]

const rcTitle = 'chore(#42): release v1.0.0'
const rcPr = (rest: Partial<FakePr> = {}): FakePr => pr({ number: 200, headRefName: 'rc-1.0.0', baseRefName: 'master', title: rcTitle, body: 'Release\n\nCloses #42', ...rest })
const rcBranch = (subject: string): string[][] => [
  ['checkout', '-b', 'rc-1.0.0', 'develop'],
  ['commit', '--allow-empty', '-m', subject],
  ['push', '-q', 'origin', 'rc-1.0.0']
]
const noOwnBranch = ['push', '-q', 'origin', '--delete', OWN]

function pushedGuard(): Scenario[] {
  const ai = (name: string, rest: Partial<Scenario> = {}, ticket = '42'): Scenario => move(`pushed guard, ${name}`, 'AI testing', rest, ticket)
  return [
    ai('pushed'),
    ai('dirty', { files: { 'work.txt': 'changed\n' } }),
    ai('untracked', { files: { 'note.txt': 'x\n' } }),
    ai('unpushed', { git: [['commit', '--allow-empty', '-m', 'feat(#42): more']] }),
    ai('not on origin', { git: [noOwnBranch] }),
    ai('behind origin', { git: [['reset', '-q', '--hard', 'HEAD~1']] }),
    ai('detached', { git: [['checkout', '-q', '--detach']] }),
    ai('on the working branch', { git: [['checkout', '-q', 'develop']] }),
    ai('on the working branch, no ticket branch', { git: [['checkout', '-q', 'develop'], noOwnBranch] }),
    ai('on the working branch, two ticket branches', {
      git: [
        ['checkout', '-q', 'develop'],
        ['push', '-q', 'origin', `${OWN}:fix/42-other`]
      ]
    }),
    ai('on the branch of another ticket', {}, '4'),
    ai('on the branch of a longer number', {}, '420'),
    ai('on a host branch', { git: [['checkout', '-q', '-b', 'worktree-agent-1']] }),
    ai('on a host branch, no ticket branch', { git: [['checkout', '-q', '-b', 'worktree-agent-1'], noOwnBranch] }),
    ai('resolved by another ticket branch', { prs: [pr({ body: 'Resolves #42\nResolves #43' })] }, '43'),
    ai('release tie by commits', { git: [noOwnBranch, ...rcBranch('chore(#42): bump')] }),
    ai('release tie by title prefix', { git: [noOwnBranch, ...rcBranch('[#42] bump')] }),
    ai('release tie ambiguous', {
      git: [noOwnBranch, ['checkout', '-q', 'develop'], ...rcBranch('chore(#42): bump'), ['commit', '--allow-empty', '-m', 'fix(#5): other'], ['push', '-q', 'origin', 'rc-1.0.0']]
    }),
    ai('release tie less delivered tickets', {
      git: [noOwnBranch, ...rcBranch('chore(#42): bump'), ['commit', '--allow-empty', '-m', 'fix(#5): other'], ['push', '-q', 'origin', 'rc-1.0.0']],
      prs: [merged({ number: 90, headRefName: 'fix/5-other', baseRefName: 'rc-1.0.0', body: 'Resolves #5' })]
    }),
    ai('release tie by pull request', { git: [noOwnBranch, ...rcBranch('chore: bump')], prs: [rcPr()] }),
    ai('release tie of another ticket', { git: [noOwnBranch, ...rcBranch('chore: bump')], prs: [rcPr({ title: 'chore(#5): release', body: 'Closes #5' })] }),
    ai('unusable naming', { workflow: { branchNaming: { feature: 'feature/{name}', fix: 'fix/{name}' } } }),
    ai('other naming', { workflow: { branchNaming: { feature: 'feature/{N}', fix: 'fix/{N}' } } }),
    ai('naming with a dot and an alias', { workflow: { branchNaming: { feature: 'feature/{ticket}-{name}', fix: 'fix.{N}' } } })
  ]
}

function prGuards(): Scenario[] {
  const review = (name: string, prs: FakePr[], rest: Partial<Scenario> = {}): Scenario => move(`PR guard, ${name}`, 'In review', { prs, ...rest })
  return [
    review('none', []),
    review('ready', [pr()]),
    review('draft', [pr({ isDraft: true })]),
    review('another ticket', [pr({ headRefName: 'feature/420-work', body: 'Resolves #420' })]),
    review('cross repository into develop', [pr({ isCrossRepository: true })]),
    review('stacked', [pr({ baseRefName: 'feature/7-base' })]),
    review('into the release branch', [pr({ baseRefName: 'master' })]),
    review('resolved from another branch', [pr({ headRefName: 'feature/7-base', body: 'Resolves #7\nResolves #42' })]),
    review('resolved by closing reference', [pr({ headRefName: 'feature/7-base', body: '', closes: [42] })]),
    review('resolves line with a summary', [pr({ headRefName: 'feature/7-base', body: 'Resolves #42 — summary' })]),
    review('several, one draft', [pr(), pr({ number: 101, headRefName: 'fix/42-again', isDraft: true })]),
    review('release', [rcPr()]),
    review('two releases, one titled', [rcPr(), rcPr({ number: 201, headRefName: 'rc-1.1.0', title: 'chore: release' })]),
    review('two releases, none titled', [rcPr({ title: '[#5] release' }), rcPr({ number: 201, headRefName: 'rc-1.1.0', title: 'chore: release' })]),
    review('release title in brackets', [rcPr({ title: '[#42] release' }), rcPr({ number: 201, headRefName: 'rc-1.1.0', title: '[#420] release' })]),
    review('naming without the alias', [pr()], { workflow: { branchNaming: { feature: 'story/{number}', fix: 'fix/{issue-number}' } } }),
    move('PR guard, draft wanted', 'Human testing', { statuses: 'team', prs: [pr()], env: { STATUS: 'AI testing' } }),
    move('PR guard, no draft', 'Human testing', { statuses: 'team', env: { STATUS: 'AI testing' } }),
    move('local CI guard red', 'Human testing', { statuses: 'team', prs: [pr({ isDraft: true })], env: { STATUS: 'AI testing' }, rules: [statuses('failure')], files: local() }),
    move('local CI guard green', 'Human testing', { statuses: 'team', prs: [pr({ isDraft: true })], env: { STATUS: 'AI testing' }, rules: [statuses('success')], files: local() })
  ]
}

const releaseRules = (message: string, syncParents: string[] = [OID]): GhRule[] => [
  { on: `git/commits/${OID}`, out: { message, tree: { sha: 'e'.repeat(40) }, parents: [{ sha: 'a'.repeat(40) }, { sha: 'd'.repeat(40) }] } },
  { on: `git/commits/${'d'.repeat(40)}`, out: { message: 'RC head', tree: { sha: 'e'.repeat(40) }, parents: [] } },
  { on: `git/commits/${'f'.repeat(40)}`, out: { message: 'sync', parents: [{ sha: 'a'.repeat(40) }, ...syncParents.map((sha) => ({ sha }))] } },
  { on: '/compare/', out: { status: 'ahead' } }
]
const shippedRelease = rcPr({ state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: OID }, headRefOid: 'd'.repeat(40) })
const syncPr = (rest: Partial<FakePr> = {}): FakePr =>
  merged({ number: 201, headRefName: 'master', headRefOid: OID, mergeCommit: { oid: 'f'.repeat(40) }, body: 'Synchronization', title: 'chore: sync', ...rest })
const canonical = `Merge pull request #200 from FakeOrg/rc-1.0.0\n\n${rcTitle}`

function mergedGuard(): Scenario[] {
  const done = (name: string, prs: FakePr[], rest: Partial<Scenario> = {}, ticket = '42'): Scenario => move(`merged guard, ${name}`, 'Done', { prs, ...rest }, ticket)
  const release = (name: string, message: string, prs: FakePr[] = [shippedRelease, syncPr()], parents?: string[]): Scenario => done(`release, ${name}`, prs, { rules: releaseRules(message, parents) })
  const lines = { lines: { streams: [{ name: 'ui', label: 'stream:ui' }] } }
  return [
    done('none', []),
    done('open', [pr()]),
    done('merged', [merged()]),
    done('merged, another ticket', [merged({ headRefName: 'feature/420-work', body: 'Resolves #420' })]),
    done('resolved from another branch', [merged({ headRefName: 'feature/7-base', body: 'Resolves #7\nResolves #42' })]),
    done('into its stream', [merged({ baseRefName: 'stream/ui' })], { workflow: lines, env: { LABELS: 'complexity: low\nstream:ui' } }),
    done('into another stream', [merged({ baseRefName: 'stream/ui' })], { workflow: lines }),
    done('into the line of its milestone', [merged({ baseRefName: 'rc-1.2.0' })], { env: { MILESTONE: 'v1.2.0' } }),
    done('into the line of another milestone', [merged({ baseRefName: 'milestone/1.2.0' })], { env: { MILESTONE: 'v1.3.0' } }),
    done('unusable naming', [], { workflow: { branchNaming: { feature: 'feature/{name}', fix: 'fix/{name}' } } }),
    done('bootstrap ticket', [], { git: [] }, '1'),
    release('verified', canonical),
    release('titled merge commit', 'chore(#42): release v1.0.0'),
    release('brackets', '[#42] release'),
    release('other title', 'chore(#43): release v1.0.0'),
    release('closing directive', `${canonical}\n\nCloses #42`),
    release('no synchronization', canonical, [shippedRelease]),
    release('synchronization closes a ticket', canonical, [shippedRelease, syncPr({ body: 'Fixes #3' })]),
    release('synchronization without the release commit', canonical, [shippedRelease, syncPr()], ['9'.repeat(40)]),
    release('no closes line', canonical, [rcPr({ ...shippedRelease, body: 'Release' }), syncPr()]),
    move('release ticket shipped, pushed guard', 'AI testing', { git: [['checkout', '-q', 'develop'], noOwnBranch], prs: [shippedRelease], rules: releaseRules(canonical) }),
    move('release ticket shipped, PR guard', 'In review', { prs: [shippedRelease], rules: releaseRules(canonical) })
  ]
}

function facts(world: NumberStyleWorld): Scenario[] {
  const ticket = { number: 42, title: 'Delivery', state: 'OPEN', boardStatus: 'In progress', labels: ['complexity: low'] }
  const cli = (lines: unknown[]): string => `echo '${JSON.stringify({ schemaVersion: 1, sources: { milestones: 'read' }, lines })}'`
  return [
    run('ticket-facts', ['ticket-facts', '42'], {
      env: { TICKET_JSON: JSON.stringify(ticket), MILESTONE: 'v1.0.0', CHILDREN: '[{"number":43,"title":"child","status":"Backlog"}]', LABELS_43: 'nature:bundled-pr' },
      prs: [pr(), merged({ number: 90 }), pr({ number: 101, headRefName: 'feature/420-work', body: '' })],
      rules: [{ on: '^pr diff 90', out: '' }]
    }),
    run('base-branch, working branch', ['base-branch', '42']),
    run('base-branch, stream', ['base-branch', '42'], {
      workflow: { lines: { streams: [{ name: 'ui', label: 'stream:ui' }] } },
      env: { LABELS: 'stream:ui' },
      git: [['push', '-q', 'origin', 'develop:stream/ui']]
    }),
    run('base-branch, stream not pushed', ['base-branch', '42'], { workflow: { lines: { streams: [{ name: 'ui', label: 'stream:ui' }] } }, env: { LABELS: 'stream:ui' } }),
    run('base-branch, several streams', ['base-branch', '42'], {
      workflow: {
        lines: {
          streams: [
            { name: 'ui', label: 'a' },
            { name: 'api', label: 'b' }
          ]
        }
      },
      env: { LABELS: 'a\nb' }
    }),
    run('base-branch, milestone line', ['base-branch', '42'], {
      env: { MILESTONE: 'v1.2.0' },
      cli: cli([{ kind: 'release', branch: 'rc-1.2.0', where: ['origin'], milestone: { title: 'v1.2.0' } }])
    }),
    run('base-branch, unreadable', ['base-branch', '42'], { env: { MILESTONE: 'v1.2.0', LABEL_FAIL: '1' } }),
    run('milestone assign leaves work', ['milestone', 'assign', '42', 'v1.2.0'], {
      prs: [pr()],
      cli: cli([{ kind: 'release', branch: 'rc-1.2.0', where: ['origin'], milestone: { title: 'v1.2.0' } }])
    }),
    run('work-present, no merged pull request', ['work-present', '42']),
    run('work-present, merged on the branch', ['work-present', '42', 'feature/42-work'], { prs: [merged({ mergeCommit: { oid: world.sha('develop') } })] }),
    run('content-behind', ['content-behind', 'develop', 'feature/42-work'])
  ]
}

function pullRequestCommands(): Scenario[] {
  const create = (name: string, rest: Partial<Scenario> = {}, extra: string[] = ['--draft'], ticket = '42'): Scenario =>
    run(`create-pr, ${name}`, ['create-pr', ticket, ...extra], { rules: [ISSUE], ...rest })
  const green = { rules: [statuses('success'), ISSUE], files: local() }
  const red = { rules: [statuses('pending'), ISSUE], files: local() }
  const primary = [['checkout', '-q', 'develop']]
  return [
    create('draft'),
    create('existing', { prs: [pr({ isDraft: true })] }),
    create('not a draft, green', green, []),
    create('not a draft, red', red, []),
    create('skipped gate', red, ['--skip-local-ci', 'developer said so']),
    create('wrong branch', {}, ['--draft'], '43'),
    create('unknown issue', { rules: [] }),
    create('release', { git: rcBranch('chore(#42): bump') }),
    create('host branch', { git: [['checkout', '-q', '-b', 'worktree-agent-1']] }),
    create('head option', { git: primary }, ['--draft', '--head', OWN]),
    create('head of another ticket', { git: primary }, ['--draft', '--head', 'feature/43-x']),
    create('epic', { env: { TYPE: 'sf-epic' } }),
    create('spike', { env: { TYPE: 'sf-spike' } }),
    create('stream base', {
      workflow: { lines: { streams: [{ name: 'ui', label: 'stream:ui' }] } },
      env: { LABELS: 'stream:ui' },
      git: [['push', '-q', 'origin', 'develop:stream/ui']]
    }),
    create('unusable naming', { workflow: { branchNaming: { feature: 'feature/{name}' } } }),
    create('release naming without version', { workflow: { branchNaming: { release: 'rc' } } }),
    run('ready-pr, green', ['ready-pr', '42'], { prs: [pr({ isDraft: true })], ...green }),
    run('ready-pr, red', ['ready-pr', '42'], { prs: [pr({ isDraft: true })], ...red }),
    run('ready-pr, from the primary checkout', ['ready-pr', '42'], { prs: [pr({ isDraft: true })], ...green, git: primary }),
    run('ready-pr, two candidates', ['ready-pr', '42'], { prs: [pr({ isDraft: true }), pr({ number: 101, headRefName: 'fix/42-x' })], git: primary }),
    run('ready-pr, resolved from another branch', ['ready-pr', '43'], { prs: [pr({ isDraft: true, body: 'Resolves #42\nResolves #43' })], ...green, git: primary }),
    run('ready-pr, none', ['ready-pr', '42'], { git: primary }),
    run('ready-pr, --pr of another ticket', ['ready-pr', '43', '--pr', '100'], { prs: [pr({ isDraft: true })], git: primary }),
    run('ready-pr, release', ['ready-pr', '42', '--head', 'rc-1.0.0'], {
      git: [...rcBranch('chore(#42): bump'), ['checkout', '-q', 'develop']],
      prs: [rcPr({ isDraft: true })],
      cli: 'exit 2',
      files: local()
    }),
    run('ready-pr, release title wrong', ['ready-pr', '42', '--pr', '200'], { git: rcBranch('chore(#42): bump'), prs: [rcPr({ isDraft: true, title: 'release' })] }),
    run('draft-pr', ['draft-pr', '42'], { prs: [pr()] }),
    run('local-ci-gate, missing', ['local-ci-gate', '42'], { prs: [pr()], rules: [{ on: '/status', out: { statuses: [] } }], files: local() }),
    run('local-ci-gate, by number', ['local-ci-gate', '42', '--pr', '100'], { prs: [pr()], rules: [statuses('success')], git: primary }),
    run('ai-status, first comment', ['ai-status', '42', 'lint', 'success', 'green'], {
      prs: [pr()],
      rules: [
        { on: 'issues/100/comments --paginate', out: '' },
        { on: 'POST .*issues/100/comments', out: { id: 1, html_url: 'https://github.com/c/1' } },
        { on: 'POST .*/statuses/', out: '' }
      ]
    }),
    run('ai-status, several pull requests', ['ai-status', '42', 'lint', 'success', 'green'], { prs: [pr(), pr({ number: 101, headRefName: 'fix/42-x' })] }),
    run('ai-status, none', ['ai-status', '42', 'lint', 'pending', 'x']),
    run('pr script, create-pr called directly', ['create-pr', '42', '--draft'], { script: 'pr', rules: [ISSUE] }),
    run('pr script, local-ci-gate bad ticket', ['local-ci-gate', '#42'], { script: 'pr' })
  ]
}

function syncs(world: NumberStyleWorld): Scenario[] {
  const head = world.sha('feature/42-work')
  const base = world.sha('develop')
  const review = (name: string, live: Partial<FakePr> = {}, rest: Partial<Scenario> = {}, event: { action?: string; defaultBranch?: string; draft?: boolean } = {}): Scenario => {
    const request: FakePr = pr({ closes: [42], headRefOid: head, ...live })
    return run(`sync review, ${name}`, ['sync-pr-review', '100'], {
      prs: [request],
      env: { STATUS: 'AI testing' },
      event: {
        action: event.action ?? 'ready_for_review',
        number: 100,
        repository: { full_name: REPO, default_branch: event.defaultBranch ?? 'develop' },
        pull_request: {
          number: 100,
          title: request.title ?? '[#42] Delivery',
          state: 'open',
          draft: event.draft ?? false,
          body: request.body ?? 'Resolves #42',
          head: { ref: request.headRefName, sha: head, repo: { full_name: REPO } },
          base: { ref: request.baseRefName ?? 'develop', sha: base, repo: { full_name: REPO } }
        }
      },
      ...rest
    })
  }
  const mergeSync = (name: string, live: Partial<FakePr> = {}, rest: Partial<Scenario> = {}, defaultBranch = 'master'): Scenario => {
    const request = merged({ closes: [], ...live })
    return run(`sync merge, ${name}`, ['sync-pr-review', '100'], {
      prs: [request],
      env: { STATUS: 'In review', STATUS_43: 'In review' },
      event: {
        action: 'closed',
        number: 100,
        repository: { full_name: REPO, default_branch: defaultBranch },
        pull_request: {
          number: 100,
          merged: true,
          merge_commit_sha: OID,
          head: { ref: request.headRefName, sha: head, repo: { full_name: REPO } },
          base: { ref: request.baseRefName ?? 'develop', sha: base, repo: { full_name: REPO } }
        }
      },
      ...rest
    })
  }
  const nonDefault = { defaultBranch: 'master' }
  const release = { headRefName: 'rc-1.0.0', baseRefName: 'master', title: rcTitle, body: 'Release\n\nCloses #42', closes: [] }
  const lines = { workflow: { lines: { streams: [{ name: 'ui', label: 'stream:ui' }] } } }
  return [
    review('branch ticket'),
    review('internal, team', {}, { statuses: 'team', env: { STATUS: 'AI testing', LABELS: 'complexity: low\nnature:internal' } }),
    review('needs human testing', {}, { statuses: 'team', env: { STATUS: 'AI testing' } }),
    review('already in review', {}, { env: { STATUS: 'In review' } }),
    review('too early', {}, { env: { STATUS: 'In progress' } }),
    review('in Backlog of another column', {}, { env: { STATUS: 'Parked' } }),
    review('labels refuse', {}, { env: { STATUS: 'AI testing', LABELS: 'srs:drafting' } }),
    review('no closing association', { closes: [], body: '' }),
    review('closing reference of another repository', { closes: [420], body: '' }),
    review('two tickets on the default branch', { closes: [42, 43] }, { env: { STATUS: 'AI testing', STATUS_43: 'In progress' } }),
    review('resolves lines', { closes: [], body: 'Resolves #42\nResolves #43' }, {}, nonDefault),
    review('one ticket twice', { closes: [], body: 'Resolves #42\nResolves #42' }, {}, nonDefault),
    review('no resolves line', { closes: [], body: 'Resolves #42 — summary' }, {}, nonDefault),
    review('part of', { closes: [], body: 'Part of #42' }, {}, nonDefault),
    review('part of on the default branch', { closes: [], body: 'Part of #42' }),
    review('head names no ticket', { headRefName: 'docs/readme', closes: [] }),
    review('draft', {}, {}, { draft: true }),
    review('opened ready', {}, {}, { action: 'opened' }),
    review('edited', {}, {}, { action: 'edited' }),
    review('another base', { baseRefName: 'feature/7-base' }),
    review('release', release),
    review('release without closes', { ...release, body: 'Release' }),
    review('release with two closes', { ...release, body: 'Closes #42\nCloses #43' }),
    review('release title without the ticket', { ...release, title: 'release' }),
    review('synchronization', { headRefName: 'master', baseRefName: 'develop', body: 'sync', closes: [] }),
    review('synchronization that closes', { headRefName: 'master', baseRefName: 'develop', body: 'Closes #3', closes: [] }),
    review('landing', { headRefName: 'stream/ui', baseRefName: 'develop', body: 'land', closes: [] }, lines),
    review('landing that closes', { headRefName: 'stream/ui', baseRefName: 'develop', body: 'Fixes #3', closes: [] }, lines),
    review('into a line', { baseRefName: 'stream/ui', closes: [] }, lines, nonDefault),
    review('into a line, other ticket resolved', { baseRefName: 'stream/ui', body: 'Resolves #42\nResolves #43', closes: [] }, lines, nonDefault),
    mergeSync('in review'),
    mergeSync('already done', {}, { env: { STATUS: 'Done' } }),
    mergeSync('not in review', {}, { env: { STATUS: 'AI testing' } }),
    mergeSync('bundled', {}, { env: { STATUS: 'In review', LABELS: 'nature:bundled-pr' } }),
    mergeSync('two tickets', { body: 'Resolves #42\nResolves #43' }, { prs: [merged({ closes: [], body: 'Resolves #42\nResolves #43' })] }),
    mergeSync('default branch closing references', { closes: [42, 43] }, {}, 'develop'),
    mergeSync('part of', { body: 'Part of #42' }),
    mergeSync('no association', { body: '' }),
    mergeSync('head names no ticket', { headRefName: 'docs/readme' }),
    mergeSync('release synchronization', { headRefName: 'master' }),
    mergeSync('landing', { headRefName: 'stream/ui' }, lines),
    mergeSync('into another branch', { baseRefName: 'feature/7-base' }),
    mergeSync('unusable naming', {}, { workflow: { branchNaming: { feature: 'feature/{name}', fix: 'fix/{name}' } } })
  ]
}

const GRAPHQL: GhRule = {
  on: '^api graphql',
  out: {
    data: {
      repository: {
        issue: {
          title: 'Delivery',
          state: 'OPEN',
          issueType: { name: 'sf-story' },
          projectItems: { nodes: [{ id: 'PVTI_1', project: { number: 42 }, fieldValueByName: { name: 'In progress' } }] }
        }
      },
      addSubIssue: { issue: { number: 42 }, subIssue: { number: 12 } }
    }
  }
}

const BOARD_RULES: GhRule[] = [
  GRAPHQL,
  { on: '^repo view', out: { nameWithOwner: REPO } },
  { on: '^project view', out: { id: 'PVT_1' } },
  {
    on: '^project field-list',
    out: {
      fields: [
        {
          id: 'F_1',
          name: 'Status',
          options: [
            { id: 'o1', name: 'Backlog' },
            { id: 'o2', name: 'In progress' },
            { id: 'o3', name: 'Done' }
          ]
        }
      ]
    }
  },
  { on: '^project item-add', out: { id: 'PVTI_1' } },
  { on: '^project item-edit', out: { id: 'PVTI_1' } },
  { on: '^issue create', out: `${ISSUES_URL}12` },
  { on: '^issue (comment|edit|close|reopen)', out: `${ISSUES_URL}12` },
  { on: '^label create', out: '' },
  { on: '^issue view 99', code: 1, err: 'GraphQL: Could not resolve to an issue' },
  {
    on: '^issue view',
    out: {
      id: 'I_1',
      number: 42,
      title: 'Delivery',
      body: 'Body',
      state: 'OPEN',
      stateReason: '',
      url: `${ISSUES_URL}12`,
      labels: [{ name: 'complexity: low' }, { name: 'ui' }],
      comments: [{ body: '<!-- sf-ui-validation:v1 -->\n- Kind: mockup\n- Mockup: m.html\n- Approved by: Dev\n- Approved on: 2026-01-01', authorAssociation: 'OWNER' }],
      milestone: { title: 'v1.0.0' }
    }
  },
  { on: 'issues/42/parent|issues/43/parent', out: { number: 7, title: 'parent' } },
  { on: 'sub_issues\\?', out: [[{ number: 43 }]] },
  { on: 'comments\\?per_page', out: [[{ body: 'note' }]] },
  { on: 'milestones', out: [{ number: 3, title: 'v1.0.0', state: 'open', open_issues: 1, closed_issues: 0, description: null, due_on: null }] },
  { on: '^api repos/\\S+/issues/12 ', out: { id: 5, number: 12, milestone: { number: 3, title: 'v1.0.0' } } },
  { on: '^api repos/\\S+/issues/42 ', out: { id: 5, number: 42, milestone: { number: 3, title: 'v1.0.0' } } },
  { on: '^api .*issues/\\d+', out: { id: 5, number: 42, title: 'Delivery', state: 'open', milestone: { title: 'v1.0.0' }, parent_issue_url: null } }
]

function boardCommands(): Scenario[] {
  const cmd = (name: string, argv: string[], rest: Partial<Scenario> = {}): Scenario => run(`board, ${name}`, argv, board({ rules: BOARD_RULES, ...rest }))
  const create = (name: string, argv: string[], rest: Partial<Scenario> = {}): Scenario => run(`creation, ${name}`, argv, { board: 'real', rules: BOARD_RULES, ...rest })
  const types = { workflow: { issueTypes: [{ name: 'sf-story' }] } }
  return [
    cmd('status', ['status', '42']),
    cmd('status json', ['status', '42', '--json']),
    cmd('update-status', ['update-status', '42', 'Done']),
    cmd('add-to-project', ['add-to-project', '42']),
    cmd('set-complexity', ['set-complexity', '42', 'medium']),
    cmd('get-complexity', ['get-complexity', '42']),
    cmd('get-labels', ['get-labels', '42']),
    cmd('set-ui', ['set-ui', '42']),
    cmd('set-ui refuses', ['set-ui', '#42']),
    cmd('clear-ui', ['clear-ui', '42']),
    cmd('record-ui-validation', ['record-ui-validation', '42', '--mockup', 'm.html', '--approved-by', 'Dev', '--date', '2026-01-01']),
    cmd('get-ui-validation', ['get-ui-validation', '42']),
    cmd('comment', ['comment', '42', 'README.md']),
    cmd('get-ticket', ['get-ticket', '42']),
    cmd('get-ticket json', ['get-ticket', '42', '--json']),
    cmd('get-ticket unknown', ['get-ticket', '99']),
    cmd('edit-ticket', ['edit-ticket', '42', '--title', 'New']),
    cmd('edit-ticket refuses', ['edit-ticket', 'PROJ-12', '--title', 'New']),
    cmd('get-parent', ['get-parent', '42']),
    cmd('get-issue-type', ['get-issue-type', '42']),
    cmd('list-incomplete-children', ['list-incomplete-children', '42']),
    cmd('link-subtask', ['link-subtask', '7', '43']),
    cmd('link-subtask elsewhere', ['link-subtask', '8', '43']),
    cmd('unlink-subtask', ['unlink-subtask', '7', '43']),
    cmd('milestone of', ['milestone', 'of', '42']),
    cmd('milestone assign', ['milestone', 'assign', '42', 'v1.0.0']),
    create('ticket', ['create-ticket', 'task', 'A title', '--complexity', 'low', '--bypass-srs', 'why']),
    create('ticket with everything', ['create-ticket', 'story', 'A title', '--nature', 'internal', '--ui', '--milestone', 'v1.0.0', '--bypass-srs', 'why'], types),
    create('ticket, a late step fails', ['create-ticket', 'issue', 'A title', '--complexity', 'low'], { rules: [{ on: '^issue edit', code: 1 }, ...BOARD_RULES] }),
    create('ticket refused by rule 8', ['create-ticket', 'story', 'A title'], { manifest: { tools: { srs: { backend: 'notion' } } } }),
    create('subtask refused by rule 8', ['create-subtask', '42', 'Child'], { manifest: { tools: { srs: { backend: 'notion' } } } }),
    create('subtask', ['create-subtask', '42', 'Child', '--bypass-srs', 'why']),
    create('subtask of a hash parent', ['create-subtask', '#42', 'Child', 'body', '--type', 'task', '--bypass-srs', 'why']),
    create('epic', ['create-epic', 'Epic', '--bypass-srs', 'why']),
    create('subtask on the board script', ['create-subtask', '42', 'Child'], { script: 'board' })
  ]
}

export function scenarioGroups(world: NumberStyleWorld): Array<[string, Scenario[]]> {
  return [
    ['usage', usage],
    ['ticket arguments', argumentScenarios()],
    ['status commands', statusCommands],
    ['label and hierarchy guards', simpleGuards],
    ['pushed-commits guard', pushedGuard()],
    ['pull request guards', prGuards()],
    ['merged guard', mergedGuard()],
    ['content, lines and facts', facts(world)],
    ['pull request commands', pullRequestCommands()],
    ['review and merge syncs', syncs(world)],
    ['board and creation', boardCommands()]
  ]
}
