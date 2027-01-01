import { ticketsDeliveredBy } from '../../../harness/shared-blockers'
import type { GithubRepository } from '../../../lines/protection'
import { showTicket, type TicketKeyStyle } from '../../../workflow/ticket-key'
import { declarationProblems, parseDeclaration } from '../../scan-declaration'
import { failureReason } from '../classify'
import type { BlockingAdvisory } from '../contract'
import { ForgeFailure, readPullRequest, type GhApi, type PullRequestFacts } from '../forge'
import { clean } from '../text'
import { BoardError, type TicketBoard } from '../ticket/board'
import { listsFinding, parseBody } from '../ticket/body'
import { lockedSentence } from '../ticket/contract'
import { canWriteTicket, isMaintainerTicket, type FoundTicket, type TicketId } from '../ticket/found'
import { writeTicket } from '../ticket/write'
import {
  UNBLOCK_REASON_SENTENCES,
  UNBLOCK_VERSION,
  type NotReadyReason,
  type UnblockAnswer,
  type UnblockEntry,
  type UnblockFailedReason,
  type UnblockOutcome,
  type UnblockReason,
  type UnblockRefusedReason,
  type UnblockStep,
  type UnblockUnsupportedReason,
  type VerifyState
} from './contract'
import { afterFix, blockingOf, latestRuns, type LatestRuns, type ScanContext } from './evaluate'
import { mergeRecord, type UnblockRecord } from './record'

/**
 * `sf security unblock` (#1525, FR-WORKFLOW-12): the two steps of the session once the fix of a shared blocker is ready, against a `GhApi`, a `TicketBoard`
 * and the gate of `ready-pr` that a spec stands in for.
 *
 * - `list`, before the merge: the fix pull request must be open, out of draft, mergeable, green on the scan and on the gate of `ready-pr`, at one head from the
 *   first read to the last. The answer names what the merge unblocks, read from the ticket (AC-1), and apart what it does not (AC-2).
 * - `verify`, after the merge: each pull request the ticket lists is read again with the runs proven to hold the fix (`evaluate.ts`, AC-3), and the ticket
 *   records the run that turned green or the advisories still blocking it (AC-4, `record.ts`).
 *
 * Neither merges, pushes, re-runs, closes or reopens anything (AC-5): every call to GitHub is a read, and the one write is the record of the ticket.
 */

export type GateResult = 'green' | 'red' | 'unavailable'

export interface UnblockDeps {
  gh: GhApi
  /** The repository the `origin` remote names, or `null` when it is not a GitHub repository. */
  repository: GithubRepository | null
  board: TicketBoard
  /** `security.scan` of the manifest, as it was read: unchecked. */
  scan: unknown
  /** The delivery branch patterns of the project, which say which tickets a branch delivers. */
  patterns: readonly string[]
  /** How the project writes a ticket: a number, or a key. */
  key: TicketKeyStyle
  /** The gate of `ready-pr` on the fix pull request (`workflow-cli.sh local-ci-gate <ticket> --pr <n>`), which changes nothing. */
  gate: (ticket: TicketId, pullRequest: number) => Promise<GateResult>
  sleep: (ms: number) => Promise<void>
}

export interface UnblockInput {
  ticket: TicketId
  fix: number
}

/** How long, and how many times, a mergeability GitHub has not computed yet is asked for again. */
export const MERGEABLE_WAIT_MS = 2_000
const MERGEABLE_READS = 3

/** What stops a step before it has an answer about the pull requests. */
class Stop extends Error {
  constructor(
    readonly outcome: UnblockOutcome,
    readonly reason: UnblockReason | null,
    message = reason === null ? '' : UNBLOCK_REASON_SENTENCES[reason]
  ) {
    super(message)
  }
}

const refused = (reason: UnblockRefusedReason): Stop => new Stop('refused', reason)
const unsupported = (reason: UnblockUnsupportedReason): Stop => new Stop('unsupported', reason)
const failed = (reason: UnblockFailedReason): Stop => new Stop('failed', reason)
const notReady = (reason: NotReadyReason, more = ''): Stop => new Stop('not-ready', reason, `Do not ask for the merge yet: ${UNBLOCK_REASON_SENTENCES[reason]}${more}`)

interface Opened {
  context: ScanContext
  ticket: FoundTicket
  /** The pull requests the ticket lists, the fix apart. */
  listed: number[]
  advisories: ReadonlySet<string>
  /** The rows of the table of the ticket: which package, version and location it lists each advisory for. */
  rows: Array<{ id: string; text: string }>
  fix: PullRequestFacts
}

