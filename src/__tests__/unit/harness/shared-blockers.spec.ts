import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  blockerClaimFault,
  readSharedBlockers,
  recordSharedBlocker,
  settledVerdict,
  SHARED_BLOCKERS_FILE,
  ticketsDeliveredBy,
  type BlockerVerdict,
  type SharedBlockerRecord
} from '../../../harness/shared-blockers'
import { NOT_CLASSIFIED_REASONS, type NotClassifiedReason, type Verdict } from '../../../security/blocker/contract'

// #1524 — the record `sf security ticket` leaves in the clone for each shared blocker it files or finds, and the test a delegate's `blocker=<n>` claim is put to.

const PATTERNS = ['feature/{N}-{description}', 'fix/{N}-{description}']

describe('the tickets a pull request delivers', () => {
  it.each([
    [{ headRef: 'feature/1524-delegate-fix', body: '' }, [1524]],
    [{ headRef: 'fix/7-x', body: '' }, [7]],
    [{ headRef: 'worktree-agent-abc', body: 'Resolves #12' }, [12]],
    [{ headRef: null, body: 'Closes #3, and fixes: #4.' }, [3, 4]],
    [{ headRef: 'feature/9-a', body: 'Resolved #9' }, [9]],
    // a number that is no closing keyword names no ticket: a mention is not a delivery
    [{ headRef: 'main', body: 'See #8, related to #6 and the follow-up #2.' }, []],
    [{ headRef: 'feature/x-1524', body: 'Closes owner/repo#4' }, []],
    // `Part of` closes nothing, so it links nothing: a partial delivery is the ticket of its branch, never a number any pull request writes
    [{ headRef: 'main', body: 'Part of #5' }, []],
    [{ headRef: 'feature/9-a', body: 'Part of #5' }, [9]],
    [{ headRef: 'feature/9-a', body: 'Part of #9' }, [9]]
  ])('reads them from %j', (pullRequest, expected) => {
    expect(ticketsDeliveredBy(pullRequest, PATTERNS)).toEqual(expected)
  })

  // #1579: where tickets are keys, a number is a pull request or an issue of GitHub, and is never read as a ticket
  it.each<[{ headRef: string | null; body: string }, string[]]>([
    [{ headRef: 'feature/PROJ-1524-delegate-fix', body: '' }, ['PROJ-1524']],
    [{ headRef: 'worktree-agent-abc', body: 'Resolves PROJ-12, fixes: PROJ-4.' }, ['PROJ-12', 'PROJ-4']],
    [{ headRef: 'feature/9-a', body: 'Resolves #12' }, []],
    [{ headRef: 'main', body: 'Closes #PROJ-12' }, []],
    [{ headRef: 'main', body: 'See PROJ-8. Part of PROJ-5. Closes OTHER-3, closes XPROJ-3, closes proj-7, closes PROJ-7-draft, closes PROJ-07' }, []],
    [{ headRef: 'feature/XPROJ-1-a', body: '' }, []],
    [{ headRef: 'feature/OTHER-1-a', body: '' }, []]
  ])('reads the keys of the project alone from %j', (pullRequest, expected) => {
    expect(ticketsDeliveredBy(pullRequest, PATTERNS, { style: 'key', projectKey: 'PROJ' })).toEqual(expected)
  })

  it('takes a body however long, and reads only what a ticket number can be', () => {
    expect(ticketsDeliveredBy({ headRef: null, body: `Closes #${'9'.repeat(20)} ${'x'.repeat(500_000)}` }, PATTERNS)).toEqual([])
  })
})

