import { listUnblock } from '../../../security/blocker/unblock/run'
import { auditRun, blockedPull, blockerBody, FIX, fixPull, fixRun, fixture, headOf, redRun, TICKET, TWO_CHECKS } from '../../helpers/unblock-run'
import { ADVISORY, FIX_HEAD, OTHER_ADVISORY, sha, type FakePull, type FakeRun, type World } from '../../helpers/unblock-forge'

// #1525, FR-WORKFLOW-12 — the message the session gives the developer once the fix pull request of a shared blocker is ready: AC-1 (the list read from the
// ticket, said only when the fix is green on its exact head), AC-2 (a pull request on another base apart) and AC-5 (nothing is merged).

const list = { ticket: TICKET, fix: FIX }

/** #12 and #14 on the base of the fix, both blocked. */
const state = (extra: { pulls?: FakePull[]; runs?: FakeRun[]; fix?: Partial<FakePull>; fixRuns?: FakeRun[] } & Omit<World, 'pulls' | 'runs'> = {}): World => {
  const { pulls, runs, fix, fixRuns, ...world } = extra
  return {
    pulls: [fixPull(fix), ...(pulls ?? [blockedPull(12), blockedPull(14)])],
    runs: [...(fixRuns ?? [fixRun()]), ...(runs ?? [redRun(12), redRun(14)])],
    ...world
  }
}

const statesOf = (entries: Array<{ pullRequest: number; state: string }>): Array<[number, string]> => entries.map((entry) => [entry.pullRequest, entry.state])

