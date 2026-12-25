import { mergeBody } from '../../../security/blocker/ticket/body'
import { testedMergeCommit } from '../../../security/blocker/unblock/evaluate'
import { verifyUnblock } from '../../../security/blocker/unblock/run'
import { auditRun, blockedPull, FIX, fixPull, fixture, headOf, redRun, TICKET, TWO_CHECKS } from '../../helpers/unblock-run'
import { ADVISORY, DEVELOP, FIX_COMMIT, FIX_HEAD, OTHER_ADVISORY, sha, type FakePull, type FakeRun, type World } from '../../helpers/unblock-forge'

// #1525, FR-WORKFLOW-12 — after the merge of the fix: AC-3 (a new scan run whose merge commit holds the fix, and a re-run only where it is proven to), AC-4
// (the ticket records per pull request the run that turned green or the advisory still blocking it, once) and AC-5 (nothing is merged).

const verify = { ticket: TICKET, fix: FIX, dryRun: false }
const merged = fixPull({ merged: true, mergeCommit: FIX_COMMIT })

/** The history: what `develop` holds after the merge, and what a branch that took it in holds. */
const after = (...holding: string[]): Record<string, string[]> => ({ [DEVELOP]: [], [sha('b')]: [FIX_COMMIT], ...Object.fromEntries(holding.map((commit) => [commit, [FIX_COMMIT]])) })

const state = (extra: Partial<World> & { pulls?: FakePull[]; runs?: FakeRun[] } = {}): World => ({
  ...extra,
  pulls: [merged, ...(extra.pulls ?? [blockedPull(12)])],
  runs: extra.runs ?? [redRun(12)],
  history: extra.history ?? after(),
  // the tip of `develop` after the merge: the base the runs that hold the fix were built on
  branches: { develop: sha('b'), ...extra.branches }
})

/** A pull_request run of #12 whose checkout fetched a test merge commit built on `base`. */
const checkout = (base: string, merge = sha('7')): FakeRun['checkout'] => ({ pullRequest: 12, merge, base })

