import chalk from 'chalk'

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

/** `sf workflow line <action> …`. Sets `process.exitCode` instead of exiting, so that a large report is written whole. */
export async function workflowLine(manifest: SaaSFoundryManifest, args: string[], projectRoot: string = process.cwd()): Promise<void> {
  if (args.length === 0 || args[0] === 'help') {
    console.log(`\n${LINE_USAGE}\n`)
    return
  }

  const parsed = parseLineArgs(args)
  if (!parsed.ok) {
    // the message can echo an argument, and the arguments are whatever a caller passed
    console.error(chalk.red(`\n❌ ${plainText(parsed.error)}\n`))
    if (parsed.usage) console.error(`${LINE_USAGE}\n`)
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
