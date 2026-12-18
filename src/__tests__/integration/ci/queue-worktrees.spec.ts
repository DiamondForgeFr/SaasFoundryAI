import { spawn, type ChildProcess } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { execFileSync } from '../../helpers/bounded-child'

// #1330 — the queue across real linked worktrees: three `sf ci queue run` processes in three worktrees of one clone never run more
// full suites at once than the limit, and a holder killed with its child frees its slot for the next run.

const CLI = resolve(__dirname, '../../../../bin/sf.js')

const cleanEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, SF_SKILL_NO_WARN: '1', FORCE_COLOR: '0', NO_COLOR: undefined }
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name]
  return env
}

interface Span {
  name: string
  start: number
  end: number
}

describe('sf ci queue across linked worktrees', () => {
  let tmp: string
  let repo: string
  let logs: string
  let fixture: string
  let queueDir: string
  const worktrees: string[] = []

  const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: cleanEnv() }).trim()

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'sf-queue-int-'))
    repo = join(tmp, 'repo')
    logs = join(tmp, 'logs')
    worktrees.length = 0
    mkdirSync(repo)
    mkdirSync(logs)
    git(repo, 'init', '-q')
    git(repo, 'config', 'user.email', 'queue@example.invalid')
    git(repo, 'config', 'user.name', 'queue')
    writeFileSync(join(repo, 'README.md'), 'queue\n')
    git(repo, 'add', 'README.md')
    git(repo, 'commit', '-q', '-m', 'init')
    for (const name of ['wt-a', 'wt-b', 'wt-c']) {
      const path = join(tmp, name)
      git(repo, 'worktree', 'add', '-q', '-b', name, path)
      worktrees.push(path)
    }
    fixture = join(tmp, 'suite.js')
    writeFileSync(
      fixture,
      "const { writeFileSync } = require('fs'); const [name, ms] = process.argv.slice(2); const start = Date.now(); setTimeout(() => { writeFileSync(require('path').join(process.env.SF_QUEUE_LOGS, name + '.json'), JSON.stringify({ name, start, end: Date.now() })) }, Number(ms || 1200))\n"
    )
    queueDir = join(repo, '.git', 'saasfoundry', 'ci-queue')
  })

  afterEach(() => {
    // A run a failed assertion left behind would hold its slot for the next spec: stop every run this spec started.
    for (const child of started) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    started.length = 0
    rmSync(tmp, { recursive: true, force: true })
  })

  const started: ChildProcess[] = []

  const queueRun = (cwd: string, name: string, ms = 1200): ChildProcess => {
    const child = spawn(process.execPath, [CLI, 'ci', 'queue', 'run', '--ticket', name, '--', process.execPath, fixture, name, String(ms)], {
      cwd,
      env: { ...cleanEnv(), SF_QUEUE_LOGS: logs },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    started.push(child)
    return child
  }

  const exited = (child: ChildProcess): Promise<number> => new Promise((resolve) => child.once('exit', (code) => resolve(code ?? 1)))

  const spans = (): Span[] =>
    readdirOrEmpty(logs)
      .map((file) => JSON.parse(readFileSync(join(logs, file), 'utf8')) as Span)
      .sort((a, b) => a.start - b.start)

  const readdirOrEmpty = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : [])

  const maxOverlap = (list: Span[]): number => {
    let max = 0
    for (const span of list) max = Math.max(max, list.filter((other) => other.start <= span.start && other.end > span.start).length)
    return max
  }

  it('runs no more full suites at once than the default limit of one', async () => {
    const runs = worktrees.map((path, index) => queueRun(path, `run-${index}`))
    const codes = await Promise.all(runs.map(exited))
    expect(codes).toEqual([0, 0, 0])
    const list = spans()
    expect(list).toHaveLength(3)
    expect(maxOverlap(list)).toBe(1)
  }, 120_000)

  it('runs no more than the recorded limit of two at once', async () => {
    for (const path of worktrees)
      writeFileSync(
        join(path, '.saasfoundry.json'),
        JSON.stringify({ version: '1.5.0', projectName: 'queue', structure: 'cli', modules: { harness: { version: 6, tests: { maxConcurrentFullRuns: 2 } } } }) + '\n'
      )
    const runs = worktrees.map((path, index) => queueRun(path, `pair-${index}`, 2500))
    const codes = await Promise.all(runs.map(exited))
    expect(codes).toEqual([0, 0, 0])
    const list = spans()
    expect(maxOverlap(list)).toBe(2)
  }, 120_000)

  it('frees the slot of a holder killed with its child, and the next run starts', async () => {
    const holder = queueRun(worktrees[0], 'holder', 600_000)
    const slotPath = join(queueDir, 'slot-0.json')
    const deadline = Date.now() + 20_000
    let childPid: number | undefined
    while (childPid === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      if (existsSync(slotPath)) {
        try {
          childPid = (JSON.parse(readFileSync(slotPath, 'utf8')) as { childPid?: number }).childPid
        } catch {
          childPid = undefined
        }
      }
    }
    expect(childPid).toBeDefined()
    const waiter = queueRun(worktrees[1], 'waiter', 100)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(existsSync(join(logs, 'waiter.json'))).toBe(false)
    process.kill(holder.pid!, 'SIGKILL')
    process.kill(childPid!, 'SIGKILL')
    expect(await exited(waiter)).toBe(0)
    expect(existsSync(join(logs, 'waiter.json'))).toBe(true)
  }, 120_000)
})
