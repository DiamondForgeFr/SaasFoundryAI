import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

import { sandboxGitEnv } from './pushed-git-sandbox'

/**
 * A `gh` first on the `PATH` of a child, for the specs that run `sf ci report` through the compiled CLI (#1424). It is `fake-gh-script.cjs` behind a
 * two-line shell shim, answering from a state file the spec writes: nothing here reaches GitHub, and the real `gh` is never started. The token variables
 * are dropped from the environment of the child, so that a real `gh` reached by mistake would fail to authenticate instead of reading a repository.
 */

const SCRIPT = resolve(__dirname, 'fake-gh-script.cjs')

export interface FakeGhState {
  /** Every call fails with this on its standard error. */
  fail?: string
  /** The body of each page of a route (`repos/o/r/actions/runs`), or one `body` for a route with no pages. */
  routes?: Record<string, { pages: unknown[] } | { body: unknown }>
}

export interface FakeGh {
  /** The environment of the child: the stand-in first on the `PATH`, and the Git sandbox's own configuration. */
  env: () => NodeJS.ProcessEnv
  /** The endpoints it was asked, in order. */
  calls: () => string[]
}

export function installFakeGh(dir: string, state: FakeGhState): FakeGh {
  const bin = join(dir, 'fake-gh-bin')
  mkdirSync(bin, { recursive: true })
  const shim = join(bin, 'gh')
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${SCRIPT}" "$@"\n`)
  chmodSync(shim, 0o755)
  const stateFile = join(dir, 'fake-gh-state.json')
  writeFileSync(stateFile, JSON.stringify(state))
  return {
    env: () => {
      const env = sandboxGitEnv()
      for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_HOST']) delete env[key]
      return { ...env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, FAKE_GH_STATE: stateFile, GH_CONFIG_DIR: join(dir, 'gh-config'), SF_SKILL_NO_WARN: '1' }
    },
    calls: () => (existsSync(`${stateFile}.log`) ? readFileSync(`${stateFile}.log`, 'utf8').split('\n').filter(Boolean) : [])
  }
}
