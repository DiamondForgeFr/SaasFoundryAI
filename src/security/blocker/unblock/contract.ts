/**
 * The answer of `sf security unblock list` and `sf security unblock verify` (#1525, FR-WORKFLOW-12): what the session tells the developer before the merge
 * of the fix of a shared blocker, and what it finds of each pull request the blocker lists after it.
 *
 * The answer is **versioned** (`securityUnblockVersion`) and **stable**: a key is never renamed or given another meaning inside a version, and an outcome, a
 * reason or a state is never removed. The lists below are the documented ones: `docs/cli/sf-security.md` (and its French page) say each one, and a spec
 * fails when a page and a list differ.
 *
 * Neither step merges, pushes, re-runs or closes anything. `list` writes nothing; `verify` writes one record in the ticket of the blocker, and nothing else.
 */

import type { TicketId } from '../ticket/found'

export const UNBLOCK_VERSION = 1

export type UnblockStep = 'list' | 'verify'

export const UNBLOCK_OUTCOMES = ['ready', 'not-ready', 'merged', 'evaluated', 'not-merged', 'refused', 'unsupported', 'failed'] as const
export type UnblockOutcome = (typeof UNBLOCK_OUTCOMES)[number]

/** Why the fix pull request is not one to ask a merge for yet (`not-ready`). */
export const NOT_READY_REASONS = [
  'fix-closed',
  'fix-draft',
  'fix-conflicting',
  'mergeability-unknown',
  'scan-not-run',
  'scan-pending',
  'scan-red',
  'gate-red',
  'gate-unavailable',
  'head-moved',
  'base-changed'
] as const
export type NotReadyReason = (typeof NOT_READY_REASONS)[number]

/** Why a step is refused: a rule says no, and nothing is written. */
export const UNBLOCK_REFUSED_REASONS = [
  'no-scan-declared',
  'declaration-invalid',
  'no-report-declared',
  'not-a-blocker-ticket',
  'ticket-not-believed',
  'ambiguous-block',
  'ticket-locked',
  'not-the-fix',
  'fix-from-fork',
  'record-too-large'
] as const
export type UnblockRefusedReason = (typeof UNBLOCK_REFUSED_REASONS)[number]

export const UNBLOCK_UNSUPPORTED_REASONS = ['unsupported-forge', 'no-ticket-tool', 'adapter-not-installed', 'no-contract', 'adapter-unreadable', 'missing-capability'] as const
export type UnblockUnsupportedReason = (typeof UNBLOCK_UNSUPPORTED_REASONS)[number]

export const UNBLOCK_FAILED_REASONS = ['gh-missing', 'no-access', 'rate-limited', 'no-network', 'forge-error', 'ticket-read-failed', 'ticket-write-failed'] as const
export type UnblockFailedReason = (typeof UNBLOCK_FAILED_REASONS)[number]

export type UnblockReason = NotReadyReason | UnblockRefusedReason | UnblockUnsupportedReason | UnblockFailedReason

/** What `list` says of a pull request the ticket lists: only `will-unblock` is in the merge message. */
export const LIST_STATES = ['will-unblock', 'other-base', 'conflicting', 'own-advisories', 'no-verdict', 'already-green', 'closed', 'merged', 'unknown'] as const
export type ListState = (typeof LIST_STATES)[number]

/** What `verify` says of a pull request the ticket lists, and what the ticket records: only `green` is unblocked. */
export const VERIFY_STATES = ['green', 'blocked', 'red', 'pending', 'no-verdict', 'needs-new-run', 'conflicting', 'other-base', 'closed', 'merged', 'unknown'] as const
export type VerifyState = (typeof VERIFY_STATES)[number]

export type UnblockState = ListState | VerifyState

export interface UnblockEntry {
  pullRequest: number
  state: UnblockState
  /** The branch it goes into, cleaned; `null` when it could not be read. */
  base: string | null
  /** The head the state was read at; `null` when the pull request could not be read. */
  head: string | null
  /** The tickets it delivers, by its branch and its closing keywords: whose branch it is. */
  delivers: TicketId[]
  /** The run of the scan the state rests on; `null` when it rests on none. */
  run: number | null
  /** The advisories that still block it. */
  advisories: string[]
  /** Why a state is `unknown` or `red`, or why its report could not be read. */
  reason: string | null
  /** What it still needs, in words; `null` for one that needs nothing. */
  needs: string | null
}

