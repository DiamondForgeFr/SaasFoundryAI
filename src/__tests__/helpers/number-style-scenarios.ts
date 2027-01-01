import { ISSUES_URL, REPO, type FakePr, type GhRule, type NumberStyleWorld, type Scenario } from './number-style-world'

/**
 * What the number-style.golden specs record (#1575): every command of the workflow dispatcher that takes a ticket, the guards with their refusals, the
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
    ['milestone-of', (t) => ['milestone', 'of', t]],
    ['detect-complexity', (t) => ['detect-complexity', t]],
    ['unlink-subtask', (t) => ['unlink-subtask', t, '43']]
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

const releaseRules = (message: string, syncParents: string[] = [OID], syncMessage = 'sync'): GhRule[] => [
  { on: `git/commits/${OID}`, out: { message, tree: { sha: 'e'.repeat(40) }, parents: [{ sha: 'a'.repeat(40) }, { sha: 'd'.repeat(40) }] } },
  { on: `git/commits/${'d'.repeat(40)}`, out: { message: 'RC head', tree: { sha: 'e'.repeat(40) }, parents: [] } },
  { on: `git/commits/${'f'.repeat(40)}`, out: { message: syncMessage, parents: [{ sha: 'a'.repeat(40) }, ...syncParents.map((sha) => ({ sha }))] } },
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

export function syncBuilders(world: NumberStyleWorld) {
  const head = world.sha('feature/42-work')
  const base = world.sha('develop')
  const review = (name: string, live: Partial<FakePr> = {}, rest: Partial<Scenario> = {}, event: { action?: string; defaultBranch?: string; draft?: boolean; body?: string } = {}): Scenario => {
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
          body: event.body ?? request.body ?? 'Resolves #42',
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
  return { review, mergeSync }
}

const nonDefault = { defaultBranch: 'master' }
const releaseSync = { headRefName: 'rc-1.0.0', baseRefName: 'master', title: rcTitle, body: 'Release\n\nCloses #42', closes: [] }
const lines = { workflow: { lines: { streams: [{ name: 'ui', label: 'stream:ui' }] } } }

function syncs(world: NumberStyleWorld): Scenario[] {
  const { review, mergeSync } = syncBuilders(world)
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
    review('head names no ticket', { headRefName: 'docs/readme', closes: [], body: '' }),
    review('draft', {}, {}, { draft: true }),
    review('opened ready', {}, {}, { action: 'opened' }),
    review('edited', {}, {}, { action: 'edited' }),
    review('another base', { baseRefName: 'feature/7-base' }),
    review('release', releaseSync),
    review('release without closes', { ...releaseSync, body: 'Release' }),
    review('release with two closes', { ...releaseSync, body: 'Closes #42\nCloses #43' }),
    review('release title without the ticket', { ...releaseSync, title: 'release' }),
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
    mergeSync('head names no ticket', { headRefName: 'docs/readme', body: '' }),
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

export const BOARD_RULES: GhRule[] = [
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

/**
 * The places where a guard could widen or narrow without any scenario above moving (#1575): leading zeros, the forms of a title and of a body line,
 * closing references of elsewhere, a live pull request that differs from its event, unusable release naming.
 */
