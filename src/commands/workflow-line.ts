import chalk from 'chalk'

import { GATE_ACTIONS, GATE_TICKET_PATTERN, renderMilestoneGate, runMilestoneGate, type GateAction, type MilestoneGateRun } from '../lines/gate'
import { DEFAULT_MILESTONE_TIMEOUT_MS } from '../lines/milestones'
import { plainText, renderLines } from '../lines/render'
import { readLines } from '../lines/resolve'
import type { SaaSFoundryManifest } from '../types'

/**
 * `sf workflow line list` (#1433, FR-LINES-002): the lines of the project and the order they ship in, printed for a person or
 * as the JSON that MoltenTerm and the guards read (`--json`, `schemas/lines.schema.json`).
 *
 * Exit codes (.claude/docs/exit-codes.md): `0` when the lines were resolved, warnings included; `2` when the report holds an
 * `error` issue (two release lines, two milestones of one version…), with the report still printed, because a caller needs
 * the lines to act on the error; `1` when git cannot be read (not a repository) or the command is misused.
 *
 * `sf workflow line gate` (#1436, FR-LINES-005) asks whether the milestone of a line still holds an open ticket before the line
 * is frozen or released: `0` pass, `2` refused by a rule (open tickets, two open milestones of one version), `1` when it could
 * not tell or the command is misused. It changes nothing, and prints its verdict whatever it is; a misuse prints nothing on stdout.
 */

/** The longest a call to the ticket tool may be given: past it, nothing a person or a tool polls for is worth waiting on. */
export const MAX_TIMEOUT_SECONDS = 600

export const LINE_USAGE = [
  'Usage: sf workflow line list [--json] [--no-network] [--fetch] [--timeout <s>]',
  '',
  '  list         The release line, the working branch, the milestone lines and the streams, in the order they ship in',
  '  --json       Print the report as JSON (schemaVersion 1, schemas/lines.schema.json) instead of a table',
  '  --no-network Do not ask the ticket tool for the milestones: deduce the lines from the branch names, unconfirmed',
  '  --fetch      Run `git fetch --prune origin` first, to see the branches others pushed (never done otherwise)',
  `  --timeout    Seconds each call to the ticket tool may take, 1 to ${MAX_TIMEOUT_SECONDS} (default ${DEFAULT_MILESTONE_TIMEOUT_MS / 1000}); a call that is not done is reported, not waited for`
].join('\n')

export const GATE_USAGE = [
  'Usage: sf workflow line gate <freeze|release> [<version|branch>] [--ticket <id>] [--json] [--timeout <s>]',
  '',
  '  freeze       Before the release branch of a version is cut: its milestone must hold no open ticket',
  '  release      Before a release branch is released: its milestone must hold no open ticket',
  '  <version>    freeze: the version to freeze (1.6.0 or v1.6.0); the active milestone of the working branch when absent',
  '  <branch>     release: the release branch (rc-1.6.0); the release line when absent',
  '  --ticket     The release ticket: open while its line is released, so neither it nor the ticket that holds it is counted',
  '  --json       Print the verdict as JSON (schemaVersion 1, schemas/line-gate.schema.json) instead of text',
  `  --timeout    Seconds each call to the ticket tool may take, 1 to ${MAX_TIMEOUT_SECONDS} (default ${DEFAULT_MILESTONE_TIMEOUT_MS / 1000}); a call that is not done is reported, not waited for`,
  '',
  '  Exit 0: it may go ahead (also for a project whose line is tied to no milestone). Exit 2: it is refused (open tickets, or two open',
  '  milestones for the version). Exit 1: the gate could not tell (not knowing refuses), or the command is misused. It changes nothing.'
].join('\n')

/** What `sf workflow line` and `sf workflow line help` print: every subcommand, the one that lists first. */
export const LINE_HELP = `${LINE_USAGE}\n\n${GATE_USAGE}`

export interface LineListOptions {
  json: boolean
  network: boolean
  fetch: boolean
  timeoutSeconds: number
}

export type ParsedLineArgs = { ok: true; options: LineListOptions } | { ok: false; error: string; usage: boolean }

/** A whole number of seconds from 1 to `MAX_TIMEOUT_SECONDS`, or `null`. */
function parseTimeout(value: string | undefined): number | null {
  if (value === undefined || !/^\d{1,4}$/.test(value)) return null
  const seconds = Number(value)
  return seconds >= 1 && seconds <= MAX_TIMEOUT_SECONDS ? seconds : null
}

/** The arguments after `sf workflow line`: `list` and its options. */
export function parseLineArgs(args: string[]): ParsedLineArgs {
  const [action, ...rest] = args
  if (action !== 'list') return { ok: false, error: `Unknown subcommand for \`sf workflow line\`: ${action}`, usage: true }
  const options: LineListOptions = { json: false, network: true, fetch: false, timeoutSeconds: DEFAULT_MILESTONE_TIMEOUT_MS / 1000 }
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (arg === '--json') options.json = true
    else if (arg === '--no-network') options.network = false
    else if (arg === '--fetch') options.fetch = true
    else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const value = arg === '--timeout' ? rest[index + 1] : arg.slice('--timeout='.length)
      if (arg === '--timeout') index += 1
      const seconds = parseTimeout(value)
      if (seconds === null) {
        return { ok: false, error: `--timeout takes a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}, got ${value === undefined ? 'nothing' : JSON.stringify(value)}.`, usage: false }
      }
      options.timeoutSeconds = seconds
    } else return { ok: false, error: arg.startsWith('-') ? `Unknown option for \`sf workflow line list\`: ${arg}` : `Unexpected argument for \`sf workflow line list\`: ${arg}`, usage: true }
  }
  if (options.fetch && !options.network) return { ok: false, error: '--fetch reaches the network and --no-network forbids it: use one of them.', usage: false }
  return { ok: true, options }
}