const rows = (body: string): string[] => body.split('\n').filter((line) => /^\| #\d+ \|/.test(line))

/** A row of the record as written for a pull request at the head of its number. */
const row = (pullRequest: number, state: string, run: number, advisories = '-') => `| #${pullRequest} | ${state} | \`${headOf(pullRequest).slice(0, 12)}\` | ${run} | ${advisories} |`

describe('the merge commit a run checked out, read from its log', () => {
  // the line actions/checkout prints for a pull_request run, with a shallow and with a full history
  const fetched = (refs: string) => `2026-12-24T18:39:33.9103597Z [command]/usr/bin/git -c protocol.version=2 fetch --no-tags --prune --no-recurse-submodules ${refs}`

  it.each([
    ['shallow', `--depth=1 origin +${sha('7')}:refs/remotes/pull/12/merge`],
    ['full', `origin +refs/heads/*:refs/remotes/origin/* +refs/tags/*:refs/tags/* +${sha('7')}:refs/remotes/pull/12/merge`]
  ])('is the one the checkout fetched (%s)', (_label, refs) => {
    expect(testedMergeCommit(`first line\n${fetched(refs)}\nlast line`, 12)).toBe(sha('7'))
  })

  it.each([
    ['another pull request', `+${sha('7')}:refs/remotes/pull/120/merge`],
    ['the head ref', `+${sha('7')}:refs/remotes/pull/12/head`],
    ['nothing', 'npm audit']
  ])('is none for %s', (_label, refs) => {
    expect(testedMergeCommit(fetched(refs), 12)).toBeNull()
  })
})

describe('sf security unblock verify: a run that holds the fix (AC-3)', () => {
  it('asks for the fix to be merged first, and writes nothing', async () => {
    const { deps, board } = fixture({ ...state(), pulls: [fixPull(), blockedPull(12)] })
    expect(await verifyUnblock(verify, deps)).toMatchObject({ step: 'verify', outcome: 'not-merged', record: null, pullRequests: [] })
    expect(board.calls.filter((call) => call.startsWith('edit'))).toEqual([])
  })

  it('takes a run on a head that holds the fix', async () => {
    const { deps } = fixture(state({ history: after(headOf(12)), runs: [redRun(12), redRun(12, { id: 1201, conclusion: 'success' })] }))
    const answer = await verifyUnblock(verify, deps)
    expect(answer).toMatchObject({ outcome: 'evaluated', fixCommit: FIX_COMMIT, unblocks: [12] })
    expect(answer.pullRequests).toEqual([expect.objectContaining({ pullRequest: 12, state: 'green', run: 1201 })])
  })

  it('takes a pull_request run whose checkout fetched a merge commit built on a base that holds the fix', async () => {
    const { deps, forge } = fixture(state({ runs: [redRun(12), redRun(12, { id: 1201, conclusion: 'success', checkout: checkout(sha('b')) })] }))
    expect((await verifyUnblock(verify, deps)).pullRequests[0]).toMatchObject({ state: 'green', run: 1201 })
    expect(forge.endpoints()).toContain('actions/jobs/12010/logs')
  })

  it('reads that log with --allow-escape-sequences when gh asks for it', async () => {
    const { deps, forge } = fixture(state({ escapes: true, runs: [redRun(12, { id: 1201, conclusion: 'success', checkout: checkout(sha('b')) })] }))
    expect((await verifyUnblock(verify, deps)).pullRequests[0]).toMatchObject({ state: 'green' })
    expect(forge.calls.filter((call) => call[3].endsWith('/logs')).map((call) => call.slice(4))).toEqual([[], ['--allow-escape-sequences']])
  })

  it('does not count a run that re-ran on the commit it first ran: GitHub reuses it, so the fix is not in it', async () => {
    // the failed run, re-run after the merge and green: its merge commit is still the one built on the old base
    const { deps } = fixture(state({ runs: [redRun(12, { conclusion: 'success', checkout: checkout(DEVELOP) })] }))
    const answer = await verifyUnblock(verify, deps)
    expect(answer.unblocks).toEqual([])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'needs-new-run', run: null })
    expect(answer.pullRequests[0].needs).toContain('gh pr update-branch 12')
    expect(answer.pullRequests[0].needs).toContain('re-running')
  })

  it.each<[string, Partial<FakeRun>]>([
    ['a workflow_dispatch run, which checks out the head alone', { event: 'workflow_dispatch', checkout: checkout(sha('b')) }],
    ['a run whose log names no merge commit', {}],
    ['a run whose log names the merge commit of another pull request', { checkout: checkout(sha('b'), sha('8')), log: `+${sha('8')}:refs/remotes/pull/99/merge` }],
    ['a run whose merge commit is the merge of another head', { checkout: { pullRequest: 12, merge: sha('8'), base: sha('b'), parents: [sha('b'), sha('9')] } }],
    ['a run whose log names a commit that is no merge', { checkout: { pullRequest: 12, merge: sha('8'), base: sha('b'), parents: [sha('b')] } }]
  ])('does not count %s', async (_label, extra) => {
    const { deps } = fixture(state({ runs: [redRun(12, { id: 1201, conclusion: 'success', ...extra })] }))
    expect((await verifyUnblock(verify, deps)).pullRequests[0]).toMatchObject({ state: 'needs-new-run' })
  })

  it('says it could not tell when the log is gone, what to do then, and never counts it', async () => {
    const { deps } = fixture(state({ fail: { 'actions/jobs/12010/logs': 'gone' }, runs: [redRun(12, { id: 1201, conclusion: 'success', checkout: checkout(sha('b')) })] }))
    const answer = await verifyUnblock(verify, deps)
    expect(answer.unblocks).toEqual([])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'unknown', reason: 'log-unreadable' })
    expect(answer.pullRequests[0].needs).toContain('gh pr update-branch 12')
  })

  it('does not take an old run for a pull request retargeted since to a base without the fix', async () => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, { base: 'stream/x' })], runs: [redRun(12), redRun(12, { id: 1201, conclusion: 'success', checkout: checkout(sha('b')) })] }))
    const answer = await verifyUnblock(verify, deps)
    expect(answer.unblocks).toEqual([])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'other-base' })
  })

  it('does not take a run for a pull request retargeted since to another base that holds the fix: nothing scanned it on that one', async () => {
    const { deps } = fixture(
      state({
        pulls: [blockedPull(12, { base: 'stream/y' })],
        branches: { 'stream/y': sha('a') },
        history: after(sha('a')),
        runs: [redRun(12), redRun(12, { id: 1201, conclusion: 'success', checkout: checkout(sha('b')) })]
      })
    )
    const answer = await verifyUnblock(verify, deps)
    expect(answer.unblocks).toEqual([])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'needs-new-run' })
  })

  it('takes a run built on an earlier commit of the base, which moved on since', async () => {
    const { deps } = fixture(
      state({ branches: { develop: sha('c') }, history: { ...after(), [sha('c')]: [sha('b'), FIX_COMMIT] }, runs: [redRun(12, { id: 1201, conclusion: 'success', checkout: checkout(sha('b')) })] })
    )
    expect((await verifyUnblock(verify, deps)).unblocks).toEqual([12])
  })

  it.each([
    ['whose head holds the fix', { history: after(headOf(12)) }, { conclusion: 'success' }],
    ['whose run checked out a merge that holds the fix', {}, { conclusion: 'success', checkout: checkout(sha('b')) }]
  ])('is not green while a declared check of the scan has no run, on a pull request %s', async (_label, world, run) => {
    const { deps } = fixture(state({ ...world, runs: [redRun(12, { id: 1201, ...run })] }))
    deps.scan = TWO_CHECKS
    const answer = await verifyUnblock(verify, deps)
    expect(answer.unblocks).toEqual([])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'needs-new-run' })
    expect(answer.pullRequests[0].needs).toContain('no run of `Audit / audit`')
    expect(answer.pullRequests[0].needs).toContain('If `Audit / audit` does not run on every pull request, correct `security.scan.checks`.')
  })

  it.each([
    ['a passing run', { conclusion: 'success' }, 'unknown'],
    ['a failing run', { conclusion: 'failure' }, 'red']
  ])('does not advise updating a branch that conflicts with its base when the log of %s is gone', async (_label, run, expected) => {
    const { deps } = fixture(
      state({ pulls: [blockedPull(12, { mergeable: [null, false] })], fail: { 'actions/jobs/12010/logs': 'gone' }, runs: [redRun(12, { id: 1201, checkout: checkout(sha('b')), ...run })] })
    )
    const [entry] = (await verifyUnblock(verify, deps)).pullRequests
    expect(entry).toMatchObject({ state: expected, reason: 'log-unreadable' })
    expect(entry.needs).toContain('conflicts with develop')
    expect(entry.needs).not.toContain('update-branch')
  })

  describe('the runs of one check, newest first', () => {
    /** A run of #12 that passed on a merge that holds the fix. */
    const proven = (id: number, merge: string, extra: Partial<FakeRun> = {}) => redRun(12, { id, conclusion: 'success', checkout: checkout(sha('b'), merge), ...extra })
    const gone = (id: number) => ({ [`actions/jobs/${id * 10}/logs`]: 'gone' as const })
    const older = proven(1201, sha('7'))
    const oneRead = async (runs: FakeRun[], fail: World['fail'] = {}) => (await verifyUnblock(verify, fixture(state({ runs, fail })).deps)).pullRequests[0]

    it.each([
      ['a skipped run, which has no log', redRun(12, { id: 1202, conclusion: 'skipped' })],
      ['a cancelled run', redRun(12, { id: 1202, conclusion: 'cancelled' })],
      ['a passing run that checked out the head alone', redRun(12, { id: 1202, conclusion: 'success', event: 'workflow_dispatch' })]
    ])('keeps the older proven green run behind %s', async (_label, newer) => {
      expect(await oneRead([older, newer])).toMatchObject({ state: 'green', run: 1201 })
    })

    it('keeps the older proven green run behind a passing one whose log is gone', async () => {
      expect(await oneRead([older, proven(1202, sha('8'))], gone(1202))).toMatchObject({ state: 'green', run: 1201 })
    })

    it('says a newer run still running, not the older green one, whatever it checked out', async () => {
      expect(await oneRead([older, redRun(12, { id: 1202, status: 'in_progress', conclusion: null, event: 'workflow_dispatch' })])).toMatchObject({ state: 'pending', run: 1202 })
    })

    it('does not hide a newer failing run that does not hold the fix behind an older green one', async () => {
      expect(await oneRead([older, redRun(12, { id: 1202, event: 'workflow_dispatch' })])).toMatchObject({ state: 'needs-new-run', run: null })
    })

    it('says red for a newer failing run whose log is gone, not the older green one', async () => {
      const entry = await oneRead([older, redRun(12, { id: 1202, checkout: checkout(sha('b'), sha('8')) })], gone(1202))
      expect(entry).toMatchObject({ state: 'red', reason: 'log-unreadable', run: 1202 })
      expect(entry.needs).toContain('gh pr update-branch 12')
    })

    it.each([
      ['whose log is gone too', proven(1202, sha('8')), { ...gone(1201), ...gone(1202) }, 'unknown'],
      ['that scanned the head alone', redRun(12, { id: 1202, conclusion: 'success', event: 'workflow_dispatch' }), gone(1201), 'needs-new-run']
    ])('does not say red for an older failing run whose log is gone, behind a newer passing one %s', async (_label, newer, fail, expected) => {
      const red = redRun(12, { id: 1201, checkout: checkout(sha('b')) })
      expect(await oneRead([red, newer], fail)).toMatchObject({ state: expected })
    })

    it('says it cannot tell when the only thing older than an unreadable green run is a proven red one', async () => {
      const red = redRun(12, { id: 1201, checkout: checkout(sha('b')) })
      expect(await oneRead([red, proven(1202, sha('8'))], gone(1202))).toMatchObject({ state: 'unknown', reason: 'log-unreadable', run: 1202 })
    })

    it('still names the advisory of an older proven red run behind a newer one that does not hold the fix', async () => {
      const red = redRun(12, { id: 1201, checkout: checkout(sha('b')) })
      expect(await oneRead([red, redRun(12, { id: 1202, event: 'workflow_dispatch' })])).toMatchObject({ state: 'blocked', advisories: [ADVISORY], run: 1201 })
    })
  })

  it('asks for a run, not for the base, when the head holds the fix and has none: a release pull request after the merge', async () => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, { base: 'master', headRef: 'develop' })], history: after(headOf(12)), runs: [] }))
    const [entry] = (await verifyUnblock(verify, deps)).pullRequests
    expect(entry).toMatchObject({ state: 'needs-new-run' })
    expect(entry.needs).toContain('Its head holds the fix')
    expect(entry.needs).toContain('If `Dependency security / Dependency security` does not run on every pull request, correct `security.scan.checks`.')
    expect(entry.needs).not.toContain('update-branch')
  })

  it('has a fork pull request updated by its author', async () => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, { fork: true })] }))
    const [entry] = (await verifyUnblock(verify, deps)).pullRequests
    expect(entry.state).toBe('needs-new-run')
    expect(entry.needs).toContain('its author')
    expect(entry.needs).not.toContain('update-branch')
  })

  it.each([
    ['blocked by the advisory of the ticket', { conclusion: 'failure', blocking: [ADVISORY] }, { state: 'blocked', advisories: [ADVISORY], run: 1201 }],
    ['blocked by an advisory of its own', { conclusion: 'failure', blocking: [OTHER_ADVISORY] }, { state: 'blocked', advisories: [OTHER_ADVISORY] }],
    ['red for a scan that could not give a verdict', { conclusion: 'failure', blocking: [] }, { state: 'red', reason: 'scanner-input-failure' }],
    ['red with an expired report', { conclusion: 'failure', expired: true }, { state: 'red', reason: 'report-expired' }],
    ['still running', { status: 'in_progress', conclusion: null }, { state: 'pending' }],
    ['cancelled', { conclusion: 'cancelled' }, { state: 'no-verdict' }]
  ])('says a new run that is %s', async (_label, extra, expected) => {
    const { deps } = fixture(state({ history: after(headOf(12)), runs: [redRun(12, { id: 1201, ...extra })] }))
    const answer = await verifyUnblock(verify, deps)
    expect(answer.unblocks).toEqual([])
    expect(answer.pullRequests[0]).toMatchObject(expected)
  })

  it('counts a pull request green only when every check of the scan is', async () => {
    const { deps } = fixture(state({ history: after(headOf(12)), runs: [redRun(12, { id: 1201, conclusion: 'success' }), redRun(12, { id: 1300, name: 'audit', workflow: 'Audit' })] }))
    deps.scan = { checks: ['Dependency security / Dependency security', 'Audit / audit'], report: { artifact: 'dependency-security-*' } }
    expect((await verifyUnblock(verify, deps)).pullRequests[0]).toMatchObject({ state: 'blocked' })
  })

  it('lists a conflicting one as such: GitHub runs nothing on it', async () => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, { mergeable: false })] }))
    const [entry] = (await verifyUnblock(verify, deps)).pullRequests
    expect(entry).toMatchObject({ state: 'conflicting' })
    expect(entry.needs).toContain('conflict')
  })

  it('lists one on another base apart, with the advisory still blocking it', async () => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, { base: 'stream/x' })] }))
    const answer = await verifyUnblock(verify, deps)
    expect(answer.pullRequests[0]).toMatchObject({ state: 'other-base', advisories: [ADVISORY], run: 1200 })
    expect(answer.pullRequests[0].needs).toContain('stream/x')
  })

  it('has a pull request whose other base took the fix in take that base, like any other', async () => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, { base: 'stream/x' })], branches: { 'stream/x': sha('a') }, history: after(sha('a')) }))
    const [entry] = (await verifyUnblock(verify, deps)).pullRequests
    expect(entry).toMatchObject({ state: 'needs-new-run' })
    expect(entry.needs).toContain('gh pr update-branch 12')
  })

  it.each([
    ['closed', { state: 'closed' as const }, 'closed'],
    ['merged', { merged: true }, 'merged']
  ])('says a pull request %s since, and never counts it', async (_label, extra, expected) => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, extra)], history: after(headOf(12)) }))
    const answer = await verifyUnblock(verify, deps)
    expect(answer.unblocks).toEqual([])
    expect(answer.pullRequests[0]).toMatchObject({ state: expected })
  })

  it('says a rate limit, and never counts it', async () => {
    const { deps } = fixture(state({ fail: { 'compare/': 'rate-limited' }, history: after(headOf(12)) }))
    const answer = await verifyUnblock(verify, deps)
    expect(answer.unblocks).toEqual([])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'unknown', reason: 'rate-limited' })
  })

  it('names the tickets each one delivers, so the session knows whose branch it is', async () => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, { headRef: 'feature/77-thing', body: 'Resolves #77' })] }))
    expect((await verifyUnblock(verify, deps)).pullRequests[0].delivers).toEqual([77])
  })
})