function edgeScenarios(world: NumberStyleWorld): Scenario[] {
  const { review, mergeSync } = syncBuilders(world)
  const primary = [['checkout', '-q', 'develop']]
  const green = { rules: [statuses('success'), ISSUE], files: local() }
  const ai = (name: string, rest: Partial<Scenario> = {}, ticket = '42'): Scenario => move(`edge, pushed guard, ${name}`, 'AI testing', rest, ticket)
  const inReview = (name: string, prs: FakePr[], rest: Partial<Scenario> = {}): Scenario => move(`edge, PR guard, ${name}`, 'In review', { prs, ...rest })
  const done = (name: string, prs: FakePr[], rest: Partial<Scenario> = {}): Scenario => move(`edge, merged guard, ${name}`, 'Done', { prs, ...rest })
  const ready = (name: string, argv: string[], rest: Partial<Scenario>): Scenario => run(`edge, ready-pr, ${name}`, ['ready-pr', ...argv], { ...green, ...rest })
  const naming = (branchNaming: Record<string, string>): Partial<Scenario> => ({ workflow: { branchNaming: { feature: 'feature/{N}-{description}', fix: 'fix/{N}-{description}', ...branchNaming } } })
  const checkout = (branch: string): string[][] => [['checkout', '-q', '-b', branch]]
  const rcOnly = (subject: string): Partial<Scenario> => ({ git: [noOwnBranch, ...rcBranch(subject)] })
  const rcBy = (rest: Partial<FakePr>): Partial<Scenario> => ({ git: [noOwnBranch, ...rcBranch('chore: bump')], prs: [rcPr(rest)] })
  const twoReleases = (title: string): FakePr[] => [rcPr({ title }), rcPr({ number: 201, headRefName: 'rc-1.1.0', title: 'chore: release' })]
  const twoCloses = 'Release\n\nCloses #42\nCloses #43'
  const releaseDone = (name: string, message: string, prs: FakePr[] = [shippedRelease, syncPr()]): Scenario => done(`release, ${name}`, prs, { rules: releaseRules(message) })
  const resolvesElsewhere = (name: string, rest: Partial<FakePr>, scenario: Partial<Scenario> = {}): Scenario =>
    ready(name, ['43'], { prs: [pr({ isDraft: true, ...rest })], git: primary, ...scenario })
  const tooMany = { headRefName: 'feature/44-x-45', body: 'Resolves #43' }

  return [
    // A branch with a leading zero names no ticket
    mergeSync('branch with a leading zero', { headRefName: 'feature/042-x' }),
    review('branch with a leading zero', { headRefName: 'feature/042-x' }),
    ai('resolved by a branch with a leading zero', { git: [['push', '-q', 'origin', `${OWN}:feature/042-x`]], prs: [pr({ headRefName: 'feature/042-x', body: 'Resolves #43' })] }, '43'),
    ai('on a branch with a leading zero', { git: checkout('feature/042-x') }),
    // ... nor does one that names two
    ai('resolved by a branch naming two tickets', { git: [['push', '-q', 'origin', `${OWN}:feature/44-x-45`]], prs: [pr(tooMany)], ...naming({ fix: 'feature/{description}-{N}' }) }, '43'),

    // Titles and commit subjects
    inReview('release title bracket without space', twoReleases('[#42]x')),
    inReview('release title with a bang', twoReleases('chore(#42)!: release')),
    review('release title bracket without space', { ...releaseSync, title: '[#42]x' }),
    review('release title with a bang', { ...releaseSync, title: 'chore(#42)!: release' }),
    ready('release title bracket without space', ['42', '--pr', '200'], { git: rcBranch('chore(#42): bump'), prs: [rcPr({ isDraft: true, title: '[#42]x' })] }),
    ready('release title with a bang', ['42', '--pr', '200'], { git: rcBranch('chore(#42): bump'), prs: [rcPr({ isDraft: true, title: 'chore(#42)!: release' })] }),
    ai('tie by a bracket title alone', rcBy({ title: '[#42] release', body: 'Release' })),
    ai('tie by a bracket title without space', rcBy({ title: '[#42]x', body: 'Release' })),
    ai('tie by a bang title', rcBy({ title: 'chore(#42)!: release', body: 'Release' })),
    ai('tie by a resolves line', rcBy({ title: 'chore: release', body: 'Resolves #42' })),
    ai('tie with a resolves line of another', rcBy({ title: 'chore: release', body: 'Closes #42\nResolves #5' })),
    ai('tie by a bang commit', rcOnly('fix(#42)!: bump')),
    ai('tie by a bracket commit without space', rcOnly('[#42]x')),

    // Body lines
    review('resolves another ticket only', { closes: [], body: 'Resolves #43' }, {}, nonDefault),
    mergeSync('resolves another ticket only', { body: 'Resolves #43' }),
    review('part of beside resolves', { closes: [], body: 'Part of #42\nResolves #43' }, {}, nonDefault),
    mergeSync('part of beside resolves', { body: 'Part of #42\nResolves #43' }),
    review('part of another ticket', { closes: [], body: 'Part of #43' }, {}, nonDefault),
    mergeSync('part of another ticket', { body: 'Part of #43' }),
    resolvesElsewhere('resolves line with a summary', { body: 'Resolves #43 — summary' }),
    resolvesElsewhere('resolved by closing reference', { body: '', closes: [43] }),
    // Accepted today, and #1591 (v1.7.0) changes it
    resolvesElsewhere('closing reference of another repository', { body: '', closesElsewhere: [43] }),

    // Two closing lines on a release
    releaseDone('two closes', canonical, [rcPr({ ...shippedRelease, body: twoCloses }), syncPr()]),
    inReview('release with two closes', [rcPr({ body: twoCloses })]),
    ai('release with two closes', rcBy({ body: twoCloses })),
    ready('release with two closes', ['42', '--pr', '200'], { git: rcBranch('chore(#42): bump'), prs: [rcPr({ isDraft: true, body: twoCloses })] }),
    ready('release with two closes, by head', ['42', '--head', 'rc-1.0.0'], { git: [...rcBranch('chore(#42): bump'), ...primary], prs: [rcPr({ isDraft: true, body: twoCloses })] }),

    // Every closing verb, and the repository form
    review('synchronization with close', { headRefName: 'master', baseRefName: 'develop', body: 'Close #3', closes: [] }),
    review('synchronization with fixed', { headRefName: 'master', baseRefName: 'develop', body: 'Fixed #3', closes: [] }),
    review('landing with resolve', { headRefName: 'stream/ui', baseRefName: 'develop', body: 'resolve #3', closes: [] }, lines),
    releaseDone('closing directive, fixed', `${rcTitle}\n\nFixed #3`),
    releaseDone('closing directive, close with repository', `${rcTitle}\n\nClose ${REPO}#3`),
    done('release, synchronization commit closes with repository', [shippedRelease, syncPr()], { rules: releaseRules(canonical, [OID], `sync\n\nResolved ${REPO}#3`) }),
    releaseDone('synchronization closes with repository', canonical, [shippedRelease, syncPr({ body: 'Closed: other/repo#3' })]),

    // Closing references of another repository
    mergeSync('closing reference of elsewhere on the default branch', { closes: [42], closesElsewhere: [43] }, {}, 'develop'),
    // Accepted today, and #1591 (v1.7.0) changes it
    mergeSync('only closing reference of elsewhere', { body: '', closesElsewhere: [42] }, {}, 'develop'),
    review('closing reference of elsewhere beside its own', { closes: [42], closesElsewhere: [43] }),
    review('only closing reference of elsewhere', { closes: [], closesElsewhere: [42], body: '' }),

    // The live pull request is not the one of the event
    review('live resolves added', { closes: [], body: 'Resolves #42\nResolves #43' }, {}, { ...nonDefault, body: 'Resolves #42' }),
    review('live resolves changed', { closes: [], body: 'Resolves #43' }, {}, { ...nonDefault, body: 'Resolves #42' }),
    review('live part of gains resolves', { closes: [], body: 'Part of #42\nResolves #42' }, {}, { ...nonDefault, body: 'Part of #42' }),
    review('live closes changed', { ...releaseSync, body: 'Closes #43' }, {}, { body: 'Closes #42' }),
    review('live synchronization body changed', { headRefName: 'master', baseRefName: 'develop', body: 'sync again', closes: [] }, {}, { body: 'sync' }),

    // A release branch that goes to the working branch
    review('rc into develop', { ...releaseSync, baseRefName: 'develop' }),

    // Release naming that cannot be used
    inReview('release naming without a version', [rcPr()], naming({ release: 'rc' })),
    inReview('release naming with two versions', [rcPr({ headRefName: 'rc-1-2' })], naming({ release: 'rc-{version}-{version}' })),
    done('release naming without a version', [shippedRelease], { rules: releaseRules(canonical), ...naming({ release: 'rc' }) }),
    done('release naming with two versions', [shippedRelease], { rules: releaseRules(canonical), ...naming({ release: 'rc-{version}-{version}' }) }),
    ai('release naming without a version', { git: checkout('rc'), ...naming({ release: 'rc' }) }),
    ai('release naming with two versions', { git: checkout('rc-1-2'), ...naming({ release: 'rc-{version}-{version}' }) }),
    run('edge, create-pr, two descriptions', ['create-pr', '42', '--draft'], { rules: [ISSUE], ...naming({ feature: 'feature/{N}-{name}-{description}' }) }),

    // The parent of a ticket
    run('edge, subtask of a spike written with a hash', ['create-subtask', '#7', 'Child', '--bypass-srs', 'why'], { workflow: { issueTypes: [{ name: 'sf-spike' }] }, env: { TYPE_7: 'sf-spike' } }),
    run('edge, link under a spike written with a hash', ['link-subtask', '#7', '43'], { workflow: { issueTypes: [{ name: 'sf-spike' }] }, env: { TYPE_7: 'sf-spike' } }),
    move('edge, bundled, parent number as text', 'Done', { env: { LABELS: 'complexity: low\nnature:bundled-pr', PARENT: '{"number":"7"}' } }),

    // --pr with a leading zero
    ready('--pr with a leading zero', ['42', '--pr', '0100'], { prs: [pr({ isDraft: true })], git: primary }),
    run('edge, local-ci-gate, --pr with a leading zero', ['local-ci-gate', '42', '--pr', '042'], { prs: [pr()], rules: [statuses('success')], git: primary }),

    // The status event of the ledger
    ...['42', '042', '#42'].map((ticket) => move(`edge, status event of ${ticket}`, 'In progress', { cli: 'exit 0' }, ticket)),

    ...tieScenarios(world)
  ]
}

