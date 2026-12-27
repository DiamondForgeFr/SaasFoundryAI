import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import chalk from 'chalk'

import { runWorkflowCli, seconds, type Outcome } from '../lines/run-workflow-cli'
import { migration006 } from '../migrations/manifest/006-declare-spike-type'
import type { ManifestMigration } from '../migrations/manifest/types'
import { promptWithPrefill } from '../prompts/helpers'
import type { SaaSFoundryManifest } from '../types'
import { installedAdapterPath, installedWorkflowCliPath, templateAdapterPath } from '../utils/board-adapter-contract'
import { SPIKE_ISSUE_TYPE, declaredIssueType, declaresIssueType, hasUnreadableIssueType } from '../workflow/issue-types'

/**
 * The board side of migration 006 (#1533): the project now declares `sf-spike`, and `create-ticket spike` works once the board has the type too.
 *
 * On GitHub an issue type belongs to the organisation, so creating one changes every repository of it, whoever owns them. `sf update` therefore never
 * creates one by itself: it reads what is missing, names the types and the organisation, and asks, with No as the default. A scripted run and a dry run
 * do not call GitHub at all. Whatever happens here, the update is complete and saved: a refusal, a failed read or a failed creation prints the command
 * to run later, and `create-ticket spike` names the same command as long as the type is missing.
 */
export type SpikeTypeBoardStatus =
  /** The board belongs to an organisation: an interactive update reads its types and asks before it creates the missing ones. */
  | 'to-check'
  /** The root of a multirepo project: tickets are opened from its apps, whose own `sf update` declares the type and looks at the board. */
  | 'apps'
  /** The list holds an entry the workflow scripts cannot read, so they refuse it whole. */
  | 'unreadable-list'
  /** `workflow.tool` is github-projects and `workflow.projectUrl` names no board. */
  | 'no-board'
  /** The board is on another host than github.com, which the scripts do not read. */
  | 'unsupported-host'
  /** The board belongs to a personal account, where GitHub has no issue types. */
  | 'no-organisation'
  /** Another ticket tool: `sf update` creates no type there. */
  | 'other-tool'

export interface SpikeTypeReport {
  type: string
  /** Whether the migration adds the entry, or the list already held it. */
  addedToManifest: boolean
  tool: string
  board: SpikeTypeBoardStatus
  organisation?: string
  /** For `apps`: the apps that hold a manifest, from the root. `sf update` has to run in each. */
  apps?: string[]
  /** What creates the type when the update does not: a command that runs from the project root on any machine. */
  command?: string
}

/** The addresses the adapter reads (`load_config` of github-projects-cli.sh), its case included. */
const BOARD_URL = /^https?:\/\/github\.com\/(orgs|users)\/([^/\s]+)\/projects\/[0-9]+/
const URL_HOST = /^https?:\/\/(?:[^/\s@]*@)?([a-z0-9.-]+)/i
const COLORS = ['gray', 'blue', 'green', 'yellow', 'orange', 'red', 'pink', 'purple']

