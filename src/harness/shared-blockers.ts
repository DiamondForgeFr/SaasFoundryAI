/**
 * The shared blockers this clone filed (#1524, FR-WORKFLOW-11), and the test a delegate's claim is put to.
 *
 * A delegate whose check stayed red only for a shared blocker ends with `blocker=<ticket>` on its `SF-DELEGATION` line, so that its `fail` is not counted
 * against the tier that ran. Its word alone is not enough: `sf security ticket` — which classifies the check itself, from the report of the run and the diff of
 * the pull request — leaves one line here each time it files or finds the ticket of a shared blocker, and one naming no ticket each time it finds something else
 * for a pull request (advisories of its own, none blocking any more, or a scan the pull request changes). A run that could not tell writes nothing.
 * A claim is put to the latest line of each pull request concerned, by the time its run started reading, whatever the order the lines were written in. It reads
 * no network: neither a change of the pull request nobody ran the command on again, nor a ticket closed since, is seen. The file is
 * `<git-common-dir>/saasfoundry/shared-blockers.jsonl`, shared by every worktree of the clone, beside the delegation ledger and apart from it, so that an older
 * CLI reads the ledger as before. It holds ticket and pull request numbers, a verdict and a time: no account, no repository, no text of a ticket.
 */

import { appendFile, lstat, mkdir, open } from 'fs/promises'
import { join } from 'path'

import type { NotClassifiedReason, NotScanReason, Verdict } from '../security/blocker/contract'
import { keyLeftGuard } from '../lines/rewrite'
import { isTicketRef, parseTicket, type TicketKeyStyle, type TicketRef } from '../workflow/ticket-key'

export const SHARED_BLOCKERS_FILE = 'shared-blockers.jsonl'
/** Only the end of a long file is read: a claim is about a filing of the last days. */
const MAX_READ_BYTES = 1024 * 1024
const MAX_DELIVERED = 20

export interface SharedBlockerRecord {
  v: 1
  /** The ticket of the shared blocker; `null` on a line said of the pull request alone, whatever was filed for it. */
  ticket: TicketRef | null
  /** The pull request the classification was made for. */
  pullRequest: number
  /**
   * `shared`: every blocking advisory of its report is shared. `split`: some of them are the pull request's own. `own`: all of them are. `not-blocked`: the
   * check passed, or its report blocks on no advisory. `unverifiable`: the pull request changes the scan or its declaration.
   */
  verdict: BlockerVerdict
  /** The tickets the pull request delivers: by its head branch, or by its closing keywords. Empty on a line that names no ticket. */
  delivers: TicketRef[]
  /** When the run that wrote the line started reading the pull request. */
  at: string
}

const VERDICTS = ['shared', 'split', 'own', 'not-blocked', 'unverifiable'] as const
export type BlockerVerdict = (typeof VERDICTS)[number]

/** The reasons of a check that was not classified which settle something all the same. Every other one is a run that could not tell. */
const SETTLING: Partial<Record<NotClassifiedReason | NotScanReason, BlockerVerdict>> = {
  // no advisory blocks the check
  'no-blocking-advisory': 'not-blocked',
  // the pull request itself changes what is checked, so an excuse written before can no longer be verified
  'scan-changed': 'unverifiable',
  'declaration-changed': 'unverifiable'
}

/**
 * What a run of the classification settles about the blocker of a pull request, or `undefined` when it settles nothing: a check that is not the scan, or a run
 * that could not tell (a rate limit, no network, a check still running, a report that cannot be read). Such a run takes nothing back from an earlier one.
 * `check-not-failing` covers a cancelled or skipped run too: it settles something only when `passed` says a run of the check succeeded.
 */
export function settledVerdict(verdict: Verdict, reason: NotClassifiedReason | NotScanReason | null, passed = false): BlockerVerdict | undefined {
  if (verdict === 'shared' || verdict === 'split' || verdict === 'own') return verdict
  if (verdict !== 'not-classified' || reason === null) return undefined
  return reason === 'check-not-failing' && passed ? 'not-blocked' : SETTLING[reason]
}

/** Why a claim is not believed. It is kept as a fact of the run, so that a person can see what was claimed and why it did not hold. */
export type ClaimFault = 'no-delegation-ticket' | 'own-blocker' | 'not-filed' | 'other-delivery' | 'before-route' | 'own-advisories' | 'no-longer-blocked' | 'no-longer-verifiable'

/**
 * GitHub's closing keywords in a pull request body, with an issue of the same repository, or a key of the project where tickets are keys: there `#12` is a pull
 * request or an issue of GitHub, never a ticket. `Part of` is none of them: it closes nothing, and the ticket a partial delivery is part of is the one its
 * branch names.
 */
const closing = (key: TicketKeyStyle): RegExp => new RegExp(`\\b(?:${CLOSING_WORDS})\\b\\s*:?[ \\t]*${key.style === 'number' ? '#' : ''}(${ticketOf(key)})(?![\\w-])`, 'gi')
const CLOSING_WORDS = 'close[sd]?|fix(?:es|ed)?|resolve[sd]?'
const ticketOf = (key: TicketKeyStyle): string => (key.style === 'number' ? '[1-9]\\d{0,8}' : `${key.projectKey}-[1-9]\\d{0,8}`)

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The ticket a branch carries where a delivery pattern (`feature/{N}-{description}`) has `{N}`. */
function ticketOfBranch(branch: string, patterns: readonly string[], key: TicketKeyStyle): TicketRef | undefined {
  for (const pattern of patterns) {
    const expression = pattern
      .split(/(\{[A-Za-z-]+\})/)
      .map((part, index, parts) => {
        if (part === '{N}') return `${key.style === 'key' ? keyLeftGuard(parts, index) : ''}(${ticketOf(key)})${key.style === 'key' ? '(?![0-9])' : ''}`
        return /^\{[A-Za-z-]+\}$/.test(part) ? '.+' : escapeRegExp(part)
      })
      .join('')
    const match = new RegExp(`^${expression}$`).exec(branch)
    if (match) return parseTicket(match[1], key)
  }
  return undefined
}

