/**
 * The shared blockers this clone filed (#1524, FR-WORKFLOW-11), and the test a delegate's claim is put to.
 *
 * A delegate whose check stayed red only for a shared blocker ends with `blocker=<ticket>` on its `SF-DELEGATION` line, so that its `fail` is not counted
 * against the tier that ran. Its word alone is not enough: `sf security ticket` — which classifies the check itself, from the report of the run and the diff of
 * the pull request — leaves one line here each time it files or finds the ticket of a shared blocker, and the capture believes the claim only against it. The
 * file is `<git-common-dir>/saasfoundry/shared-blockers.jsonl`, shared by every worktree of the clone, beside the delegation ledger and apart from it, so that
 * an older CLI reads the ledger as before. It holds ticket and pull request numbers, a verdict and a time: no account, no repository, no text of a ticket.
 */

import { appendFile, lstat, mkdir, open } from 'fs/promises'
import { join } from 'path'

export const SHARED_BLOCKERS_FILE = 'shared-blockers.jsonl'
/** Only the end of a long file is read: a claim is about a filing of the last days. */
const MAX_READ_BYTES = 1024 * 1024
const MAX_DELIVERED = 20

export interface SharedBlockerRecord {
  v: 1
  /** The ticket of the shared blocker. */
  ticket: number
  /** The pull request the classification was made for. */
  pullRequest: number
  /** `shared`: every blocking advisory of its report is shared. `split`: some of them are the pull request's own. */
  verdict: 'shared' | 'split'
  /** The tickets the pull request delivers: by its head branch, or by its closing keywords. */
  delivers: number[]
  at: string
}

/** Why a claim is not believed. It is kept as a fact of the run, so that a person can see what was claimed and why it did not hold. */
export type ClaimFault = 'no-delegation-ticket' | 'own-blocker' | 'not-filed' | 'other-delivery' | 'before-route' | 'own-advisories'

/** The closing keywords of a pull request body (GitHub's, and `Part of` of a partial delivery) with an issue of the same repository. */
const CLOSING = /\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?|part of)\b\s*:?[ \t]*#([1-9]\d{0,8})(?![\w-])/gi

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The number a branch carries where a delivery pattern (`feature/{N}-{description}`) has `{N}`. */
function ticketOfBranch(branch: string, patterns: readonly string[]): number | undefined {
  for (const pattern of patterns) {
    const expression = pattern
      .split(/(\{[A-Za-z-]+\})/)
      .map((part) => (part === '{N}' ? '([1-9]\\d{0,8})' : /^\{[A-Za-z-]+\}$/.test(part) ? '.+' : escapeRegExp(part)))
      .join('')
    const match = new RegExp(`^${expression}$`).exec(branch)
    if (match) return Number(match[1])
  }
  return undefined
}

/** The tickets a pull request delivers: the one its head branch names, and those its body closes. The body is data: only the numbers of its keywords are kept. */
export function ticketsDeliveredBy(pullRequest: { headRef: string | null; body: string }, patterns: readonly string[]): number[] {
  const found = new Set<number>()
  const ofBranch = pullRequest.headRef === null ? undefined : ticketOfBranch(pullRequest.headRef, patterns)
  if (ofBranch !== undefined) found.add(ofBranch)
  for (const match of pullRequest.body.matchAll(CLOSING)) {
    if (found.size >= MAX_DELIVERED) break
    found.add(Number(match[1]))
  }
  return [...found]
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function parseRecord(line: string): SharedBlockerRecord | undefined {
  try {
    const value = JSON.parse(line) as Record<string, unknown>
    const { ticket, pullRequest, verdict, delivers, at } = value
    if (value.v !== 1 || !isNumber(ticket) || !isNumber(pullRequest) || (verdict !== 'shared' && verdict !== 'split')) return undefined
    if (!Array.isArray(delivers) || delivers.length > MAX_DELIVERED || !delivers.every(isNumber) || typeof at !== 'string' || !ISO.test(at)) return undefined
    return { v: 1, ticket, pullRequest, verdict, delivers, at }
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

/**
 * Why the claim "my check is red only for the shared blocker `blocker`" is not believed, or undefined when it is: this clone filed or found that ticket, after
 * the delegation was routed (`since`), for a pull request of the delegation's ticket, and the last such filing says every blocking advisory is shared. The
 * ticket of the delegation is the route's, never the delegate's word; a delegation that fixes the blocker itself can never claim it.
 */
export function blockerClaimFault(records: readonly SharedBlockerRecord[], claim: { blocker: number; ticket: number | null; since: string | null }): ClaimFault | undefined {
  const { blocker, ticket, since } = claim
  if (ticket === null) return 'no-delegation-ticket'
  if (blocker === ticket) return 'own-blocker'
  const filed = records.filter((record) => record.ticket === blocker)
  if (filed.length === 0) return 'not-filed'
  const delivered = filed.filter((record) => record.delivers.includes(ticket))
  if (delivered.length === 0) return 'other-delivery'
  const recent = delivered.filter((record) => since === null || record.at >= since)
  if (recent.length === 0) return 'before-route'
  const last = recent.reduce((latest, record) => (record.at >= latest.at ? record : latest))
  return last.verdict === 'shared' ? undefined : 'own-advisories'
}