describe('the record of the shared blockers of a clone', () => {
  let dir: string
  beforeEach(async () => {
    dir = join(await realpath(await mkdtemp(join(tmpdir(), 'sf-shared-blockers-'))), 'saasfoundry')
  })
  afterEach(async () => {
    await rm(join(dir, '..'), { recursive: true, force: true })
  })

  const entry = { ticket: 41, pullRequest: 12, verdict: 'shared' as const, delivers: [1035], at: '2026-12-24T10:00:00.000Z' }

  it('keeps one line for each filing, creating its folder, and holds no name of a repository or an account', async () => {
    await recordSharedBlocker(dir, entry)
    await recordSharedBlocker(dir, { ...entry, pullRequest: 13 })
    expect(await readSharedBlockers(dir)).toEqual([
      { v: 1, ...entry },
      { v: 1, ...entry, pullRequest: 13 }
    ])
    expect(Object.keys(JSON.parse((await readFile(join(dir, SHARED_BLOCKERS_FILE), 'utf8')).split('\n')[0]))).toEqual(['v', 'ticket', 'pullRequest', 'verdict', 'delivers', 'at'])
  })

  it('keeps a line said of the pull request alone, which names no ticket', async () => {
    const line = { ticket: null, pullRequest: 12, verdict: 'own' as const, delivers: [], at: entry.at }
    await recordSharedBlocker(dir, line)
    expect(await readSharedBlockers(dir)).toEqual([{ v: 1, ...line }])
  })

  it('reads nothing from a clone that has none', async () => {
    expect(await readSharedBlockers(dir)).toEqual([])
  })

  it('drops the lines it cannot read, and keeps the others', async () => {
    await mkdir(dir, { recursive: true })
    const good = JSON.stringify({ v: 1, ...entry })
    const lines = ['not json', JSON.stringify({ v: 2, ...entry }), JSON.stringify({ v: 1, ...entry, ticket: '41' }), JSON.stringify({ v: 1, ...entry, verdict: 'not-scan' }), good, '{"v":1']
    await writeFile(join(dir, SHARED_BLOCKERS_FILE), lines.join('\n'))
    expect(await readSharedBlockers(dir)).toEqual([JSON.parse(good)])
  })

  it('reads and writes nothing through a link', async () => {
    await mkdir(dir, { recursive: true })
    const elsewhere = join(dir, '..', 'elsewhere.jsonl')
    await writeFile(elsewhere, `${JSON.stringify({ v: 1, ...entry })}\n`)
    await symlink(elsewhere, join(dir, SHARED_BLOCKERS_FILE))
    expect(await readSharedBlockers(dir)).toEqual([])
    await expect(recordSharedBlocker(dir, entry)).rejects.toThrow(/link/)
  })
})

