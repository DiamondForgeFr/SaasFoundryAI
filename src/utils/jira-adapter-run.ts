import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runWorkflowCli, type Outcome, type RunOptions } from '../lines/run-workflow-cli'
import type { SaaSFoundryManifest } from '../types'
import { templateAdapterPath } from './board-adapter-contract'

/**
 * How `sf workflow use` (#1577) and `sf status` (#1582) read a Jira project, and how `sf workflow use` creates one (#1581): they run the adapter this CLI ships,
 * never a script of the project. The adapter finds the site, the email and the token by itself; the CLI does not read them.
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
/** The adapter builds a project for ten minutes at most, then may have to look for it, remove it and read it again. */
const CREATION_TIMEOUT_MS = 30 * 60_000
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

/** The environment of every run but one: a marker the caller's own environment holds opens nothing. */
const plainEnv = (): NodeJS.ProcessEnv => ({ ...process.env, NO_COLOR: '1', SF_WORKFLOW_ROUTED: '' })

type Launch = Pick<RunOptions, 'timeoutMs' | 'env' | 'signal' | 'onStderr' | 'onSpawn'>

/** Starts the adapter, on the manifest the project has or on a candidate it does not have yet, which is in a folder of its own that is gone when this returns. */
async function launchAdapter(projectRoot: string, args: string[], candidate: JiraCandidate | undefined, launch: Launch, listen: (end: () => void) => NodeJS.SignalsListener): Promise<Outcome> {
  // 0700, and the file 0600
  const folder = candidate && mkdtempSync(join(tmpdir(), 'sf-jira-candidate-'))
  const clean = (): void => {
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true })
  }
  const release = (): void => SIGNALS.forEach((signal) => void process.removeListener(signal, onSignal))
  const onSignal: NodeJS.SignalsListener = listen(() => {
    clean()
    release()
  })
  for (const signal of SIGNALS) process.on(signal, onSignal)
  try {
    const file = folder && join(folder, 'manifest.json')
    if (file !== undefined) writeFileSync(file, JSON.stringify(candidate), { mode: 0o600 })
    return await runWorkflowCli(templateAdapterPath('jira'), file === undefined ? args : [...args, '--manifest', file], { cwd: projectRoot, what: `the answer of ${args[0]}`, ...launch })
  } finally {
    release()
    clean()
  }
}

/** A command of the adapter that only reads. A signal ends it, then the CLI. */
async function read(projectRoot: string, args: string[], candidate: JiraCandidate | undefined, timeoutMs: number, onInterrupt?: () => void): Promise<JiraAdapterRun> {
  const stop = new AbortController()
  const launch = { env: plainEnv(), timeoutMs, signal: stop.signal }
  // No `finally` runs when a signal ends the process: the adapter and the folder go first, then the signal is passed on
  const outcome = await launchAdapter(projectRoot, args, candidate, launch, (end) => (signal) => {
    stop.abort()
    end()
    onInterrupt?.()
    process.kill(process.pid, signal)
  })
  if (outcome.kind === 'timeout') return { ...failed('the Jira adapter did not end in time'), timedOut: true }
  if (outcome.kind === 'error') return failed(`the Jira adapter could not run to its end: ${outcome.message}`)
  const { code, stdout, stderr } = outcome
  if (code === null) return failed('the Jira adapter was stopped before its end')
  return { code: code === 0 || code === 2 ? code : 1, stdout, message: stderr.trim() }
}

const failed = (message: string): JiraAdapterRun => ({ code: 1, stdout: '', message: `Error: ${message}` })

/** Runs the adapter on a candidate manifest the project does not have yet. */
export const runJiraAdapter = (projectRoot: string, command: 'describe' | 'verify', candidate: JiraCandidate, onInterrupt?: () => void): Promise<JiraAdapterRun> =>
  read(projectRoot, [command, '--json'], candidate, TIMEOUT_MS, onInterrupt)

/** Asks the adapter one question about the project as it is on disk, and waits `timeoutMs` at most for the answer: what it started is killed then. */
export const askJiraAdapter = (projectRoot: string, args: string[], timeoutMs: number): Promise<JiraAdapterRun> => read(projectRoot, args, undefined, timeoutMs)

/** The project to create. `account` is the label of the setup account: it is in an argument, and never in the candidate. */
export interface JiraNewProject {
  name: string
  account: string
}

const provisionArgs = ({ name, account }: JiraNewProject, ...flags: string[]): string[] => ['provision', '--name', name, '--account', account, ...flags]