/** The pull request, with its mergeability asked for again while GitHub has not computed it. */
async function readSettled(deps: UnblockDeps, repository: GithubRepository, number: number): Promise<PullRequestFacts> {
  let facts = await readPullRequest(deps.gh, repository, number)
  for (let read = 1; read < MERGEABLE_READS && facts.open && facts.mergeable === null; read++) {
    await deps.sleep(MERGEABLE_WAIT_MS)
    facts = await readPullRequest(deps.gh, repository, number)
  }
  return facts
}

/** What both steps need before they say anything: the declared scan, the ticket of the blocker and the pull request that fixes it, each checked. */
async function open(input: UnblockInput, deps: UnblockDeps): Promise<Opened> {
  if (deps.scan === undefined || deps.scan === null) throw refused('no-scan-declared')
  const parsed = parseDeclaration(deps.scan)
  if (!parsed.ok || declarationProblems(parsed.declaration).length > 0) throw refused('declaration-invalid')
  const { checks, report } = parsed.declaration
  if (report === undefined) throw refused('no-report-declared')
  if (report.format !== undefined && report.format !== '' && report.format !== 'moltenterm') throw refused('declaration-invalid')
  const repository = deps.repository
  if (repository === null || /^\.{1,2}$/.test(repository.owner) || /^\.{1,2}$/.test(repository.repo)) throw unsupported('unsupported-forge')

  const capabilities = await deps.board.capabilities()
  if (!capabilities.ok) throw unsupported(capabilities.reason)
  let ticket: FoundTicket | null
  try {
    ticket = await deps.board.read(input.ticket)
  } catch (error) {
    if (error instanceof BoardError) throw failed('ticket-read-failed')
    throw error
  }
  if (ticket === null) throw refused('not-a-blocker-ticket')
  if (!isMaintainerTicket(ticket)) throw refused('ticket-not-believed')
  const body = parseBody(ticket.body)
  if (body.blocks.length > 1) throw refused('ambiguous-block')
  if (body.advisories.length === 0) throw refused('not-a-blocker-ticket')

  const fix = await readSettled(deps, repository, input.fix)
  if (fix.fork) throw refused('fix-from-fork')
  if (!ticketsDeliveredBy(fix, deps.patterns, deps.key).includes(input.ticket)) throw refused('not-the-fix')
  return {
    context: { gh: deps.gh, repository, checks, report },
    ticket,
    listed: body.pullRequests.filter((number) => number !== input.fix),
    advisories: new Set(body.advisories),
    rows: body.rows,
    fix
  }
}

/** The answer, its keys in the order of the contract whatever a step set. */
function answerOf(step: UnblockStep, input: UnblockInput, fields: Pick<UnblockAnswer, 'outcome' | 'reason' | 'message'> & Partial<UnblockAnswer>): UnblockAnswer {
  const { dryRun = false, outcome, reason, message, base = null, head = null, fixCommit = null, unblocks = [], pullRequests = [], record = null, warnings = [] } = fields
  const about = { securityUnblockVersion: UNBLOCK_VERSION, step, ticket: input.ticket, fix: input.fix, dryRun, outcome, reason, message } as const
  return { ...about, base, head, fixCommit, unblocks, pullRequests, record, warnings }
}

/** A step that stopped: a `Stop`, or a call to GitHub that failed, told by its kind. Anything else is a defect, and is thrown. */
function stopped(step: UnblockStep, input: UnblockInput, error: unknown, fields: Partial<UnblockAnswer> = {}): UnblockAnswer {
  if (error instanceof Stop) return answerOf(step, input, { ...fields, outcome: error.outcome, reason: error.reason, message: error.message })
  if (!(error instanceof ForgeFailure)) throw error
  const reason = failureReason(error.kind)
  return answerOf(step, input, { ...fields, outcome: 'failed', reason, message: UNBLOCK_REASON_SENTENCES[reason] })
}

/** One pull request of the answer, its keys in the order of the contract. */
function entryOf(
  pullRequest: number,
  facts: PullRequestFacts | null,
  { patterns, key }: Pick<UnblockDeps, 'patterns' | 'key'>,
  fields: Pick<UnblockEntry, 'state'> & Partial<UnblockEntry>
): UnblockEntry {
  const { state, run = null, advisories = [], reason = null, needs = null } = fields
  const [base, head, delivers] = facts === null ? [null, null, []] : [clean(facts.base, 200), facts.headSha, ticketsDeliveredBy(facts, patterns, key)]
  return { pullRequest, state, base, head, delivers, run, advisories, reason, needs }
}

