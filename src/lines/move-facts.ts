import { existsSync } from 'node:fs'
import path from 'node:path'

import { WORKFLOW_SKILL_DIR } from '../installers/workflow-skill.installer'
import { lineTicketPattern, type LinePresence, type MoveChild, type MoveMergedPullRequest, type MoveOpenPullRequest, type MoveTicketFacts, type PresenceVerdict } from './move'
import { firstLine, runWorkflowCli, seconds, unansweredRead } from './run-workflow-cli'
import { showTicket, type TicketKeyStyle } from '../workflow/ticket-key'

/**
 * What `sf workflow line move` reads of a ticket (#1439, FR-LINES-008), through the workflow CLI of the project: the facts of the ticket and its pull requests
 * (`workflow-cli.sh ticket-facts <ticket>`, one JSON object), and whether its work is on a line (`workflow-cli.sh work-present <ticket> <branch>`, by content).
 *
 * The contract is strict, as the milestone list is (`milestones.ts`): an answer that is something else than the object below is a failure, never a ticket with
 * no pull request. Whatever a person wrote in it (the title, a label, a branch name) is data, and is checked before it is used.
 */

export type FactsRead = { ok: true; facts: MoveTicketFacts } | { ok: false; reason: 'unsupported' | 'failed'; detail: string; remediation?: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const COMMIT = /^[0-9a-f]{40}$/

/**
 * The facts in the output of `ticket-facts`, or what is wrong with it. `ticket` is the number, or the key, that was asked for: an answer about another one is
 * refused, and so is a child that is not named the way the project (`key`) names a ticket.
 */
export function parseTicketFacts(output: string, ticket: string, key: TicketKeyStyle = { style: 'number' }): { ok: true; facts: MoveTicketFacts } | { ok: false; detail: string } {
  const childTicket = lineTicketPattern(key)
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return { ok: false, detail: 'the facts of the ticket are not JSON' }
  }
  if (!isRecord(parsed) || !isRecord(parsed.ticket)) return { ok: false, detail: 'the facts of the ticket are not an object with a ticket' }
  const t = parsed.ticket
  if (t.number !== ticket) return { ok: false, detail: `the facts are about ticket ${JSON.stringify(t.number)}, not ${ticket}` }
  if (typeof t.title !== 'string') return { ok: false, detail: 'the ticket has no title' }
  if (t.state !== 'open' && t.state !== 'closed') return { ok: false, detail: `the ticket has state ${JSON.stringify(t.state)}, not "open" or "closed"` }
  for (const key of ['status', 'issueType', 'milestone'] as const) {
    if (t[key] !== null && typeof t[key] !== 'string') return { ok: false, detail: `the ticket has ${key} ${JSON.stringify(t[key])}, which is neither text nor null` }
  }
  if (!Array.isArray(t.labels) || !t.labels.every((label) => typeof label === 'string')) return { ok: false, detail: 'the labels of the ticket are not a list of text' }

  const openPullRequests: MoveOpenPullRequest[] = []
  if (!Array.isArray(parsed.openPullRequests)) return { ok: false, detail: 'openPullRequests is not a list' }
  for (const [index, entry] of parsed.openPullRequests.entries()) {
    const at = `open pull request ${index + 1}`
    if (!isRecord(entry)) return { ok: false, detail: `${at} is not an object` }
    const { number, title, head, base, draft, crossRepository, url } = entry
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) return { ok: false, detail: `${at} has no number` }
    if (typeof head !== 'string' || head === '' || typeof base !== 'string' || base === '') return { ok: false, detail: `${at} (#${number}) has no head or no base branch` }
    if (typeof title !== 'string' || typeof url !== 'string') return { ok: false, detail: `${at} (#${number}) has no title or no url` }
    if (typeof draft !== 'boolean' || typeof crossRepository !== 'boolean') return { ok: false, detail: `${at} (#${number}) does not say whether it is a draft or comes from a fork` }
    openPullRequests.push({ number, title, head, base, draft, crossRepository, url })
  }

  const mergedPullRequests: MoveMergedPullRequest[] = []
  if (!Array.isArray(parsed.mergedPullRequests)) return { ok: false, detail: 'mergedPullRequests is not a list' }
  for (const [index, entry] of parsed.mergedPullRequests.entries()) {
    const at = `merged pull request ${index + 1}`
    if (!isRecord(entry)) return { ok: false, detail: `${at} is not an object` }
    const { number, head, base, mergedAt, mergeCommit, patchId } = entry
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) return { ok: false, detail: `${at} has no number` }
    if (typeof head !== 'string' || head === '' || typeof base !== 'string' || base === '') return { ok: false, detail: `${at} (#${number}) has no head or no base branch` }
    if (typeof mergedAt !== 'string' || Number.isNaN(Date.parse(mergedAt))) return { ok: false, detail: `${at} (#${number}) has no merge date` }
    if (typeof mergeCommit !== 'string' || !COMMIT.test(mergeCommit)) return { ok: false, detail: `${at} (#${number}) has no merge commit` }
    if (patchId !== null && !(typeof patchId === 'string' && /^[0-9a-f]{40}$/.test(patchId)))
      return { ok: false, detail: `${at} (#${number}) has patchId ${JSON.stringify(patchId)}, which is not a patch id or null` }
    mergedPullRequests.push({ number, head, base, mergedAt, mergeCommit, patchId })
  }

  const children: MoveChild[] = []
  if (!Array.isArray(parsed.children)) return { ok: false, detail: 'children is not a list' }
  for (const [index, entry] of parsed.children.entries()) {
    const at = `child ${index + 1}`
    if (!isRecord(entry)) return { ok: false, detail: `${at} is not an object` }
    const { number, title, status, bundled, milestone } = entry
    if (typeof number !== 'string' || !childTicket.test(number)) return { ok: false, detail: `${at} has no ticket number` }
    if (typeof title !== 'string') return { ok: false, detail: `${at} (${showTicket(number)}) has no title` }
    if (status !== null && typeof status !== 'string') return { ok: false, detail: `${at} (${showTicket(number)}) has a status that is neither text nor null` }
    if (typeof bundled !== 'boolean') return { ok: false, detail: `${at} (${showTicket(number)}) does not say whether it is bundled into its parent's pull request` }
    if (milestone !== null && typeof milestone !== 'string') return { ok: false, detail: `${at} (${showTicket(number)}) has a milestone that is neither text nor null` }
    children.push({ number, title, status: status ?? null, bundled, milestone: milestone ?? null })
  }

  return {
    ok: true,
    facts: {
      ticket: {
        number: ticket,
        title: t.title,
        state: t.state,
        status: (t.status as string | null) ?? null,
        issueType: (t.issueType as string | null) ?? null,
        milestone: (t.milestone as string | null) ?? null,
        labels: t.labels as string[]
      },
      openPullRequests,
      mergedPullRequests,
      children
    }
  }
}