/** The tickets a pull request delivers: the one its head branch names, and those its body closes. The body is data: only the tickets of its keywords are kept. */
export function ticketsDeliveredBy(pullRequest: { headRef: string | null; body: string }, patterns: readonly string[], key: TicketKeyStyle = { style: 'number' }): TicketRef[] {
  const found = new Set<TicketRef>()
  const ofBranch = pullRequest.headRef === null ? undefined : ticketOfBranch(pullRequest.headRef, patterns, key)
  if (ofBranch !== undefined) found.add(ofBranch)
  for (const match of pullRequest.body.matchAll(closing(key))) {
    if (found.size >= MAX_DELIVERED) break
    // the words are read in any case, the key only in its own: `proj-7` is no ticket
    const ticket = parseTicket(match[1], key)
    if (ticket !== undefined) found.add(ticket)
  }
  return [...found]
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function parseRecord(line: string): SharedBlockerRecord | undefined {
  try {
    const value = JSON.parse(line) as Record<string, unknown>
    const { ticket, pullRequest, verdict, delivers, at } = value
    if (value.v !== 1 || !(ticket === null || isTicketRef(ticket)) || !isNumber(pullRequest) || !VERDICTS.includes(verdict as BlockerVerdict)) return undefined
    if (!Array.isArray(delivers) || delivers.length > MAX_DELIVERED || !delivers.every(isTicketRef) || typeof at !== 'string' || !ISO.test(at)) return undefined
    return { v: 1, ticket, pullRequest, verdict: verdict as BlockerVerdict, delivers, at }
  } catch {
    return undefined
  }
}

/** A file of this folder that is not a regular file (a link, a pipe) is neither read nor written. */
async function regularOrMissing(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined)
  return info === undefined || info.isFile()
}

export async function recordSharedBlocker(dir: string, record: Omit<SharedBlockerRecord, 'v'>): Promise<void> {
  await mkdir(dir, { recursive: true })
  const path = join(dir, SHARED_BLOCKERS_FILE)
  if (!(await regularOrMissing(path))) throw new Error(`${SHARED_BLOCKERS_FILE} is a link or not a file: the shared blocker was not recorded.`)
  const { ticket, pullRequest, verdict, delivers, at } = record
  await appendFile(path, `${JSON.stringify({ v: 1, ticket, pullRequest, verdict, delivers: delivers.slice(0, MAX_DELIVERED), at })}\n`, { mode: 0o600 })
}

export async function readSharedBlockers(dir: string): Promise<SharedBlockerRecord[]> {
  const path = join(dir, SHARED_BLOCKERS_FILE)
  if (!(await regularOrMissing(path))) return []
  const handle = await open(path, 'r').catch(() => undefined)
  if (!handle) return []
  try {
    const { size } = await handle.stat()
    const buffer = Buffer.alloc(Math.min(size, MAX_READ_BYTES))
    await handle.read(buffer, 0, buffer.length, size - buffer.length)
    return buffer
      .toString('utf8')
      .split('\n')
      .map(parseRecord)
      .filter((record): record is SharedBlockerRecord => record !== undefined)
  } finally {
    await handle.close()
  }
}

/** The line of the latest run: by its time, and by its place in the file between two of the same time. */
const latestOf = (lines: readonly SharedBlockerRecord[]): SharedBlockerRecord => lines.reduce((latest, line) => (line.at >= latest.at ? line : latest))

/**
 * Why the claim "my check is red only for the shared blocker `blocker`" is not believed, or undefined when it is: this clone filed or found that ticket, after
 * the delegation was routed (`since`), for pull requests of the delegation's ticket, and the latest word on each of them leaves the block standing. The ticket
 * of the delegation is the route's, never the delegate's word; a delegation that fixes the blocker itself can never claim it.
 *
 * The claim names no pull request, so when the ticket has several, one that has advisories of its own or changes what is checked refuses it: the failure could
 * be that one's. One whose check passed leaves the others as they are.
 */
export function blockerClaimFault(records: readonly SharedBlockerRecord[], claim: { blocker: TicketRef; ticket: TicketRef | null; since: string | null }): ClaimFault | undefined {
  const { blocker, ticket, since } = claim
  if (ticket === null) return 'no-delegation-ticket'
  if (blocker === ticket) return 'own-blocker'
  const filed = records.filter((record) => record.ticket === blocker)
  if (filed.length === 0) return 'not-filed'
  const delivered = filed.filter((record) => record.delivers.includes(ticket))
  if (delivered.length === 0) return 'other-delivery'
  const recent = delivered.filter((record) => since === null || record.at >= since)
  if (recent.length === 0) return 'before-route'
  // the latest word on each of those pull requests: a line filed under this ticket, or one said of the pull request alone
  const verdicts = [...new Set(recent.map((record) => record.pullRequest))].map(
    (pullRequest) => latestOf(records.filter((record) => record.pullRequest === pullRequest && (record.ticket === blocker || record.ticket === null))).verdict
  )
  if (verdicts.some((verdict) => verdict === 'own' || verdict === 'split')) return 'own-advisories'
  if (verdicts.includes('unverifiable')) return 'no-longer-verifiable'
  return verdicts.includes('shared') ? undefined : 'no-longer-blocked'
}