export interface LineGateOptions {
  action: GateAction
  target?: string
  releaseTicket?: string
  json: boolean
  timeoutSeconds: number
}

export type ParsedGateArgs = { ok: true; options: LineGateOptions } | { ok: false; error: string; usage: boolean }

/** The arguments after `sf workflow line gate`: the action, then a version or a branch, `--ticket`, `--json` and `--timeout` in any order. */
export function parseGateArgs(args: string[]): ParsedGateArgs {
  const [action, ...rest] = args
  if (action === undefined) return { ok: false, error: `Name what to gate: ${GATE_ACTIONS.join(' or ')}.`, usage: true }
  if (!(GATE_ACTIONS as readonly string[]).includes(action)) return { ok: false, error: `Unknown action for \`sf workflow line gate\`: ${action}`, usage: true }
  const options: LineGateOptions = { action: action as GateAction, json: false, timeoutSeconds: DEFAULT_MILESTONE_TIMEOUT_MS / 1000 }
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (arg === '--json') options.json = true
    else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const value = arg === '--timeout' ? rest[index + 1] : arg.slice('--timeout='.length)
      if (arg === '--timeout') index += 1
      const seconds = parseTimeout(value)
      if (seconds === null) {
        return { ok: false, error: `--timeout takes a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}, got ${value === undefined ? 'nothing' : JSON.stringify(value)}.`, usage: false }
      }
      options.timeoutSeconds = seconds
    } else if (arg === '--ticket' || arg.startsWith('--ticket=')) {
      const value = arg === '--ticket' ? rest[index + 1] : arg.slice('--ticket='.length)
      if (arg === '--ticket') index += 1
      if (value === undefined || !GATE_TICKET_PATTERN.test(value)) {
        return {
          ok: false,
          error: `--ticket takes the identifier of the release ticket (a GitHub number or a Jira key), got ${value === undefined ? 'nothing' : JSON.stringify(value)}.`,
          usage: false
        }
      }
      options.releaseTicket = value
    } else if (arg.startsWith('-')) return { ok: false, error: `Unknown option for \`sf workflow line gate\`: ${arg}`, usage: true }
    else if (options.target !== undefined) return { ok: false, error: `Unexpected argument for \`sf workflow line gate\`: ${arg}`, usage: true }
    else options.target = arg
  }
  return { ok: true, options }
}

/** `sf workflow line gate …`: the verdict is the exit code (0 pass, 2 refused, 1 unknown) and is printed whatever it is. */
async function workflowLineGate(manifest: SaaSFoundryManifest, args: string[], projectRoot: string): Promise<void> {
  const parsed = parseGateArgs(args)
  if (!parsed.ok) {
    console.error(chalk.red(`\n❌ ${plainText(parsed.error)}\n`))
    if (parsed.usage) console.error(`${GATE_USAGE}\n`)
    process.exitCode = 1
    return
  }

  const { options } = parsed
  let run: MilestoneGateRun
  try {
    run = await runMilestoneGate({
      projectRoot,
      manifest,
      action: options.action,
      target: options.target,
      releaseTicket: options.releaseTicket,
      timeoutMs: options.timeoutSeconds * 1000
    })
  } catch (error) {
    run = { ok: false, error: `The gate could not run: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!run.ok) {
    console.error(chalk.red(`\n❌ ${plainText(run.error)}\n`))
    process.exitCode = 1
    return
  }

  const { result } = run
  console.log(options.json ? JSON.stringify(result, null, 2) : renderMilestoneGate(result))
  process.exitCode = result.verdict === 'pass' ? 0 : result.verdict === 'refused' ? 2 : 1
}

/** `sf workflow line <action> …`. Sets `process.exitCode` instead of exiting, so that a large report is written whole. */
export async function workflowLine(manifest: SaaSFoundryManifest, args: string[], projectRoot: string = process.cwd()): Promise<void> {
  if (args.length === 0 || args[0] === 'help') {
    console.log(`\n${LINE_HELP}\n`)
    return
  }
  if (args[0] === 'gate') {
    await workflowLineGate(manifest, args.slice(1), projectRoot)
    return
  }

  const parsed = parseLineArgs(args)
  if (!parsed.ok) {
    // the message can echo an argument, and the arguments are whatever a caller passed
    console.error(chalk.red(`\n❌ ${plainText(parsed.error)}\n`))
    if (parsed.usage) console.error(`${LINE_HELP}\n`)
    process.exitCode = 1
    return
  }

  const { options } = parsed
  let result: Awaited<ReturnType<typeof readLines>>
  try {
    result = await readLines({ projectRoot, manifest, network: options.network, fetch: options.fetch, milestoneTimeoutMs: options.timeoutSeconds * 1000 })
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (!result.ok) {
    console.error(chalk.red(`\n❌ Cannot read the lines: ${plainText(result.error)}\n`))
    process.exitCode = 1
    return
  }

  const { report } = result
  console.log(options.json ? JSON.stringify(report, null, 2) : renderLines(report))
  if (report.issues.some((entry) => entry.severity === 'error')) process.exitCode = 2
}