export interface WorkflowCliCallOptions {
  env?: NodeJS.ProcessEnv
  /** Bounds a call to the ticket tool; `work-present` reads git as well and is given at least `PRESENCE_TIMEOUT_MS`. */
  timeoutMs: number
  /** How the project names a ticket, for the children in the facts; number style by default. */
  ticketKey?: TicketKeyStyle
  /**
   * A file with the `mergedPullRequests` of the facts of the ticket (`work-present --merged-from`): the lines are asked one after the other, and each answer would
   * list the merged pull requests of the whole repository again.
   */
  mergedFile?: string
}

const scriptOf = (projectRoot: string): string => path.join(projectRoot, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')

/** `work-present` fetches and reads the history of a line: it is given at least this long, whatever `--timeout` asks for the ticket tool. */
export const PRESENCE_TIMEOUT_MS = 120_000

/** The three lines in which `ticket-facts` says that the adapter does not declare a command it needs: the milestones, the ticket, or a core command. */
const NO_FACTS_REFUSAL =
  /^(?:✗ )?The '.+' adapter does not (?:read tickets and milestones for ticket-facts yet\.|implement reading a ticket back \(ticket-facts\) yet\.|declare '.+', which ticket-facts reads through\.)$/

/**
 * The facts of a ticket, from `workflow-cli.sh ticket-facts <ticket>` run in the project root. A ticket tool that does not declare what the verb needs is
 * `unsupported`, as is a skill that predates the verb; any other exit 2 is a tool that cannot be read, so a failure (#1619).
 */
export async function readTicketFacts(projectRoot: string, ticket: string, options: WorkflowCliCallOptions): Promise<FactsRead> {
  const script = scriptOf(projectRoot)
  if (!existsSync(script)) return { ok: false, reason: 'unsupported', detail: `no workflow skill in this project (${WORKFLOW_SKILL_DIR}/workflow-cli.sh is missing)` }
  // one call reads the ticket, its milestone and its pull requests, and computes a patch id per merged pull request: more than a single read of the milestone list
  const timeoutMs = Math.max(options.timeoutMs * 3, PRESENCE_TIMEOUT_MS)
  const outcome = await runWorkflowCli(script, ['ticket-facts', ticket], { cwd: projectRoot, env: options.env ?? process.env, timeoutMs, what: 'the facts of the ticket' })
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
    const parsed = parseTicketFacts(outcome.stdout, ticket, options.ticketKey)
    return parsed.ok ? parsed : { ok: false, reason: 'failed', detail: parsed.detail }
  }
  if (/unknown command/i.test(outcome.stderr)) {
    return {
      ok: false,
      reason: 'unsupported',
      detail: `the workflow skill of this project does not know ticket-facts (${firstLine(outcome.stderr)})`,
      remediation: 'Run `sf update` to bring the skills of the project up to date, then run the command again.'
    }
  }
  return unansweredRead(outcome, NO_FACTS_REFUSAL)
}

/** What `work-present <ticket> <branch>` answers: 0 present, 1 absent, anything else (2, a timeout, a crash) cannot be told. */
export async function readPresence(projectRoot: string, ticket: string, branch: string, options: WorkflowCliCallOptions): Promise<LinePresence> {
  const script = scriptOf(projectRoot)
  if (!existsSync(script)) return { branch, verdict: 'unknown' }
  const outcome = await runWorkflowCli(script, ['work-present', ticket, branch, ...(options.mergedFile === undefined ? [] : ['--merged-from', options.mergedFile])], {
    cwd: projectRoot,
    env: options.env ?? process.env,
    timeoutMs: Math.max(options.timeoutMs, PRESENCE_TIMEOUT_MS),
    what: `the presence of the work on ${branch}`
  })
  const verdict: PresenceVerdict = outcome.kind === 'exit' && outcome.code === 0 ? 'present' : outcome.kind === 'exit' && outcome.code === 1 ? 'absent' : 'unknown'
  return { branch, verdict }
}

/** The lines to ask, earliest first, until one holds the work or one cannot be told: what the planner reads of `presence`. */
export async function readPresenceUpTo(projectRoot: string, ticket: string, branches: readonly string[], options: WorkflowCliCallOptions): Promise<LinePresence[]> {
  const asked: LinePresence[] = []
  for (const branch of branches) {
    const presence = await readPresence(projectRoot, ticket, branch, options)
    asked.push(presence)
    if (presence.verdict !== 'absent') break
  }
  return asked
}
