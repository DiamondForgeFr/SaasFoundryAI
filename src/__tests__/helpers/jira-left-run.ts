import type { Sandbox } from './jira-site-stub'

/**
 * The run a test leaves behind when it times out (#1645). Jest does not stop such a test: it starts the next one while the first still waits for its run, and
 * both then write in the same sandbox. The next test fails on requests it never sent, and a loop goes on starting runs.
 *
 * A spec passes each of its runs through `whileTested`, and calls `endLeftRun` after each test. A test that timed out is always waiting for a run: that run is
 * ended, and its promise is rejected, so the test goes no further.
 */
const going = new Map<Sandbox, { left: boolean; ended: Promise<void> }>()

export const LEFT = 'the test of this run is over: it timed out while the run was going on'

/** The result of this run, unless its test ended first. */
export async function whileTested<T>(s: Sandbox, run: Promise<T>): Promise<T> {
  const entry = {
    left: false,
    ended: run.then(
      () => undefined,
      () => undefined
    )
  }
  going.set(s, entry)
  await entry.ended
  going.delete(s)
  if (entry.left) throw new Error(LEFT)
  return run
}

/** Ends the run that is still going on in this sandbox, and waits for its end. Whether there was one: a process it started may outlive it, so the sandbox is then to be replaced. */
export async function endLeftRun(s: Sandbox): Promise<boolean> {
  const entry = going.get(s)
  if (!entry) return false
  entry.left = true
  s.running.end?.('SIGTERM')
  await entry.ended
  return true
}
