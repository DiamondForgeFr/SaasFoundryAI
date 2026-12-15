import chalk from 'chalk'

import { renderLines } from '../lines/render'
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

export const LINE_USAGE = [
  'Usage: sf workflow line list [--json] [--no-network] [--fetch]',
  '',
  '  list         The release line, the working branch, the milestone lines and the streams, in the order they ship in',
  '  --json       Print the report as JSON (schemaVersion 1, schemas/lines.schema.json) instead of a table',
  '  --no-network Do not ask the ticket tool for the milestones: deduce the lines from the branch names, unconfirmed',
  '  --fetch      Run `git fetch --prune origin` first, to see the branches others pushed (never done otherwise)'
].join('\n')

export interface LineListOptions {
  json: boolean
  network: boolean
  fetch: boolean
}

export type ParsedLineArgs = { ok: true; options: LineListOptions } | { ok: false; error: string; usage: boolean }

/** The arguments after `sf workflow line`: `list` and its options. */
export function parseLineArgs(args: string[]): ParsedLineArgs {
  const [action, ...rest] = args
  if (action !== 'list') return { ok: false, error: `Unknown subcommand for \`sf workflow line\`: ${action}`, usage: true }
  const options: LineListOptions = { json: false, network: true, fetch: false }
  for (const arg of rest) {
    if (arg === '--json') options.json = true
    else if (arg === '--no-network') options.network = false
    else if (arg === '--fetch') options.fetch = true
    else return { ok: false, error: arg.startsWith('-') ? `Unknown option for \`sf workflow line list\`: ${arg}` : `Unexpected argument for \`sf workflow line list\`: ${arg}`, usage: true }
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
    console.error(chalk.red(`\n❌ ${parsed.error}\n`))
    if (parsed.usage) console.error(`${LINE_USAGE}\n`)
    process.exitCode = 1
    return
  }

  const { options } = parsed
  let result: Awaited<ReturnType<typeof readLines>>
  try {
    result = await readLines({ projectRoot, manifest, network: options.network, fetch: options.fetch })
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (!result.ok) {
    console.error(chalk.red(`\n❌ Cannot read the lines: ${result.error}\n`))
    process.exitCode = 1
    return
  }

  const { report } = result
  console.log(options.json ? JSON.stringify(report, null, 2) : renderLines(report))
  if (report.issues.some((entry) => entry.severity === 'error')) process.exitCode = 2
}
