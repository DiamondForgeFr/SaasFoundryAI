import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { execFileSync } from './bounded-child'
import { sandboxGitEnv } from './pushed-git-sandbox'

/**
 * A project to run `sf ci report` in (#1424): a Git checkout whose `origin` is a GitHub URL (so that the owner and the repository are read, while
 * nothing is ever pushed or fetched) and whose `.saasfoundry.json` declares the machines the spec needs. No real `gh` is reached from it: the specs
 * give the report a forge of their own, or put a stand-in first on the `PATH`.
 */

export const REPORT_ORIGIN = 'https://github.com/example/project.git'

/**
 * Withdraws every `GIT_*` variable from this process, and returns what puts them back. A spec that runs inside a commit hook inherits `GIT_INDEX_FILE`
 * and its kin from the real repository, and the code under test starts `git` with the environment it has: left in place, the sandbox's `git` could read
 * the repository of the checkout instead of its own.
 */
export function withoutGitEnv(): () => void {
  const saved = Object.entries(process.env).filter(([key]) => key.startsWith('GIT_'))
  for (const [key] of saved) delete process.env[key]
  return () => {
    for (const [key, value] of saved) process.env[key] = value
  }
}

export interface ReportSandbox {
  root: string
  /** The Git directory of the clone, where the journal of an executor lives. */
  gitDir: string
  cleanup: () => void
}

export function reportSandbox(ci: Record<string, unknown> | undefined, origin: string | null = REPORT_ORIGIN): ReportSandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sf-ci-report-')))
  const env = sandboxGitEnv()
  execFileSync('git', ['init', '-q'], { cwd: root, env })
  if (origin !== null) execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: root, env })
  writeFileSync(
    join(root, '.saasfoundry.json'),
    `${JSON.stringify({ version: '1.0.0', generatedAt: '2026-01-01T00:00:00.000Z', structure: 'cli', projectName: 'external', manifestVersion: 5, ...(ci === undefined ? {} : { ci }) }, null, 2)}\n`
  )
  return { root, gitDir: join(root, '.git'), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

/** Two machines: one a self-hosted runner under its label, one driven by an executor, with what each commits. */
export const MACHINES_CI = {
  resources: {
    github: {},
    local: {},
    machines: [
      {
        label: 'mac-mini',
        platform: 'macos',
        arch: 'arm64',
        trusted: true,
        via: 'runner',
        commitment: { maxCores: 4, windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '20:00', to: '07:00' }] }
      },
      { label: 'builder', platform: 'linux', trusted: false }
    ]
  }
}
