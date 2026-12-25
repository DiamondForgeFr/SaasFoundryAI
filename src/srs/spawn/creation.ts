import { execFileSync } from 'node:child_process'

import { parseTicket, TicketKeyStyle } from '../../workflow/ticket-key'
import type { SpawnIO } from '../bin/spawn'
import type { ReconciliationRequirement } from './reconciliation'

// How spawn creates a ticket (#1575). The workflow CLI answers `--json` with one object, `{"ticket":"12","url":"…"}`, written as soon
// as the ticket exists: a later step that fails still exits non-zero, so the object says that the ticket exists and the exit code
// whether its creation is complete. Two things must never lead to a second ticket: a late step that failed, and an answer that
// cannot be read.

export const WORKFLOW_CLI = '.claude/skills/sf-workflow/workflow-cli.sh'

export interface CreatedTicket {
  /** The ticket, as an argument writes it; empty when the answer names none. */
  ticket: string
  /** Set when the ticket exists but its creation did not finish: how the command ended. */
  incomplete?: string
}

/**
 * The result lines of a workflow skill older than `--json`, each one whole, with or without its colours. The same output repeats the
 * reason of the bypass before them, a text that may hold a `#9 linked` of its own.
 */
export const OLDER_SUBTASK_LINE = /^(?:\S\[[\d;]*m)?✓ Subtask #(\d+) linked to parent #\d+(?:\S\[[\d;]*m)?\r?$/gm
export const OLDER_EPIC_LINE = /^(?:\S\[[\d;]*m)?✓ Epic #(\d+) created(?:\S\[[\d;]*m)?\r?$/gm

/**
 * The ticket a creation answered with, or '' when the answer names none of this project. An older workflow skill ignores `--json` and
 * prints its lines for a person: the last `olderLine` is read, in number style only, the one style such a skill knows. An answer that
 * holds an object among other text comes from a newer skill: guessing in that text could name another ticket.
 */
export function readCreatedTicket(stdout: string, key: TicketKeyStyle, olderLine: RegExp): string {
  let answer: unknown
  try {
    answer = JSON.parse(stdout)
  } catch {
    if (key.style !== 'number' || stdout.includes('"ticket"')) return ''
    return [...stdout.matchAll(olderLine)].pop()?.[1] ?? ''
  }
  const ticket = typeof answer === 'object' && answer !== null ? (answer as { ticket?: unknown }).ticket : undefined
  return typeof ticket === 'string' && parseTicket(ticket, key) !== undefined ? ticket : ''
}

/** Runs a creation command. Throws when it failed and its answer names no ticket: then one may exist, or not. */
export function createThroughWorkflow(args: string[], key: TicketKeyStyle, olderLine: RegExp): CreatedTicket {
  try {
    // Last, so that an older skill, which keeps an unknown flag as one more argument, ignores it
    const stdout = execFileSync(WORKFLOW_CLI, [...args, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
    return { ticket: readCreatedTicket(stdout, key, olderLine) }
  } catch (error) {
    const { stdout, status } = error as { stdout?: unknown; status?: number | null }
    const ticket = typeof stdout === 'string' ? readCreatedTicket(stdout, key, olderLine) : ''
    if (!ticket) throw error
    return { ticket, incomplete: `${args[0]} ${typeof status === 'number' ? `exited ${status}` : 'was interrupted'} after creating it` }
  }
}

/**
 * Goes on with a Story that exists but whose creation did not finish: links it under its parent, which changes nothing when it already
 * is, and says what is left to look at. Returns the lines of the refusal when it cannot be linked.
 */
export function finishStory(io: Pick<SpawnIO, 'stdout' | 'linkSubtask'>, parent: string, story: string, incomplete: string, show: (ticket: string) => string): string | undefined {
  try {
    io.linkSubtask(parent, story)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return `${show(story)} exists, but its creation did not finish (${incomplete}) and it could not be linked under ${show(parent)}: ${message}\n  Do not create it again. Finish with: workflow-cli.sh link-subtask ${parent} ${story}\n`
  }
  io.stdout(`  ↻ ${show(story)} exists but its creation did not finish (${incomplete}): linked under ${show(parent)}; check its issue type and its milestone\n`)
  return undefined
}

/** What to do when nobody can tell whether the ticket was created: look for it by the page its body links, before spawning again. */
export function mayExistHint(parent: string | null, requirement: ReconciliationRequirement): string {
  // The address comes from the SRS: quoted, it stays one word of the command
  const page = `'${`${requirement.frId}=${requirement.frPageUrl}`.replace(/'/g, "'\\''")}'`
  return (
    `  A ticket may exist all the same. Before you spawn again, check that it does not (one just created can take a minute to be found):\n` +
    `    workflow-cli.sh inspect-srs-tickets ${parent ?? '--no-parent'} --fr ${page}\n` +
    // An Epic with no type yet is not adopted by a later run
    (parent === null ? `  If the Epic does exist, spawn again with --ticket <n>, its ticket, or a second one would be created.\n` : '')
  )
}