describe('the claim of a delegate', () => {
  const record = (extra: Partial<SharedBlockerRecord> = {}): SharedBlockerRecord => ({
    v: 1,
    ticket: 41,
    pullRequest: 12,
    verdict: 'shared',
    delivers: [1035],
    at: '2026-12-24T10:00:00.000Z',
    ...extra
  })
  const claim = { blocker: 41, ticket: 1035, since: '2026-12-24T09:00:00.000Z' }

  it('holds when the blocker was filed, after the delegation was routed, for a pull request of its ticket whose blocking advisories are all shared', () => {
    expect(blockerClaimFault([record()], claim)).toBeUndefined()
  })

  it.each([
    ['the delegation has no ticket', [record()], { ...claim, ticket: null }, 'no-delegation-ticket'],
    [
      'it was filed for the pull request of another ticket, named by a key',
      [record({ ticket: 'PROJ-41', delivers: ['PROJ-7'] })],
      { ...claim, blocker: 'PROJ-41', ticket: 'PROJ-1035' },
      'other-delivery'
    ],
    ['the ticket has the number of the key, and is another one', [record({ ticket: 'PROJ-41', delivers: [1035] })], { ...claim, blocker: 'PROJ-41', ticket: 'PROJ-1035' }, 'other-delivery'],
    ['the blocker claimed is the number of a key', [record({ ticket: 'PROJ-41', delivers: ['PROJ-1035'] })], { ...claim, ticket: 'PROJ-1035' }, 'not-filed'],
    ['the ticket named is the delegation itself: a fix cannot excuse its own failure', [record({ ticket: 1035 })], { ...claim, blocker: 1035 }, 'own-blocker'],
    ['no run filed that ticket', [record()], { ...claim, blocker: 42 }, 'not-filed'],
    ['nothing was filed', [], claim, 'not-filed'],
    ['it was filed for a pull request of another ticket', [record({ delivers: [7] })], claim, 'other-delivery'],
    ['it was filed before the delegation was routed', [record({ at: '2026-12-24T08:00:00.000Z' })], claim, 'before-route'],
    ['the pull request has advisories of its own too', [record({ verdict: 'split' })], claim, 'own-advisories'],
    ['the last filing of the pull request says it has some of its own', [record(), record({ verdict: 'split', at: '2026-12-24T11:00:00.000Z' })], claim, 'own-advisories'],
    ['a later run found every advisory to be its own', [record(), record({ verdict: 'own', at: '2026-12-24T11:00:00.000Z' })], claim, 'own-advisories'],
    ['a later run found no advisory blocking the check any more', [record(), record({ verdict: 'not-blocked', at: '2026-12-24T11:00:00.000Z' })], claim, 'no-longer-blocked'],
    ['a later run found that the pull request changed what is checked', [record(), record({ verdict: 'unverifiable', at: '2026-12-24T11:00:00.000Z' })], claim, 'no-longer-verifiable']
  ])('fails when %s', (_what, records, asked, fault) => {
    expect(blockerClaimFault(records, asked)).toBe(fault)
  })

  it('holds in the same way for tickets that are keys (#1579)', () => {
    expect(blockerClaimFault([record({ ticket: 'PROJ-41', delivers: ['PROJ-1035'] })], { ...claim, blocker: 'PROJ-41', ticket: 'PROJ-1035' })).toBeUndefined()
  })

  it('holds again once a later filing says every advisory is shared', () => {
    expect(blockerClaimFault([record({ verdict: 'split' }), record({ at: '2026-12-24T11:00:00.000Z' })], claim)).toBeUndefined()
  })

  // a verdict other than `shared` is said of the pull request, with no ticket
  const later = (verdict: BlockerVerdict, extra: Partial<SharedBlockerRecord> = {}): SharedBlockerRecord => record({ ticket: null, delivers: [], verdict, at: '2026-12-24T11:00:00.000Z', ...extra })

  it('goes by the time of a line, not by its place in the file', () => {
    expect(blockerClaimFault([later('own'), record()], claim)).toBe('own-advisories')
    expect(blockerClaimFault([record({ at: '2026-12-24T12:00:00.000Z' }), later('own')], claim)).toBeUndefined()
  })

  it.each<[string, SharedBlockerRecord[], string | undefined]>([
    ['one has advisories of its own, whatever was said of the other after it', [record(), later('own'), record({ pullRequest: 13, at: '2026-12-24T12:00:00.000Z' })], 'own-advisories'],
    ['one is split', [record({ verdict: 'split' }), record({ pullRequest: 13, at: '2026-12-24T12:00:00.000Z' })], 'own-advisories'],
    ['one changes what is checked', [record(), later('unverifiable'), record({ pullRequest: 13, at: '2026-12-24T12:00:00.000Z' })], 'no-longer-verifiable'],
    ['one is green and the other still blocked', [record(), record({ pullRequest: 13 }), later('not-blocked', { pullRequest: 13 })], undefined],
    ['both are green', [record(), record({ pullRequest: 13 }), later('not-blocked'), later('not-blocked', { pullRequest: 13 })], 'no-longer-blocked']
  ])('takes the latest line of each pull request of the ticket: %s', (_what, records, fault) => {
    expect(blockerClaimFault(records, claim)).toBe(fault)
  })

  it('reads nothing of a pull request that was never filed under the blocker', () => {
    expect(blockerClaimFault([record(), later('own', { pullRequest: 99 })], claim)).toBeUndefined()
    expect(blockerClaimFault([record(), record({ ticket: 43, pullRequest: 99, verdict: 'split', delivers: [1035] })], claim)).toBeUndefined()
  })
})

// A run takes something back only when it says something about the pull request: one that could not tell, for a passing cause, says nothing of the blocker
describe('what a run of the classification settles', () => {
  it.each<[Verdict, NotClassifiedReason | null, BlockerVerdict]>([
    ['shared', null, 'shared'],
    ['split', null, 'split'],
    ['own', null, 'own'],
    ['not-classified', 'no-blocking-advisory', 'not-blocked'],
    ['not-classified', 'scan-changed', 'unverifiable'],
    ['not-classified', 'declaration-changed', 'unverifiable']
  ])('reads %s (%s) as %s', (verdict, reason, settled) => {
    expect(settledVerdict(verdict, reason)).toBe(settled)
  })

  // the same reason answers a cancelled or skipped run, which says nothing
  it('reads a check that is not failing only when a run of it succeeded', () => {
    expect(settledVerdict('not-classified', 'check-not-failing', true)).toBe('not-blocked')
    expect(settledVerdict('not-classified', 'check-not-failing')).toBeUndefined()
  })

  it('reads nothing from another check, nor from any other reason a check was not classified', () => {
    const settling = ['no-blocking-advisory', 'scan-changed', 'declaration-changed']
    expect(settledVerdict('not-scan', 'check-not-declared')).toBeUndefined()
    for (const reason of NOT_CLASSIFIED_REASONS.filter((one) => !settling.includes(one))) expect([reason, settledVerdict('not-classified', reason)]).toEqual([reason, undefined])
  })
})
