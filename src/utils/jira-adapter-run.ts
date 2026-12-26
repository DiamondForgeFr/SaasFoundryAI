import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runWorkflowCli } from '../lines/run-workflow-cli'
import type { SaaSFoundryManifest } from '../types'
import { templateAdapterPath } from './board-adapter-contract'

/**
 * How `sf workflow use` reads a Jira project (#1577): it runs the adapter this CLI ships, never a script of the project, on a candidate manifest the project
 * does not have yet. The adapter finds the site, the email and the token by itself; the CLI does not read them.
 */

/** What the adapter reads of a manifest, and nothing else of it: the file must hold no URL an older manifest still has. */
export interface JiraCandidate {
  workflow: Pick<NonNullable<SaaSFoundryManifest['workflow']>, 'tool' | 'ticketKey' | 'statuses' | 'issueTypes' | 'jira'>
  skillsAccounts?: { jira: string }
}

/** `code` is the one the command has to exit with: 2 when Jira or the project said no, 1 when the adapter could not run to its end. */
export interface JiraAdapterRun {
  code: 0 | 1 | 2
  stdout: string
  message: string
}

/** A wait of the adapter for a rate limit is 60 s at most for each call. */
const TIMEOUT_MS = 10 * 60_000
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

export async function runJiraAdapter(projectRoot: string, command: 'describe' | 'verify', candidate: JiraCandidate, onInterrupt?: () => void): Promise<JiraAdapterRun> {
  const stop = new AbortController()
  // 0700, and the file 0600
  const folder = mkdtempSync(join(tmpdir(), 'sf-jira-candidate-'))
  const clean = (): void => rmSync(folder, { recursive: true, force: true })
  // No `finally` runs when a signal ends the process: the adapter and the folder go first, then the signal is passed on
  const interrupted = (signal: NodeJS.Signals): void => {
    stop.abort()
    clean()
    onInterrupt?.()
    process.kill(process.pid, signal)
  }
  for (const signal of SIGNALS) process.once(signal, interrupted)
  try {
    const file = join(folder, 'manifest.json')
    writeFileSync(file, JSON.stringify(candidate), { mode: 0o600 })
    const outcome = await runWorkflowCli(templateAdapterPath('jira'), [command, '--json', '--manifest', file], {
      cwd: projectRoot,
      env: { ...process.env, NO_COLOR: '1' },
      timeoutMs: TIMEOUT_MS,
      what: `the answer of ${command}`,
      signal: stop.signal
    })
    if (outcome.kind === 'timeout') return failed('the Jira adapter did not end in time')
    if (outcome.kind === 'error') return failed(`the Jira adapter could not run to its end: ${outcome.message}`)
    const { code, stdout, stderr } = outcome
    if (code === null) return failed('the Jira adapter was stopped before its end')
    return { code: code === 0 || code === 2 ? code : 1, stdout, message: stderr.trim() }
  } finally {
    for (const signal of SIGNALS) process.removeListener(signal, interrupted)
    clean()
  }
}

const failed = (message: string): JiraAdapterRun => ({ code: 1, stdout: '', message: `Error: ${message}` })
