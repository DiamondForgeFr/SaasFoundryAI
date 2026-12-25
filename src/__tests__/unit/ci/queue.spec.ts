import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { execFileSync } from '../../helpers/bounded-child'

import {
  appendGreenRun,
  compareInLine,
  describeQueue,
  findGreenRun,
  inferStage,
  queueStatus,
  QueueHost,
  QueueDeps,
  runName,
  runQueued,
  scanSlots,
  SLOT_ENV,
  slotFileName,
  tryAcquire,
  waitKeyOf,
  type QueueContext,
  type QueueStage
} from '../../../ci/queue'

// #1330 — the queue of full test runs: slots, the line, stale entries, the green-run reuse and the wrapper's own rules, on a fake host
// (clock, liveness, machine name) and a real directory, so that `wx` behaves as it does on disk.

const ROOT_MARK = 'sf-queue-root-mark'

interface FakeHost extends QueueHost {
  advance(ms: number): void
  kill(pid: number): void
}

function fakeHost(hostname = 'host-a'): FakeHost {
  let clock = Date.now()
  const dead = new Set<number>()
  return {
    hostname,
    now: () => clock,
    alive: (pid) => pid === process.pid || !dead.has(pid),
    sleep: async (ms) => {
      clock += ms
    },
    random: () => 0,
    advance: (ms) => {
      clock += ms
    },
    kill: (pid) => {
      dead.add(pid)
    }
  }
}