/** Does the merge of the fix put it on this pull request: the same base, or a release pull request whose head is that base. */
const reachedByMerge = (facts: PullRequestFacts, base: string): boolean => facts.base === base || (!facts.fork && facts.headRef === base)

const settledState = (facts: PullRequestFacts): 'closed' | 'merged' | null => (facts.merged === true ? 'merged' : facts.open ? null : 'closed')

const SETTLED_NEEDS = { closed: 'Closed without a merge since: nothing to unblock.', merged: 'Merged since: nothing to unblock.' }

/** A declared check as the manifest writes it, for a sentence. */
const checkName = (text: string): string => `\`${clean(text, 200)}\``

/** What of the declared scan has no verdict on a head, in words; empty when every declared check has one. */
function unsaid({ latest, unrun }: LatestRuns): string[] {
  const waiting = latest.filter(({ result }) => result === 'pending' || result === 'none')
  return [
    ...unrun.map((pattern) => `no run of ${checkName(pattern)}`),
    ...waiting.map(({ run, result }) => `${checkName(run.label)} ${result === 'pending' ? 'is still running' : 'was cancelled or skipped'}`)
  ]
}

/** A declared check with no run at all may be one that never runs on this pull request: then it is the declaration that is wrong. */
const correction = (unrun: readonly string[]): string => (unrun.length === 0 ? '' : ` If ${unrun.map(checkName).join(', ')} does not run on every pull request, correct \`security.scan.checks\`.`)

/** A finding the ticket does not list, as a person tells it apart: its id alone, or with where it is when the ticket has that id elsewhere. */
function namedFinding(finding: BlockingAdvisory, listed: ReadonlySet<string>): string {
  if (!listed.has(finding.id)) return finding.id
  const version = finding.version === null ? '' : ` ${clean(finding.version, 64)}`
  return `${finding.id} (${clean(finding.package, 100)}${version} in ${clean(finding.location, 200)})`
}

/** What the merge of the fix will do for one pull request the ticket lists. */
async function beforeMerge(number: number, opened: Opened, deps: UnblockDeps): Promise<UnblockEntry> {
  const { context, fix, advisories, rows } = opened
  let facts: PullRequestFacts | null = null
  const entry = (fields: Parameters<typeof entryOf>[3]): UnblockEntry => entryOf(number, facts, deps, fields)
  try {
    facts = await readSettled(deps, context.repository, number)
    const settled = settledState(facts)
    if (settled !== null) return entry({ state: settled, needs: SETTLED_NEEDS[settled] })
    const [base, target] = [clean(facts.base, 200), clean(fix.base, 200)]
    if (!reachedByMerge(facts, fix.base)) {
      return entry({ state: 'other-base', needs: `Not unblocked by this merge: it goes into ${base}, which needs the fix too (a sync from ${target}, or a fix of its own), then a new scan run.` })
    }
    if (facts.mergeable === false) return entry({ state: 'conflicting', needs: `It conflicts with ${base}: GitHub runs no pull_request workflow on it until the conflicts are resolved.` })

    const scan = await latestRuns(context, facts.headSha)
    const failing = scan.latest.filter(({ result }) => result === 'failed')
    const blocking = await Promise.all(failing.map(({ run }) => blockingOf(context, run, facts?.headSha ?? '')))
    const run = (failing[0] ?? scan.latest[0])?.run.run?.id ?? null
    const others = blocking.flatMap((read) => read.findings).filter((finding) => !advisories.has(finding.id) || !listsFinding(rows, finding))
    if (others.length > 0) {
      const named = [...new Set(others.map((finding) => namedFinding(finding, advisories)))].join(', ')
      return entry({
        state: 'own-advisories',
        run,
        advisories: [...new Set(others.map((finding) => finding.id))],
        needs: `Also blocked by ${named}, which the ticket does not list: run \`sf security classify\` again on #${number}, which says whose it is.`
      })
    }
    // a check that has not spoken may hold a blocker of its own: nothing is announced for it
    const missing = unsaid(scan)
    if (missing.length > 0) {
      const needs = `No verdict yet on this head: ${missing.join(', ')}. Whether something of its own blocks it cannot be told: run this again once it has one.`
      return entry({ state: 'no-verdict', run, needs: `${needs}${correction(scan.unrun)}` })
    }
    if (failing.length === 0) return entry({ state: 'already-green', run, needs: 'Its latest scan run passes already.' })
    return entry({ state: 'will-unblock', run, reason: blocking.find((read) => read.reason !== null)?.reason ?? null })
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error
    return entry({ state: 'unknown', reason: failureReason(error.kind), needs: `It could not be read: run this again.` })
  }
}

