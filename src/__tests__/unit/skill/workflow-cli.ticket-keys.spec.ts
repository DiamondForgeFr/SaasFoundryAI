import { NumberStyleWorld, REPO, SCENARIO_LIMIT_MS, type FakePr, type Scenario } from '../../helpers/number-style-world'
import { KEY_ADAPTER, onKeys } from '../../helpers/ticket-styles'
import { declaredContract, stubDeclares } from '../../helpers/board-contract'

/**
 * What the guards of a project whose tickets are keys do that a project with numbers never meets (#1575, AC-2): the issues and closing references of
 * GitHub are not its tickets, the tickets of a pull request into the default branch are in its body, PROJ-4 is not PROJ-42, the key of another project is
 * no ticket, and a value that was written to be evaluated is not. What the two styles share is in ticket-style.parity.*.spec.ts.
 */
jest.setTimeout(SCENARIO_LIMIT_MS)

const world = new NumberStyleWorld()
afterAll(() => world.cleanup())
const run = (argv: string[], rest: Partial<Scenario> = {}): Promise<string> => world.run(onKeys({ name: argv.join(' '), argv, ...rest }))

const OWN = 'feature/PROJ-42-work'
const OID = 'c'.repeat(40)
const pr = (rest: Partial<FakePr> = {}): FakePr => ({ number: 100, headRefName: OWN, title: '[PROJ-42] Delivery', body: 'Resolves PROJ-42', ...rest })
const merged = (rest: Partial<FakePr> = {}): FakePr => pr({ state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', mergeCommit: { oid: OID }, ...rest })
const MOVED = (ticket: string, status: string): string => `tool update-status ${ticket} ${status}`

/** The `sync-pr-review` of a pull request, ready for review or merged. */
const sync = (kind: 'review' | 'merge', live: Partial<FakePr>, rest: Partial<Scenario> = {}, defaultBranch = 'develop', eventBody = live.body): Promise<string> => {
  const head = world.sha('feature/42-work')
  const request = (kind === 'merge' ? merged : pr)({ headRefOid: head, ...live })
  const repo = { full_name: REPO }
  return run(['sync-pr-review', '100'], {
    prs: [request],
    env: { STATUS: kind === 'merge' ? 'In review' : 'AI testing' },
    event: {
      action: kind === 'merge' ? 'closed' : 'ready_for_review',
      number: 100,
      repository: { ...repo, default_branch: defaultBranch },
      pull_request: {
        number: 100,
        title: request.title,
        state: 'open',
        draft: false,
        merged: kind === 'merge',
        merge_commit_sha: OID,
        body: eventBody ?? request.body,
        head: { ref: request.headRefName, sha: head, repo },
        base: { ref: request.baseRefName ?? 'develop', sha: world.sha('develop'), repo }
      }
    },
    ...rest
  })
}

describe('the tickets of a pull request into the default branch', () => {
  it('are the ones its body resolves, which GitHub does not link', async () => {
    const body = 'Resolves PROJ-42\nResolves PROJ-43'
    const review = await sync('review', { body, closes: [] })
    expect(review).toContain('Pull request #100 resolves 2 tickets: PROJ-42 PROJ-43')
    expect(review).toContain('── Ticket PROJ-43')

    const merge = await sync('merge', { body, closes: [] })
    expect(merge).toContain('Pull request #100 resolves 2 tickets: PROJ-42 PROJ-43')
    expect(merge).toContain(MOVED('PROJ-42', 'Done'))
  })

  it.each(['review', 'merge'] as const)('are never the issues GitHub links to it (%s)', async (kind) => {
    const transcript = await sync(kind, { body: '', closes: [42, 12] })
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).toContain('no ticket changed')
    expect(transcript).not.toContain('tool update-status')

    const beside = await sync(kind, { closes: [43] })
    expect(beside).toContain(MOVED('PROJ-42', kind === 'merge' ? 'Done' : 'In review'))
    expect(beside).not.toMatch(/\b43\b/)
  })

  it.each(['review', 'merge'] as const)('do not include the ticket of the branch when only an issue of its number is linked (%s)', async (kind) => {
    const transcript = await sync(kind, { body: 'Resolves PROJ-43', closes: [42] })
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).toContain('no verified closing association to ticket PROJ-42')
    expect(transcript).not.toContain('tool update-status')
  })

  // A branch that names no ticket has none to resolve, so its body is not asked for one (#1016)
  it.each([
    ['docs/readme', ''],
    ['chore/sync-back-1.0.0', 'Brings master back']
  ])('are none for %s, which resolves nothing', async (headRefName, body) => {
    const transcript = await sync('review', { headRefName, body, closes: [] })
    expect(transcript).toContain('\nexit 0\n')
    expect(transcript).toContain('names no ticket')
    expect(transcript).not.toContain('tool ')
  })

  it('are not moved when the body no longer says what the event said', async () => {
    for (const body of ['Resolves PROJ-42\nResolves PROJ-43', 'Resolves PROJ-43', '']) {
      const transcript = await sync('review', { body }, {}, 'develop', 'Resolves PROJ-42')
      expect(transcript).toContain('\nexit 0\n')
      expect(transcript).toContain('Skipped stale ready event')
      expect(transcript).not.toContain('tool ')
    }
  })

  it('are not the ones of a fork, or of a pull request into another branch', async () => {
    const guard = (status: string, rest: Partial<FakePr>): Promise<string> =>
      run(['update-status', 'PROJ-42', status], { prs: [(status === 'Done' ? merged : pr)({ headRefName: 'feature/PROJ-43-x', ...rest })] })
    for (const status of ['In review', 'Done']) {
      expect(await guard(status, {})).toContain(MOVED('PROJ-42', status))
      expect(await guard(status, { isCrossRepository: true })).not.toContain('tool update-status')
      expect(await guard(status, { baseRefName: 'feature/PROJ-7-base' })).not.toContain('tool update-status')
    }
  })

  it('are each moved once, as GitHub links an issue once', async () => {
    const transcript = await sync('review', { body: 'Resolves PROJ-42\nResolves PROJ-42' })
    expect(transcript).toContain('\nexit 0\n')
    expect(transcript.split(MOVED('PROJ-42', 'In review'))).toHaveLength(2)
  })

  it('has to be written in the form of the project, and the refusal into another branch shows it', async () => {
    expect(await sync('review', { body: 'Resolves #42' })).toContain('no verified closing association to ticket PROJ-42')
    const refusal = await sync('review', { body: 'Resolves #42' }, {}, 'master')
    expect(refusal).toContain('\nexit 2\n')
    expect(refusal).toContain('reads exactly `Resolves <ticket>`')
    expect(refusal).toContain('such as `Resolves PROJ-7 — summary`')
    expect(refusal).toContain('a line that reads `Part of <ticket>`')
    const twice = await sync('review', { body: 'Resolves PROJ-42\nResolves PROJ-42' }, {}, 'master')
    expect(twice).toContain('names the same ticket on several `Resolves <ticket>` lines (PROJ-42)')
  })

  it.each(['resolves proj-42', 'Resolves OTHER-42', 'Resolves PROJ-042', 'Resolves PROJ-420', 'Resolves XPROJ-42', 'Resolves PROJ-42x'])('is not named by %s', async (body) => {
    const transcript = await sync('merge', { body })
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).not.toContain('tool update-status')
  })
})