/** One word of a printed command: quoted when the shell would read it as anything else. */
const word = (value: string): string => (/^[A-Za-z0-9_./=:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`)

/** The project's own adapter, which creates every missing type. */
function adapterCommand(): string | undefined {
  const installed = installedAdapterPath('.', 'github-projects')
  return existsSync(installed) ? `${word(installed)} ensure-issue-types` : undefined
}

/** The same creation without the adapter, for `sf-spike` alone and with what the manifest says of it: the REST call of GitHub, which needs `gh` and nothing else. */
function apiCommand(organisation: string, manifest: SaaSFoundryManifest): string {
  const { name, description, color } = declaredIssueType(manifest, SPIKE_ISSUE_TYPE.name) ?? SPIKE_ISSUE_TYPE
  const fields = ['-f', `name=${name}`]
  // A control character would reach the terminal of whoever reads the command
  if (typeof description === 'string' && !/\p{Cc}/u.test(description)) fields.push('-f', `description=${description}`)
  if (typeof color === 'string' && COLORS.includes(color.toLowerCase())) fields.push('-f', `color=${color.toLowerCase()}`)
  return ['gh', 'api', '--method', 'POST', `orgs/${organisation}/issue-types`, ...fields, '-F', 'is_enabled=true'].map(word).join(' ')
}

/**
 * What an update that runs migration 006 has to say of the board. `undefined` when the migration does not run (it already did), when the project
 * declares no `sf-spike` after it (it types no ticket), and when it uses no ticket tool.
 */
export function spikeTypeReport(before: SaaSFoundryManifest, after: SaaSFoundryManifest, applied: readonly ManifestMigration[]): SpikeTypeReport | undefined {
  const tool = after.workflow?.tool
  if (!applied.some((migration) => migration.name === migration006.name) || !declaresIssueType(after, SPIKE_ISSUE_TYPE.name) || !tool || tool === 'none') return undefined
  const report = { type: SPIKE_ISSUE_TYPE.name, addedToManifest: !declaresIssueType(before, SPIKE_ISSUE_TYPE.name), tool }
  if (after.structure === 'multirepo' && !after.projection) {
    const apps = ['api', 'web'].map((app) => `apps/${after.projectName}-${app}`).filter((app) => existsSync(`${app}/.saasfoundry.json`))
    return { ...report, board: 'apps', apps }
  }
  const adapter = tool === 'github-projects' ? adapterCommand() : undefined
  if (hasUnreadableIssueType(after)) return { ...report, board: 'unreadable-list', ...(adapter ? { command: adapter } : {}) }
  if (tool !== 'github-projects') return { ...report, board: 'other-tool' }
  const url = after.workflow?.projectUrl ?? ''
  const [, kind, organisation] = BOARD_URL.exec(url) ?? []
  if (!kind) {
    // Which host is not said: it may be the site of a Jira project, whatever the tool (#1577)
    const host = URL_HOST.exec(url)?.[1].toLowerCase()
    if (host && host !== 'github.com') return { ...report, board: 'unsupported-host' }
    return { ...report, board: 'no-board', ...(adapter ? { command: adapter } : {}) }
  }
  if (kind === 'users') return { ...report, board: 'no-organisation' }
  return { ...report, board: 'to-check', organisation, command: adapter ?? apiCommand(organisation, after) }
}

const say = (line: string): void => console.log(chalk.gray(`  ${line}`))
const warn = (line: string): void => console.log(chalk.yellow(`  ${line}`))

/** Print what a dry run foresees. No call to GitHub. */
export function logSpikeTypeReport(report: SpikeTypeReport): void {
  if (report.addedToManifest) say(`Would add ${report.type} to workflow.issueTypes; every other entry is kept as it is.`)
  if (report.board === 'to-check')
    say(`Would check whether the GitHub organisation '${report.organisation}' has the declared types. An interactive update asks before it creates one; a scripted update creates none.`)
  else logBoardLeftAlone(report)
  console.log()
}

/** Every case where `sf update` does not look at a board, and what is left to do. */
function logBoardLeftAlone(report: SpikeTypeReport): void {
  const { board, command } = report
  if (board === 'apps') {
    warn('This is the root of a multirepo project: tickets are opened from its apps, and each app has its own manifest.')
    if (!report.apps?.length) return warn('No app with a .saasfoundry.json was found under apps/. Run sf update in the checkout of each app: it declares the type there and looks at the board.')
    warn('Run sf update in each app too: it declares the type there and looks at the board.')
    for (const app of report.apps) warn(`  cd ${word(app)} && sf update`)
  }
  if (board === 'unreadable-list') {
    warn('workflow.issueTypes holds an entry that is not an object with a name. The workflow scripts cannot read such a list: create-ticket spike refuses, and the board was not checked.')
    warn(`Write each entry as { "name": "${report.type}", "color": "${SPIKE_ISSUE_TYPE.color}" }${command ? `, then create the missing types with: ${command}` : '.'}`)
  }
  if (board === 'no-board')
    warn(
      `workflow.projectUrl names no GitHub board: the board scripts read https://github.com/orgs/<owner>/projects/<number>.${command ? ` Once it does, create the missing issue types with: ${command}` : ''}`
    )
  if (board === 'unsupported-host') warn('The board of workflow.projectUrl is not on github.com, the only host the board scripts read: create-ticket spike refuses on this board.')
  if (board === 'no-organisation') warn('The board belongs to a personal account, and GitHub has issue types in organisations only: create-ticket spike refuses on this board.')
  if (board === 'other-tool' && report.tool === 'jira')
    warn(
      `sf update creates no issue type in Jira. Run \`sf workflow use <template>\` to choose the Jira type of ${report.type}. The Jira adapter has no spike decision yet, so create-ticket spike refuses there.`
    )
  else if (board === 'other-tool') warn(`sf update creates no ticket type in ${report.tool}: give ${report.type} a type there before you open a spike.`)
}