/** A report that could not say what blocks a pull request the message names: said with it. */
function noteOf(entry: UnblockEntry): string {
  const what = entry.reason === 'scanner-input-failure' || entry.reason === 'no-blocking-advisory' ? 'its latest scan names no advisory' : 'its latest report could not be read'
  return `#${entry.pullRequest}: ${what}, so another blocker of its own is not ruled out`
}

const numbers = (list: readonly number[]): string => list.map((number) => `#${number}`).join(', ')

function mergeMessage(input: UnblockInput, entries: UnblockEntry[]): string {
  const unblocked = entries.filter((entry) => entry.state === 'will-unblock')
  if (entries.length === 0) return `merge #${input.fix}: ${showTicket(input.ticket)} lists no other pull request.`
  if (unblocked.length === 0) return `merge #${input.fix}: the merge is not shown to unblock any pull request ${showTicket(input.ticket)} lists, as they stand.`
  const notes = unblocked.filter((entry) => entry.reason !== null).map(noteOf)
  return `merge #${input.fix}, it unblocks ${numbers(unblocked.map((entry) => entry.pullRequest))}.${notes.length === 0 ? '' : ` (${notes.join('; ')}.)`}`
}

/** What the session tells the developer before the merge of the fix (AC-1, AC-2). Writes nothing. */
export async function listUnblock(input: UnblockInput, deps: UnblockDeps): Promise<UnblockAnswer> {
  let about: Partial<UnblockAnswer> = {}
  try {
    const opened = await open(input, deps)
    const { context, fix } = opened
    about = { base: clean(fix.base, 200), head: fix.headSha }
    const mergedAlready = (): UnblockAnswer =>
      answerOf('list', input, {
        ...about,
        outcome: 'merged',
        reason: null,
        message: `#${input.fix} is merged already: run \`sf security unblock verify --ticket ${input.ticket} --fix ${input.fix}\`.`
      })
    if (fix.merged === true) return mergedAlready()
    if (!fix.open) throw notReady('fix-closed')
    if (fix.draft !== false) throw notReady('fix-draft')
    if (fix.mergeable === false) throw notReady('fix-conflicting')
    if (fix.mergeable === null) throw notReady('mergeability-unknown')
    const scan = await latestRuns(context, fix.headSha)
    if (scan.latest.some(({ result }) => result === 'failed')) throw notReady('scan-red')
    if (scan.latest.some(({ result }) => result === 'pending')) throw notReady('scan-pending')
    const missing = unsaid(scan)
    if (missing.length > 0) throw notReady('scan-not-run', ` Missing: ${missing.join(', ')}.${correction(scan.unrun)}`)
    const gate = await deps.gate(input.ticket, input.fix)
    if (gate !== 'green') throw notReady(gate === 'red' ? 'gate-red' : 'gate-unavailable', ` \`workflow-cli.sh local-ci-gate ${input.ticket} --pr ${input.fix}\` says why.`)

    const entries: UnblockEntry[] = []
    for (const number of opened.listed) entries.push(await beforeMerge(number, opened, deps))
    // what was found green is the fix as it was read first: pushed, closed, turned into a draft, retargeted or in conflict since, it is not the one to merge
    const again = await readSettled(deps, context.repository, input.fix)
    if (again.merged === true) return mergedAlready()
    if (!again.open) throw notReady('fix-closed')
    if (again.draft !== false) throw notReady('fix-draft')
    if (again.headSha !== fix.headSha) throw notReady('head-moved')
    if (again.base !== fix.base) throw notReady('base-changed')
    if (again.mergeable === false) throw notReady('fix-conflicting')
    if (again.mergeable === null) throw notReady('mergeability-unknown')
    return answerOf('list', input, {
      ...about,
      outcome: 'ready',
      reason: null,
      message: mergeMessage(input, entries),
      unblocks: entries.filter((entry) => entry.state === 'will-unblock').map((entry) => entry.pullRequest),
      pullRequests: entries
    })
  } catch (error) {
    return stopped('list', input, error, about)
  }
}