export interface UnblockAnswer {
  securityUnblockVersion: typeof UNBLOCK_VERSION
  step: UnblockStep
  /** The ticket of the shared blocker. */
  ticket: TicketId
  /** The pull request that fixes it. */
  fix: number
  dryRun: boolean
  outcome: UnblockOutcome
  reason: UnblockReason | null
  message: string
  /** The branch the fix goes into, and the head of the fix the answer is about. */
  base: string | null
  head: string | null
  /** The commit the merge of the fix put on its base (`verify`). */
  fixCommit: string | null
  /** The pull requests this merge unblocks (`list`), or that a run shows unblocked (`verify`). */
  unblocks: number[]
  /** Every other pull request the ticket lists, and these, in the order of the ticket, the fix apart. */
  pullRequests: UnblockEntry[]
  /** What happened to the record of the ticket (`verify`); `null` when there was none to write. */
  record: 'written' | 'unchanged' | 'would-write' | null
  warnings: string[]
}

/** The exit code of each outcome: `0` an answer, `2` a rule or the ticket tool says no, `1` a call that failed (and a command that cannot be used). */
export const UNBLOCK_EXIT_CODES: Record<UnblockOutcome, 0 | 1 | 2> = {
  ready: 0,
  'not-ready': 0,
  merged: 0,
  evaluated: 0,
  'not-merged': 0,
  refused: 2,
  unsupported: 2,
  failed: 1
}

/** The answer of a command that cannot be used (exit `1`) with `--json`. */
export interface UnblockFailure {
  securityUnblockVersion: typeof UNBLOCK_VERSION
  error: string
}

export const UNBLOCK_REASON_SENTENCES: Record<UnblockReason, string> = {
  'fix-closed': 'The fix pull request is closed without a merge.',
  'fix-draft': 'The fix pull request is still a draft: run ready-pr first.',
  'fix-conflicting': 'The fix pull request conflicts with its base: GitHub runs nothing on it until the conflicts are resolved.',
  'mergeability-unknown': 'GitHub has not yet said whether the fix pull request can be merged: run this again in a moment.',
  'scan-not-run': 'A declared check of the dependency scan has no verdict on the head of the fix pull request.',
  'scan-pending': 'The dependency scan is still running on the head of the fix pull request.',
  'scan-red': 'The dependency scan fails on the head of the fix pull request.',
  'gate-red': 'The check that ready-pr applies is not green on the head of the fix pull request.',
  'gate-unavailable': 'The check that ready-pr applies could not be run here (a delegated worktree, or a workflow script that is not installed).',
  'head-moved': 'The fix pull request was pushed while it was read: run this again.',
  'base-changed': 'The base of the fix pull request changed while it was read: run this again.',
  'no-scan-declared': 'The project declares no dependency scan (security.scan).',
  'declaration-invalid': 'The declaration of the dependency scan (security.scan) is not usable.',
  'no-report-declared': 'The declaration of the dependency scan names no report.',
  'not-a-blocker-ticket': 'The ticket holds no block of a shared blocker (sf security ticket writes it).',
  'ticket-not-believed': 'The author of the ticket cannot write to the repository: what it lists is not used.',
  'ambiguous-block': 'The ticket holds two generated blocks of the same kind: which one is its own cannot be told.',
  'ticket-locked': 'The ticket holds what the ticket tool cannot write again (an image, a mention, a panel): the record would destroy it, so it was not written.',
  'not-the-fix': 'The pull request named as the fix delivers another ticket (neither its branch nor a closing keyword names this one).',
  'fix-from-fork': 'The pull request named as the fix comes from a fork.',
  'record-too-large': 'The record does not fit in the body of the ticket.',
  'unsupported-forge': 'The origin remote names no GitHub repository.',
  'no-ticket-tool': 'The project has no ticket tool.',
  'adapter-not-installed': 'The adapter of the ticket tool is not installed: run sf update.',
  'no-contract': 'The adapter of the ticket tool declares no contract.',
  'adapter-unreadable': 'The contract of the adapter of the ticket tool cannot be read.',
  'missing-capability': 'The ticket tool lacks a command this needs.',
  'gh-missing': 'The GitHub CLI (gh) is not installed.',
  'no-access': 'GitHub refused the read, or the pull request is not there.',
  'rate-limited': 'GitHub rate limit reached.',
  'no-network': 'GitHub could not be reached.',
  'forge-error': 'GitHub answered something that could not be read.',
  'ticket-read-failed': 'The ticket could not be read.',
  'ticket-write-failed': 'The record could not be written into the ticket.'
}
