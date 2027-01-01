/**
 * No spec reaches the real `gh` (#1556).
 *
 * Specs that mocked `execSync` while the code calls `execFileSync`, or that ran a shell script with no
 * stand-in, started the `gh` of whoever ran them, with that person's sign-in. A `gh` that refuses every
 * call now comes first on the PATH, whatever starts it: `execFileSync`, `spawn` or a shell script. A spec
 * that needs `gh` puts its own stand-in before it, as it already did before the real one.
 *
 * The code under test often tolerates a `gh` that fails, so the refusal alone would go unnoticed: each
 * refused call is also written to the log of its Jest worker, and `jest.setup.ts` fails the test that was
 * running when it finds one there.
 *
 * Two copies of the refusing `gh`, because a spec file has two environments. A child started without `env`
 * gets the one of the Jest process, which only the global setup can change: that copy, shared by the
 * workers, finds its log through JEST_WORKER_ID. A child started with `env` gets what the spec built from
 * its own `process.env`, perhaps nothing but the PATH: that copy, one per worker, has its log written in it.
 */
const { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

/** The directory of the run, which the global setup creates and the global teardown removes. */
const scratchDir = () => process.env.SF_SPEC_SCRATCH_DIR ?? join(tmpdir(), 'sf-spec-cwd')
const workerId = () => process.env.JEST_WORKER_ID ?? '1'
const logFile = (id) => join(scratchDir(), `refused-gh-${id}.log`)

/** Writes a `gh` that logs its call and fails, and returns the directory to put on a PATH. Only shell builtins: the PATH of the caller may hold nothing else. */
function installRefusingGh(name, id) {
  const dir = join(scratchDir(), name)
  mkdirSync(dir, { recursive: true })
  const script = [
    '#!/bin/sh',
    `printf 'gh %s (in %s)\\n' "$*" "$PWD" >> "${logFile(id)}"`,
    `echo "gh: refused, a spec must not reach the real gh (#1556): put a stand-in first on the PATH of the child" >&2`,
    'exit 1',
    ''
  ].join('\n')
  // Renamed into place: a child of an earlier spec may be starting it.
  const staging = join(dir, `gh.${process.pid}`)
  writeFileSync(staging, script, { mode: 0o755 })
  renameSync(staging, join(dir, 'gh'))
  return dir
}

/** For the global setup: the copy that the children started without `env` reach. */
const installSharedRefusingGh = () => installRefusingGh('refusing-gh', '${JEST_WORKER_ID:-1}')

/** The directory of the copy of this worker, first on the PATH of its specs. */
const refusingGhDir = () => join(scratchDir(), `refusing-gh-${workerId()}`)
const installWorkerRefusingGh = () => installRefusingGh(`refusing-gh-${workerId()}`, workerId())

/** The calls refused in this worker since the last time they were taken. */
function takeRefusedGhCalls() {
  const file = logFile(workerId())
  let calls
  try {
    calls = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  rmSync(file, { force: true })
  return calls.split('\n').filter(Boolean)
}

/** Fails, naming the spec and the calls, when one was refused. */
function assertNoRefusedGh(spec) {
  const calls = takeRefusedGhCalls()
  if (calls.length === 0) return
  throw new Error(
    [
      `${spec} would have run the real gh, with the sign-in of whoever runs the tests (#1556):`,
      ...calls.map((call) => `  - ${call}`),
      'Give it a stand-in: mock the function that starts gh (execFileSync, spawn...), or put a fake gh first on the PATH of the child.'
    ].join('\n')
  )
}

module.exports = { installSharedRefusingGh, installWorkerRefusingGh, refusingGhDir, takeRefusedGhCalls, assertNoRefusedGh }