describe('a pull request that has to close nothing', () => {
  const lines = { lines: { streams: [{ name: 'ui', label: 'stream:ui' }] } }
  it.each(['Closes PROJ-12', 'Closes #12', 'fixes PROJ-12', 'Fixed #12'])('is refused with %s, a ticket or an issue GitHub closes', async (body) => {
    const landing = await sync('review', { headRefName: 'stream/ui', body }, { workflow: lines })
    expect(landing).toContain('\nexit 2\n')
    expect(landing).toContain('found 1')
    const synchronization = await sync('review', { headRefName: 'master', body })
    expect(synchronization).toContain('\nexit 2\n')
  })

  it.each(['Lands the stream', 'Closes PROJ-12 — note', 'Closes OTHER-12'])('is taken with %s', async (body) => {
    expect(await sync('review', { headRefName: 'stream/ui', body }, { workflow: lines })).toContain('Validated line landing pull request')
  })

  const release = (message: string, syncBody: string, title = 'chore(PROJ-42): release'): Promise<string> => {
    const commit = (letter: string): string => letter.repeat(40)
    return run(['update-status', 'PROJ-42', 'Done'], {
      prs: [
        merged({ number: 200, headRefName: 'rc-1.0.0', baseRefName: 'master', title, body: 'Closes PROJ-42', headRefOid: commit('d') }),
        merged({ number: 201, headRefName: 'master', headRefOid: OID, mergeCommit: { oid: commit('f') }, body: syncBody })
      ],
      rules: [
        { on: `git/commits/${OID}`, out: { message, tree: { sha: commit('e') }, parents: [{ sha: commit('a') }, { sha: commit('d') }] } },
        { on: `git/commits/${commit('d')}`, out: { message: 'RC head', tree: { sha: commit('e') }, parents: [] } },
        { on: `git/commits/${commit('f')}`, out: { message: 'sync', parents: [{ sha: commit('a') }, { sha: OID }] } },
        { on: '/compare/', out: { status: 'ahead' } }
      ]
    })
  }
  it('takes a release whose merge commit and synchronization close nothing', async () => {
    expect(await release('chore(PROJ-42): release', 'Synchronization of PROJ-42')).toContain(MOVED('PROJ-42', 'Done'))
  })
  // A key has one spelling: in another case it names no ticket, in the title GitHub writes in the merge commit and in one written by hand
  it.each(['chore(proj-42): release', '[proj-42] release', 'chore(PROJ-420): release', 'chore(#42): release'])('refuses the release titled %s', async (title) => {
    const written = await release(`Merge pull request #200 from FakeOrg/rc-1.0.0\n\n${title}`, 'Synchronization', title)
    expect(written).toContain('does not have a ticket-aware title for PROJ-42')
    const byHand = await release(title, 'Synchronization')
    expect(byHand).toContain('immutable merge title do not agree on ticket PROJ-42')
    for (const transcript of [written, byHand]) expect(transcript).not.toContain('tool update-status')
  })
  it('takes the title GitHub writes in the merge commit', async () => {
    expect(await release('Merge pull request #200 from FakeOrg/rc-1.0.0\n\nchore(PROJ-42): release', 'Synchronization')).toContain(MOVED('PROJ-42', 'Done'))
  })
  it.each(['Closes PROJ-3', 'Closes #3', `Closes: ${REPO}#3`])('refuses the release whose merge commit, or its synchronization, says %s', async (directive) => {
    const commit = await release(`chore(PROJ-42): release\n\nand ${directive}.`, 'Synchronization')
    expect(commit).toContain('embeds a closing directive')
    const body = await release('chore(PROJ-42): release', `It ${directive}.`)
    expect(body).toContain('No unique clean master → develop synchronization PR')
    for (const transcript of [commit, body]) expect(transcript).not.toContain('tool update-status')
  })
})