describe('sf security unblock verify: the record of the ticket (AC-4)', () => {
  const both = () =>
    state({
      pulls: [blockedPull(12), blockedPull(14)],
      history: after(headOf(12), headOf(14)),
      runs: [redRun(12, { id: 1201, conclusion: 'success' }), redRun(14, { id: 1401, blocking: [ADVISORY] })]
    })

  it('records per pull request the run that turned green or the advisory still blocking it', async () => {
    const { deps, ticket, board } = fixture(both())
    const before = ticket.body
    const answer = await verifyUnblock(verify, deps)
    expect(answer.record).toBe('written')
    expect(rows(ticket.body)).toEqual([row(12, 'green', 1201), row(14, 'blocked', 1401, `\`${ADVISORY}\``)])
    expect(ticket.body).toContain('<!-- sf-security-unblock:begin -->')
    expect(ticket.body).toContain('Fix: #20, merged into `develop`.')
    // what was there is kept byte for byte
    expect(ticket.body.startsWith(before)).toBe(true)
    expect(board.calls.filter((call) => call.startsWith('edit'))).toEqual(['edit 41'])
  })

  it('changes nothing the second time, and adds no second record', async () => {
    const { deps, ticket, board } = fixture(both())
    await verifyUnblock(verify, deps)
    const once = ticket.body
    const answer = await verifyUnblock(verify, deps)
    expect(answer.record).toBe('unchanged')
    expect(ticket.body).toBe(once)
    expect(ticket.body.match(/sf-security-unblock:begin/g)).toHaveLength(1)
    expect(board.calls.filter((call) => call.startsWith('edit'))).toEqual(['edit 41'])
  })

  it('updates the row of a pull request in place when a later run says something else', async () => {
    const first = fixture(both())
    await verifyUnblock(verify, first.deps)
    const fixed = { ...both(), runs: [redRun(12, { id: 1201, conclusion: 'success' }), redRun(14, { id: 1402, conclusion: 'success' })] }
    const again = fixture(fixed, { body: first.ticket.body })
    expect((await verifyUnblock(verify, again.deps)).record).toBe('written')
    expect(rows(again.ticket.body)).toEqual([row(12, 'green', 1201), row(14, 'green', 1402)])
    expect(again.ticket.body.match(/sf-security-unblock:begin/g)).toHaveLength(1)
  })

  const greenRow = row(12, 'green', 1201)

  /** The record of `both()`, then a second reading of a world that differs by `extra`, and its row of #12. */
  const readAgain = async (extra: Partial<World>) => {
    const first = fixture(both())
    await verifyUnblock(verify, first.deps)
    const later = { ...both(), ...extra, pulls: extra.pulls === undefined ? both().pulls : [merged, ...extra.pulls] }
    const again = fixture(later, { body: first.ticket.body })
    await verifyUnblock(verify, again.deps)
    return rows(again.ticket.body)[0]
  }

  it.each([
    ['cannot be read', { fail: { 'pulls/12': 'rate-limited' as const } }],
    ['was merged since', { pulls: [blockedPull(12, { merged: true }), blockedPull(14)] }],
    ['was closed since', { pulls: [blockedPull(12, { state: 'closed' }), blockedPull(14)] }]
  ])('keeps a row that turned green when the pull request %s', async (_label, extra) => {
    expect(await readAgain(extra)).toBe(greenRow)
  })

  const moved = blockedPull(12, { head: sha('9') })

  it.each([
    ['is running its scan again', { runs: [redRun(12, { id: 1299, status: 'queued', conclusion: null }), redRun(14, { id: 1401 })] }, '| pending |'],
    ['has a head nothing proves yet', { pulls: [moved, blockedPull(14)] }, '| needs-new-run |'],
    ['was merged from another head', { pulls: [blockedPull(12, { merged: true, head: sha('9') }), blockedPull(14)] }, '| merged |'],
    ['fails with a report that expired', { runs: [redRun(12, { id: 1299, expired: true }), redRun(14, { id: 1401 })] }, '| red |']
  ])('takes back a row that turned green when the pull request %s', async (_label, extra, shown) => {
    const said = await readAgain(extra)
    expect(said).toContain(shown)
    expect(said).not.toContain('green')
  })

  it('takes back a row that turned green when a second declared check fails after it', async () => {
    const two = (audit: Partial<FakeRun>) => state({ history: after(headOf(12)), runs: [redRun(12, { id: 1201, conclusion: 'success' }), auditRun(1202, headOf(12), audit)] })
    const first = fixture(two({}))
    first.deps.scan = TWO_CHECKS
    expect((await verifyUnblock(verify, first.deps)).unblocks).toEqual([12])
    const again = fixture(two({ conclusion: 'failure', expired: true }), { body: first.ticket.body })
    again.deps.scan = TWO_CHECKS
    await verifyUnblock(verify, again.deps)
    expect(rows(again.ticket.body)[0]).toContain('| red |')
  })

  it('replaces a green row when an advisory blocks the pull request again, and marks one the ticket does not list', async () => {
    const first = fixture(both())
    await verifyUnblock(verify, first.deps)
    const again = fixture({ ...both(), runs: [redRun(12, { id: 1299, blocking: [OTHER_ADVISORY] }), redRun(14, { id: 1401 })] }, { body: first.ticket.body })
    await verifyUnblock(verify, again.deps)
    expect(rows(again.ticket.body)[0]).toBe(row(12, 'blocked', 1299, `\`${OTHER_ADVISORY}\` (not in this ticket)`))
  })

  it('keeps the record when sf security ticket rewrites its own block', async () => {
    const { deps, ticket } = fixture(both())
    await verifyUnblock(verify, deps)
    const next = mergeBody(ticket.body, { advisories: [], pullRequests: [99], earlier: [] })
    expect(next.ok && next.body).toContain(row(12, 'green', 1201))
    expect(next.ok && next.body).toContain('- #99')
  })

  it('writes to the ticket the merge of the fix closed', async () => {
    const { deps } = fixture(both(), { ticket: { open: false, stateReason: 'completed' } })
    expect((await verifyUnblock(verify, deps)).record).toBe('written')
  })

  it('merges into the body as it is at the write, so that a text typed meanwhile stays', async () => {
    const { deps, ticket } = fixture(both(), { board: { afterRead: (number, reads, board) => reads === 1 && board.save(number, `${board.tickets.get(number)?.body}\nA note.\n`, 'someone') } })
    await verifyUnblock(verify, deps)
    expect(ticket.body).toContain('A note.')
    expect(rows(ticket.body)).toHaveLength(2)
  })

  it('writes nothing with --dry-run, and says it would', async () => {
    const { deps, board } = fixture(both())
    expect(await verifyUnblock({ ...verify, dryRun: true }, deps)).toMatchObject({ dryRun: true, record: 'would-write' })
    expect(board.calls.filter((call) => call.startsWith('edit'))).toEqual([])
  })

  it('says a write that failed', async () => {
    const { deps } = fixture(both(), { board: { fail: { edit: true } } })
    expect(await verifyUnblock(verify, deps)).toMatchObject({ outcome: 'failed', reason: 'ticket-write-failed', record: null })
  })

  it('writes to no ticket whose author may not write to the repository', async () => {
    const { deps, board } = fixture(both(), { ticket: { association: 'MEMBER', permission: null } })
    expect(await verifyUnblock(verify, deps)).toMatchObject({ outcome: 'failed', reason: 'ticket-write-failed' })
    expect(board.calls.filter((call) => call.startsWith('edit'))).toEqual([])
  })
})

describe('sf security unblock verify: nothing merges (AC-5)', () => {
  it('only reads GitHub: no merge, no push, no re-run', async () => {
    const { deps, forge, board } = fixture(state({ history: after(headOf(12)), runs: [redRun(12, { id: 1201, conclusion: 'success' })] }))
    await verifyUnblock(verify, deps)
    // every call is a GET: the fake refuses any other argument list
    expect(forge.endpoints().some((endpoint) => /\/(merge|update-branch|rerun)/.test(endpoint))).toBe(false)
    expect(board.calls.some((call) => call.startsWith('create') || call.startsWith('close'))).toBe(false)
    expect(forge.endpoints()).not.toContain(`commits/${FIX_HEAD}/check-runs?per_page=100&page=1`)
  })
})