/** What to run later, when the board was not brought up to date. */
function logBoardCommand(report: SpikeTypeReport): void {
  if (report.board !== 'to-check') logBoardLeftAlone(report)
  else {
    warn(`To create ${report.command?.startsWith('gh ') ? report.type : 'the missing types'}, for the whole organisation '${report.organisation}' (admin:org scope), run:`)
    warn(`  ${report.command}`)
  }
  console.log()
}

/**
 * For an update that saved the migrated manifest and then stopped before the board: the migration does not run again, so no later update would name
 * what is left.
 */
export function logSpikeTypeLeftUndone(report: SpikeTypeReport): void {
  console.log()
  warn(`This update stopped before the board of ${report.type}, which the manifest now declares. A later sf update does not come back to it.`)
  logBoardCommand(report)
}

/** How many of its last lines a failure of the script is reported with. */
const REASON_LINES = 8
/** How long GitHub may take: to read the types, then to create the missing ones. */
export const BOARD_LIMITS = { readMs: 30_000, createMs: 120_000 }

function failureOf(outcome: Outcome, timeoutMs: number): string[] | undefined {
  if (outcome.kind === 'timeout') return [`No answer after ${seconds(timeoutMs)}.`]
  if (outcome.kind === 'error') return [outcome.message]
  if (outcome.code === 0) return undefined
  const lines = outcome.stderr.split('\n').filter((line) => line.trim() !== '')
  return lines.length > 0 ? lines.slice(-REASON_LINES) : [`It exited with ${outcome.code}.`]
}

const WORKFLOW_CLI = installedWorkflowCliPath('.')
/** The three scripts `create-ticket spike` goes through, and what each holds once it knows spikes. A spec checks the scripts this CLI ships against it. */
export const SPIKE_SCRIPTS: ReadonlyArray<{ path: string; knows: RegExp }> = [
  { path: WORKFLOW_CLI, knows: /^create_spike\(\)/m },
  { path: join(dirname(WORKFLOW_CLI), 'ticket-rules.sh'), knows: /^\s*story \| task \| issue \| spike\)/m },
  { path: installedAdapterPath('.', 'github-projects'), knows: /^require_spike_type\(\)/m }
]

/**
 * Whether the project's own scripts can open a spike, said when they cannot. The refresh leaves a script the project edited as it is, and writes the new
 * one beside it: a type created in the organisation would then serve nothing here.
 */
function scriptsKnowSpikes(): boolean {
  if (!existsSync(WORKFLOW_CLI)) {
    warn('The workflow scripts are not installed in this project, so nothing opens a spike here yet, and the board was not checked. sf update --add-modules harness installs them.')
    return false
  }
  const outdated = SPIKE_SCRIPTS.filter(({ path, knows }) => !existsSync(path) || !knows.test(readFileSync(path, 'utf8')))
  if (outdated.length === 0) return true
  warn('The workflow scripts of this project do not know spikes yet: create-ticket spike refuses, and the board was not checked. First bring these up to date:')
  for (const { path } of outdated) {
    const proposal = `${path}.saasfoundry.new`
    warn(existsSync(proposal) ? `  merge ${proposal} into ${path}` : `  ${path}: run sf update again, then merge the ${proposal} it leaves`)
  }
  return false
}

