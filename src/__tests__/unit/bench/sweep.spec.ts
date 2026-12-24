import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sweepGradingProcesses } from '../../../../tests/bench/sweep'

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
})