describe('a release pull request, which closes its ticket and nothing else', () => {
  const ALONE = 'Release\n\nCloses PROJ-42'
  // GitHub closes its own issue on the second line: a release in number style is refused for two such lines
  const BESIDE = ['Closes #5\nCloses PROJ-42', 'Closes PROJ-42\ncloses #5']
  const rc = { headRefName: 'rc-1.0.0', baseRefName: 'master', title: 'chore(PROJ-42): release' }
  const git = [
    ['push', '-q', 'origin', '--delete', OWN],
    ['checkout', '-q', '-b', 'rc-1.0.0', 'develop'],
    ['commit', '--allow-empty', '-qm', 'chore(PROJ-42): bump'],
    ['push', '-q', 'origin', 'rc-1.0.0']
  ]
  const review = (body: string): Promise<string> => sync('review', { ...rc, body })
  const guard = (status: string, body: string): Promise<string> => run(['update-status', 'PROJ-42', status], { git, prs: [pr({ ...rc, body })] })
  const ready = (body: string): Promise<string> => run(['ready-pr', 'PROJ-42', '--pr', '100'], { git, prs: [pr({ ...rc, isDraft: true, body })] })

  it('is taken when it does', async () => {
    expect(await review(ALONE)).toContain(MOVED('PROJ-42', 'In review'))
    expect(await guard('In review', ALONE)).toContain(MOVED('PROJ-42', 'In review'))
    expect(await guard('AI testing', ALONE)).toContain(MOVED('PROJ-42', 'AI testing'))
    expect(await ready(ALONE)).not.toContain('release PR must target')
  })

  it.each(BESIDE)('is refused with an issue of GitHub beside it: %j', async (body) => {
    expect(await review(body)).toContain('must contain exactly one line that reads `Closes <ticket>` (found 2)')
    expect(await guard('In review', body)).toContain('✗ Ticket PROJ-42 has no open PR')
    const pushed = await guard('AI testing', body)
    expect(pushed).toContain('\nexit 2\n')
    expect(pushed).not.toContain('tool update-status')
    expect(await ready(body)).toContain('release PR must target')
    const done = await run(['update-status', 'PROJ-42', 'Done'], { prs: [merged({ ...rc, body })] })
    expect(done).toContain('✗ Ticket PROJ-42 has no verified merged PR')
  })

  it.each(['chore(proj-42): release', '[proj-42] release', 'release PROJ-42'])('is refused with the title %s', async (title) => {
    expect(await sync('review', { ...rc, title, body: ALONE })).toContain('no verified closing association to ticket PROJ-42')
    const script = await run(['ready-pr', 'PROJ-42', '--pr', '100'], { git, prs: [pr({ ...rc, title, isDraft: true, body: ALONE })] })
    expect(script).toContain('use a [PROJ-42] or type(PROJ-42): title')
  })

  // The raw text: the parity specs write `#<ticket>` and `<ticket>` alike before they compare
  it('is explained in the form of the project', async () => {
    const pushed = await guard('AI testing', BESIDE[0])
    expect(pushed).toContain('`Closes <ticket>`')
    expect(await review(BESIDE[0])).toContain('`Closes <ticket>`')
    expect(pushed).not.toMatch(/#<ticket>|#PROJ-/)
  })

  it('is refused with an issue of GitHub alone', async () => {
    expect(await review('Closes #42')).toContain('must contain exactly one line that reads `Closes <ticket>` (found 0)')
    expect(await guard('In review', 'Closes #42')).toContain('✗ Ticket PROJ-42 has no open PR')
  })
})

describe('the release branch of a ticket', () => {
  const rc = (...subjects: string[]): string[][] => [
    ['push', '-q', 'origin', '--delete', OWN],
    ['checkout', '-q', '-b', 'rc-1.0.0', 'develop'],
    ...subjects.map((subject) => ['commit', '--allow-empty', '-qm', subject]),
    ['push', '-q', 'origin', 'rc-1.0.0']
  ]
  const test = (git: string[][], ticket = 'PROJ-42'): Promise<string> => run(['update-status', ticket, 'AI testing'], { git })

  it('is its own when every commit names it', async () => {
    expect(await test(rc('chore(PROJ-42): bump', '[PROJ-42] notes'))).toContain(MOVED('PROJ-42', 'AI testing'))
  })

  // Seen from another branch, with no branch of the ticket on origin: the refusal says how to name one, in the form of the project
  it.each([
    ['PROJ-', 'Closes <ticket>', 'chore(<ticket>): …'],
    ['#', 'Closes #<ticket>', 'chore(#<ticket>): …']
  ])('says how it is tied to one ticket, where tickets are written %s42', async (ref, closes, commit) => {
    const own = ref === '#' ? 'feature/42-work' : OWN
    const git = [...rc(`chore(${ref}42): bump`, `fix(${ref}5): other`).map((args) => args.map((arg) => (arg === OWN ? own : arg))), ['checkout', '-q', 'develop']]
    const transcript = ref === '#' ? await world.run({ name: 'number', argv: ['update-status', '42', 'AI testing'], git }) : await test(git)
    expect(transcript).toContain('cannot be told apart from')
    expect(transcript).toContain(`on one line that reads \`${closes}\``)
    expect(transcript).toContain(`its own commits name it (\`${commit}\`)`)
    expect(transcript).not.toContain('tool update-status')
  })

  it('keeps two keys apart, in the order of their numbers', async () => {
    const transcript = await test(rc('chore(PROJ-42): bump', 'fix(PROJ-5): other', 'fix(PROJ-10): another', 'fix(PROJ-5): again'))
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).toContain('PROJ-5, PROJ-10, PROJ-42')
  })

  it.each(['chore(PROJ-420): bump', 'chore(#42): bump', 'chore(OTHER-42): bump', 'chore(proj-42): bump', 'chore(PROJ-42/x): bump'])('is not its own by the commit %s', async (subject) => {
    const transcript = await test(rc(subject))
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).not.toContain('tool update-status')
  })
})

