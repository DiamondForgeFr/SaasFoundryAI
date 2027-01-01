/**
 * The answer of `sf security ticket` (#1523, FR-WORKFLOW-10, DS-WORKFLOW-02): one ticket per shared blocker, found or created through the ticket
 * tool. It is the document MoltenTerm and every coding agent read after `sf security classify` said a blocker is shared, so it is **versioned**
 * (`securityTicketVersion`) and **stable** on the same terms as the answer of `classify` (`../contract.ts`): a key is never renamed or given another
 * meaning inside a version, an outcome or a reason is never removed. `docs/cli/sf-security.md` (and its French page) say each list below, and a spec
 * fails when a page and a list differ.
 *
 * ## What an outcome says
 *
 * | outcome        | exit | what happened                                                                                                             |
 * | -------------- | ---- | ------------------------------------------------------------------------------------------------------------------------- |
 * | `created`      | `0`  | No open ticket of a maintainer listed the advisories: one bug was created, and `ticket` is its number                      |
 * | `reused`       | `0`  | An open ticket of a maintainer already listed one of them: `ticket` is that ticket, `added` is what this run put in it     |
 * | `would-create` | `0`  | `--dry-run`: what `created` would do. Nothing was written                                                                  |
 * | `would-reuse`  | `0`  | `--dry-run`: what `reused` would do. Nothing was written                                                                   |
 * | `not-shared`   | `0`  | The check is not a shared blocker (`own`, `not-scan`, `not-classified`): there is nothing to file, and `reason` says why   |
 * | `unsupported`  | `2`  | The ticket tool cannot do it (`missing` says which commands): nothing was created, `advisories` lists what to file by hand |
 * | `refused`      | `2`  | A rule of the command says no (`reason`): nothing was created, and the message says when a ticket was written before it    |
 * | `failed`       | `1`  | A call to the ticket tool failed (`reason`): the message says which ticket was created or written before it, or that one may exist |
 *
 * ## The safe side
 *
 * The repository can be public: anyone can open an issue, comment on one or write a marker in it. A ticket counts as the ticket of a blocker only
 * when a marker line is inside its one generated block and its author can write to the repository (`OWNER`, `MEMBER`, `COLLABORATOR`, and, when the
 * ticket tool read it, a permission of `admin`, `maintain` or `write`; an `OWNER` stands without one, and a `MEMBER` or `COLLABORATOR` whose permission
 * could not be read is read and linked, but never written to); the tickets of anyone else are listed in `ignored` and used for nothing: never reused,
 * never a reason not to create one, never the "earlier" ticket that closes ours. The only ticket this command ever closes is the one this very run
 * created, when it holds nothing but what the run wrote and everything it holds is already in the earlier ticket. Whatever an advisory, a package or a
 * location says is untrusted text: an id is checked against a strict shape, and the rest is cleaned and written inside a code span, so that no mention,
 * reference, link or HTML of a report reaches the ticket.
 */

import type { TicketId } from './found'

/** The version of the answer. A ticket is a number, or a key as text in a project whose tickets are keys (`workflow.ticketKey`); a pull request is a number. */
export const TICKET_VERSION = 1

export const TICKET_OUTCOMES = ['created', 'reused', 'would-create', 'would-reuse', 'not-shared', 'unsupported', 'refused', 'failed'] as const
export type TicketOutcome = (typeof TICKET_OUTCOMES)[number]

/** The exit code of each outcome (`.claude/docs/exit-codes.md`): `0` for an answer, `2` when a rule or the tool says no, `1` when a call failed. */
export const TICKET_EXIT_CODES: Readonly<Record<TicketOutcome, 0 | 1 | 2>> = {
  created: 0,
  reused: 0,
  'would-create': 0,
  'would-reuse': 0,
  'not-shared': 0,
  unsupported: 2,
  refused: 2,
  failed: 1
}

/** Why the ticket tool cannot file the blocker (`outcome: unsupported`). */
export const UNSUPPORTED_REASONS = ['no-ticket-tool', 'adapter-not-installed', 'no-contract', 'adapter-unreadable', 'missing-capability'] as const
export type UnsupportedReason = (typeof UNSUPPORTED_REASONS)[number]

/** Which rule of the command refused (`outcome: refused`). */
export const REFUSED_REASONS = [
  'search-incomplete',
  'invalid-advisory',
  'too-many-advisories',
  'ticket-full',
  'ambiguous-block',
  'ticket-locked',
  'untrusted-account',
  'ticket-gate',
  'milestone-unreadable'
] as const
export type RefusedReason = (typeof REFUSED_REASONS)[number]

