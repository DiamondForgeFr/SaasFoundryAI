import { existsSync } from 'node:fs'
import path from 'node:path'

import { WORKFLOW_SKILL_DIR } from '../installers/workflow-skill.installer'
import type { MilestoneUnavailable, WorkflowCliSourceOptions } from './milestones'
import { DEFAULT_MILESTONE_TIMEOUT_MS, firstLine, runWorkflowCli, seconds } from './run-workflow-cli'

/**
 * The open tickets of a milestone, the way the gate of a line reads them (#1436, FR-LINES-005).
 *
 * The gate never sees GitHub: it asks an `OpenTicketSource`, and the source of a project asks its ticket tool through the
 * adapter contract, `workflow-cli.sh milestone open-tickets <title> --json`. The contract is one JSON array of
 * `{ ticket, title, url, parent }`: `ticket` and `parent` are opaque identifiers (GitHub puts its issue number there, a Jira
 * adapter its issue key), `url` is where a person opens the ticket or `null`, `parent` is the ticket that holds this one or
 * `null`. Only tickets are listed, never pull requests. An empty array says the milestone holds no open ticket; a tool that
 * cannot say so exactly (an unknown milestone, a failed call, an index that lags the milestone's own count) exits 1 with
 * nothing on stdout, because "nothing is open" and "could not tell" are different answers and only the first may pass a gate.
 */
export interface OpenTicket {
  ticket: string
  title: string
  url: string | null
  parent: string | null
}

export type OpenTicketRead =
  | { ok: true; tickets: OpenTicket[] }
  /** `remediation` is what to do when the source knows better than the generic advice of the gate. */
  | { ok: false; reason: MilestoneUnavailable; detail: string; remediation?: string }

export interface OpenTicketSource {
  openTickets(milestoneTitle: string): Promise<OpenTicketRead>
}

/**
 * What an identifier of a ticket is: the opaque string of the tool, without a space, a quote or a character a shell reads. The
 * same shape is asked of `--ticket` and of the entries of the contract, so that a forge cannot write a command into the
 * instruction the gate prints.
 */
export const TICKET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The tickets in the output of `milestone open-tickets --json`, or what is wrong with it. The contract is strict on purpose:
 * an adapter that answers something else (a missing key, a number where the identifier should be) would otherwise be read as a
 * milestone with nothing open, and the gate would pass.
 */
export function parseOpenTickets(output: string): { ok: true; tickets: OpenTicket[] } | { ok: false; detail: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return { ok: false, detail: 'the list of open tickets is not JSON' }
  }
  if (!Array.isArray(parsed)) return { ok: false, detail: 'the list of open tickets is not a JSON array' }
  const tickets: OpenTicket[] = []
  for (const [index, entry] of parsed.entries()) {
    const at = `ticket ${index + 1}`
    if (!isRecord(entry)) return { ok: false, detail: `${at} is not an object` }
    const { ticket, title, url, parent } = entry
    if (typeof ticket !== 'string' || !TICKET_ID_PATTERN.test(ticket)) return { ok: false, detail: `${at} has no ticket identifier (a string of letters, digits, ".", "_" and "-")` }
    if (typeof title !== 'string') return { ok: false, detail: `${at} (${ticket}) has no title` }
    if (url !== null && typeof url !== 'string') return { ok: false, detail: `${at} (${ticket}) has url ${JSON.stringify(url)}, not a string or null` }
    if (parent !== null && !(typeof parent === 'string' && TICKET_ID_PATTERN.test(parent))) {
      return { ok: false, detail: `${at} (${ticket}) has parent ${JSON.stringify(parent)}, not a ticket identifier or null` }
    }
    tickets.push({ ticket, title, url, parent })
  }
  return { ok: true, tickets }
}

/** What a workflow CLI or an adapter that predates `milestone open-tickets` says: the subcommand is unknown to it. */
const isUnknownSubcommand = (stderr: string): boolean => /unknown milestone subcommand: open-tickets\b/i.test(stderr)

/**
 * The source of a project: `workflow-cli.sh milestone open-tickets <title> --json`, run from the project root and bounded by
 * `timeoutMs`. A project with no workflow skill, a ticket tool whose CLI refuses with exit 2 (it has no milestones) and a skill
 * that does not know `open-tickets` (the skills of the project predate this command) are `unsupported`; any other failure, a
 * timeout and an answer that is not the contract are `failed`.
 */
export function workflowCliOpenTicketSource(projectRoot: string, options: WorkflowCliSourceOptions = {}): OpenTicketSource {
  const script = path.join(projectRoot, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')
  const timeoutMs = options.timeoutMs ?? DEFAULT_MILESTONE_TIMEOUT_MS
  return {
    openTickets: async (milestoneTitle) => {
      if (!existsSync(script)) {
        return { ok: false, reason: 'unsupported', detail: `no workflow skill in this project (${WORKFLOW_SKILL_DIR}/workflow-cli.sh is missing)` }
      }
      const outcome = await runWorkflowCli(script, ['milestone', 'open-tickets', milestoneTitle, '--json'], {
        cwd: projectRoot,
        env: options.env ?? process.env,
        timeoutMs,
        what: 'the list of open tickets'
      })
      if (outcome.kind === 'timeout') {
        return {
          ok: false,
          reason: 'failed',
          detail: `the call did not answer within ${seconds(timeoutMs)}`,
          remediation: 'Run the command again, or give the ticket tool more time with --timeout <seconds>.'
        }
      }
      if (outcome.kind === 'error') return { ok: false, reason: 'failed', detail: firstLine(outcome.message) }
      if (outcome.code === 0) {
        const parsed = parseOpenTickets(outcome.stdout)
        return parsed.ok ? parsed : { ok: false, reason: 'failed', detail: parsed.detail }
      }
      const detail = firstLine(outcome.stderr) || `the call exited with status ${outcome.code ?? 'unknown'}`
      if (isUnknownSubcommand(outcome.stderr)) {
        return {
          ok: false,
          reason: 'unsupported',
          detail: `the ticket tool adapter of this project does not know "milestone open-tickets" (${detail})`,
          remediation: 'Run `sf update` to bring the skills of the project up to date, then run the command again.'
        }
      }
      // exit 2 is "the CLI said no on purpose" (.claude/docs/exit-codes.md): the ticket tool has no milestones to read
      return { ok: false, reason: outcome.code === 2 ? 'unsupported' : 'failed', detail }
    }
  }
}
