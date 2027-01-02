import { existsSync } from 'fs'

/**
 * What a spec measures in place of the clock on the wall (#1655): on a loaded machine the same work takes ten times longer on that clock, and a spec that
 * compares it with a limit fails there although the code is right.
 */

/** The processor time, in milliseconds, this process spent on a synchronous piece of work. Waiting for a busy processor is not counted. */
export function cpuMs(work: () => void): number {
  const before = process.cpuUsage()
  work()
  const { user, system } = process.cpuUsage(before)
  return (user + system) / 1000
}

/** The delays that were asked of `setTimeout` while `run` went on. A code that answers at once asks for none, however long the machine takes to run it. */
export async function delaysOf<T>(run: () => Promise<T>): Promise<{ result: T; delays: number[] }> {
  const spy = jest.spyOn(globalThis, 'setTimeout')
  try {
    const result = await run()
    return { result, delays: spy.mock.calls.map(([, delay]) => delay ?? 0) }
  } finally {
    spy.mockRestore()
  }
}

/** Blocks this process, its timers included, until the file is there: a process just started then reaches a point before any limit of the code under test runs. */
export function blockUntilFile(file: string): void {
  const pause = new Int32Array(new SharedArrayBuffer(4))
  const giveUp = Date.now() + 60_000
  while (!existsSync(file)) {
    if (Date.now() > giveUp) throw new Error(`${file} never came`)
    Atomics.wait(pause, 0, 0, 10)
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Waits until the process is gone. One that stays fails the test by its own time limit. */
export async function untilGone(pid: number): Promise<void> {
  while (isAlive(pid)) await new Promise((resolve) => setTimeout(resolve, 20))
}
