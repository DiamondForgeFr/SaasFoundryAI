import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { acquireLock, AnotherBenchRunning, benchHome, cleanLeftovers, LIFETIME_FILE, Lifetime, LOCK_FILE, recoverAbandoned } from '../../../../tests/bench/lifetime'
import { estimatePlan } from '../../../../tests/bench/estimate'
import type { Candidate } from '../../../../tests/bench/types'

// #934 — one ledger of everything the bench ever spent on this computer for this ticket, and a lock so two benches cannot run at once.

describe('the lifetime ledger', () => {
  let home: string
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-lifetime-')))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const start = (runId: string, capUsd = '2.00', extra: Record<string, unknown> = {}) =>
    ({
      event: 'start',
      runId,
      benchId: 'b1',
      ticket: 890,
      candidate: 'claude-sonnet-5-6@high',
      capUsd,
      pid: process.pid,
      workspaceRoot: join(home, `ws-${runId}`),
      at: '2026-12-24T10:00:00.000Z',
      ...extra
    }) as const
  const end = (runId: string, costUsd: string, basis: 'reported' | 'assumed-at-cap' | 'none' = 'reported') =>
    ({ event: 'end', runId, costUsd, basis, status: 'completed', at: '2026-12-24T10:05:00.000Z' }) as const

  it('lives in $SF_BENCH_HOME, or in the home of the user, outside any checkout', () => {
    expect(benchHome({ SF_BENCH_HOME: '/somewhere' })).toBe('/somewhere')
    expect(benchHome({})).toMatch(/\.saasfoundryai[/\\]bench[/\\]ticket-934$/)
  })

  it('adds up every run that ended, from every bench, to the cent and exactly', async () => {
    const lifetime = new Lifetime(home)
    expect(await lifetime.spent()).toBe('0')
    await lifetime.append(start('a'))
    await lifetime.append(end('a', '0.1'))
    await lifetime.append(start('b'))
    await lifetime.append(end('b', '0.2', 'assumed-at-cap'))
    expect(await lifetime.spent()).toBe('0.3')
    expect(readFileSync(join(home, LIFETIME_FILE), 'utf8').trim().split('\n')).toHaveLength(4)
  })

  it('writes an event to the disk before it returns', async () => {
    const lifetime = new Lifetime(home)
    await lifetime.append(start('a'))
    expect(readFileSync(join(home, LIFETIME_FILE), 'utf8')).toContain('"runId":"a"')
    expect(await new Lifetime(home).unclosed()).toHaveLength(1)
  })

  it('lists a run that was started and never closed', async () => {
    const lifetime = new Lifetime(home)
    await lifetime.append(start('a'))
    await lifetime.append({ event: 'spawned', runId: 'a', childPid: 4242, at: '2026-12-24T10:00:01.000Z' })
    await lifetime.append(start('b'))
    await lifetime.append(end('b', '0.5'))
    const unclosed = await lifetime.unclosed()
    expect(unclosed.map((entry) => [entry.start.runId, entry.childPid])).toEqual([['a', 4242]])
  })

  it('measures the real cost of each candidate from the costs the host reported, not from the runs charged at their cap', async () => {
    const lifetime = new Lifetime(home)
    await lifetime.append(start('a'))
    await lifetime.append(end('a', '0.4'))
    await lifetime.append(start('b'))
    await lifetime.append(end('b', '0.6'))
    await lifetime.append(start('c'))
    await lifetime.append(end('c', '2', 'assumed-at-cap'))
    const costs = await lifetime.realCosts()
    expect(costs.get('claude-sonnet-5-6@high')).toEqual({ runs: 2, totalUsd: 1 })
  })

  describe('a run that was started and never closed', () => {
    it('is charged at its cap by the next bench, once', async () => {
      const lifetime = new Lifetime(home)
      await lifetime.append(start('a', '1.50'))
      const recovered = await recoverAbandoned(lifetime, () => undefined)
      expect(recovered).toHaveLength(1)
      expect(recovered[0]).toMatchObject({ runId: 'a', chargedUsd: '1.50' })
      expect(recovered[0].note).toContain('never closed: charged at its cap')
      expect(await lifetime.spent()).toBe('1.5')
      expect(await recoverAbandoned(lifetime, () => undefined)).toEqual([])
      expect(await lifetime.spent()).toBe('1.5')
    })

    it('ends the model process it left behind when that process is still alive and is the one of the run', async () => {
      // A process whose command line names the run's workspace, as the model's does (its cwd and its arguments live there).
      const workspaceRoot = join(home, 'ws-a')
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', workspaceRoot], { detached: true, stdio: 'ignore' })
      const pid = child.pid as number
      const killed: number[] = []
      try {
        const lifetime = new Lifetime(home)
        await lifetime.append(start('a', '2.00', { workspaceRoot }))
        await lifetime.append({ event: 'spawned', runId: 'a', childPid: pid, at: '2026-12-24T10:00:01.000Z' })
        const [recovered] = await recoverAbandoned(lifetime, (target) => {
          killed.push(target)
        })
        expect(killed).toEqual([pid])
        expect(recovered.note).toContain(`its model process ${pid} was still running and its process group was ended`)
      } finally {
        process.kill(pid, 'SIGKILL')
      }
    })

    it('leaves alone a live process that is not the one of the run: a recycled process id is not killed', async () => {
      const killed: number[] = []
      const lifetime = new Lifetime(home)
      await lifetime.append(start('a', '2.00', { workspaceRoot: join(home, 'ws-a') }))
      // The pid of this very test process is alive, and its command line does not name the workspace.
      await lifetime.append({ event: 'spawned', runId: 'a', childPid: process.pid, at: '2026-12-24T10:00:01.000Z' })
      await recoverAbandoned(lifetime, (target) => {
        killed.push(target)
      })
      expect(killed).toEqual([])
    })
  })
})