describe('sf security unblock list: the merge message (AC-1)', () => {
  it('says "merge #F, it unblocks #A, #B" with the pull requests the ticket lists, once the fix is green on its exact head', async () => {
    const { deps, gated } = fixture(state())
    const answer = await listUnblock(list, deps)
    expect(answer).toMatchObject({ securityUnblockVersion: 1, step: 'list', ticket: 41, fix: 20, outcome: 'ready', reason: null, head: FIX_HEAD, base: 'develop' })
    expect(answer.message).toBe('merge #20, it unblocks #12, #14.')
    expect(answer.unblocks).toEqual([12, 14])
    expect(statesOf(answer.pullRequests)).toEqual([
      [12, 'will-unblock'],
      [14, 'will-unblock']
    ])
    // the gate of ready-pr, on the fix pull request
    expect(gated).toEqual([[41, 20]])
  })

  it('reads the list from the ticket, and never the fix itself', async () => {
    const { deps } = fixture(state(), { listed: [14, 20] })
    const answer = await listUnblock(list, deps)
    expect(answer.unblocks).toEqual([14])
    expect(answer.pullRequests.map((entry) => entry.pullRequest)).toEqual([14])
  })

  it.each([
    ['a draft', { fix: { draft: true } }, 'fix-draft'],
    ['closed without a merge', { fix: { state: 'closed' as const } }, 'fix-closed'],
    ['in conflict with its base', { fix: { mergeable: false } }, 'fix-conflicting'],
    ['one GitHub has not said it can merge', { fix: { mergeable: null } }, 'mergeability-unknown'],
    ['red on the scan', { fixRuns: [fixRun({ conclusion: 'failure' })] }, 'scan-red'],
    ['still scanning', { fixRuns: [fixRun({ status: 'in_progress', conclusion: null })] }, 'scan-pending'],
    ['with no scan run', { fixRuns: [] }, 'scan-not-run'],
    ['whose scan run was cancelled', { fixRuns: [fixRun({ conclusion: 'cancelled' })] }, 'scan-not-run'],
    ['pushed while it was read', { fix: { later: { head: sha('9') } } }, 'head-moved'],
    ['turned back into a draft while it was read', { fix: { later: { draft: true } } }, 'fix-draft'],
    ['closed while it was read', { fix: { later: { state: 'closed' as const } } }, 'fix-closed'],
    ['retargeted while it was read', { fix: { later: { base: 'stream/x' } } }, 'base-changed'],
    ['in conflict with its base once it was read', { fix: { later: { mergeable: false } } }, 'fix-conflicting'],
    ['one GitHub no longer says it can merge once it was read', { fix: { later: { mergeable: null } } }, 'mergeability-unknown']
  ])('gives no merge message for a fix pull request that is %s', async (_label, extra, reason) => {
    const { deps } = fixture(state(extra))
    const answer = await listUnblock(list, deps)
    expect(answer).toMatchObject({ outcome: 'not-ready', reason, unblocks: [] })
    expect(answer.message).not.toContain('merge #20,')
  })

  it.each([
    ['red', 'gate-red'],
    ['unavailable', 'gate-unavailable']
  ] as const)('gives no merge message when the gate of ready-pr is %s', async (gate, reason) => {
    const { deps } = fixture(state(), { gate })
    expect(await listUnblock(list, deps)).toMatchObject({ outcome: 'not-ready', reason })
  })

  it('says a fix merged while it was read, and gives no merge message', async () => {
    const { deps } = fixture(state({ fix: { later: { state: 'closed', merged: true } } }))
    const answer = await listUnblock(list, deps)
    expect(answer).toMatchObject({ outcome: 'merged', unblocks: [], pullRequests: [] })
    expect(answer.message).toContain('sf security unblock verify --ticket 41 --fix 20')
  })

  it('gives no merge message while a declared check of the scan has no run on the fix, and names it', async () => {
    const { deps } = fixture(state())
    deps.scan = TWO_CHECKS
    const answer = await listUnblock(list, deps)
    expect(answer).toMatchObject({ outcome: 'not-ready', reason: 'scan-not-run', unblocks: [] })
    expect(answer.message).toContain('A declared check of the dependency scan has no verdict')
    expect(answer.message).toContain('If `Audit / audit` does not run on every pull request, correct `security.scan.checks`.')
  })

  it.each([
    ['at the first read', [null, true]],
    ['at the last one', [true, null, true]]
  ])('reads again a mergeability GitHub had not computed yet, %s', async (_label, mergeable) => {
    const { deps } = fixture(state({ fix: { mergeable } }))
    expect(await listUnblock(list, deps)).toMatchObject({ outcome: 'ready' })
  })

  it('says a merged fix is merged, and names the next command', async () => {
    const { deps, gated } = fixture(state({ fix: { merged: true } }))
    const answer = await listUnblock(list, deps)
    expect(answer).toMatchObject({ outcome: 'merged', unblocks: [] })
    expect(answer.message).toContain('sf security unblock verify --ticket 41 --fix 20')
    expect(gated).toEqual([])
  })
})