describe('another ticket, whose key holds this one', () => {
  it.each([
    ['PROJ-4', OWN],
    ['PROJ-42', 'feature/PROJ-420-work'],
    ['PROJ-42', 'feature/42-work'],
    ['PROJ-42', 'feature/OTHER-42-work'],
    ['PROJ-42', 'feature/proj-42-work']
  ])('%s has no pull request in the one of %s', async (ticket, headRefName) => {
    const prs = [pr({ headRefName, body: '' })]
    const review = await run(['update-status', ticket, 'In review'], { prs })
    expect(review).toContain(`✗ Ticket ${ticket} has no open PR`)
    const done = await run(['update-status', ticket, 'Done'], { prs: [merged({ headRefName, body: '' })] })
    expect(done).toContain(`✗ Ticket ${ticket} has no verified merged PR`)
  })

  it('is not the one a release title names', async () => {
    const release = (number: number, title: string): FakePr => pr({ number, headRefName: `rc-1.${number}.0`, baseRefName: 'master', title, body: 'Closes PROJ-42' })
    const prs = [release(200, '[PROJ-42] release'), release(201, '[PROJ-420] release')]
    expect(await run(['update-status', 'PROJ-42', 'In review'], { prs: [prs[0]] })).toContain(MOVED('PROJ-42', 'In review'))
    const ready = await run(['ai-status', 'PROJ-42', 'lint', 'success', 'green'], { prs })
    expect(ready).not.toContain('several open pull requests')
  })
})

