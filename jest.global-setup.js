const { mkdtempSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { delimiter, join } = require('node:path')

const { snapshotCheckout } = require('./jest.checkout-guard')
const { installSharedRefusingGh } = require('./jest.gh-guard')

/**
 * Before any spec runs (#1382): record the tracked files of the checkout, which the global teardown
 * compares, and create the scratch directory the spec files start in (`jest.setup.ts`). The workers
 * start after this hook and inherit its environment, so the `gh` that refuses every call goes first on
 * the PATH here (#1556): a child started without `env` gets this PATH, whatever a spec does to its own.
 */
module.exports = function prepareRun() {
  globalThis.__SF_CHECKOUT_SNAPSHOT__ = snapshotCheckout(__dirname)
  process.env.SF_SPEC_SCRATCH_DIR = mkdtempSync(join(tmpdir(), 'sf-spec-cwd-'))
  process.env.PATH = `${installSharedRefusingGh()}${delimiter}${process.env.PATH ?? ''}`
}