/** Which call failed (`outcome: failed`). */
export const FAILED_REASONS = ['search-failed', 'create-failed', 'write-failed'] as const
export type FailedReason = (typeof FAILED_REASONS)[number]

export type TicketReason = UnsupportedReason | RefusedReason | FailedReason | string

/** The ticket tool commands the flow needs, and the capability that declares each (`capabilities --json`). */
export const REQUIRED_COMMANDS = {
  'create-ticket': 'ticket',
  'edit-ticket': 'ticket',
  comment: 'ticket',
  'find-tickets': 'find-or-create',
  'close-duplicate': 'find-or-create'
} as const
export type RequiredCommand = keyof typeof REQUIRED_COMMANDS

/** The capability this ticket adds to the adapter contract: the search of tickets by what their body says, and the close of a duplicate. */
export const FIND_OR_CREATE_CAPABILITY = 'find-or-create'
export const FIND_OR_CREATE_COMMANDS = ['find-tickets', 'close-duplicate'] as const

/** One advisory of the answer: as much of it as the table of the ticket holds. */
export interface TicketAdvisory {
  id: string
  package: string
  version: string | null
  fixedVersion: string | null
  surface: string
  location: string
}

/** What a run put in a ticket (`reused`) or in the one it created (`created`). */
export interface TicketAdded {
  /** The ids of the advisories the ticket did not list and now does. */
  advisories: string[]
  /** The pull request was not in the list of blocked pull requests and now is. */
  pullRequest: boolean
}

export interface TicketAnswer {
  securityTicketVersion: typeof TICKET_VERSION
  pullRequest: number
  /** The check as it was asked, with the characters a terminal acts on replaced and cut to 200. */
  check: string
  dryRun: boolean
  outcome: TicketOutcome
  /** Why, for `not-shared`, `unsupported`, `refused` and `failed`; `null` for the others. */
  reason: TicketReason | null
  /** What to do, in one sentence this command wrote: no word of the report is in it. */
  message: string
  /** The verdict of `sf security classify`, run in process. */
  verdict: string
  /** The ticket to read and to fix, or `null` when there is none. */
  ticket: TicketId | null
  /** The column of the board `ticket` is in, as the ticket tool says it (#1524): `null` when it is on no column, when it could not be read, and when there is no ticket to work on. */
  ticketStatus: string | null
  /**
   * Whether the fix of `ticket` is already being delivered (#1524): `true` when its column is In progress or a later one before the last, `false` when it is an
   * earlier one, the last one (an open ticket there, with the check still red, is delivered by nobody) or none, `null` when that could not be told (no ticket to
   * work on, the board could not be read, a column the workflow does not name). A session starts no second fix of a ticket that is under way, and reads the status
   * itself before it starts one when this is `null`.
   */
  fixUnderWay: boolean | null
  /** The milestone a created ticket was put in, `null` when it was not created or the project names none being prepared. */
  milestone: string | null
  added: TicketAdded
  /** The closed tickets of a maintainer that listed one of the advisories: the created ticket links them, and none is reopened. */
  linked: TicketId[]
  /** The ticket this run created and closed as a duplicate of `of`, the earlier one. */
  duplicate: { closed: TicketId; of: TicketId } | null
  /** The other open tickets of a maintainer that list one of the advisories: not touched. */
  others: TicketId[]
  /** The tickets that carry a marker of one of the advisories and whose author cannot write to the repository: used for nothing. */
  ignored: Array<{ ticket: TicketId; reason: 'author-not-maintainer' }>
  /** The shared advisories (empty when the check is not a shared blocker). */
  advisories: TicketAdvisory[]
  /** The commands the ticket tool lacks, for `unsupported`. */
  missing: string[]
  /** Things that are not as they should be and that the outcome does not say: a ticket the search did not see, a duplicate that could not be closed. */
  warnings: string[]
}

/** What `--json` prints, with exit code 1, when the command cannot be used (no manifest, a `--pr` or a `--check` that is not valid). */
export interface TicketFailure {
  securityTicketVersion: typeof TICKET_VERSION
  error: string
}

/**
 * The words each reason is told in. They are this command's: no word of a report, a ticket or a check is in them. None of them says what was or was not
 * written: that depends on the point of the run where it stopped, and the run adds it (`run.ts`): "Nothing was created or changed", or the ticket that was.
 */
