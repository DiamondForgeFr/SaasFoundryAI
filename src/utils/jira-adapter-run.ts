import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runWorkflowCli } from '../lines/run-workflow-cli'
import type { SaaSFoundryManifest } from '../types'
import { templateAdapterPath } from './board-adapter-contract'

/**
 * How `sf workflow use` (#1577) and `sf status` (#1582) read a Jira project: they run the adapter this CLI ships, never a script of the project. The adapter
 * finds the site, the email and the token by itself; the CLI does not read them.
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
  timedOut?: true
}

/** A wait of the adapter for a rate limit is 60 s at most for each call. */
const TIMEOUT_MS = 10 * 60_000
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

/** Runs the adapter on a candidate manifest the project does not have yet. */
export async function runJiraAdapter(projectRoot: string, command: 'describe' | 'verify', candidate: JiraCandidate, onInterrupt?: () => void): Promise<JiraAdapterRun> {
  // 0700, and the file 0600
  const folder = mkdtempSync(join(tmpdir(), 'sf-jira-candidate-'))
  const clean = (): void => rmSync(folder, { recursive: true, force: true })
  try {
    const file = join(folder, 'manifest.json')
    writeFileSync(file, JSON.stringify(candidate), { mode: 0o600 })
    return await run(projectRoot, [command, '--json', '--manifest', file], TIMEOUT_MS, () => {
      clean()
      onInterrupt?.()
    })
  } finally {
    clean()
  }
}

/** Asks the adapter one question about the project as it is on disk, and waits `timeoutMs` at most for the answer: what it started is killed then. */
export const askJiraAdapter = (projectRoot: string, args: string[], timeoutMs: number): Promise<JiraAdapterRun> => run(projectRoot, args, timeoutMs)

async function run(projectRoot: string, args: string[], timeoutMs: number, onInterrupt?: () => void): Promise<JiraAdapterRun> {
  const stop = new AbortController()
  // No `finally` runs when a signal ends the process: the adapter goes first, then what the caller has to clean, then the signal is passed on
  const interrupted = (signal: NodeJS.Signals): void => {
    stop.abort()
    onInterrupt?.()
    process.kill(process.pid, signal)
  }
  for (const signal of SIGNALS) process.once(signal, interrupted)
  try {
    const outcome = await runWorkflowCli(templateAdapterPath('jira'), args, {
      cwd: projectRoot,
      env: { ...process.env, NO_COLOR: '1' },
      timeoutMs,
      what: `the answer of ${args[0]}`,
      signal: stop.signal
    })
    if (outcome.kind === 'timeout') return { ...failed('the Jira adapter did not end in time'), timedOut: true }
    if (outcome.kind === 'error') return failed(`the Jira adapter could not run to its end: ${outcome.message}`)
    const { code, stdout, stderr } = outcome
    if (code === null) return failed('the Jira adapter was stopped before its end')
    return { code: code === 0 || code === 2 ? code : 1, stdout, message: stderr.trim() }
  } finally {
    for (const signal of SIGNALS) process.removeListener(signal, interrupted)
  }
}

const failed = (message: string): JiraAdapterRun => ({ code: 1, stdout: '', message: `Error: ${message}` })