describe('sf security unblock list: what the merge does not unblock (AC-2)', () => {
  it('lists a pull request on another base apart, with what it still needs', async () => {
    const { deps } = fixture(state({ pulls: [blockedPull(12), blockedPull(13, { base: 'stream/x' })], runs: [redRun(12), redRun(13)] }))
    const answer = await listUnblock(list, deps)
    expect(answer.message).toBe('merge #20, it unblocks #12.')
    expect(answer.unblocks).toEqual([12])
    const other = answer.pullRequests.find((entry) => entry.pullRequest === 13)
    expect(other).toMatchObject({ state: 'other-base', base: 'stream/x' })
    expect(other?.needs).toContain('stream/x')
    expect(other?.needs).toContain('develop')
  })

  it('counts a release pull request whose head branch is the base of the fix: the merge puts the fix on it', async () => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, { base: 'master', headRef: 'develop' })], runs: [redRun(12)] }))
    expect(await listUnblock(list, deps)).toMatchObject({ unblocks: [12] })
  })

  it('does not count one that conflicts with its base', async () => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, { mergeable: false }), blockedPull(14)] }))
    const answer = await listUnblock(list, deps)
    expect(answer.unblocks).toEqual([14])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'conflicting' })
  })

  it('does not count one the ticket lists that also has a blocker the ticket does not', async () => {
    const { deps } = fixture(state({ runs: [redRun(12, { blocking: [ADVISORY, OTHER_ADVISORY] }), redRun(14)] }))
    const answer = await listUnblock(list, deps)
    expect(answer.unblocks).toEqual([14])
    expect(answer.pullRequests[0]).toMatchObject({ pullRequest: 12, state: 'own-advisories', advisories: [OTHER_ADVISORY], run: 1200 })
  })

  it.each([
    ['has no scan run yet', [redRun(14)], 'no run of `Dependency security / Dependency security`'],
    ['is still scanning', [redRun(12, { status: 'in_progress', conclusion: null }), redRun(14)], '`Dependency security / Dependency security` is still running'],
    ['has a cancelled scan run', [redRun(12, { conclusion: 'cancelled' }), redRun(14)], '`Dependency security / Dependency security` was cancelled or skipped']
  ])('does not count one that %s, and says what is missing', async (_label, runs, missing) => {
    const { deps } = fixture(state({ runs }))
    const answer = await listUnblock(list, deps)
    expect(answer.unblocks).toEqual([14])
    expect(answer.message).toBe('merge #20, it unblocks #14.')
    expect(answer.pullRequests[0]).toMatchObject({ pullRequest: 12, state: 'no-verdict' })
    expect(answer.pullRequests[0].needs).toContain(missing)
    // only a check with no run at all may be one that never runs on this pull request
    expect(answer.pullRequests[0].needs?.includes('correct `security.scan.checks`')).toBe(missing.startsWith('no run'))
  })

  it('counts a pull request only when every declared check has a verdict, a passing one included', async () => {
    const { deps } = fixture(
      state({
        fixRuns: [fixRun(), auditRun(2001, FIX_HEAD)],
        runs: [redRun(12), redRun(14), auditRun(1401, headOf(14)), redRun(15, { conclusion: 'success' })],
        pulls: [blockedPull(12), blockedPull(14), blockedPull(15)]
      })
    )
    deps.scan = TWO_CHECKS
    const answer = await listUnblock(list, deps)
    expect(answer.unblocks).toEqual([14])
    expect(statesOf(answer.pullRequests)).toEqual([
      [12, 'no-verdict'],
      [14, 'will-unblock'],
      [15, 'no-verdict']
    ])
    expect(answer.pullRequests[0].needs).toContain('no run of `Audit / audit`')
  })

  it.each([
    ['in another lockfile', { id: ADVISORY, location: 'web' }, 'lodash 4.17.20 in web'],
    ['at another version', { id: ADVISORY, version: '4.17.15' }, 'lodash 4.17.15 in .'],
    ['in another package', { id: ADVISORY, package: 'lodash-es' }, 'lodash-es 4.17.20 in .']
  ])('does not count one that also has the advisory of the ticket %s', async (_label, found, named) => {
    const { deps } = fixture(state({ runs: [redRun(12, { blocking: [ADVISORY, found] }), redRun(14)] }))
    const answer = await listUnblock(list, deps)
    expect(answer.unblocks).toEqual([14])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'own-advisories', advisories: [ADVISORY] })
    expect(answer.pullRequests[0].needs).toContain(`${ADVISORY} (${named})`)
    expect(answer.pullRequests[0].needs).toContain('run `sf security classify` again on #12')
  })

  it('takes an advisory whose row a person removed from the ticket by its id alone', async () => {
    const body = blockerBody([12, 14])
      .split('\n')
      .filter((line) => !line.startsWith(`| \`${ADVISORY}\``))
      .join('\n')
    const { deps } = fixture(state({ runs: [redRun(12, { blocking: [{ id: ADVISORY, location: 'web' }] }), redRun(14)] }), { body })
    expect((await listUnblock(list, deps)).unblocks).toEqual([12, 14])
  })

  it('does not count one whose latest scan already passes', async () => {
    const { deps } = fixture(state({ runs: [redRun(12), redRun(12, { id: 1201, conclusion: 'success' }), redRun(14)] }))
    const answer = await listUnblock(list, deps)
    expect(answer.unblocks).toEqual([14])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'already-green', run: 1201 })
  })

  it('says a report it cannot read, in the message too', async () => {
    const { deps } = fixture(state({ runs: [redRun(12, { expired: true }), redRun(14)] }))
    const answer = await listUnblock(list, deps)
    expect(answer.unblocks).toEqual([12, 14])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'will-unblock', reason: 'report-expired' })
    expect(answer.message).toContain('#12: its latest report could not be read')
  })

  it.each([
    ['closed', { state: 'closed' as const }, 'closed'],
    ['merged', { merged: true }, 'merged']
  ])('says a pull request %s since, and never counts it', async (_label, extra, expected) => {
    const { deps } = fixture(state({ pulls: [blockedPull(12, extra), blockedPull(14)] }))
    const answer = await listUnblock(list, deps)
    expect(answer.unblocks).toEqual([14])
    expect(answer.pullRequests[0]).toMatchObject({ state: expected })
  })

  it('says an unreadable answer, a rate limit here, and never counts it', async () => {
    const { deps } = fixture(state({ fail: { 'pulls/12': 'rate-limited' } }))
    const answer = await listUnblock(list, deps)
    expect(answer.unblocks).toEqual([14])
    expect(answer.pullRequests[0]).toMatchObject({ state: 'unknown', reason: 'rate-limited' })
  })
})

