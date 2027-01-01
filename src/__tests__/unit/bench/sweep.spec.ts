import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { snapshotProcesses, sweepGradingProcesses } from '../../../../tests/bench/sweep'

// #934 — no process may survive a graded command: what was started under the grading folder is killed, and nothing else is.

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const SLEEPER = ['-e', 'setTimeout(() => {}, 120000)']
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 400))

describe('sweeping the processes of a grading folder', () => {
  let scratch: string
  let root: string
  const started: number[] = []
  const start = (cwd: string, env: Record<string, string>, detached = true): number => {
    const child = spawn(process.execPath, SLEEPER, { cwd, env: { PATH: process.env.PATH ?? '', ...env }, detached, stdio: 'ignore' })
    child.unref()
    started.push(child.pid as number)
    return child.pid as number
  }

  beforeEach(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'sf-bench-sweep-')))
    root = join(scratch, 'sf-bench-abc123')
    mkdirSync(join(root, 'work'), { recursive: true })
  })
  afterEach(() => {
    for (const pid of started.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* gone */
      }
    }
    rmSync(scratch, { recursive: true, force: true })
  })

  it('kills a detached process by its marker even when it left the folder, and one by its working directory even when its environment is scrubbed', async () => {
    const marked = start('/', { SF_BENCH_GRADE_ID: 'sf-bench-abc123' })
    const inFolder = start(join(root, 'work'), {})
    await settle()
    expect(alive(marked) && alive(inFolder)).toBe(true)
    const killed = await sweepGradingProcesses({ root, marker: 'SF_BENCH_GRADE_ID=sf-bench-abc123' })
    await settle()
    expect(killed.map((entry) => entry.pid).sort()).toEqual([marked, inFolder].sort())
    expect(alive(marked)).toBe(false)
    expect(alive(inFolder)).toBe(false)
  })

  it('never touches a process of another folder, of another marker, or the bench itself', async () => {
    const other = start('/', { SF_BENCH_GRADE_ID: 'sf-bench-other' })
    const unrelated = start(scratch, {})
    await settle()
    const killed = await sweepGradingProcesses({ root, marker: 'SF_BENCH_GRADE_ID=sf-bench-abc123' })
    expect(killed).toEqual([])
    expect(alive(other)).toBe(true)
    expect(alive(unrelated)).toBe(true)
    expect(alive(process.pid)).toBe(true)
  })

  it('kills the descendants of what it finds, and says what it killed without printing an environment', async () => {
    const parent = spawn(
      process.execPath,
      [
        '-e',
        `const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', env: { PATH: process.env.PATH } }); console.log(c.pid); setTimeout(() => {}, 120000)`
      ],
      { cwd: join(root, 'work'), env: { PATH: process.env.PATH ?? '', SF_BENCH_GRADE_ID: 'sf-bench-abc123', SECRET_TOKEN: 'do-not-print-me' }, stdio: ['ignore', 'pipe', 'ignore'] }
    )
    started.push(parent.pid as number)
    const childPid = await new Promise<number>((resolve) => parent.stdout?.once('data', (chunk: Buffer) => resolve(Number(String(chunk).trim()))))
    started.push(childPid)
    const killed = await sweepGradingProcesses({ root, marker: 'SF_BENCH_GRADE_ID=sf-bench-abc123' })
    await settle()
    expect(killed.map((entry) => entry.pid)).toEqual(expect.arrayContaining([parent.pid as number, childPid]))
    expect(alive(childPid)).toBe(false)
    expect(JSON.stringify(killed)).not.toContain('do-not-print-me')
  })

  // What the sweep may kill is the bench's to say, not the group's: a process group is the unit of a job in a shell, and the shell of the developer
  // that launched the bench is in it. The review of #1544 asked that only the groups the bench created are ever killed whole.
  describe('which groups it kills', () => {
    /** A process that starts others on request, so that the specs can build a family: each line it reads is `<cwd>` and it prints the pid of the child it started there. */
    const FAMILY = [
      "const { spawn } = require('node:child_process')",
      "process.stdin.setEncoding('utf8')",
      "let buffer = ''",
      "process.stdin.on('data', (chunk) => {",
      '  buffer += chunk',
      "  for (let index = buffer.indexOf('\\n'); index >= 0; index = buffer.indexOf('\\n')) {",
      '    const cwd = buffer.slice(0, index)',
      '    buffer = buffer.slice(index + 1)',
      "    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { cwd, env: { PATH: process.env.PATH }, stdio: 'ignore' })",
      "    process.stdout.write(child.pid + '\\n')",
      '  }',
      '})',
      'setTimeout(() => {}, 120000)'
    ].join('\n')

    /** Starts a leader of a group of its own, in `cwd`, that starts children when told to. */
    const leader = (cwd: string): { pid: number; spawnIn: (directory: string) => Promise<number> } => {
      const child = spawn(process.execPath, ['-e', FAMILY], { cwd, env: { PATH: process.env.PATH ?? '' }, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
      child.unref()
      started.push(child.pid as number)
      const waiting: Array<(pid: number) => void> = []
      let buffer = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk
        for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
          const pid = Number(buffer.slice(0, index))
          buffer = buffer.slice(index + 1)
          started.push(pid)
          waiting.shift()?.(pid)
        }
      })
      return {
        pid: child.pid as number,
        spawnIn: (directory) =>
          new Promise<number>((resolve) => {
            waiting.push(resolve)
            child.stdin.write(`${directory}\n`)
          })
      }
    }

    it('kills every member of a group the bench created once one of them is found, even those that are no descendants of it and leave no trace of the folder', async () => {
      const before = await snapshotProcesses()
      // A group born during the command: its leader names nothing, a member works in the folder, a third one has scrubbed everything.
      const group = leader(scratch)
      const inFolder = await group.spawnIn(join(root, 'work'))
      const scrubbed = await group.spawnIn('/')
      await settle()
      expect(alive(group.pid) && alive(inFolder) && alive(scrubbed)).toBe(true)
      const killed = await sweepGradingProcesses({ root, marker: 'SF_BENCH_GRADE_ID=sf-bench-abc123', before })
      await settle()
      expect(killed.map((entry) => entry.pid).sort()).toEqual([group.pid, inFolder, scrubbed].sort())
      expect(alive(group.pid)).toBe(false)
      expect(alive(inFolder)).toBe(false)
      expect(alive(scrubbed)).toBe(false)
    })

    it('never kills a group that holds an ancestor of the bench: it kills the processes it found in it, one by one, and spares the others', async () => {
      // The group of a shell, as the developer has it: the shell (an ancestor of the bench), the bench, a job of the grader, and an editor started from the shell.
      const shell = leader(scratch)
      const bench = await shell.spawnIn(scratch)
      const job = await shell.spawnIn(join(root, 'work'))
      const editor = await shell.spawnIn('/')
      await settle()
      const killed = await sweepGradingProcesses({ root, marker: 'SF_BENCH_GRADE_ID=sf-bench-abc123', self: bench })
      await settle()
      expect(killed.map((entry) => entry.pid)).toEqual([job])
      expect(alive(job)).toBe(false)
      expect(alive(shell.pid)).toBe(true)
      expect(alive(bench)).toBe(true)
      expect(alive(editor)).toBe(true)
    })

    it('never kills a process that was there before the command, nor the group it is in, even when the command started a process of the folder in that group', async () => {
      // A terminal that was open before the grading command, and that the command (a graded run reaching its parent) made start a job in its own group.
      const terminal = leader(scratch)
      await settle()
      const before = await snapshotProcesses()
      const job = await terminal.spawnIn(join(root, 'work'))
      const bystander = await terminal.spawnIn('/')
      await settle()
      const killed = await sweepGradingProcesses({ root, marker: 'SF_BENCH_GRADE_ID=sf-bench-abc123', before })
      await settle()
      expect(killed.map((entry) => entry.pid)).toEqual([job])
      expect(alive(job)).toBe(false)
      expect(alive(terminal.pid)).toBe(true)
      expect(alive(bystander)).toBe(true)
    })

    it('never kills a process that was in the keep list or the group it is in', async () => {
      const kept = leader(scratch)
      const job = await kept.spawnIn(join(root, 'work'))
      const bystander = await kept.spawnIn('/')
      await settle()
      const killed = await sweepGradingProcesses({ root, marker: 'SF_BENCH_GRADE_ID=sf-bench-abc123', keep: [kept.pid] })
      await settle()
      expect(killed.map((entry) => entry.pid)).toEqual([job])
      expect(alive(kept.pid)).toBe(true)
      expect(alive(bystander)).toBe(true)
    })

    it('knows the processes that are there: a snapshot holds this one, and only what is running', async () => {
      const snapshot = await snapshotProcesses()
      expect([...snapshot.born].some((entry) => entry.startsWith(`${process.pid}@`))).toBe(true)
      const later = start(scratch, {}, false)
      expect([...snapshot.born].some((entry) => entry.startsWith(`${later}@`))).toBe(false)
    })
  })
})