/** How a pull request whose head does not hold the fix gets a run that does. */
function newRunOf(number: number, facts: PullRequestFacts): string {
  const base = clean(facts.base, 200)
  if (facts.mergeable === false) return `it conflicts with ${base}, and GitHub runs no pull_request workflow on it until the conflicts are resolved; then run verify again.`
  const act = facts.fork
    ? `its author takes ${base} into their branch`
    : `take ${base} into its branch (\`gh pr update-branch ${number}\`; ask the developer first for a branch the session does not deliver)`
  return `${act}, then run verify again.`
}

/** What a pull request still needs when no run is proven to hold the fix, or when its run says it is still blocked. */
function needsOf(state: VerifyState, number: number, facts: PullRequestFacts, said: { advisories: string[]; reason: string | null; unrun: string[] }): string | null {
  const absent = said.unrun.map(checkName).join(', ')
  switch (state) {
    case 'needs-new-run': {
      const none = absent === '' ? '' : `There is no run of ${absent} on its head. `
      return `${none}A declared scan check has no verdict proven to hold the fix, and re-running a run reuses the commit it ran: ${newRunOf(number, facts)}${correction(said.unrun)}`
    }
    case 'unknown':
      return `The log of its latest passing run cannot be read, so nothing proves that run held the fix: ${newRunOf(number, facts)}`
    case 'blocked':
      return `Still blocked by ${said.advisories.join(', ')}.`
    case 'red':
      return said.reason === 'log-unreadable'
        ? `Its scan check fails, and the log that would say whether that run held the fix cannot be read: ${newRunOf(number, facts)}`
        : 'Its scan check fails and no advisory can be named from its report: read the run.'
    case 'pending':
      return 'A scan run is still running: run verify again when it ends.'
    case 'no-verdict':
      return 'Its scan run was cancelled or skipped: it needs a new one.'
    default:
      return null
  }
}

/** What the runs after the merge say of one pull request the ticket lists. */
async function afterMerge(number: number, opened: Opened, commit: string, deps: UnblockDeps): Promise<UnblockEntry> {
  const { context, fix } = opened
  let facts: PullRequestFacts | null = null
  const entry = (fields: Parameters<typeof entryOf>[3]): UnblockEntry => entryOf(number, facts, deps, fields)
  try {
    facts = await readPullRequest(deps.gh, context.repository, number)
    const settled = settledState(facts)
    if (settled !== null) return entry({ state: settled, needs: SETTLED_NEEDS[settled] })
    const result = await afterFix(context, { number, head: facts.headSha, base: facts.base }, commit)
    if (result.state !== 'unproven') {
      // what a log that cannot be read asks for is a new run, so an update of the branch: GitHub has to be able to make it
      if (result.reason === 'log-unreadable') facts = { ...facts, mergeable: (await readSettled(deps, context.repository, number)).mergeable }
      return entry({ state: result.state, run: result.run, advisories: result.advisories, reason: result.reason, needs: needsOf(result.state, number, facts, result) })
    }
    // every run on a head that holds the fix does: what is left unproven is a declared check with no run
    if (result.headHolds) {
      const missing = result.unrun.map(checkName).join(', ')
      return entry({ state: 'needs-new-run', needs: `Its head holds the fix and there is no run of ${missing} on it: wait for one, or start one, then run verify again.${correction(result.unrun)}` })
    }
    const base = clean(facts.base, 200)
    // another base that has not taken the fix in: no run of this pull request can hold it, and what blocked it still does
    if (!reachedByMerge(facts, fix.base) && !result.baseHolds) {
      const last = (await latestRuns(context, facts.headSha)).latest.find(({ result: said }) => said === 'failed')
      const blocking = last === undefined ? { advisories: [] as string[] } : await blockingOf(context, last.run, facts.headSha)
      return entry({
        state: 'other-base',
        run: last?.run.run?.id ?? null,
        advisories: blocking.advisories,
        needs: `Not unblocked by that merge: ${base} does not hold the fix. It needs it (a sync from ${clean(fix.base, 200)}, or a fix of its own), then a new scan run.`
      })
    }
    facts = await readSettled(deps, context.repository, number)
    if (facts.mergeable === false) return entry({ state: 'conflicting', needs: `It conflicts with ${base}: GitHub runs no pull_request workflow on it until the conflicts are resolved.` })
    return entry({ state: 'needs-new-run', needs: needsOf('needs-new-run', number, facts, result) })
  } catch (error) {
    if (!(error instanceof ForgeFailure)) throw error
    return entry({ state: 'unknown', reason: failureReason(error.kind), needs: 'It could not be read: run verify again.' })
  }
}