describe('ci queue', () => {
  let tmp: string
  let dir: string
  let root: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), `${ROOT_MARK}-`))
    dir = join(tmp, 'ci-queue')
    root = join(tmp, 'checkout')
    mkdirSync(dir)
    mkdirSync(root)
  })

  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  const ctxFor = (host: QueueHost, options: Partial<QueueContext> = {}): QueueContext => ({
    dir,
    host,
    limit: 1,
    stage: 'suites',
    worktree: 'checkout',
    waitKey: waitKeyOf(root, options.ticket, options.stage ?? 'suites'),
    token: `token-${Math.random().toString(36).slice(2)}`,
    command: ['npm', 'test'],
    ...options
  })

  const writeJson = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value) + '\n')

  it('infers the stage: molten ci run and npm run test:pre-push are local-ci, anything else a suite run', () => {
    expect(inferStage(['molten', 'ci', 'run', 'origin/feature/1-x'])).toBe('local-ci')
    expect(inferStage(['npm', 'run', 'test:pre-push'])).toBe('local-ci')
    expect(inferStage(['npm', 'test'])).toBe('suites')
    expect(inferStage(['npm', 'run', 'test:unit'])).toBe('suites')
  })

  it('orders the line: the stage first, then arrival, then the token', () => {
    const suite = { stage: 'suites' as QueueStage, enqueuedAt: 1, token: 'a' }
    expect(compareInLine({ stage: 'local-ci', enqueuedAt: 9, token: 'z' }, suite)).toBeLessThan(0)
    expect(compareInLine({ stage: 'suites', enqueuedAt: 0, token: 'b' }, suite)).toBeLessThan(0)
    expect(compareInLine({ stage: 'suites', enqueuedAt: 1, token: 'a' }, suite)).toBe(0)
    expect(compareInLine({ stage: 'suites', enqueuedAt: 1, token: 'b' }, suite)).toBeGreaterThan(0)
  })

  it('never grants more slots than the limit, with 20 acquirers against one and two slots', async () => {
    for (const limit of [1, 2]) {
      const host = fakeHost()
      const contexts = Array.from({ length: 20 }, (_, i) => ctxFor(host, { limit, ticket: String(i) }))
      const granted: number[] = []
      for (const ctx of contexts) {
        const attempt = await tryAcquire(ctx)
        if (attempt.slot !== undefined) granted.push(attempt.slot)
        const live = (await scanSlots(dir, host)).length
        expect(live).toBeLessThanOrEqual(limit)
      }
      expect(granted.length).toBe(limit)
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir)
    }
  })

  it('releases a slot only with its own token', async () => {
    const host = fakeHost()
    const holder = ctxFor(host, { ticket: '1' })
    const attempt = await tryAcquire(holder)
    expect(attempt.slot).toBe(0)
    const { releaseSlot } = await import('../../../ci/queue')
    await releaseSlot(join(dir, slotFileName(0)), 'someone-else')
    expect((await scanSlots(dir, host)).length).toBe(1)
    await releaseSlot(join(dir, slotFileName(0)), holder.token)
    expect((await scanSlots(dir, host)).length).toBe(0)
  })

  it('lets the closest-to-ready stage go first: a local-ci run ahead of a suite run in line', async () => {
    const host = fakeHost()
    const holder = ctxFor(host, { ticket: 'holder' })
    expect((await tryAcquire(holder)).slot).toBe(0)
    const suite = ctxFor(host, { ticket: 'suite', stage: 'suites' })
    host.advance(1_000)
    const local = ctxFor(host, { ticket: 'local', stage: 'local-ci' })
    expect((await tryAcquire(suite)).slot).toBeUndefined()
    host.advance(1_000)
    expect((await tryAcquire(local)).slot).toBeUndefined()
    const { releaseSlot } = await import('../../../ci/queue')
    await releaseSlot(join(dir, slotFileName(0)), holder.token)
    // The suite run arrived first but the local-ci run is ahead of it: the suite run waits.
    expect((await tryAcquire(suite)).slot).toBeUndefined()
    expect((await tryAcquire(local)).slot).toBe(0)
  })

  it('reports the place in line and who holds the slots', async () => {
    const host = fakeHost()
    await tryAcquire(ctxFor(host, { ticket: '1438' }))
    const attempt = await tryAcquire(ctxFor(host, { ticket: '1330' }))
    expect(attempt.slot).toBeUndefined()
    expect(describeQueue({ position: attempt.position!, queued: attempt.queued!, holders: attempt.holders! }, host.now())).toBe('1st of 1; held by #1438 (suites, 0 min)')
  })

  // #1575: a key is shown as it is; anything else keeps the # it always had, and a run with no ticket is its worktree
  it.each<[string | undefined, string]>([
    ['1438', '#1438'],
    ['PROJ-1438', 'PROJ-1438'],
    ['proj-1438', '#proj-1438'],
    ['PROJ-01', '#PROJ-01'],
    ['holder', '#holder'],
    ['', 'checkout'],
    [undefined, 'checkout']
  ])('names a run of ticket %j %s, where the slots are described and alone', (ticket, name) => {
    expect(runName({ ticket, worktree: 'checkout' })).toBe(name)
    const holder = { ticket, worktree: 'checkout', stage: 'suites', startedAt: 0 } as never
    expect(describeQueue({ position: 1, queued: 1, holders: [holder] }, 0)).toBe(`1st of 1; held by ${name} (suites, 0 min)`)
  })

  it('frees a slot whose wrapper and child are both dead, and keeps one whose child lives', async () => {
    const host = fakeHost()
    const base = { v: 1, host: 'host-a', stage: 'suites', command: ['npm', 'test'], startedAt: host.now(), worktree: 'other' }
    host.kill(900001)
    host.kill(900002)
    writeJson(slotFileName(0), { ...base, token: 'dead', pid: 900001, childPid: 900002 })
    expect((await scanSlots(dir, host)).length).toBe(0)
    host.kill(900003)
    writeJson(slotFileName(0), { ...base, token: 'killed-wrapper', pid: 900003, childPid: process.pid })
    expect((await scanSlots(dir, host)).length).toBe(1)
  })

  it('keeps a same-host slot on age below 12 hours, and frees it past 12 hours', async () => {
    const host = fakeHost()
    writeJson(slotFileName(0), { v: 1, token: 't', pid: process.pid, host: 'host-a', stage: 'suites', command: [], startedAt: host.now(), worktree: 'w' })
    host.advance(11 * 3600_000)
    expect((await scanSlots(dir, host)).length).toBe(1)
    host.advance(2 * 3600_000)
    expect((await scanSlots(dir, host)).length).toBe(0)
  })

  it('frees another machine’s slot only after ten minutes without a heartbeat', async () => {
    const host = fakeHost('host-b')
    const file = join(dir, slotFileName(0))
    writeJson(slotFileName(0), { v: 1, token: 't', pid: 4242, host: 'host-a', stage: 'suites', command: [], startedAt: host.now(), worktree: 'w' })
    const fresh = new Date()
    utimesSync(file, fresh, fresh)
    expect((await scanSlots(dir, host)).length).toBe(1)
    host.advance(11 * 60_000)
    expect((await scanSlots(dir, host)).length).toBe(0)
  })

  it('never reads an empty or corrupt slot as free: it is kept for a grace, then freed', async () => {
    const host = fakeHost()
    writeFileSync(join(dir, slotFileName(0)), '')
    expect((await scanSlots(dir, host)).length).toBe(1)
    host.advance(31_000)
    expect((await scanSlots(dir, host)).length).toBe(0)
  })

  it('takes a slot only on the limit it reads now, so that a lowered limit keeps running slots and gives none above it', async () => {
    const host = fakeHost()
    writeJson(slotFileName(1), { v: 1, token: 'running', pid: process.pid, host: 'host-a', stage: 'suites', command: [], startedAt: host.now(), worktree: 'w' })
    const attempt = await tryAcquire(ctxFor(host, { limit: 1, ticket: 'x' }))
    expect(attempt.slot).toBeUndefined()
    expect(attempt.holders!.length).toBe(1)
  })

  it('runs a command with its exit code, and releases the slot afterwards', async () => {
    const host = fakeHost()
    const deps: QueueDeps = { host, dir, limit: 1, env: {}, git: async () => undefined, out: () => undefined, err: () => undefined }
    const code = await runQueued({ root, command: [process.execPath, '-e', 'process.exit(3)'], noReuse: true }, deps)
    expect(code).toBe(3)
    expect(readdirSync(dir).filter((name) => name.startsWith('slot-'))).toEqual([])
  })

  it('runs a nested command at once when its parent run holds a live slot', async () => {
    const host = fakeHost()
    const holder = ctxFor(host, { ticket: 'parent' })
    expect((await tryAcquire(holder)).slot).toBe(0)
    const deps: QueueDeps = { host, dir, limit: 1, env: { [SLOT_ENV]: holder.token }, git: async () => undefined, out: () => undefined, err: () => undefined }
    expect(await runQueued({ root, command: [process.execPath, '-e', 'process.exit(0)'], noReuse: true }, deps)).toBe(0)
  })

  it('exits busy with --no-wait, keeps the place in line for the lease, and a retry keeps it', async () => {
    const host = fakeHost()
    await tryAcquire(ctxFor(host, { ticket: 'holder' }))
    const deps: QueueDeps = { host, dir, limit: 1, env: {}, git: async () => undefined, out: () => undefined, err: () => undefined }
    const waitFile = join(dir, `wait-${waitKeyOf(root, '7', 'suites')}.json`)
    await expect(runQueued({ root, command: [process.execPath, '-e', ''], ticket: '7', noWait: true, noReuse: true }, deps)).rejects.toMatchObject({ exitCode: 75 })
    // The first attempt's process is gone: its place is kept by the lease alone.
    const first = JSON.parse(readFileSync(waitFile, 'utf8')) as { enqueuedAt: number; pid: number; leaseUntil: number }
    host.kill(900010)
    writeJson(`wait-${waitKeyOf(root, '7', 'suites')}.json`, { ...first, pid: 900010 })
    host.advance(60_000)
    await expect(runQueued({ root, command: [process.execPath, '-e', ''], ticket: '7', noWait: true, noReuse: true }, deps)).rejects.toMatchObject({ exitCode: 75 })
    const retried = JSON.parse(readFileSync(waitFile, 'utf8')) as { enqueuedAt: number }
    expect(retried.enqueuedAt).toBe(first.enqueuedAt)
  })

  it('does not write the absolute path of the checkout anywhere under the queue', async () => {
    const host = fakeHost()
    const deps: QueueDeps = { host, dir, limit: 1, env: {}, git: async () => undefined, out: () => undefined, err: () => undefined }
    await runQueued({ root, command: [process.execPath, '-e', ''], ticket: '1330', noReuse: true }, deps)
    await tryAcquire(ctxFor(host, { ticket: 'other' }))
    for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name), 'utf8')).not.toContain(root)
  })

  it('shows the queue state in order', async () => {
    const host = fakeHost()
    await tryAcquire(ctxFor(host, { ticket: '1438' }))
    await tryAcquire(ctxFor(host, { ticket: '1330' }))
    const view = await queueStatus(dir, host, 1, 'default', [])
    expect(view.holders.map((holder) => holder.ticket)).toEqual(['1438'])
    expect(view.waiters.map((waiter) => [waiter.position, waiter.ticket])).toEqual([[1, '1330']])
  })

  describe('green runs on the same clean tree', () => {
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, GIT_DIR: undefined } as NodeJS.ProcessEnv })

    beforeEach(() => {
      git('init', '-q')
      git('config', 'user.email', 'queue@example.invalid')
      git('config', 'user.name', 'queue')
      writeFileSync(join(root, 'a.txt'), 'a\n')
      git('add', 'a.txt')
      git('commit', '-q', '-m', 'init')
    })

    const gitRunner = async (cwd: string, args: string[]): Promise<string | undefined> => {
      try {
        return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
      } catch {
        return undefined
      }
    }

    const deps = (host: QueueHost, out: string[]): QueueDeps => ({ host, dir, limit: 1, env: {}, git: gitRunner, out: (text) => out.push(text), err: () => undefined })

    it('records a green run on a clean tree, reuses it on the same tree, and reruns after a change', async () => {
      const host = fakeHost()
      const command = [process.execPath, '-e', '']
      const out: string[] = []
      expect(await runQueued({ root, command }, deps(host, out))).toBe(0)
      expect(out).toEqual([])
      const reused: string[] = []
      expect(await runQueued({ root, command }, deps(host, reused))).toBe(0)
      expect(reused[0]).toMatch(/^reused: green on [0-9a-f]{40} \(same tree\)/)
      writeFileSync(join(root, 'b.txt'), 'untracked\n')
      const rerun: string[] = []
      expect(await runQueued({ root, command }, deps(host, rerun))).toBe(0)
      expect(rerun).toEqual([])
    })

    it('does not reuse a red run, another command, or a run with --no-reuse', async () => {
      const host = fakeHost()
      const red = [process.execPath, '-e', 'process.exit(1)']
      await runQueued({ root, command: red }, deps(host, []))
      expect(await findGreenRun(dir, git('rev-parse', 'HEAD^{tree}').trim(), red)).toBeUndefined()
      const green = [process.execPath, '-e', '']
      await runQueued({ root, command: green }, deps(host, []))
      const again: string[] = []
      await runQueued({ root, command: green, noReuse: true }, deps(host, again))
      expect(again).toEqual([])
      const other: string[] = []
      await runQueued({ root, command: [process.execPath, '-e', 'process.exit(0)'] }, deps(host, other))
      expect(other).toEqual([])
    })

    it('does not record a run that dirties the tree before it ends', async () => {
      const host = fakeHost()
      const command = [process.execPath, '-e', "require('fs').writeFileSync('new.txt', 'x')"]
      await runQueued({ root, command }, deps(host, []))
      expect(await findGreenRun(dir, git('rev-parse', 'HEAD^{tree}').trim(), command)).toBeUndefined()
    })

    it('keeps the record file capped: the oldest records go first', async () => {
      const tree = git('rev-parse', 'HEAD^{tree}').trim()
      const head = git('rev-parse', 'HEAD').trim()
      for (let i = 0; i < 400; i++) await appendGreenRun(dir, { v: 1, tree, head, command: ['npm', 'test', `${i}`, 'x'.repeat(200)], stage: 'suites', exit: 0, finishedAt: 'now', durationMs: 1 })
      expect(readFileSync(join(dir, 'runs.jsonl'), 'utf8').length).toBeLessThanOrEqual(64 * 1024)
      expect(await findGreenRun(dir, tree, ['npm', 'test', '399', 'x'.repeat(200)])).toBeDefined()
      expect(await findGreenRun(dir, tree, ['npm', 'test', '0', 'x'.repeat(200)])).toBeUndefined()
    })
  })

  it('refuses an empty command', async () => {
    const deps: QueueDeps = { host: fakeHost(), dir, limit: 1, env: {}, git: async () => undefined, out: () => undefined, err: () => undefined }
    await expect(runQueued({ root, command: [] }, deps)).rejects.toThrow('no command to run')
  })
})