describe('the lock of the bench', () => {
  let home: string
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-lock-')))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  it('lets one bench run at a time, and names the other', async () => {
    const lock = await acquireLock(home)
    // The holder is this process and is alive: a second bench of another process must wait.
    writeFileSync(join(home, LOCK_FILE), JSON.stringify({ pid: process.ppid, at: new Date().toISOString() }))
    await expect(acquireLock(home, process.pid + 1)).rejects.toThrow(AnotherBenchRunning)
    await expect(acquireLock(home, process.pid + 1)).rejects.toThrow(`process ${process.ppid}`)
    await lock.release()
  })

  it('is released at the end, and only by its holder', async () => {
    const lock = await acquireLock(home)
    expect(existsSync(join(home, LOCK_FILE))).toBe(true)
    await lock.release()
    expect(existsSync(join(home, LOCK_FILE))).toBe(false)
    const again = await acquireLock(home)
    writeFileSync(join(home, LOCK_FILE), JSON.stringify({ pid: process.ppid, at: 'x' }))
    await again.release()
    expect(existsSync(join(home, LOCK_FILE))).toBe(true)
  })

  it('takes over the lock of a bench whose process is gone', async () => {
    writeFileSync(join(home, LOCK_FILE), JSON.stringify({ pid: 2 ** 22 + 12345, at: 'x' }))
    const lock = await acquireLock(home)
    expect(JSON.parse(readFileSync(join(home, LOCK_FILE), 'utf8')).pid).toBe(process.pid)
    await lock.release()
  })
})