/**
 * Every place that ties a pull request, a body line, a title or a commit to a ticket has a case it takes and a case it refuses, here or in a group
 * above: a line with a summary after the number, another ticket, another repository or base, a branch that only ends like the ticket's.
 */
function tieScenarios(world: NumberStyleWorld): Scenario[] {
  const { review, mergeSync } = syncBuilders(world)
  const primary = [['checkout', '-q', 'develop']]
  const green = { rules: [statuses('success'), ISSUE], files: local() }
  const ai = (name: string, rest: Partial<Scenario> = {}, ticket = '42'): Scenario => move(`tie, pushed guard, ${name}`, 'AI testing', rest, ticket)
  const inReview = (name: string, prs: FakePr[]): Scenario => move(`tie, PR guard, ${name}`, 'In review', { prs })
  const done = (name: string, prs: FakePr[], rest: Partial<Scenario> = {}): Scenario => move(`tie, merged guard, ${name}`, 'Done', { prs, ...rest })
  const releaseDone = (name: string, message: string, prs: FakePr[] = [shippedRelease, syncPr()], syncMessage?: string): Scenario =>
    done(`release, ${name}`, prs, { rules: releaseRules(message, [OID], syncMessage) })
  const titled = (title: string): Scenario =>
    releaseDone(`GitHub merge message of the title ${title}`, `Merge pull request #200 from FakeOrg/rc-1.0.0\n\n${title}`, [rcPr({ ...shippedRelease, title }), syncPr()])
  const summaryClose = 'Release\n\nCloses #42 — summary'
  const rcBy = (rest: Partial<FakePr>): Partial<Scenario> => ({ git: [noOwnBranch, ...rcBranch('chore: bump')], prs: [rcPr(rest)] })
  const rcCommit = (subject: string, fix?: Partial<FakePr>, other?: string): Partial<Scenario> => ({
    git: [
      noOwnBranch,
      ...rcBranch(subject),
      ...(other === undefined
        ? []
        : [
            ['commit', '--allow-empty', '-m', other],
            ['push', '-q', 'origin', 'rc-1.0.0']
          ])
    ],
    prs: fix === undefined ? [] : [merged({ number: 90, baseRefName: 'rc-1.0.0', ...fix })]
  })
  const releaseGate = (name: string, body: string): Scenario =>
    run(`tie, release gate, ${name}`, ['ready-pr', '42', '--head', 'rc-1.0.0'], {
      git: [...rcBranch('chore(#42): bump'), ...primary],
      prs: [rcPr({ isDraft: true, body })],
      cli: 'exit 2',
      files: local()
    })
  const ready = (name: string, argv: string[], rest: Partial<FakePr>, scenario: Partial<Scenario> = {}): Scenario =>
    run(`tie, ready-pr, ${name}`, ['ready-pr', ...argv], { prs: [pr({ isDraft: true, ...rest })], git: primary, ...green, ...scenario })
  const delivered = (name: string, rest: Partial<FakePr>): Scenario =>
    run(`tie, work-present, ${name}`, ['work-present', '42'], { prs: [merged({ mergeCommit: { oid: world.sha('develop') }, ...rest })] })
  const elsewhere = { headRefName: 'feature/7-base' }
  const factsOf = (name: string, prs: FakePr[]): Scenario => run(`tie, ticket-facts, ${name}`, ['ticket-facts', '42'], { prs, rules: [{ on: '^pr diff', out: '' }] })
  const others: Array<Partial<FakePr>> = [
    { number: 101, ...elsewhere, body: 'Resolves #42' },
    { number: 102, ...elsewhere, body: 'Resolves #42 — summary' },
    { number: 103, ...elsewhere, body: 'Resolves #42', isCrossRepository: true },
    { number: 104, ...elsewhere, body: 'Resolves #42', baseRefName: 'master' },
    { number: 105, ...elsewhere, body: '', closes: [43] },
    { number: 106, headRefName: 'old/feature/42-x', body: '' }
  ]
  const commitOfOrphan = (ticket: number): string[][] => [
    ['checkout', '-q', '--orphan', 'main'],
    ['commit', '--allow-empty', '-qm', `chore(#${ticket}): bootstrap the repository`],
    ['checkout', '-qf', OWN]
  ]
  const amendment = (name: string, body: string): Scenario =>
    run(`tie, inspect-srs-tickets, ${name}`, ['inspect-srs-tickets', '7', '--fr', 'FR-A-001=https://example.test/fr'], {
      script: 'board',
      board: 'real',
      rules: [
        { on: 'sub_issues\\?', out: [[{ number: 43, title: 'Child', body, state: 'open', html_url: `${ISSUES_URL}43`, labels: [] }]] },
        { on: 'search/issues', out: [{ items: [] }] },
        ...BOARD_RULES
      ]
    })

  return [
    // A line with a summary after the number is no closing line
    mergeSync('tie, only a closing reference of another ticket', { body: '', closes: [43] }),
    mergeSync('tie, resolves line with a summary', { body: 'Resolves #42 — summary' }),
    review('tie, resolves line with a summary on the default branch', { closes: [], body: 'Resolves #42 — summary' }),
    releaseDone('closes line with a summary', canonical, [rcPr({ ...shippedRelease, body: summaryClose }), syncPr()]),
    inReview('release closes line with a summary', [rcPr({ body: summaryClose })]),
    ai('tie by a closes line with a summary', rcBy({ title: 'chore: release', body: summaryClose })),
    mergeSync('tie, another resolves line with a summary', { body: 'Resolves #42\nResolves #43 — summary' }),
    review('tie, another resolves line with a summary', { closes: [], body: 'Resolves #42\nResolves #43 — summary' }, {}, nonDefault),
    review('tie, part of with a summary', { closes: [], body: 'Part of #42 — summary' }, {}, nonDefault),
    mergeSync('tie, part of with a summary', { body: 'Part of #42 — summary' }),
    review('tie, part of beside a resolves line with a summary', { closes: [], body: 'Part of #42\nResolves #43 — summary' }, {}, nonDefault),
    review('tie, release event, only a closes line with a summary', { ...releaseSync, body: 'Closes #42 — summary' }),
    review('tie, release event, a second closes line with a summary', { ...releaseSync, body: 'Closes #42\nCloses #43 — summary' }),
    releaseGate('closes line', 'Closes #42'),
    releaseGate('closes line with a summary', summaryClose),
    releaseGate('closes another ticket', 'Closes #43'),
    ready(
      'release closes line with a summary',
      ['42', '--pr', '200'],
      { number: 200, headRefName: 'rc-1.0.0', baseRefName: 'master', title: rcTitle, body: summaryClose },
      { git: rcBranch('chore(#42): bump') }
    ),

    // A synchronization and a landing: a line that only mentions a number closes nothing
    review('tie, synchronization with a closing word and a note', { headRefName: 'master', baseRefName: 'develop', body: 'Closes #3 — note', closes: [] }),
    review('tie, landing with a closing word and a note', { headRefName: 'stream/ui', baseRefName: 'develop', body: 'Fixes #3 — note', closes: [] }, lines),
    review('tie, landing that closes beside a note', { headRefName: 'stream/ui', baseRefName: 'develop', body: 'Fixes #3\nFixes #4 — note', closes: [] }, lines),
    review('tie, same ticket twice beside a summary', { closes: [], body: 'Resolves #42\nResolves #42\nResolves #43 — summary' }, {}, nonDefault),
    review('tie, only a closing reference of another ticket', { closes: [43], body: '' }),

    // A branch that only ends like the ticket's is not its branch
    review('tie, branch with a prefix', { headRefName: 'old/feature/42-x' }),
    mergeSync('tie, branch with a prefix', { headRefName: 'old/feature/42-x' }),
    inReview('branch with a prefix', [pr({ headRefName: 'old/feature/42-x', body: '' })]),
    inReview('stacked from another repository', [pr({ baseRefName: 'feature/7-base', isCrossRepository: true })]),
    ready('branch with a prefix', ['42'], { headRefName: 'old/feature/42-x', body: '' }),
    run('tie, create-pr, head with a prefix', ['create-pr', '42', '--draft', '--head', 'old/feature/42-x'], { rules: [ISSUE], git: primary }),
    ready('resolving into another base', ['43'], { baseRefName: 'feature/7-base', body: 'Resolves #43' }),
    ready('resolving from another repository', ['43'], { isCrossRepository: true, body: 'Resolves #43' }),

    // The work of a ticket: its own merged pull requests, else the ones that resolve it
    delivered('resolved from another branch', { ...elsewhere, body: 'Resolves #42' }),
    delivered('resolves line with a summary', { ...elsewhere, body: 'Resolves #42 — summary' }),
    delivered('resolved by closing reference', { ...elsewhere, body: '', closes: [42] }),
    delivered('closing reference of another ticket', { ...elsewhere, body: '', closes: [43] }),
    // Accepted today, and #1591 (v1.7.0) changes it
    delivered('closing reference of another repository', { ...elsewhere, body: '', closesElsewhere: [42] }),
    delivered('into the release branch', { ...elsewhere, baseRefName: 'master' }),
    delivered('from another repository', { ...elsewhere, isCrossRepository: true }),
    delivered('own branch into the release branch', { baseRefName: 'master', body: '' }),
    delivered('branch with a prefix', { headRefName: 'old/feature/42-x', body: '' }),
    factsOf(
      'resolved by others',
      others.map((rest) => pr(rest))
    ),
    factsOf('own beside one that resolves it', [pr(), pr(others[0])]),

    // An RC branch: what is its own, another's, or delivered by a pull request into it
    ai('tie of a longer number', rcCommit('chore(#420): bump')),
    ai('tie beside a delivered ticket whose number is part of it', rcCommit('chore(#42): bump', { headRefName: 'fix/4-other', body: 'Resolves #4' })),
    ai('tie less a resolves line with a summary', rcCommit('chore(#42): bump', { headRefName: 'docs/x', body: 'Resolves #5 — summary' }, 'fix(#5): other')),

    // The pull request that resolves a ticket from another branch
    ai('resolved with a summary', { prs: [pr({ body: 'Resolves #42\nResolves #43 — summary' })] }, '43'),
    ai('resolved across repositories', { prs: [pr({ body: 'Resolves #42\nResolves #43', isCrossRepository: true })] }, '43'),
    ai('resolved into the release branch', { prs: [pr({ body: 'Resolves #42\nResolves #43', baseRefName: 'master' })] }, '43'),

    // The merge commit of a release, its synchronization
    titled('[#42]x'),
    titled('chore(#42)!: release'),
    titled('release'),
    releaseDone('merge title bracket without space', '[#42]x'),
    releaseDone('merge title with a bang', 'chore(#42)!: release'),
    releaseDone('merge title of a longer number', 'chore(#420): release'),
    releaseDone('merge message with a word that ends like a directive', `${rcTitle}\n\nprefixes #3`),
    releaseDone('synchronization commit with a word that ends like a directive', canonical, undefined, 'sync\n\nprefixes #3'),
    releaseDone('synchronization body with a word that ends like a directive', canonical, [shippedRelease, syncPr({ body: 'prefixes #3' })]),
    releaseDone('synchronization with a closing reference', canonical, [shippedRelease, syncPr({ closes: [3] })]),

    // The bootstrap commit
    move('tie, bootstrap commit of the ticket', 'Done', { git: commitOfOrphan(1) }, '1'),
    move('tie, bootstrap commit of another ticket', 'Done', { git: commitOfOrphan(1) }, '2'),

    // A pull request of another repository, or into another base, ties nothing
    review('tie, part of gained a summary since the event', { closes: [], body: 'Part of #42 — summary' }, {}, { ...nonDefault, body: 'Part of #42' }),
    run('tie, release gate, a release from another repository', ['ready-pr', '42', '--head', 'rc-1.0.0'], {
      git: [...rcBranch('chore(#42): bump'), ...primary],
      prs: [rcPr({ isDraft: true, isCrossRepository: true })],
      cli: 'exit 2',
      files: local()
    }),
    ai('tie by a release from another repository', rcBy({ isCrossRepository: true })),
    ai('tie by a release into another base', rcBy({ baseRefName: 'develop' })),
    ai('tie less a delivery from another repository', rcCommit('chore(#42): bump', { headRefName: 'fix/42-other', body: '', isCrossRepository: true })),
    run('tie, ready-pr, its own branch from another repository', ['ready-pr', '42'], { prs: [pr({ isDraft: true, isCrossRepository: true })], ...green }),

    releaseDone('release merged into another base', canonical, [rcPr({ ...shippedRelease, baseRefName: 'develop' }), syncPr()]),
    inReview('release into another base', [rcPr({ baseRefName: 'develop' })]),
    ai('from a branch with a prefix before another ticket', { git: [['checkout', '-q', '-b', 'old/feature/7-x']] }),

    // The amendment marker of an SRS ticket
    amendment('body that opens with the marker', '<!-- sf-srs-amendment: #42 -->\nBody'),
    amendment('marker quoted further down', 'Body\n<!-- sf-srs-amendment: #42 -->')
  ]
}