describe('create-pr', () => {
  const board = (title: string): Record<string, string> => ({
    [KEY_ADAPTER]: `#!/bin/bash\n${stubDeclares()}printf 'tool %s\\n' "$*" >> "$SF_CALLS"\n[ "$1" = status ] && { cat <<'JSON'\n${JSON.stringify({ status: 'In progress', title })}\nJSON\n}\n[ "$1" = get-issue-type ] && echo '{"name":"sf-story"}'\nexit 0\n`
  })
  const create = (rest: Partial<Scenario> = {}, extra: string[] = []): Promise<string> => run(['create-pr', 'PROJ-42', '--draft', ...extra], rest)

  it('takes the title from the board, and never asks GitHub for an issue', async () => {
    const transcript = await create()
    expect(transcript).toContain('\nexit 0\n')
    expect(transcript).toContain('tool status PROJ-42 --json')
    expect(transcript).toContain('gh pr create --title [PROJ-42] Delivery --body Resolves PROJ-42 --base develop --draft')
    expect(transcript).not.toContain('gh issue')
  })

  it('closes the ticket of a release', async () => {
    const git = [
      ['checkout', '-q', '-b', 'rc-1.0.0'],
      ['push', '-q', 'origin', 'rc-1.0.0']
    ]
    expect(await create({ git })).toContain('gh pr create --title [PROJ-42] Delivery --body Closes PROJ-42 --base master --draft')
  })

  it('takes the title of the caller, and does not read the board for it', async () => {
    const transcript = await create({}, ['--title', 'Mine'])
    expect(transcript).toContain('--title [PROJ-42] Mine ')
    expect(transcript).not.toContain('tool status')
  })

  it.each([
    ['an empty title', board('')],
    ['a blank title', board(' \n')],
    ['a ticket without a title', { [KEY_ADAPTER]: `#!/bin/bash\n${stubDeclares()}[ "$1" = status ] && echo '{"status":"In progress"}'\nexit 0\n` }],
    ['no answer', { [KEY_ADAPTER]: `#!/bin/bash\n${stubDeclares()}exit 1\n` }]
  ])('is refused with %s, and names --title', async (_name, files) => {
    const transcript = await create({ files })
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).toContain('create-pr PROJ-42 --title "<title>"')
    expect(transcript).not.toContain('gh pr create')
  })

  it('asks the board for the title only when its adapter declares `status`', async () => {
    const adapter = `#!/bin/bash\n${stubDeclares(declaredContract({ keep: ['milestones'], without: ['status'] }))}printf 'tool %s\\n' "$*" >> "$SF_CALLS"\necho '{"title":"Undeclared"}'\n`
    const transcript = await create({ files: { [KEY_ADAPTER]: adapter } })
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).toContain("does not declare 'status', which create-pr reads through")
    expect(transcript).not.toContain('tool status')
    expect(transcript).not.toContain('gh pr create')
  })

  it('is refused without a board, unless the title is given', async () => {
    const workflow = { tool: 'none' }
    expect(await create({ workflow })).toContain('create-pr PROJ-42 --title "<title>"')
    expect(await create({ workflow }, ['--title', 'Mine'])).toContain('--title [PROJ-42] Mine ')
  })

  it('is refused by the pull request script without a title, or with a blank one', async () => {
    const missing = await create({ script: 'pr' })
    expect(missing).toContain('\nexit 2\n')
    expect(missing).toContain('--title "<title>"')
    expect(await create({ script: 'pr' }, ['--title', ' '])).toContain('--title requires the title of the ticket')
    expect(await create({ script: 'pr' }, ['--title', 'a', '--title', 'b'])).toContain('--title can be given only once')
    for (const transcript of [missing]) expect(transcript).not.toContain('[calls]')
    expect(await run(['ready-pr', 'PROJ-42', '--title', 'x'], { script: 'pr' })).toContain('--title applies to create-pr')
  })

  it('takes no --title in number style, where the title is the issue’s', async () => {
    const transcript = await world.run({ name: 'number', argv: ['create-pr', '42', '--draft', '--title', 'Mine'], script: 'pr' })
    expect(transcript).toContain('\nexit 1\n')
    expect(transcript).toContain('Usage: ')
    expect(transcript).not.toContain('gh pr create')
  })

  // One argument that starts with the key, whatever the board holds
  it.each([
    ['--repo evil/repo', '--title [PROJ-42] --repo evil/repo --body'],
    ['$(echo PWNED >> "$SF_CALLS")', '--title [PROJ-42] $(echo PWNED >> "$SF_CALLS") --body'],
    ['`echo PWNED`"; echo \'', '--title [PROJ-42] `echo PWNED`"; echo \' --body'],
    ['two\nlines\tand \u001b[31mcolour', '--title [PROJ-42] two lines and  [31mcolour --body']
  ])('writes the title %j as text', async (title, call) => {
    expect(await create({ files: board(title) })).toContain(call)
  })
})

