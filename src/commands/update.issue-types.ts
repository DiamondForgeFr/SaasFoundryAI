import { existsSync } from 'node:fs'
import chalk from 'chalk'

import { runWorkflowCli, seconds, type Outcome } from '../lines/run-workflow-cli'
import { migration006 } from '../migrations/manifest/006-declare-spike-type'
import type { ManifestMigration } from '../migrations/manifest/types'
import { promptWithPrefill } from '../prompts/helpers'
import type { SaaSFoundryManifest } from '../types'
import { installedAdapterPath, templateAdapterPath } from '../utils/board-adapter-contract'
import { SPIKE_ISSUE_TYPE, declaresIssueType } from '../workflow/issue-types'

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
  /** `workflow.tool` is github-projects and no board is attached. */
  | 'no-board'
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
  /** What creates the missing types, when the update does not. */
  command?: string
}

const BOARD_URL = /^https?:\/\/github\.com\/(orgs|users)\/([^/\s]+)\/projects\/[0-9]+/

/** The command that creates the missing types, spelled from the project root. */
function ensureCommand(): string {
  const installed = installedAdapterPath('.', 'github-projects')
  return `${existsSync(installed) ? installed : `bash ${templateAdapterPath('github-projects')}`} ensure-issue-types`
}

/**
 * What an update that runs migration 006 has to say of the board. `undefined` when the migration does not run (it already did), when the project
 * declares no `sf-spike` after it (it types no ticket), and when it uses no ticket tool.
 */
export function spikeTypeReport(before: SaaSFoundryManifest, after: SaaSFoundryManifest, applied: readonly ManifestMigration[]): SpikeTypeReport | undefined {
  const tool = after.workflow?.tool
  if (!applied.some((migration) => migration.name === migration006.name) || !declaresIssueType(after, SPIKE_ISSUE_TYPE.name) || !tool || tool === 'none') return undefined
  const report = { type: SPIKE_ISSUE_TYPE.name, addedToManifest: !declaresIssueType(before, SPIKE_ISSUE_TYPE.name), tool }
  if (tool !== 'github-projects') return { ...report, board: 'other-tool' }
  const [, kind, owner] = BOARD_URL.exec(after.workflow?.projectUrl ?? '') ?? []
  if (!kind) return { ...report, board: 'no-board', command: ensureCommand() }
  if (kind === 'users') return { ...report, board: 'no-organisation' }
  return { ...report, board: 'to-check', organisation: owner, command: ensureCommand() }
}

const say = (line: string): void => console.log(chalk.gray(`  ${line}`))
const warn = (line: string): void => console.log(chalk.yellow(`  ${line}`))

/** Print what a dry run foresees. No call to GitHub. */
export function logSpikeTypeReport(report: SpikeTypeReport): void {
  if (report.addedToManifest) say(`Would add ${report.type} to workflow.issueTypes; every other entry is kept as it is.`)
  if (report.board === 'to-check')
    say(`Would check whether the GitHub organisation '${report.organisation}' has the declared types. An interactive update asks before it creates one; a scripted update creates none.`)
  else logBoardWithoutTypes(report)
  console.log()
}

function logBoardWithoutTypes(report: SpikeTypeReport): void {
  if (report.board === 'no-board') warn(`No GitHub board is attached to this project. Once one is, create the missing issue types with: ${report.command}`)
  if (report.board === 'no-organisation') warn(`The board belongs to a personal account, and GitHub has issue types in organisations only: create-ticket spike refuses on this board.`)
  if (report.board === 'other-tool') warn(`sf update creates no ticket type in ${report.tool}: give ${report.type} a type there before you open a spike.`)
}

/** How many of its last lines a failure of the script is reported with. */
const REASON_LINES = 8
const READ_TIMEOUT_MS = 30_000
const CREATE_TIMEOUT_MS = 120_000

function failureOf(outcome: Outcome, timeoutMs: number): string[] | undefined {
  if (outcome.kind === 'timeout') return [`No answer after ${seconds(timeoutMs)}.`]
  if (outcome.kind === 'error') return [outcome.message]
  if (outcome.code === 0) return undefined
  const lines = outcome.stderr.split('\n').filter((line) => line.trim() !== '')
  return lines.length > 0 ? lines.slice(-REASON_LINES) : [`It exited with ${outcome.code}.`]
}

/**
 * Bring the declared types to the board, for an update that has written the manifest. It runs the adapter this CLI ships, whose commands are known,
 * rather than the project's copy, which may be an edited or an older one. It never throws for the board, nor sets an exit code.
 */
export async function ensureSpikeTypeOnBoard(report: SpikeTypeReport, { interactive }: { interactive: boolean }): Promise<void> {
  if (report.addedToManifest) say(`Added ${report.type} to workflow.issueTypes: an idea can be opened as a ticket with create-ticket spike.`)
  if (report.board !== 'to-check') {
    logBoardWithoutTypes(report)
    console.log()
    return
  }

  const later = (): void => {
    warn(`To create the missing types, for the whole organisation '${report.organisation}' (admin:org scope), run:`)
    warn(`  ${report.command}`)
    console.log()
  }
  if (!interactive) {
    warn(`The issue types of the GitHub organisation '${report.organisation}' were not checked: a scripted update creates none.`)
    later()
    return
  }

  const run = (args: string[], timeoutMs: number): Promise<Outcome> =>
    runWorkflowCli(templateAdapterPath('github-projects'), ['ensure-issue-types', ...args], { cwd: process.cwd(), env: process.env, timeoutMs, what: 'the answer of ensure-issue-types' })
  const failed = (what: string, reason: string[]): void => {
    warn(`${what} The rest of the update is not affected.`)
    for (const line of reason) warn(`  ${line}`)
    later()
  }

  const read = await run(['--dry-run'], READ_TIMEOUT_MS)
  const unread = failureOf(read, READ_TIMEOUT_MS)
  if (unread) return failed(`The issue types of '${report.organisation}' could not be read, so none was created.`, unread)
  const missing = [...(read as { stdout: string }).stdout.matchAll(/\[dry-run\] would create: (.+)$/gm)].map((match) => match[1])
  if (missing.length === 0) {
    say(`The GitHub organisation '${report.organisation}' already has every declared issue type.`)
    console.log()
    return
  }

  warn(`The GitHub organisation '${report.organisation}' lacks ${missing.length} issue type(s) this project declares: ${missing.join(', ')}.`)
  warn('An issue type is created for the whole organisation: every repository in it can use it.')
  const { create } = await promptWithPrefill<{ create: boolean }>([
    { type: 'confirm', name: 'create', message: `Create ${missing.length === 1 ? 'it' : 'them'} in '${report.organisation}' now?`, default: false }
  ])
  if (!create) {
    say('No issue type was created.')
    later()
    return
  }
  const created = await run([], CREATE_TIMEOUT_MS)
  const refused = failureOf(created, CREATE_TIMEOUT_MS)
  if (refused) return failed(`Not every issue type was created in '${report.organisation}'.`, refused)
  console.log(chalk.green(`  Created in '${report.organisation}': ${missing.join(', ')}.\n`))
}