/**
 * Ask, and on Ctrl-C say what is left before the command ends. Inquirer 8 rejects nothing then: it closes the question and sends SIGINT to this very
 * process. The handler lives as long as the question, and passes the signal on, so that the command still ends by it.
 */
export async function askInterruptible<T>(ask: () => Promise<T>, onInterrupt: () => void): Promise<T> {
  const interrupted = (): void => {
    // A signal from elsewhere finds the question still open, and the terminal in raw mode
    if (process.stdin.isRaw) process.stdin.setRawMode(false)
    onInterrupt()
    process.kill(process.pid, 'SIGINT')
  }
  process.once('SIGINT', interrupted)
  // Once the question is closed nothing else keeps the process up until the signal is read: it would end with 0, and in silence
  const awake = setInterval(() => undefined, 1000)
  try {
    return await ask()
  } finally {
    clearInterval(awake)
    process.removeListener('SIGINT', interrupted)
  }
}

export interface BoardStepOptions {
  interactive: boolean
  /** What the update still had to do, said on Ctrl-C after what is left of the board. */
  onInterrupt?: () => void
  limits?: typeof BOARD_LIMITS
}

/**
 * Bring the declared types to the board, for an update that has written the manifest. It runs the adapter this CLI ships, whose commands are known,
 * rather than the project's copy, which may be an edited or an older one. It never throws for the board, nor sets an exit code.
 */
export async function ensureSpikeTypeOnBoard(report: SpikeTypeReport, { interactive, onInterrupt, limits = BOARD_LIMITS }: BoardStepOptions): Promise<void> {
  if (report.addedToManifest) say(`Added ${report.type} to workflow.issueTypes.`)
  if (report.board !== 'to-check' || !scriptsKnowSpikes()) return logBoardCommand(report)
  if (!interactive) {
    warn(`The issue types of the GitHub organisation '${report.organisation}' were not checked: a scripted update creates none.`)
    return logBoardCommand(report)
  }

  const run = (args: string[], timeoutMs: number): Promise<Outcome> =>
    runWorkflowCli(templateAdapterPath('github-projects'), ['ensure-issue-types', ...args], { cwd: process.cwd(), env: process.env, timeoutMs, what: 'the answer of ensure-issue-types' })
  const failed = (what: string, reason: string[]): void => {
    warn(`${what} The rest of the update is not affected.`)
    for (const line of reason) warn(`  ${line}`)
    logBoardCommand(report)
  }
  const ready = (): void => say('An idea can be opened as a ticket with create-ticket spike.\n')

  const read = await run(['--dry-run'], limits.readMs)
  const unread = failureOf(read, limits.readMs)
  if (unread) return failed(`The issue types of '${report.organisation}' could not be read, so none was created.`, unread)
  const missing = [...(read as { stdout: string }).stdout.matchAll(/\[dry-run\] would create: (.+)$/gm)].map((match) => match[1])
  if (missing.length === 0) {
    say(`The GitHub organisation '${report.organisation}' already has every declared issue type.`)
    return ready()
  }

  warn(`The GitHub organisation '${report.organisation}' lacks ${missing.length} issue type(s) this project declares: ${missing.join(', ')}.`)
  warn('An issue type is created for the whole organisation: every repository in it can use it.')
  const { create } = await askInterruptible(
    () => promptWithPrefill<{ create: boolean }>([{ type: 'confirm', name: 'create', message: `Create ${missing.length === 1 ? 'it' : 'them'} in '${report.organisation}' now?`, default: false }]),
    () => {
      logSpikeTypeLeftUndone(report)
      onInterrupt?.()
    }
  )
  if (!create) {
    say('No issue type was created.')
    return logBoardCommand(report)
  }
  const created = await run([], limits.createMs)
  const refused = failureOf(created, limits.createMs)
  if (refused) return failed(`Not every issue type was created in '${report.organisation}'.`, refused)
  console.log(chalk.green(`  Created in '${report.organisation}': ${missing.join(', ')}.`))
  ready()
}