export const REASON_SENTENCES: Readonly<Record<UnsupportedReason | RefusedReason | FailedReason, string>> = {
  'no-ticket-tool': 'The project has no ticket tool (workflow.tool in .saasfoundry.json), so there is no ticket to find or create.',
  'adapter-not-installed': 'The adapter of the ticket tool, or the workflow script that applies the rules of ticket creation, is not installed in this project: run sf update.',
  'no-contract': 'The adapter of the ticket tool declares no contract (no capabilities command): it cannot say what it implements.',
  'adapter-unreadable': 'The adapter of the ticket tool declares a contract this command cannot read.',
  'missing-capability':
    'The adapter of the ticket tool does not declare the find-or-create capability (or a ticket command this flow needs): refresh it with sf update, or use a tool whose adapter does.',
  'search-incomplete':
    'The ticket tool lists more open issues than this command reads (the open issues of a repository are read to their end before a ticket is created), so a ticket for these advisories could be among the rest.',
  'invalid-advisory': 'An advisory of the report has an id that is not an advisory id, so it is not written in a ticket.',
  'too-many-advisories': 'There are more shared advisories than one ticket holds: file them by hand, or fix the dependencies that bring them.',
  'ticket-full': 'The ticket already lists as many pull requests or advisories as a ticket body holds, so this run cannot add to it.',
  'ambiguous-block':
    'A ticket holds the marker of one of these advisories without one generated block that this command can read (it holds two, or the markers of a block are damaged), so this run cannot tell which text to rewrite, and it does not create a second ticket beside it: repair that ticket by hand.',
  'ticket-locked':
    'The description of this ticket holds what the ticket tool cannot write again, and rewriting it would destroy that: add what this run says to the ticket by hand, or take that content out of its description and run the command again.',
  'untrusted-account':
    'The account this command runs as cannot be relied on to find its own tickets again: the repository does not report it as someone who can write to it, or it could not be told (a token of an app has no account, or reading the account failed), so a ticket created now would not be found by the next run, and one more would follow for every pull request. Run it as an account that can write to the repository, and nothing is created until then.',
  'ticket-gate':
    'The ticket creation rules of this project refused the bug (rule 8, the SRS ticket gate, or a rule file that could not be read): see sf srs ticket-gate status. This command never uses an escape hatch, so the developer decides about the gate.',
  'milestone-unreadable': 'The milestone being prepared could not be read, so a ticket created now could land in none: run sf workflow line list to see why, then run the command again.',
  'search-failed':
    'The ticket tool could not be searched or read, or could not say whether the author of a ticket this run was about to write to is allowed to write to the repository: run the command again.',
  'create-failed': 'The ticket could not be created: run the command again.',
  'write-failed': 'A ticket could not be updated or closed, or did not hold what was written, or was closed while this run was writing to it: run the command again.'
}

/** `search-incomplete` on a tool whose search is late (`TicketBoard.late`): there it is not the number of tickets that stops a run. */
export const LATE_SEARCH_SENTENCE =
  'The ticket tool could not say that its search gave every open ticket, most often because an earlier creation got no answer and its search may not name that ticket yet: a ticket for these advisories could be missing from the answer. Wait some minutes, then run the command again.'

/** What the adapter of a key tool calls the content it cannot write again (`bodyLocked`), in words. Another name it may give is not repeated. */
const LOCKED_KINDS: Readonly<Record<string, string>> = {
  media: 'an image or a file',
  card: 'a smart link',
  table: 'a table',
  date: 'a date',
  status: 'a status',
  mention: 'a mention',
  panel: 'a panel',
  emoji: 'an emoji of the site',
  tasks: 'a task list',
  decisions: 'a decision list',
  expand: 'an expand',
  layout: 'columns',
  extension: 'a macro',
  markdown: 'marks of Markdown typed by hand'
}

/** The sentence that names what locks a ticket. */
export function lockedSentence(kinds: readonly string[]): string {
  const words = [...new Set(kinds.map((kind) => (Object.keys(LOCKED_KINDS).includes(kind) ? LOCKED_KINDS[kind] : 'something the tool does not know')))]
  return words.length === 0 ? '' : ` It holds: ${words.join(', ')}.`
}

/** What a creation says when its call was cut before it said whether the ticket exists, and the search did not return it: the ticket may exist. */
export const CREATE_UNCERTAIN_SENTENCE =
  'The ticket could not be created, or its creation did not answer in time, and the search did not return it: the ticket may exist, so look at the open tickets that list these advisories before you run the command again.'