/** Whether the project can be created, which only reads: the calls as a text, or the answer as JSON. */
export const planJiraProject = (projectRoot: string, project: JiraNewProject, candidate: JiraCandidate, form: 'calls' | 'json', onInterrupt?: () => void): Promise<JiraAdapterRun> =>
  read(projectRoot, provisionArgs(project, '--dry-run', ...(form === 'json' ? ['--json'] : [])), candidate, TIMEOUT_MS, onInterrupt)

/** The answer of `provision --json` (.claude/docs/exit-codes.md). */
export interface JiraProvisionReport {
  provisionVersion: 1
  outcome: 'created' | 'removed' | 'left' | 'unknown' | 'nothing' | 'exists'
  project: { id: string; key: string } | null
  statuses: { logical: string; id: string; category: string }[]
  removed: string | null
  left: string | null
  warnings: { name: string; detail: string; remediation: string }[]
}

const OUTCOMES = ['created', 'removed', 'left', 'unknown', 'nothing', 'exists']

export function provisionReport(stdout: string): JiraProvisionReport | undefined {
  try {
    const report = JSON.parse(stdout) as JiraProvisionReport | null
    return report?.provisionVersion === 1 && OUTCOMES.includes(report.outcome) && Array.isArray(report.statuses) && Array.isArray(report.warnings) ? report : undefined
  } catch {
    return undefined
  }
}

export interface JiraCreation {
  outcome: JiraProvisionReport['outcome']
  statuses: JiraProvisionReport['statuses']
  warnings: JiraProvisionReport['warnings']
  /** The exit code of a run that created none: 2 when it was refused, else 1. */
  code: 1 | 2
  /** What the adapter said beside its steps, which `onStep` had already. */
  message: string
}

/** What the adapter prints right before it sends the creation. */
const isStep = (line: string): boolean => line.startsWith('- ') || line.startsWith('Notice: ')
const CREATES = /^- Create project /m

/**
 * Creates the project. To be called only after a person said yes on their terminal: this is the one place that sets the marker of the adapter.
 *
 * It never throws and never ends the process, since a project may be there: whatever the adapter could not say is `unknown`. A first signal is passed to the
 * adapter alone, which lets the answer that is on its way come and says what exists; a second one kills it.
 */
export async function createJiraProject(projectRoot: string, project: JiraNewProject, candidate: JiraCandidate, onStep: (line: string) => void, onWait: () => void): Promise<JiraCreation> {
  const stop = new AbortController()
  let pid: number | undefined
  let interrupted = false
  let said = ''
  let shown = 0
  const step = (chunk: string): void => {
    said += chunk
    for (let end = said.indexOf('\n', shown); end !== -1; end = said.indexOf('\n', shown)) {
      const line = said.slice(shown, end)
      shown = end + 1
      if (isStep(line)) onStep(line)
    }
  }
  const launch = { env: { ...plainEnv(), SF_WORKFLOW_ROUTED: 'provision' }, timeoutMs: CREATION_TIMEOUT_MS, signal: stop.signal, onStderr: step, onSpawn: (started: number) => void (pid = started) }
  const outcome = await launchAdapter(projectRoot, provisionArgs(project, '--json'), candidate, launch, () => () => {
    if (interrupted || pid === undefined) return stop.abort()
    interrupted = true
    onWait()
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // It has just ended: its answer is on its way
    }
  }).catch((error: Error): Outcome => ({ kind: 'error', message: error.message }))

  const rest = said
    .split('\n')
    .filter((line) => !isStep(line))
    .join('\n')
    .trim()
  const nothing = { statuses: [], warnings: [], code: outcome.kind === 'exit' && outcome.code === 2 ? (2 as const) : (1 as const) }
  if (outcome.kind === 'timeout') return { ...nothing, outcome: 'unknown', message: `${rest}\nError: the Jira adapter did not end in time`.trim() }
  if (outcome.kind === 'error') return { ...nothing, outcome: 'unknown', message: `${rest}\nError: the Jira adapter could not run to its end: ${outcome.message}`.trim() }
  const report = provisionReport(outcome.stdout)
  // A whole project is said twice, by the answer and by the exit code
  if (report !== undefined && (report.outcome === 'created') === (outcome.code === 0)) {
    return { ...nothing, outcome: report.outcome, statuses: report.statuses, warnings: report.warnings, message: rest }
  }
  // Without an answer, only a run that never came to the creation is known to have created nothing
  return { ...nothing, outcome: CREATES.test(said) || outcome.code === 0 ? 'unknown' : 'nothing', message: rest || 'Error: the Jira adapter was stopped before its end' }
}