describe('sf security unblock list: nothing merges and nothing is written (AC-5)', () => {
  it('only reads GitHub and the ticket', async () => {
    const { deps, board, forge } = fixture(state())
    await listUnblock(list, deps)
    expect(forge.endpoints().some((endpoint) => /\/merge(\?|$)/.test(endpoint))).toBe(false)
    expect(board.calls).toEqual(['capabilities', 'read 41'])
  })
})

describe('sf security unblock list: what it refuses', () => {
  it.each([
    ['one whose branch and body deliver another ticket', { headRef: 'fix/7-other', body: 'Resolves #7' }, 'not-the-fix'],
    ['a fork', { fork: true }, 'fix-from-fork']
  ])('refuses a fix pull request that is %s', async (_label, fix, reason) => {
    const { deps } = fixture(state({ fix }))
    const answer = await listUnblock(list, deps)
    expect(answer).toMatchObject({ outcome: 'refused', reason, unblocks: [], pullRequests: [] })
  })

  it('refuses a ticket that holds no blocker block', async () => {
    const { deps } = fixture(state(), { body: 'A ticket about something else.' })
    expect(await listUnblock(list, deps)).toMatchObject({ outcome: 'refused', reason: 'not-a-blocker-ticket' })
  })

  it('refuses the ticket of someone who cannot write to the repository', async () => {
    const { deps } = fixture(state(), { ticket: { association: 'NONE', author: 'stranger' } })
    expect(await listUnblock(list, deps)).toMatchObject({ outcome: 'refused', reason: 'ticket-not-believed' })
  })

  it('refuses a ticket with two blocker blocks', async () => {
    const body = fixture(state()).ticket.body
    const { deps } = fixture(state(), { body: `${body}\n${body}` })
    expect(await listUnblock(list, deps)).toMatchObject({ outcome: 'refused', reason: 'ambiguous-block' })
  })

  it('says a fix it cannot read, by its kind, and names no pull request', async () => {
    const { deps } = fixture(state({ fail: { 'pulls/20': 'no-network' } }))
    expect(await listUnblock(list, deps)).toMatchObject({ outcome: 'failed', reason: 'no-network', unblocks: [], pullRequests: [] })
  })
})
