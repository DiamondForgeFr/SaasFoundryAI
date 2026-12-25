import chalk from 'chalk'

import { streamLabelError, type LineCreateRequest } from '../lines/create'
import { runLineCreate } from '../lines/create-run'
import { GATE_ACTIONS, GATE_TICKET_PATTERN, renderMilestoneGate, runMilestoneGate, type GateAction, type MilestoneGateRun } from '../lines/gate'
import { DEFAULT_MILESTONE_TIMEOUT_MS } from '../lines/milestones'
import type { LineLandRequest } from '../lines/land'
import { runLineLand } from '../lines/land-run'
import { lineTicketPattern } from '../lines/move'
import { runLineMove } from '../lines/move-run'
import { plainText, renderLines } from '../lines/render'
import { readLines } from '../lines/resolve'
import { isPlainBranchName } from '../lines/rewrite'
import { STREAM_NAME_PATTERN } from '../lines/settings'
import { runLineSync } from '../lines/sync-run'
import { parseVersionTitle } from '../lines/version'
import type { SaaSFoundryManifest } from '../types'
import { expectedForm, readTicketKey, type TicketKeyStyle } from '../workflow/ticket-key'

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
 *
 * `sf workflow line create` (#1437, FR-LINES-006) cuts a milestone line, a stream line or the release line on origin, protects it and,
 * for a stream, labels it and declares it in the manifest: `0` when the line exists as required, `2` when a rule refused it and nothing
 * changed, `1` for a misuse, an unknown, or a step that failed after another succeeded (every step is idempotent, a rerun finishes).
 *
 * `sf workflow line sync` (#1438, FR-LINES-007) brings each line onto the line before it, nearest first, and the open ticket branches along with
 * it: `0` when every line is current, `2` when a rule refused it or a conflict stopped the cascade (what was pushed before it stays, a rerun
 * goes on), `1` for a misuse, an unknown, or a step that failed. It prints its plan before it acts, and `--dry-run` stops there.
 *
 * `sf workflow line move` (#1439, FR-LINES-008) moves a ticket to the milestone of another line, and its work with it: an open pull request is retargeted, work that was
 * merged on a later line is applied again on the earlier one, work that would ship earlier than its milestone is refused. `0` when the ticket is in the milestone and its
 * work is on its way to the line, `2` when a rule refused it and nothing was changed, `1` for a misuse, an unknown, or a step that failed (every step is idempotent, a rerun finishes).
 *
 * `sf workflow line land` (#1440, FR-LINES-009) brings a milestone line, or a stream, onto the working branch once the milestone before it has shipped: it brings the
 * line current, opens a draft landing pull request and stops (it never merges); run again after the developer merged it, it retargets the pull requests that still
 * go into the line and deletes the line. `0` when the pull request waits for the merge or the line landed, `2` when a rule refused it and nothing was changed, `1` for
 * a misuse, an unknown, a conflict of the final update, or a step that failed (a rerun finishes the rest).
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

export const CREATE_USAGE = [
  'Usage: sf workflow line create --milestone <version> [--dry-run] [--timeout <s>]',
  '       sf workflow line create --stream <name> [--label <label>] [--dry-run] [--timeout <s>]',
  '       sf workflow line create --freeze [<version>] [--ticket <id>] [--dry-run] [--timeout <s>]',
  '',
  '  --milestone  Cut the milestone line of a version (milestone/<version>) from the line before it in release order, else from the working branch',
  '  --stream     Cut the line of a stream (stream/<name>) from the working branch, create its label and declare it in workflow.lines.streams',
  '  --freeze     Cut the release line (rc-<version>) from the working branch, only once the milestone gate passes (nothing is cut otherwise)',
  '  <version>    --freeze: the version to freeze (1.6.0 or v1.6.0); the active milestone of the working branch when absent',
  '  --ticket     --freeze: the release ticket, open inside its own milestone, so that neither it nor what holds it keeps the gate from passing',
  '  --label      --stream: the label the tickets of the stream carry (default stream:<name>); the manifest records it, and base-branch matches it',
  '  --dry-run    Read everything and print the plan: nothing is pushed, protected, labelled or written',
  `  --timeout    Seconds each call to the ticket tool and to the GitHub API may take, 1 to ${MAX_TIMEOUT_SECONDS} (default ${DEFAULT_MILESTONE_TIMEOUT_MS / 1000}, and 30 for the GitHub API that reads and writes the rulesets); a call that is not done is reported, not waited for.`,
  '               It does not bound git: a fetch and a push have a bound of their own (120 s)',
  '',
  '  Exit 0: the line exists on origin with the protection it needs. Exit 2: a rule refused it and nothing was changed (the gate, a version that',
  '  is not after the active one, a line that is already open). Exit 1: misuse, it could not tell, or a step failed after another succeeded:',
  '  the report says what is in place, and a rerun finishes the rest (every step is idempotent).'
].join('\n')

export const SYNC_USAGE = [
  'Usage: sf workflow line sync [--dry-run] [--timeout <s>]',
  '',
  '  sync         Bring each milestone and stream line onto the line before it, nearest first (milestone +1 onto the working branch, milestone +2 onto',
  '               milestone +1, each stream onto the working branch), and the open ticket branches along with their line.',
  '               workflow.lines.sync says how: rebase (default) or merge',
  '  --dry-run    Read everything and print the plan: nothing is rebased, merged or pushed',
  `  --timeout    Seconds each call to the ticket tool and to the GitHub API may take, 1 to ${MAX_TIMEOUT_SECONDS} (default ${DEFAULT_MILESTONE_TIMEOUT_MS / 1000}, and 30 for the GitHub API that reads the rulesets); a call that is not done is reported, not waited for.`,
  '               It does not bound git: a fetch and a push have a bound of their own (120 s), a rebase 10 minutes',
  '',
  '  The release line and the working branch are never written. A rebased line is pushed with an explicit --force-with-lease, never --force,',
  '  from a scratch repository: this checkout, its branch and its local branches are not touched. The commits it replays are not signed.',
  '  Exit 0: every line is current, or the plan was printed (--dry-run). Exit 2: a rule refused it, a conflict stopped the cascade at one line (what was pushed',
  '  before stays; fix it, run the command again), or a ticket branch conflicted and was left for you. Exit 1: misuse, it could not tell, or a step failed (a rerun continues).'
].join('\n')

export const MOVE_USAGE = [
  'Usage: sf workflow line move <ticket> <milestone> [--dry-run] [--timeout <s>]',
  '',
  '  <ticket>     The ticket to move: the number of a GitHub issue, or a key such as PROJ-12',
  '  <milestone>  The version of the open milestone it goes to (1.8.0 or v1.8.0); its line is where the work of the ticket goes',
  '  --dry-run    Read everything and print the plan: nothing is retargeted, pushed, opened or written (the cherry-pick is tried in a scratch repository, and thrown away)',
  `  --timeout    Seconds each call to the ticket tool may take, 1 to ${MAX_TIMEOUT_SECONDS} (default ${DEFAULT_MILESTONE_TIMEOUT_MS / 1000}); a call that is not done is reported, not waited for.`,
  '               It does not bound git: a fetch and a push have a bound of their own (120 s)',
  '',
  '  An open pull request is retargeted to the line of the milestone when the pull request there shows the commits of the ticket only. Work that was merged',
  '  on a later line is cherry-picked onto a new branch of the earlier one, with a new draft pull request. Work that would ship earlier than its milestone',
  '  is refused. The command never rewrites a branch: a rebase that a move needs is printed for you to run.',
  '  Exit 0: the ticket is in the milestone and its work is on its way to the line (moved now, or already). Exit 2: a rule refused it and nothing was',
  '  changed. Exit 1: misuse, it could not tell, or a step failed after another succeeded: the report says what is in place, and a rerun finishes the rest.'
].join('\n')

export const LAND_USAGE = [
  'Usage: sf workflow line land <version|branch> [--ticket <id>] [--dry-run] [--timeout <s>]',
  '       sf workflow line land --stream <name> [--ticket <id>] [--dry-run] [--timeout <s>]',
  '',
  '  <version>    The milestone line to land (1.7.0, v1.7.0 or milestone/1.7.0): refused until every milestone before it has shipped and no release line is open',
  '  --stream     The stream to bring back onto the working branch, the same way (a stream is outside the release order)',
  '  --ticket     Names a ticket in the title of the landing pull request (chore(#<id>): land ...); none is required',
  '  --dry-run    Read everything and print the plan: nothing is rebased, pushed, opened, retargeted or deleted',
  `  --timeout    Seconds each call to the ticket tool and to the GitHub API may take, 1 to ${MAX_TIMEOUT_SECONDS} (default ${DEFAULT_MILESTONE_TIMEOUT_MS / 1000}, and 30 for the GitHub API); a call that is not done is reported, not waited for.`,
  '               It does not bound git: a fetch and a push have a bound of their own (120 s), a rebase 10 minutes',
  '',
  '  The command never merges and never writes the working branch, which a pull request protects. Run it, merge the landing pull request it opens (a draft) with the',
  '  method it names (workflow.lines.land: a merge commit, or a rebase), then run it again: it checks the merge, retargets the pull requests that still go into the',
  '  line to the working branch, and deletes the line (with a lease on the commit it checked). The final update of the line on the working branch is a rebase, or a',
  '  merge when workflow.lines.sync is merge, pushed with a lease from a scratch repository: this checkout and its branches are not touched.',
  '  Exit 0: the landing pull request is open and waits for your merge, the line landed and is deleted (or was), or the plan was printed (--dry-run). Exit 2: a rule',
  '  refused it and nothing was changed (a milestone before it is open, a release line is open, the release is not merged back, a rule of the forge refuses the',
  '  push or the deletion, the line grew after its merge). Exit 1: misuse, it could not tell, the final update conflicts, or a step failed (a rerun finishes the rest).'
].join('\n')

/** What `sf workflow line` and `sf workflow line help` print: every subcommand, the one that lists first. */
export const LINE_HELP = `${LINE_USAGE}\n\n${GATE_USAGE}\n\n${CREATE_USAGE}\n\n${SYNC_USAGE}\n\n${MOVE_USAGE}\n\n${LAND_USAGE}`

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

export interface LineCreateOptions {
  request: LineCreateRequest
  dryRun: boolean
  timeoutSeconds: number
}

export type ParsedCreateArgs = { ok: true; options: LineCreateOptions } | { ok: false; error: string; usage: boolean }

/** The value of `--name <value>` or `--name=<value>`, and how many arguments it took; a value that is the next option is none. */
function optionValue(args: string[], index: number, name: string): { value: string | undefined; used: number } {
  const arg = args[index]
  if (arg.startsWith(`${name}=`)) return { value: arg.slice(name.length + 1), used: 1 }
  const next = args[index + 1]
  return next === undefined || next.startsWith('--') ? { value: undefined, used: 1 } : { value: next, used: 2 }
}

/**
 * The arguments after `sf workflow line create`: exactly one of `--milestone <version>`, `--stream <name>` and `--freeze [<version>]`,
 * then the options that belong to it (`--label` to a stream, `--ticket` to a freeze), `--dry-run` and `--timeout` in any order. A version
 * and a stream name are checked here, so that a misuse is known before git or the ticket tool is asked anything.
 */
export function parseCreateArgs(args: string[]): ParsedCreateArgs {
  const fail = (error: string, usage = false): ParsedCreateArgs => ({ ok: false, error, usage })
  let milestone: string | undefined
  let stream: string | undefined
  let freeze = false
  let label: string | undefined
  let releaseTicket: string | undefined
  let dryRun = false
  let timeoutSeconds = DEFAULT_MILESTONE_TIMEOUT_MS / 1000
  const positional: string[] = []
  const modes: string[] = []

  for (let index = 0; index < args.length; ) {
    const arg = args[index]
    const named = (name: string): boolean => arg === name || arg.startsWith(`${name}=`)
    if (arg === '--dry-run') {
      dryRun = true
      index += 1
    } else if (arg === '--freeze') {
      freeze = true
      modes.push('--freeze')
      index += 1
    } else if (named('--timeout')) {
      const { value, used } = optionValue(args, index, '--timeout')
      index += used
      const seconds = parseTimeout(value)
      if (seconds === null) return fail(`--timeout takes a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}, got ${value === undefined ? 'nothing' : JSON.stringify(value)}.`)
      timeoutSeconds = seconds
    } else if (named('--milestone') || named('--stream') || named('--label') || named('--ticket')) {
      const name = ['--milestone', '--stream', '--label', '--ticket'].find((candidate) => named(candidate))!
      const { value, used } = optionValue(args, index, name)
      index += used
      if (value === undefined || value === '') return fail(`${name} takes a value, got ${value === undefined ? 'nothing' : JSON.stringify(value)}.`)
      if (name === '--milestone') {
        milestone = value
        modes.push(name)
      } else if (name === '--stream') {
        stream = value
        modes.push(name)
      } else if (name === '--label') label = value
      else {
        if (!GATE_TICKET_PATTERN.test(value)) return fail(`--ticket takes the identifier of the release ticket (a GitHub number or a Jira key), got ${JSON.stringify(value)}.`)
        releaseTicket = value
      }
    } else if (arg.startsWith('-')) return fail(`Unknown option for \`sf workflow line create\`: ${arg}`, true)
    else {
      positional.push(arg)
      index += 1
    }
  }

  if (modes.length === 0) return fail('Name what to create: --milestone <version>, --stream <name> or --freeze.', true)
  if (modes.length > 1)
    return fail(
      new Set(modes).size === 1 ? `${modes[0]} was given twice: create one line at a time.` : `${[...new Set(modes)].join(' and ')} cannot be used together: create one line at a time.`,
      true
    )
  if (positional.length > 1 || (positional.length === 1 && !freeze)) return fail(`Unexpected argument for \`sf workflow line create\`: ${positional[freeze ? 1 : 0]}`, true)
  if (label !== undefined && stream === undefined) return fail('--label is for --stream only: it is the label the tickets of the stream carry.', true)
  if (releaseTicket !== undefined && !freeze) return fail('--ticket is for --freeze only: it is the release ticket that the milestone gate leaves out.', true)

  if (milestone !== undefined) {
    if (parseVersionTitle(milestone) === null) return fail(`${JSON.stringify(milestone)} is not a version: name the version of the milestone, such as 1.8.0 or v1.8.0.`)
    return { ok: true, options: { request: { kind: 'milestone', version: milestone }, dryRun, timeoutSeconds } }
  }
  if (stream !== undefined) {
    if (!STREAM_NAME_PATTERN.test(stream)) {
      return fail(`${JSON.stringify(stream)} is not a stream name: use lower-case letters and digits, joined by one ".", "_" or "-", such as skylode or skylode-2.`)
    }
    const problem = label === undefined ? null : streamLabelError(label)
    if (problem !== null) return fail(`${JSON.stringify(label)} is not a label: ${problem}.`)
    return { ok: true, options: { request: { kind: 'stream', name: stream, ...(label === undefined ? {} : { label }) }, dryRun, timeoutSeconds } }
  }
  const [version] = positional
  if (version !== undefined && parseVersionTitle(version) === null) return fail(`${JSON.stringify(version)} is not a version: name the version to freeze, such as 1.6.0 or v1.6.0.`)
  return { ok: true, options: { request: { kind: 'freeze', ...(version === undefined ? {} : { version }), ...(releaseTicket === undefined ? {} : { releaseTicket }) }, dryRun, timeoutSeconds } }
}

export interface LineSyncOptions {
  dryRun: boolean
  timeoutSeconds: number
}

export type ParsedSyncArgs = { ok: true; options: LineSyncOptions } | { ok: false; error: string; usage: boolean }

/** The arguments after `sf workflow line sync`: `--dry-run` and `--timeout`, in any order, and nothing else (a sync takes no line name: it keeps them all). */
export function parseSyncArgs(args: string[]): ParsedSyncArgs {
  const options: LineSyncOptions = { dryRun: false, timeoutSeconds: DEFAULT_MILESTONE_TIMEOUT_MS / 1000 }
  for (let index = 0; index < args.length; ) {
    const arg = args[index]
    if (arg === '--dry-run') {
      options.dryRun = true
      index += 1
    } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const { value, used } = optionValue(args, index, '--timeout')
      index += used
      const seconds = parseTimeout(value)
      if (seconds === null)
        return { ok: false, error: `--timeout takes a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}, got ${value === undefined ? 'nothing' : JSON.stringify(value)}.`, usage: false }
      options.timeoutSeconds = seconds
    } else {
      return {
        ok: false,
        error: arg.startsWith('-')
          ? `Unknown option for \`sf workflow line sync\`: ${arg}`
          : `Unexpected argument for \`sf workflow line sync\`: ${arg} (a sync keeps every line current, it takes no line name).`,
        usage: true
      }
    }
  }
  return { ok: true, options }
}

export interface LineMoveOptions {
  ticket: string
  /** The version as typed, `1.8.0` or `v1.8.0`. */
  milestone: string
  dryRun: boolean
  timeoutSeconds: number
}

export type ParsedMoveArgs = { ok: true; options: LineMoveOptions } | { ok: false; error: string; usage: boolean }

const NUMBER_STYLE: TicketKeyStyle = { style: 'number' }

/**
 * How the project names a ticket (#1575), for the actions that read one: an argument of `move` and `land`, the branches `sync` rewrites. A `workflow.ticketKey` that
 * does not hold is refused with exit 2 before anything is read, never taken for numbers.
 */
function ticketKeyOf(manifest: SaaSFoundryManifest): TicketKeyStyle | null {
  const read = readTicketKey(manifest)
  if (read.ok) return read.key
  console.error(chalk.red(`\n❌ ${read.issue}. ${read.remediation}\n`))
  process.exitCode = 2
  return null
}

/**
 * The arguments after `sf workflow line move`: the ticket, then the milestone, with `--dry-run` and `--timeout` in any order. The ticket and the
 * version are checked here, so that a misuse is known before git or the ticket tool is asked anything.
 */
export function parseMoveArgs(args: string[], key: TicketKeyStyle = NUMBER_STYLE): ParsedMoveArgs {
  const fail = (error: string, usage = false): ParsedMoveArgs => ({ ok: false, error, usage })
  let dryRun = false
  let timeoutSeconds = DEFAULT_MILESTONE_TIMEOUT_MS / 1000
  const positional: string[] = []
  for (let index = 0; index < args.length; ) {
    const arg = args[index]
    if (arg === '--dry-run') {
      dryRun = true
      index += 1
    } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const { value, used } = optionValue(args, index, '--timeout')
      index += used
      const seconds = parseTimeout(value)
      if (seconds === null) return fail(`--timeout takes a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}, got ${value === undefined ? 'nothing' : JSON.stringify(value)}.`)
      timeoutSeconds = seconds
    } else if (arg.startsWith('-')) {
      return fail(`Unknown option for \`sf workflow line move\`: ${arg}`, true)
    } else {
      positional.push(arg)
      index += 1
    }
  }
  if (positional.length < 2) return fail('Name the ticket and the milestone it moves to: sf workflow line move <ticket> <milestone>.', true)
  if (positional.length > 2) return fail(`Unexpected argument for \`sf workflow line move\`: ${positional[2]}`, true)
  const [ticket, milestone] = positional
  if (!lineTicketPattern(key).test(ticket))
    return fail(`${JSON.stringify(ticket)} is not ${key.style === 'number' ? 'the number of a ticket: name it by its number, such as 1439' : expectedForm(key)}.`)
  if (parseVersionTitle(milestone) === null) return fail(`${JSON.stringify(milestone)} is not a version: name the version of the milestone, such as 1.8.0 or v1.8.0.`)
  return { ok: true, options: { ticket, milestone, dryRun, timeoutSeconds } }
}

export interface LineLandOptions {
  request: LineLandRequest
  /** The ticket named in the title of the landing pull request; none is required. */
  ticket?: string
  dryRun: boolean
  timeoutSeconds: number
}

export type ParsedLandArgs = { ok: true; options: LineLandOptions } | { ok: false; error: string; usage: boolean }

/**
 * The arguments after `sf workflow line land`: a version or the name of a branch, or `--stream <name>`, with `--ticket`, `--dry-run` and `--timeout` in any
 * order. A version, a branch name and a stream name are checked here, so that a misuse is known before git or the ticket tool is asked anything.
 */
export function parseLandArgs(args: string[], key: TicketKeyStyle = NUMBER_STYLE): ParsedLandArgs {
  const fail = (error: string, usage = false): ParsedLandArgs => ({ ok: false, error, usage })
  let dryRun = false
  let timeoutSeconds = DEFAULT_MILESTONE_TIMEOUT_MS / 1000
  let stream: string | undefined
  let ticket: string | undefined
  const positional: string[] = []
  for (let index = 0; index < args.length; ) {
    const arg = args[index]
    const named = (name: string): boolean => arg === name || arg.startsWith(`${name}=`)
    if (arg === '--dry-run') {
      dryRun = true
      index += 1
    } else if (named('--timeout')) {
      const { value, used } = optionValue(args, index, '--timeout')
      index += used
      const seconds = parseTimeout(value)
      if (seconds === null) return fail(`--timeout takes a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}, got ${value === undefined ? 'nothing' : JSON.stringify(value)}.`)
      timeoutSeconds = seconds
    } else if (named('--stream') || named('--ticket')) {
      const name = named('--stream') ? '--stream' : '--ticket'
      const { value, used } = optionValue(args, index, name)
      index += used
      if (value === undefined || value === '') return fail(`${name} takes a value, got ${value === undefined ? 'nothing' : JSON.stringify(value)}.`)
      if (name === '--stream') {
        if (stream !== undefined) return fail('--stream was given twice: land one line at a time.', true)
        stream = value
      } else {
        if (!lineTicketPattern(key).test(value)) return fail(`--ticket takes ${key.style === 'number' ? 'the number of a ticket, such as 1440' : expectedForm(key)}, got ${JSON.stringify(value)}.`)
        ticket = value
      }
    } else if (arg.startsWith('-')) {
      return fail(`Unknown option for \`sf workflow line land\`: ${arg}`, true)
    } else {
      positional.push(arg)
      index += 1
    }
  }
  const common = { ...(ticket === undefined ? {} : { ticket }), dryRun, timeoutSeconds }
  if (stream !== undefined) {
    if (positional.length > 0) return fail('--stream names the line: give it no version or branch as well.', true)
    if (!STREAM_NAME_PATTERN.test(stream)) {
      return fail(`${JSON.stringify(stream)} is not a stream name: use lower-case letters and digits, joined by one ".", "_" or "-", such as skylode or skylode-2.`)
    }
    return { ok: true, options: { request: { kind: 'stream', name: stream }, ...common } }
  }
  if (positional.length === 0) return fail('Name the line to land: a version (1.7.0), the branch of a line (milestone/1.7.0) or --stream <name>.', true)
  if (positional.length > 1) return fail(`Unexpected argument for \`sf workflow line land\`: ${positional[1]}`, true)
  const [target] = positional
  if (parseVersionTitle(target) !== null) return { ok: true, options: { request: { kind: 'milestone', version: target }, ...common } }
  if (!isPlainBranchName(target)) return fail(`${JSON.stringify(target)} is neither a version nor a branch name: name the version of the milestone, such as 1.7.0, or its branch.`)
  return { ok: true, options: { request: { kind: 'branch', branch: target }, ...common } }
}

/**
 * `sf workflow line land …`: prepares the line, opens the draft landing pull request and stops; run again after the developer merged it, it retargets what
 * still goes into the line and deletes it. Sets `process.exitCode`: 0 when the pull request waits for the merge, the line landed, or the plan was printed,
 * 2 when a rule refused it and nothing was changed, 1 for a misuse, an unknown, a conflict of the final update, or a step that failed (a rerun finishes).
 */
async function workflowLineLand(manifest: SaaSFoundryManifest, args: string[], projectRoot: string): Promise<void> {
  const key = ticketKeyOf(manifest)
  if (key === null) return
  const parsed = parseLandArgs(args, key)
  if (!parsed.ok) {
    console.error(chalk.red(`\n❌ ${plainText(parsed.error)}\n`))
    if (parsed.usage) console.error(`${LAND_USAGE}\n`)
    process.exitCode = 1
    return
  }

  const { options } = parsed
  try {
    process.exitCode = await runLineLand({ projectRoot, manifest, request: options.request, ticket: options.ticket, dryRun: options.dryRun, timeoutMs: options.timeoutSeconds * 1000 })
  } catch (error) {
    console.error(chalk.red(`\n❌ The line could not be landed: ${plainText(error instanceof Error ? error.message : String(error))}\n`))
    process.exitCode = 1
  }
}

/**
 * `sf workflow line move …`: reads the ticket, its pull requests and the line of the milestone, prints what it is about to do, then does it step by step.
 * Sets `process.exitCode`: 0 when the ticket is in the milestone and its work is on its way to the line, 2 when a rule refused it and nothing was changed,
 * 1 for a misuse, an unknown, or a step that failed (a rerun finishes the rest).
 */
async function workflowLineMove(manifest: SaaSFoundryManifest, args: string[], projectRoot: string): Promise<void> {
  const key = ticketKeyOf(manifest)
  if (key === null) return
  const parsed = parseMoveArgs(args, key)
  if (!parsed.ok) {
    console.error(chalk.red(`\n❌ ${plainText(parsed.error)}\n`))
    if (parsed.usage) console.error(`${MOVE_USAGE}\n`)
    process.exitCode = 1
    return
  }

  const { options } = parsed
  try {
    process.exitCode = await runLineMove({
      projectRoot,
      manifest,
      ticket: options.ticket,
      ticketKey: key,
      milestone: options.milestone,
      dryRun: options.dryRun,
      timeoutMs: options.timeoutSeconds * 1000
    })
  } catch (error) {
    console.error(chalk.red(`\n❌ The ticket could not be moved: ${plainText(error instanceof Error ? error.message : String(error))}\n`))
    process.exitCode = 1
  }
}

/**
 * `sf workflow line sync …`: prints the plan of rewrites before it acts, then rebases or merges each line onto the line before it and pushes it.
 * Sets `process.exitCode`: 0 when every line is current, 2 when a rule refused it or a conflict stopped it, 1 for a misuse or a failed step.
 */
async function workflowLineSync(manifest: SaaSFoundryManifest, args: string[], projectRoot: string): Promise<void> {
  if (ticketKeyOf(manifest) === null) return
  const parsed = parseSyncArgs(args)
  if (!parsed.ok) {
    console.error(chalk.red(`\n❌ ${plainText(parsed.error)}\n`))
    if (parsed.usage) console.error(`${SYNC_USAGE}\n`)
    process.exitCode = 1
    return
  }

  const { options } = parsed
  try {
    process.exitCode = await runLineSync({ projectRoot, manifest, dryRun: options.dryRun, timeoutMs: options.timeoutSeconds * 1000 })
  } catch (error) {
    console.error(chalk.red(`\n❌ The lines could not be synced: ${plainText(error instanceof Error ? error.message : String(error))}\n`))
    process.exitCode = 1
  }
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

/**
 * `sf workflow line create …`: cuts a line on origin, protects it and, for a stream, labels and declares it. Prints its plan before
 * it acts and each step's outcome after; the exit code is 0 when the line exists as required, 2 when a rule refused it and nothing
 * was changed, 1 for a misuse, an unknown, or a step that failed (a rerun finishes the rest).
 */
async function workflowLineCreate(manifest: SaaSFoundryManifest, args: string[], projectRoot: string): Promise<void> {
  const parsed = parseCreateArgs(args)
  if (!parsed.ok) {
    console.error(chalk.red(`\n❌ ${plainText(parsed.error)}\n`))
    if (parsed.usage) console.error(`${CREATE_USAGE}\n`)
    process.exitCode = 1
    return
  }

  const { options } = parsed
  try {
    process.exitCode = await runLineCreate({ projectRoot, manifest, request: options.request, dryRun: options.dryRun, timeoutMs: options.timeoutSeconds * 1000 })
  } catch (error) {
    console.error(chalk.red(`\n❌ The line could not be created: ${plainText(error instanceof Error ? error.message : String(error))}\n`))
    process.exitCode = 1
  }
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
  if (args[0] === 'create') {
    await workflowLineCreate(manifest, args.slice(1), projectRoot)
    return
  }
  if (args[0] === 'sync') {
    await workflowLineSync(manifest, args.slice(1), projectRoot)
    return
  }
  if (args[0] === 'move') {
    await workflowLineMove(manifest, args.slice(1), projectRoot)
    return
  }
  if (args[0] === 'land') {
    await workflowLineLand(manifest, args.slice(1), projectRoot)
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