function verifyMessage(input: UnblockInput, entries: UnblockEntry[]): string {
  if (entries.length === 0) return `${showTicket(input.ticket)} lists no pull request but the fix.`
  const green = entries.filter((entry) => entry.state === 'green').map((entry) => entry.pullRequest)
  const rest = entries.filter((entry) => entry.state !== 'green').map((entry) => `#${entry.pullRequest} (${entry.state})`)
  const shown = `${green.length} of ${entries.length} pull requests ${showTicket(input.ticket)} lists ${green.length === 1 ? 'is' : 'are'} shown unblocked by a run${green.length === 0 ? '' : `: ${numbers(green)}`}.`
  return rest.length === 0 ? shown : `${shown} Not: ${rest.join(', ')}.`
}

/** A merge of the record the body does not allow. */
class Refusal extends Error {
  constructor(
    readonly reason: 'ambiguous-block' | 'record-too-large' | 'ticket-locked',
    readonly kinds: string[] = []
  ) {
    super(reason)
  }
}

/** The record written into the ticket as `ticket/write.ts` writes, which is read again first: an open ticket or the one the merge closed. */
async function writeRecord(input: UnblockInput, record: UnblockRecord, deps: UnblockDeps, warnings: string[]): Promise<'written' | 'unchanged'> {
  const written = await writeTicket<null>(
    {
      number: input.ticket,
      accept(current) {
        // an author whose right to write cannot be told is read, never written to
        if (current === null || !canWriteTicket(current) || parseBody(current.body).advisories.length === 0) throw new BoardError('write')
        return current
      },
      merge(body) {
        const merged = mergeRecord(body, record)
        if (!merged.ok) throw new Refusal(merged.reason)
        return { body: merged.body, changed: merged.changed, added: null }
      },
      refuse: (reason, kinds) => new Refusal(reason === 'locked' ? 'ticket-locked' : 'record-too-large', kinds),
      holds(body) {
        const merged = mergeRecord(body, record)
        return merged.ok && !merged.changed
      }
    },
    { board: deps.board, sleep: deps.sleep, warnings }
  )
  return written.wrote ? 'written' : 'unchanged'
}

/** What a run says of each pull request after the merge of the fix, recorded in the ticket (AC-3, AC-4). */
export async function verifyUnblock(input: UnblockInput & { dryRun: boolean }, deps: UnblockDeps): Promise<UnblockAnswer> {
  let about: Partial<UnblockAnswer> = { dryRun: input.dryRun }
  try {
    const opened = await open(input, deps)
    const { fix } = opened
    about = { ...about, base: clean(fix.base, 200), head: fix.headSha }
    if (fix.merged !== true) {
      return answerOf('verify', input, { ...about, outcome: 'not-merged', reason: null, message: `#${input.fix} is not merged: run this after its merge, which is the developer's.` })
    }
    const commit = fix.mergeCommitSha
    if (commit === null) throw failed('forge-error')
    about = { ...about, fixCommit: commit }

    const entries: UnblockEntry[] = []
    for (const number of opened.listed) entries.push(await afterMerge(number, opened, commit, deps))
    about = { ...about, unblocks: entries.filter((entry) => entry.state === 'green').map((entry) => entry.pullRequest), pullRequests: entries }
    const answer = answerOf('verify', input, { ...about, outcome: 'evaluated', reason: null, message: verifyMessage(input, entries) })
    if (entries.length === 0) return answer

    const record: UnblockRecord = {
      fix: input.fix,
      base: fix.base,
      listed: opened.advisories,
      respaced: deps.key.style === 'key',
      rows: entries.map((entry) => ({ pullRequest: entry.pullRequest, state: entry.state as VerifyState, head: entry.head, run: entry.run, advisories: entry.advisories }))
    }
    try {
      if (input.dryRun) {
        const merged = mergeRecord(opened.ticket.body, record)
        if (!merged.ok) throw new Refusal(merged.reason)
        answer.record = merged.changed ? 'would-write' : 'unchanged'
      } else answer.record = await writeRecord(input, record, deps, answer.warnings)
    } catch (error) {
      const reason = error instanceof Refusal ? error.reason : error instanceof BoardError ? 'ticket-write-failed' : null
      if (reason === null) throw error
      return {
        ...answer,
        outcome: error instanceof Refusal ? 'refused' : 'failed',
        reason,
        message: `${UNBLOCK_REASON_SENTENCES[reason]}${error instanceof Refusal ? lockedSentence(error.kinds) : ''} ${answer.message}`
      }
    }
    return answer
  } catch (error) {
    return stopped('verify', input, error, about)
  }
}
