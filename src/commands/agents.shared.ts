import { lstat, readFile } from 'fs/promises'
import { join } from 'path'

import { resolveGitRoot } from '../harness/git-agent-scope'
import { expectedForm, parseTicket, readTicketKey, type TicketKeyStyle, type TicketRef } from '../workflow/ticket-key'

export function errorPayload(error: unknown): { error: string; report?: unknown; recovery?: unknown } {
  const record = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined
  return {
    error: error instanceof Error ? error.message : String(error),
    ...(record?.report !== undefined ? { report: record.report } : {}),
    ...(record?.recovery !== undefined ? { recovery: record.recovery } : {})
  }
}

/** Run a subcommand and report a failure the way every `sf agents` command does: JSON on stdout with --json, text on stderr otherwise. */
export async function runAgentsSubcommand(options: { json?: boolean }, action: () => Promise<void>): Promise<void> {
  try {
    await action()
  } catch (error) {
    const payload = errorPayload(error)
    if (options.json) process.stdout.write(JSON.stringify(payload) + '\n')
    else {
      process.stderr.write(`Error: ${payload.error}\n`)
      if (payload.report !== undefined) process.stderr.write(`Report: ${JSON.stringify(payload.report, null, 2)}\n`)
      if (payload.recovery !== undefined) process.stderr.write(`Recovery: ${JSON.stringify(payload.recovery, null, 2)}\n`)
    }
    process.exitCode = exitCodeOf(error)
  }
}

/** The manifest says how tickets are written in a way that does not hold (#1575). A rule refused, so exit 2 (.claude/docs/exit-codes.md); every other failure here is 1. */
export class TicketKeyRefusal extends Error {
  constructor(issue: string, remediation: string) {
    super(`${issue}. ${remediation}`)
    this.name = 'TicketKeyRefusal'
  }
}

export const exitCodeOf = (error: unknown): 1 | 2 => (error instanceof TicketKeyRefusal ? 2 : 1)

/**
 * How the project of `cwd` writes a ticket (#1575). The manifest is looked for where the command runs, then at the top of the checkout: read from a
 * subdirectory, a project with keys must not pass for one with numbers. No manifest at all is number style; one that cannot be read is refused, and so
 * is a link to nothing, as `lib/ticket-key.sh` of the workflow skill refuses it.
 */
async function ticketKeyOf(cwd: string): Promise<TicketKeyStyle> {
  const read = async (dir: string): Promise<string | undefined> => {
    const path = join(dir, '.saasfoundry.json')
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      const absent = (cause: unknown) => (cause as NodeJS.ErrnoException).code === 'ENOENT'
      if (absent(error) && (await lstat(path).then(() => false, absent))) return undefined
      // Something is there and is no text: the empty text is no manifest either, and the reader words the refusal
      return ''
    }
  }
  let text = await read(cwd)
  if (text === undefined) {
    const root = await resolveGitRoot(cwd)
    text = root === undefined ? undefined : await read(root)
  }
  if (text === undefined) return { style: 'number' }
  let manifest: unknown
  try {
    manifest = JSON.parse(text)
  } catch {
    // Left undefined: the reader refuses what is not a manifest
  }
  const style = readTicketKey(manifest)
  if (!style.ok) throw new TicketKeyRefusal(style.issue, style.remediation)
  return style.key
}

/** The ticket a command line names, in the style of the project: a number (`12` or `#12`) as it always was, or a key of the project. */
export async function parseTicketArgument(value: string | undefined, option: string, cwd: string = process.cwd()): Promise<TicketRef | undefined> {
  if (value === undefined) return undefined
  const key = await ticketKeyOf(cwd)
  if (key.style === 'number') return parsePositiveInteger(value, option)
  const ticket = parseTicket(value, key)
  if (ticket === undefined) throw new Error(`${option} must be ${expectedForm(key)}, got ${JSON.stringify(value)}.`)
  return ticket
}

/** Positive integer from a command-line value, or a message that names the option. */
export function parsePositiveInteger(value: string | undefined, option: string): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value.replace(/^#/, ''))
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${option} must be a positive integer, got '${value}'.`)
  return parsed
}

export function parseNonNegativeInteger(value: string | undefined, option: string): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${option} must be a non-negative integer, got '${value}'.`)
  return parsed
}

export function parseList(value: string | undefined): string[] | undefined {
  return value === undefined
    ? undefined
    : value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
}
