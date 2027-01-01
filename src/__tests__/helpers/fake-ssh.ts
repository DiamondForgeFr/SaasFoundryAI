import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

import { sandboxGitEnv } from './pushed-git-sandbox'

/**
 * An `ssh` first on the `PATH` of a child, for the specs that run `sf ci machine analyze` through the compiled CLI (#1420). It is `fake-ssh-script.cjs` behind a
 * two-line shell shim, answering from a state file the spec writes: nothing here reaches a machine, and the real `ssh` is never started. The state file is baked
 * into the shim, because the runner gives `ssh` an environment of its own (`PATH`, `HOME`, `USER`, `LOGNAME`, `SSH_AUTH_SOCK`, `TMPDIR`), in which nothing a spec
 * sets would arrive. The token variables are dropped from the environment of the child, and the developer's SSH configuration is never read: a `HOME` of the
 * spec's own holds none.
 */

const SCRIPT = resolve(__dirname, 'fake-ssh-script.cjs')
const FIXTURES = resolve(__dirname, '..', 'fixtures', 'ci-machines')

export interface FakeSshState {
  /** The folder of `src/__tests__/fixtures/ci-machines/` the machine replays. */
  scenario: string
  /** Every call fails with this on its error stream and the status 255. */
  fail?: string
  /** Written before the first frame and after the last. */
  preamble?: string
  epilogue?: string
  /** Replaces the answer of a probe by id. */
  answers?: Record<string, string>
}

export interface FakeSsh {
  /** The environment of the child: the stand-in first on the `PATH`, a `HOME` with no SSH configuration, and the Git sandbox's own configuration. */
  env: () => NodeJS.ProcessEnv
  /** The arguments of each call it received, in order: what `ssh` would have been given. */
  calls: () => string[][]
}

export function installFakeSsh(dir: string, state: FakeSshState): FakeSsh {
  const bin = join(dir, 'fake-ssh-bin')
  const home = join(dir, 'fake-ssh-home')
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true })
  const stateFile = join(dir, 'fake-ssh-state.json')
  writeFileSync(stateFile, JSON.stringify({ fixtures: FIXTURES, ...state }))
  const shim = join(bin, 'ssh')
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${SCRIPT}" "${stateFile}" "$@"\n`)
  chmodSync(shim, 0o755)
  return {
    env: () => {
      const env = sandboxGitEnv()
      for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'SSH_AUTH_SOCK']) delete env[key]
      return { ...env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, HOME: home, SF_SKILL_NO_WARN: '1' }
    },
    calls: () =>
      existsSync(`${stateFile}.log`)
        ? readFileSync(`${stateFile}.log`, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as string[])
        : []
  }
}