describe('what a bench that was killed leaves behind', () => {
  // A SIGKILL ends the bench between the moment it makes a workspace, a canary or the dummy Keychain item and the moment it takes it away again.
  // The journal of the ledger names each one before it exists; the next start removes exactly those, and nothing else.
  let scratch: string
  let runs: string
  let lifetime: Lifetime
  let keychainRemoved: string[]
  const options = (extra: { fails?: string } = {}) => ({
    workspaceParents: [runs],
    removeKeychain: async (service: string) => {
      keychainRemoved.push(service)
      if (extra.fails) throw new Error(extra.fails)
    }
  })

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-leftover-')))
    runs = join(scratch, 'runs')
    mkdirSync(runs, { recursive: true })
    lifetime = new Lifetime(join(scratch, 'ledger'))
    keychainRemoved = []
  })
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  it('removes the workspace, the canaries and the Keychain item the journal says were made, and closes each line', async () => {
    const workspace = join(runs, 'sf-bench-abc123')
    mkdirSync(join(workspace, 'work'), { recursive: true })
    writeFileSync(join(workspace, 'work', 'file.txt'), 'x')
    const canary = join(scratch, 'sf-bench-canary-1a2b-home')
    writeFileSync(canary, 'token')
    const sibling = join(runs, 'sf-bench-canary-1a2b-sibling')
    mkdirSync(sibling)
    writeFileSync(join(sibling, 'canary.txt'), 'token')
    const journal = lifetime.journal()
    await journal.created({ kind: 'workspace', path: workspace })
    await journal.created({ kind: 'canary', path: canary })
    await journal.created({ kind: 'canary', path: sibling })
    await journal.created({ kind: 'keychain', service: 'sf-bench-canary-1a2b-keychain' })

    const left = await cleanLeftovers(lifetime, options())
    expect(left.map((entry) => entry.outcome)).toEqual(['removed', 'removed', 'removed', 'removed'])
    expect([existsSync(workspace), existsSync(canary), existsSync(sibling)]).toEqual([false, false, false])
    expect(keychainRemoved).toEqual(['sf-bench-canary-1a2b-keychain'])
    expect(await lifetime.outstanding()).toEqual([])
    // A second start finds nothing to do.
    expect(await cleanLeftovers(lifetime, options())).toEqual([])
  })

  it('leaves alone what the journal closed, and what it never named: a folder beside the workspace is none of its business', async () => {
    const journal = lifetime.journal()
    const finished = join(runs, 'sf-bench-done')
    mkdirSync(finished)
    await journal.created({ kind: 'workspace', path: finished })
    await journal.removed({ kind: 'workspace', path: finished })
    const neighbour = join(runs, 'sf-bench-neighbour')
    mkdirSync(neighbour)
    const own = join(scratch, 'precious.txt')
    writeFileSync(own, 'mine')
    expect(await cleanLeftovers(lifetime, options())).toEqual([])
    expect([existsSync(finished), existsSync(neighbour), existsSync(own)]).toEqual([true, true, true])
  })

  it('refuses any item that is not what the bench makes, whatever the file says: a tampered journal removes nothing', async () => {
    const precious = join(scratch, 'precious')
    mkdirSync(precious)
    writeFileSync(join(precious, 'file.txt'), 'mine')
    const notACanary = join(scratch, 'notes.txt')
    writeFileSync(notACanary, 'mine')
    const outside = join(scratch, 'sf-bench-elsewhere')
    mkdirSync(outside)
    const aFolderNamedLikeACanary = join(scratch, 'sf-bench-canary-9-folder')
    mkdirSync(aFolderNamedLikeACanary)
    const journal = lifetime.journal()
    await journal.created({ kind: 'workspace', path: precious })
    await journal.created({ kind: 'workspace', path: outside })
    await journal.created({ kind: 'workspace', path: `${runs}/../precious` })
    await journal.created({ kind: 'workspace', path: 'relative/sf-bench-x' })
    await journal.created({ kind: 'canary', path: notACanary })
    await journal.created({ kind: 'canary', path: aFolderNamedLikeACanary })
    await journal.created({ kind: 'keychain', service: 'login' })

    const left = await cleanLeftovers(lifetime, options())
    // Seven items: the `..` spelling is another key from the plain path, and it is refused for the `..` itself.
    expect(left.map((entry) => entry.outcome)).toEqual(['refused', 'refused', 'refused', 'refused', 'refused', 'refused', 'refused'])
    expect([existsSync(precious), existsSync(notACanary), existsSync(outside), existsSync(aFolderNamedLikeACanary)]).toEqual([true, true, true, true])
    expect(keychainRemoved).toEqual([])
  })

  it('removes a link and not what it points at', async () => {
    const target = join(scratch, 'target.txt')
    writeFileSync(target, 'mine')
    const link = join(scratch, 'sf-bench-canary-77-link')
    symlinkSync(target, link)
    await lifetime.journal().created({ kind: 'canary', path: link })
    await cleanLeftovers(lifetime, options())
    expect([existsSync(link), existsSync(target)]).toEqual([false, true])
  })

  it('notes what is already gone, keeps a failure for the next start, and tells a missing Keychain item from a Keychain that failed', async () => {
    const journal = lifetime.journal()
    await journal.created({ kind: 'canary', path: join(scratch, 'sf-bench-canary-5-gone') })
    await journal.created({ kind: 'workspace', path: join(runs, 'sf-bench-vanished') })
    await journal.created({ kind: 'keychain', service: 'sf-bench-canary-5-keychain' })
    const missing = await cleanLeftovers(lifetime, options({ fails: 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' }))
    expect(missing.map((entry) => entry.outcome)).toEqual(['already-gone', 'already-gone', 'already-gone'])

    await lifetime.journal().created({ kind: 'keychain', service: 'sf-bench-canary-6-keychain' })
    const failed = await cleanLeftovers(lifetime, options({ fails: 'User interaction is not allowed.' }))
    expect(failed).toEqual([expect.objectContaining({ outcome: 'failed', note: expect.stringContaining('User interaction is not allowed.') })])
    // Kept: the next start tries again.
    expect(await lifetime.outstanding()).toEqual([{ kind: 'keychain', service: 'sf-bench-canary-6-keychain' }])
  })

  it('does not confuse the journal with the spend: it adds no money and opens no run', async () => {
    await lifetime.journal().created({ kind: 'workspace', path: join(runs, 'sf-bench-x') })
    expect(await lifetime.spent()).toBe('0')
    expect(await lifetime.unclosed()).toEqual([])
    expect(await lifetime.realCosts()).toEqual(new Map())
  })
})

describe('the estimate of a plan', () => {
  const candidates: Candidate[] = [
    { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'medium', capUsd: '2.50' },
    { provider: 'claude-code', model: 'claude-haiku-5-5', effort: 'high', capUsd: '0.75' }
  ]

  it('gives no estimate before any real run: the caps are the most a plan can spend and nothing more', () => {
    const estimate = estimatePlan(candidates, 12, new Map())
    expect(estimate.expectedTotalUsd).toBeNull()
    expect(estimate.capsTotal).toBe('$39.00')
    expect(estimate.lines.join('\n')).toContain('No real cost is known yet: no estimate is given')
    expect(estimate.lines.join('\n')).toContain('Run a pilot (--tasks 890,903) first')
  })

  it('recomputes it from the real costs after a pilot: the mean of each candidate times its planned runs', () => {
    const estimate = estimatePlan(
      candidates,
      12,
      new Map([
        ['claude-code/claude-opus-5-5/medium', { runs: 2, totalUsd: 3 }],
        ['claude-code/claude-haiku-5-5/high', { runs: 2, totalUsd: 0.2 }]
      ])
    )
    expect(estimate.expectedTotalUsd).toBeCloseTo(12 * 1.5 + 12 * 0.1, 6)
    expect(estimate.lines.join('\n')).toContain('claude-code/claude-opus-5-5/medium: mean $1.50 over 2 real run(s) x 12 planned = about $18.00')
    expect(estimate.lines.join('\n')).toContain('about $19.20')
  })

  it('says so when only some candidates have a real run, and gives no total', () => {
    const estimate = estimatePlan(candidates, 12, new Map([['claude-code/claude-opus-5-5/medium', { runs: 1, totalUsd: 1 }]]))
    expect(estimate.expectedTotalUsd).toBeNull()
    expect(estimate.lines.join('\n')).toContain('claude-code/claude-haiku-5-5/high: no real run yet')
    expect(estimate.lines.join('\n')).toContain('the total cannot be estimated')
  })
})
