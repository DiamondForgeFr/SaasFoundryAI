/**
 * Per-project test timeout.
 *
 * Jest's `testTimeout` is a **root-level option only**. A project that declares
 * one gets `Validation Warning: Unknown option "testTimeout"` and silently keeps
 * the 5s default — so a config can look budgeted while none of it applies.
 *
 * That is what happened here: three projects declared `globals: { TEST_TIMEOUT }`,
 * which is a plain global variable Jest never reads as a timeout, and nothing in
 * the codebase read it either. All four projects ran on 5s while the config read
 * as though three of them did not. The `unit` job then went red on unrelated PRs
 * whenever the runner was loaded, because 23 of its specs spawn shells.
 *
 * A setup file is the supported way to vary the timeout per project: each project
 * declares its budget through `globals.TEST_TIMEOUT`, and this applies it. The
 * original intent was right; only the wiring was missing.
 */
import { mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'

import { hermeticPath } from './src/__tests__/helpers/hermetic-path'

// Plain CommonJS: the global setup loads it untransformed.
const { assertNoRefusedGh, installWorkerRefusingGh } = require('./jest.gh-guard.js') as { assertNoRefusedGh: (spec: string) => void; installWorkerRefusingGh: () => string }

/**
 * A hermetic PATH (#1128). Every spec that spreads `process.env` into a child, and every probe that
 * reads `PATH` in-process, used to reach the CLI installed on the machine: a global `saasfoundryai`
 * or `sf` 1.1.0 knows `agents outcome capture` and `status-event`, so the workflow-cli and hook
 * specs ran the developer's real CLI and the capture-probe assertion failed. Each directory that
 * carries one is replaced by a copy without it; `node`, `npm`, `git` and the rest stay. The guard
 * in `src/__tests__/unit/ci/hermetic-path.spec.ts` keeps it that way.
 *
 * It starts with a `gh` that refuses every call (#1556), and a test during which that `gh` was started
 * fails: see `jest.gh-guard.js`. The hook after the last test covers the calls of a `beforeAll`.
 */
installWorkerRefusingGh()
process.env.PATH = hermeticPath(process.env.PATH)
const noRealGh = () => assertNoRefusedGh(relative(__dirname, expect.getState().testPath ?? ''))
afterEach(noRealGh)
afterAll(noRealGh)

/**
 * A spec file starts in a scratch directory of its worker, never in the checkout (#1382).
 *
 * The specs that drive `sf new` and `sf update` move into a temporary project and move back to the
 * directory they started from in their `afterEach`. When one of them timed out under load, Jest ran that
 * `afterEach` while the command was still running, and the rest of the command resolved `.` against the
 * checkout: a local CI run removed the SRS hook from this repository's `.claude/settings.json` that way.
 * Starting from a scratch directory, such a command can only write there. The global setup
 * (`jest.global-setup.js`) creates one directory for the run, which the global teardown removes before
 * it fails the run if a tracked file of the checkout changed anyway; each worker has its own in it.
 */
const scratchCwd = join(process.env.SF_SPEC_SCRATCH_DIR ?? join(tmpdir(), 'sf-spec-cwd'), `worker-${process.pid}`)
mkdirSync(scratchCwd, { recursive: true })
process.chdir(scratchCwd)

const configured = (globalThis as { TEST_TIMEOUT?: number }).TEST_TIMEOUT

if (typeof configured === 'number') {
  jest.setTimeout(configured)
}
