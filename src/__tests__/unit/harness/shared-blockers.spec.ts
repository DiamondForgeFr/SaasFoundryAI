import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { blockerClaimFault, readSharedBlockers, recordSharedBlocker, SHARED_BLOCKERS_FILE, ticketsDeliveredBy, type SharedBlockerRecord } from '../../../harness/shared-blockers'

// #1524 — the record `sf security ticket` leaves in the clone for each shared blocker it files or finds, and the test a delegate's `blocker=<n>` claim is put to.

const PATTERNS = ['feature/{N}-{description}', 'fix/{N}-{description}']

describe('the tickets a pull request delivers', () => {
  it.each([
    [{ headRef: 'feature/1524-delegate-fix', body: '' }, [1524]],
    [{ headRef: 'fix/7-x', body: '' }, [7]],
    [{ headRef: 'worktree-agent-abc', body: 'Resolves #12' }, [12]],
    [{ headRef: null, body: 'Closes #3, and fixes: #4.\nPart of #5' }, [3, 4, 5]],
    [{ headRef: 'feature/9-a', body: 'Resolved #9' }, [9]],
    // a number that is no closing keyword names no ticket: a mention is not a delivery
    [{ headRef: 'main', body: 'See #8, related to #6 and the follow-up #2.' }, []],
    [{ headRef: 'feature/x-1524', body: 'Closes owner/repo#4' }, []]
  ])('reads them from %j', (pullRequest, expected) => {
    expect(ticketsDeliveredBy(pullRequest, PATTERNS)).toEqual(expected)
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

  it('reads nothing from a clone that has none', async () => {
    expect(await readSharedBlockers(dir)).toEqual([])
  })

  it('drops the lines it cannot read, and keeps the others', async () => {
    await mkdir(dir, { recursive: true })
    const good = JSON.stringify({ v: 1, ...entry })
    const lines = ['not json', JSON.stringify({ v: 2, ...entry }), JSON.stringify({ v: 1, ...entry, ticket: '41' }), JSON.stringify({ v: 1, ...entry, verdict: 'own' }), good, '{"v":1']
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
    ['the ticket named is the delegation itself: a fix cannot excuse its own failure', [record({ ticket: 1035 })], { ...claim, blocker: 1035 }, 'own-blocker'],
    ['no run filed that ticket', [record()], { ...claim, blocker: 42 }, 'not-filed'],
    ['nothing was filed', [], claim, 'not-filed'],
    ['it was filed for a pull request of another ticket', [record({ delivers: [7] })], claim, 'other-delivery'],
    ['it was filed before the delegation was routed', [record({ at: '2026-12-24T08:00:00.000Z' })], claim, 'before-route'],
    ['the pull request has advisories of its own too', [record({ verdict: 'split' })], claim, 'own-advisories'],
    ['the last filing of the pull request says it has some of its own', [record(), record({ verdict: 'split', at: '2026-12-24T11:00:00.000Z' })], claim, 'own-advisories']
  ])('fails when %s', (_what, records, asked, fault) => {
    expect(blockerClaimFault(records, asked)).toBe(fault)
  })

  it('holds again once a later filing says every advisory is shared', () => {
    expect(blockerClaimFault([record({ verdict: 'split' }), record({ at: '2026-12-24T11:00:00.000Z' })], claim)).toBeUndefined()
  })
})