describe('text that was written to be evaluated', () => {
  const COMMAND = '$(echo PWNED >> "$SF_CALLS")'
  const BODIES = [`Resolves ${COMMAND}`, 'Resolves PROJ-42\u0000', 'Resolves `echo PWNED`', 'Resolves "PROJ-42"', 'Resolves PROJ-[0-9]+', 'Resolves ../PROJ-42', 'Resolves --repo', 'Resolves PROJ-４2']
  it.each(BODIES)('names no ticket in a body: %j', async (body) => {
    const transcript = await sync('merge', { body })
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).not.toContain('tool ')
    expect(transcript).not.toMatch(/^PWNED/m)
  })

  it.each(['feature/$(echo${IFS}PWNED)-x', 'feature/PROJ-.*-x', 'feature/PROJ-４2-x', 'feature/--repo-x', 'feature/PROJ-42\nx'])('names no ticket in a branch: %j', async (headRefName) => {
    const transcript = await sync('merge', { headRefName })
    expect(transcript).not.toContain('tool ')
    expect(transcript).not.toMatch(/^PWNED/m)
  })

  it.each([`chore(${COMMAND}): x`, 'chore(PROJ-.*): x', "chore(PROJ-42'): x", 'chore(../PROJ-42): x'])('names no ticket in a commit: %j', async (subject) => {
    const git = [
      ['push', '-q', 'origin', '--delete', OWN],
      ['checkout', '-q', '-b', 'rc-1.0.0', 'develop'],
      ['commit', '--allow-empty', '-qm', subject],
      ['push', '-q', 'origin', 'rc-1.0.0']
    ]
    const transcript = await run(['update-status', 'PROJ-42', 'AI testing'], { git })
    expect(transcript).toContain('\nexit 2\n')
    expect(transcript).not.toMatch(/^PWNED/m)
  })

  it('names no ticket as the parent or the child the board gives', async () => {
    const parent = await run(['update-status', 'PROJ-42', 'AI testing'], { env: { LABELS: 'complexity: low\nnature:bundled-pr', PARENT: JSON.stringify({ number: COMMAND }) } })
    expect(parent).toContain('unable to find the delivery parent')
    for (const number of [COMMAND, 43, 'OTHER-1', 'PROJ-1\n']) {
      // Beside a child that is a ticket: one that is not stops the read all the same
      const children = [{ number: 'PROJ-43' }, { number, title: 'x', status: 'Backlog' }]
      const facts = await run(['ticket-facts', 'PROJ-42'], { env: { CHILDREN: JSON.stringify(children) } })
      expect(facts).toContain('\nexit 1\n')
      expect(facts).toContain('the child tickets of PROJ-42 are not a list of tickets of this project')
      expect(facts).not.toContain('[stdout]')
      expect(facts).not.toMatch(/^PWNED/m)
    }
  })
})

