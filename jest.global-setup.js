const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const { snapshotCheckout } = require('./jest.checkout-guard')

/**
 * Before any spec runs (#1382): record the tracked files of the checkout, which the global teardown
 * compares, and create the scratch directory the spec files start in (`jest.setup.ts`). The workers
 * start after this hook and inherit its environment.
 */
module.exports = function prepareRun() {
  globalThis.__SF_CHECKOUT_SNAPSHOT__ = snapshotCheckout(__dirname)
  process.env.SF_SPEC_SCRATCH_DIR = mkdtempSync(join(tmpdir(), 'sf-spec-cwd-'))
}
