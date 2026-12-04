const { rmSync } = require('node:fs')

const { changedCheckoutMessage, changedSince } = require('./jest.checkout-guard')

/**
 * After the last spec (#1382): remove the scratch directory the spec files started in, then fail the run
 * when a spec changed a tracked file of the checkout it ran from. The exit code is set rather than thrown,
 * so Jest still prints its summary; under `--forceExit` Jest exits with its own code, so it throws instead.
 */
module.exports = function finishRun(globalConfig) {
  const scratch = process.env.SF_SPEC_SCRATCH_DIR
  if (scratch) {
    // A run in band leaves the process inside it: step out before removing it.
    process.chdir(__dirname)
    rmSync(scratch, { recursive: true, force: true })
  }

  const snapshot = globalThis.__SF_CHECKOUT_SNAPSHOT__
  const changed = changedSince(snapshot)
  if (changed.length === 0) return
  const message = changedCheckoutMessage(snapshot.root, changed)
  if (globalConfig?.forceExit) throw new Error(message)
  console.error(`\n${message}\n`)
  process.exitCode = 1
}