describe('a project whose tickets are numbers', () => {
  it('still takes a child whose number is a number, and no text in its place', async () => {
    const facts = (number: unknown): Promise<string> => world.run({ name: 'number', argv: ['ticket-facts', '42'], env: { CHILDREN: JSON.stringify([{ number, title: 'x', status: 'Backlog' }]) } })
    expect(await facts(43)).toContain('\nexit 0\n')
    const text = await facts('43')
    expect(text).toContain('\nexit 1\n')
    expect(text).not.toContain('[stdout]')
  })
})

describe('what is written for a ticket', () => {
  it('names the key in the commit of an empty repository, and reads it back', async () => {
    const orphan = (subject: string): string[][] => [
      ['checkout', '-q', '--orphan', 'main'],
      ['commit', '--allow-empty', '-qm', subject],
      ['checkout', '-qf', OWN]
    ]
    const done = (subject: string): Promise<string> => run(['update-status', 'PROJ-42', 'Done'], { git: orphan(subject) })
    expect(await done('chore(PROJ-42): bootstrap the repository')).toContain(MOVED('PROJ-42', 'Done'))
    expect(await done('chore(#42): bootstrap the repository')).not.toContain('tool update-status')
  })

  it('is sent to the ledger of the project', async () => {
    const transcript = await run(['update-status', 'PROJ-42', 'In progress'], { cli: 'exit 0' })
    expect(transcript).toMatch(/^cli .*PROJ-42/m)
  })
})