/** The spellings the real adapter takes or refuses, command by command. */
function boardArgumentScenarios(): Scenario[] {
  const commands: Array<[string, (ticket: string) => string[]]> = [
    ['status', (t) => ['status', t]],
    ['get-ticket', (t) => ['get-ticket', t]],
    ['comment', (t) => ['comment', t, 'README.md']],
    ['set-ui', (t) => ['set-ui', t]],
    ['clear-ui', (t) => ['clear-ui', t]],
    ['record-ui-validation', (t) => ['record-ui-validation', t, '--mockup', 'm.html', '--approved-by', 'Dev', '--date', '2026-01-01']],
    ['get-ui-validation', (t) => ['get-ui-validation', t]],
    ['edit-ticket', (t) => ['edit-ticket', t, '--title', 'New']],
    ['link-subtask', (t) => ['link-subtask', '7', t]],
    ['unlink-subtask', (t) => ['unlink-subtask', '7', t]],
    ['milestone assign', (t) => ['milestone', 'assign', t, 'v1.0.0']],
    ['milestone assign, wrong order', (t) => ['milestone', 'assign', 'v1.0.0', t]],
    ['milestone of', (t) => ['milestone', 'of', t]],
    ['milestone progress', (t) => ['milestone', 'progress', t]]
  ]
  const unnumbered: GhRule[] = [{ on: '^issue create', out: 'created' }, ...BOARD_RULES]
  const zeroed: GhRule[] = [{ on: '^issue create', out: `${ISSUES_URL}102` }, ...BOARD_RULES]
  // Every spelling has a parent and a milestone to answer for it, as 42 has: a command that goes on past its argument check says so
  const spelled: GhRule[] = [
    { on: 'issues/(0|042|#42|PROJ-12)/parent', out: { number: 7, title: 'parent' } },
    { on: '^api repos/\\S+/issues/(0?42)( |$)', out: { id: 5, number: 42, milestone: { number: 3, title: 'v1.0.0', open_issues: 1, closed_issues: 3 } } },
    ...BOARD_RULES
  ]
  return [
    ...commands.flatMap(([command, argv]) => ['42', '#42', '042', '0', 'PROJ-12'].map((ticket) => run(`board argument, ${command} ${ticket}`, argv(ticket), board({ rules: spelled })))),
    run('board argument, subtask whose number cannot be read', ['create-subtask', '42', 'Child', '--bypass-srs', 'why'], { board: 'real', rules: unnumbered }),
    run('board argument, subtask numbered with a zero', ['create-subtask', '42', 'Child', '--bypass-srs', 'why'], { board: 'real', rules: zeroed })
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
    ['board and creation', boardCommands()],
    ['guard edges', edgeScenarios(world)],
    ['board arguments', boardArgumentScenarios()]
  ]
}
