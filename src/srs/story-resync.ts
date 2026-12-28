import { Complexity, isComplexity } from '../builders/srs/types'
import { showTicket } from '../workflow/ticket-key'
import { canonicalSrsIdentity, ExistingSrsTicket, MAINTAINER_ASSOCIATIONS } from './spawn/reconciliation'
import { BodySync, canon, FieldResult, FreshStory, hashOf, parseStoryBody, syncStoryBody } from './story-body'

// `sf srs resync-story` (#1057): the Story spawned from an FR keeps the text the FR had when it was spawned. Once the FR is
// amended, this brings the Story back in line with the FR page as it reads now, without taking from the developer what the
// developer wrote: the parts of the body that derive from the FR are rewritten when they are still what the SRS proposed,
// held when someone has written in them, and everything else is left where it is. A Story past Backlog is never rewritten:
// it is told, by a comment, what the FR says now. Every change is recorded as a comment on the ticket, before the body is
// written, so a run that stops halfway leaves the record and finishes on the next.

/** One ticket as the ticket tool reads it, fresh. */
export interface TicketRecord {
  number: string
  title: string
  body: string
  state: 'OPEN' | 'CLOSED'
  stateReason: string | null
  url: string
  labels: string[]
  /** The status the board holds; null when the ticket is not on the board. */
  boardStatus: string | null
  comments: Array<{ body: string; authorAssociation: string | null }>
  /** Stands for the title and the body that were read, for a tool that writes only while a ticket still has them (Jira, #1579). */
  revision?: string
  /** What the body holds and a rewrite would destroy, for a tool whose text is no Markdown. */
  bodyLocked?: string[]
}

export interface TicketChange {
  title?: string
  body?: string
  /** The one of the ticket the change was made on. */
  revision?: string
}

/** What a re-sync reads from and writes to the ticket tool: always through the workflow CLI, never from here. */
export interface TicketIO {
  readTicket: (number: string) => TicketRecord
  editTicket: (number: string, change: TicketChange) => void
  /**
   * Whether a change would be taken, asked of a tool that gives a `revision`, and written nowhere. Throws when it would not. It answers with what
   * the write would take away without a word in the text (an alignment, a colour, the address of a link), which only a person can have added.
   */
  checkEdit?: (number: string, change: TicketChange) => string[] | undefined
  comment: (number: string, body: string) => void
  setComplexity: (number: string, level: Complexity) => void
  /** Those of these adapter commands the ticket tool does not declare. Throws when what it declares cannot be read. */
  undeclaredCommands: (commands: string[]) => string[]
}

export type StoryMode = 'rewrite' | 'comment-only'

export interface ComplexityPlan {
  /** The label the Story carries. */
  label?: Complexity
  /** What the FR page says. */
  proposed?: Complexity
  /**
   * `set`: the Story has no label. `replace`: the label is still what the SRS last proposed (or the Story has no marker, and is in Backlog).
   * `keep`: someone retagged it, which a re-sync never undoes. `report`: past Backlog, so the comment says it. `none`: nothing to do.
   */
  action: 'none' | 'set' | 'replace' | 'keep' | 'report'
  /** A Story with no marker has no record of what the SRS proposed: the label is replaced as it is in Backlog, and the comment says so. */
  legacy?: boolean
}

export interface StoryPlan {
  ticket: TicketRecord
  mode: StoryMode
  /** What put the Story in that mode, for the output. */
  modeReason: string
  sync: BodySync
  complexity: ComplexityPlan
  /** What this run would record: one token per field, and the complexity, that differ. */
  tokens: string[]
  /** `present`: the latest sync comment of a maintainer already records exactly this. */
  comment: 'none' | 'would-post' | 'present'
  commentBody?: string
  writes: { title?: string; body?: string; complexity?: Complexity }
}

const SYNC_COMMENT = /^<!--\s*sf-srs-story-sync:\s*(\S+)((?:\s+[a-z]+=\S+)*)\s*-->/

const sameText = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/** The complexity label a ticket carries, if it carries one. */
export function complexityOf(labels: string[]): Complexity | undefined {
  for (const label of labels) {
    const match = /^complexity:\s*(\S+)$/i.exec(label.trim())
    if (match && isComplexity(match[1].toLowerCase())) return match[1].toLowerCase() as Complexity
  }
  return undefined
}

/**
 * Rewrite, or comment only. Only a Story in the first status of the workflow, read from the manifest, has its body rewritten: from
 * the next status on someone may be building from it. One that is not on the board has not started (a Story spawned and never boarded).
 */
export function modeOf(boardStatus: string | null, statuses: string[]): { mode: StoryMode; reason: string } {
  if (boardStatus === null) return { mode: 'rewrite', reason: 'not on the board, so nothing has started' }
  const first = statuses[0]
  if (first && sameText(first, boardStatus)) return { mode: 'rewrite', reason: `in the "${boardStatus}" status, the first of the workflow` }
  if (!first) return { mode: 'comment-only', reason: `in the "${boardStatus}" status, and the manifest declares no workflow.statuses to say which status is the first` }
  return { mode: 'comment-only', reason: `in the "${boardStatus}" status, past "${first}"` }
}

/**
 * The body of a Story that could be rewritten is left alone when the ticket tool says that a rewrite would destroy something in it, or, once
 * asked about this very change, that it would take away a look somebody gave it (`lost`).
 */
function lockedModeOf(ticket: TicketRecord, byStatus: { mode: StoryMode; reason: string }, lost: string[]): { mode: StoryMode; reason: string } {
  if (byStatus.mode !== 'rewrite') return byStatus
  const locked = ticket.bodyLocked ?? []
  const kinds = locked.filter((kind) => kind !== 'markdown')
  const why =
    kinds.length > 0
      ? `its description holds what a rewrite would destroy (${kinds.join(', ')})`
      : locked.length > 0
        ? 'its description would not read the same once written again: marks of Markdown typed in it (a line of three backticks, a "1.") would become code or a list, and two lists that follow each other would become one'
        : lost.length > 0
          ? `a rewrite would take away what somebody gave its text in the ticket tool, and Markdown cannot say (${lost.join(', ')})`
          : undefined
  return why ? { mode: 'comment-only', reason: `${byStatus.reason}, and ${why}` } : byStatus
}

function planComplexity(label: Complexity | undefined, fresh: FreshStory, mode: StoryMode, marker: { complexity?: Complexity } | undefined): ComplexityPlan {
  const proposed = fresh.complexity
  const plan: ComplexityPlan = { label, proposed, action: 'none' }
  if (!proposed || proposed === label) return plan
  if (mode === 'rewrite') {
    if (!label) return { ...plan, action: 'set' }
    // The label is replaced only when it is still what the SRS last proposed: a developer's retag is never undone
    if (!marker) return { ...plan, action: 'replace', legacy: true }
    return { ...plan, action: marker.complexity === label ? 'replace' : 'keep' }
  }
  // Past Backlog: said, never changed. A level the SRS proposed before, and the developer moved from, is not said again
  if (marker && marker.complexity === proposed) return plan
  return { ...plan, action: 'report' }
}

/** The tokens of a sync comment: `field=<hash of what the ticket holds>~<hash of what the FR says>`. */
function tokensOf(fields: FieldResult[], complexity: ComplexityPlan): string[] {
  const tokens = fields.filter((field) => field.outcome !== 'unchanged').map((field) => `${field.key}=${hashOf(field.current ?? '')}~${hashOf(field.fresh)}`)
  if (complexity.action === 'set' || complexity.action === 'replace' || complexity.action === 'report') tokens.push(`complexity=${complexity.label ?? '-'}~${complexity.proposed}`)
  return tokens
}

/**
 * The tokens the latest sync comment of a maintainer records for this FR. The repository may be public and the marker is plain
 * text: a comment of anyone else never counts, or a stranger could keep a change from being recorded.
 * `authorsUntold`: the ticket tool never says what its authors are to the project (Jira, where the people of the site write). A comment
 * with no word on its author then counts, or every run would post the same comment again.
 */
function recordedTokens(ticket: TicketRecord, frId: string, authorsUntold: boolean): Set<string> | undefined {
  for (let index = ticket.comments.length - 1; index >= 0; index--) {
    const comment = ticket.comments[index]
    const untold = authorsUntold && comment.authorAssociation === null
    if (!untold && !MAINTAINER_ASSOCIATIONS.has((comment.authorAssociation ?? '').toUpperCase())) continue
    const match = SYNC_COMMENT.exec(comment.body.trimStart())
    if (match && sameText(match[1], frId)) return new Set(match[2].trim().split(/\s+/).filter(Boolean))
  }
  return undefined
}

export function planStory(
  ticket: TicketRecord,
  fresh: FreshStory,
  frPageUrl: string,
  statuses: string[],
  authorsUntold = false,
  takesComment?: (text: string) => boolean,
  lost: string[] = []
): StoryPlan {
  const { mode, reason } = lockedModeOf(ticket, modeOf(ticket.boardStatus, statuses), lost)
  const marker = parseStoryBody(ticket.body, ticket.revision !== undefined).marker
  const complexity = planComplexity(complexityOf(ticket.labels), fresh, mode, marker)
  const sync = syncStoryBody({ title: ticket.title, body: ticket.body }, fresh, {
    readOnly: mode === 'comment-only' ? `the Story is ${reason.replace(/, and the manifest.*$/, '')}: its body is left to you` : undefined,
    complexity: fresh.complexity ?? marker?.complexity
  })
  const tokens = tokensOf(sync.fields, complexity)
  const rewrite = mode === 'rewrite'
  const plan: StoryPlan = {
    ticket,
    mode,
    modeReason: reason,
    sync,
    complexity,
    tokens,
    comment: 'none',
    writes: {
      ...(rewrite && sync.titleChanged ? { title: sync.title } : {}),
      ...(rewrite && sync.bodyChanged ? { body: sync.body } : {}),
      ...(complexity.action === 'set' || complexity.action === 'replace' ? { complexity: complexity.proposed } : {})
    }
  }
  if (tokens.length > 0) {
    const recorded = recordedTokens(ticket, fresh.frId, authorsUntold)
    plan.comment = recorded && tokens.every((token) => recorded.has(token)) ? 'present' : 'would-post'
    plan.commentBody = renderSyncComment(plan, fresh, frPageUrl, takesComment)
  }
  return plan
}

// ── The comment ──────────────────────────────────────────────────────────────────────────────────

const SNIPPET_CAP = 4000
const COMMENT_CAP = 60000

function fenced(text: string, cap: number): string {
  const shown = text.length > cap ? `${text.slice(0, cap)}\n… (${text.length - cap} more characters)` : text
  const longest = Math.max(2, ...(shown.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}markdown\n${shown}\n${fence}`
}

function renderBody(plan: StoryPlan, fresh: FreshStory, frPageUrl: string, cap: number): string {
  const { ticket, sync, complexity } = plan
  // A tool with a revision joins what is typed under the marker to the section above it: the text is kept, its place is not, and that section
  // no longer reads as the SRS wrote it
  const kept = ticket.revision === undefined ? 'Dependencies and every section of your own were left as they were.' : 'The text of Dependencies and of every section of your own was kept.'
  const { belowMarker } = parseStoryBody(ticket.body, ticket.revision !== undefined)
  const moved = belowMarker === undefined ? '' : ` What was typed beside or below the sync marker is now the end of "${belowMarker}", and every later re-sync leaves that section as it is.`
  const lines: string[] = [`<!-- sf-srs-story-sync: ${fresh.frId} ${plan.tokens.join(' ')} -->`, `## SRS re-sync of ${fresh.frId}`, '']
  lines.push(`The FR page [${fresh.title}](${frPageUrl}) says something this Story does not.`)
  lines.push(
    plan.mode === 'rewrite'
      ? `This Story is ${plan.modeReason}; its body was re-synced from the FR page. ${kept}${moved}`
      : `This Story is ${plan.modeReason}; its body is not rewritten. What the FR page says now is below, for you to take where it applies.`
  )
  const rewritten = sync.fields.filter((field) => field.outcome === 'rewrite')
  const held = sync.fields.filter((field) => field.outcome === 'held')
  if (rewritten.length > 0) {
    lines.push('', '### Rewritten')
    for (const field of rewritten) {
      lines.push('', `**${field.heading}**${field.basis === 'shape' ? ' (this Story has no sync marker: the text was rewritten as it reads like the template)' : ''}`, '')
      lines.push(
        '<details><summary>Before</summary>',
        '',
        fenced(field.current ?? '', cap),
        '',
        '</details>',
        '',
        '<details open><summary>After</summary>',
        '',
        fenced(field.fresh, cap),
        '',
        '</details>'
      )
    }
  }
  if (held.length > 0) {
    lines.push('', plan.mode === 'rewrite' ? '### Held: merge by hand' : '### What the FR page says now')
    for (const field of held) {
      lines.push('', `**${field.heading}**: ${field.reason ?? 'held'}.`, '')
      if (field.current !== undefined) lines.push('<details><summary>On this ticket</summary>', '', fenced(field.current, cap), '', '</details>', '')
      lines.push('<details open><summary>On the FR page</summary>', '', fenced(field.fresh, cap), '', '</details>')
    }
  }
  if (complexity.action === 'set' || complexity.action === 'replace') {
    const legacy = complexity.legacy ? ' (this Story has no sync marker: the label is replaced as the Story is in Backlog)' : ''
    lines.push('', '### Complexity', '', `- \`complexity: ${complexity.label ?? 'none'}\` → \`complexity: ${complexity.proposed}\`${legacy}`)
  } else if (complexity.action === 'report') {
    const carried = complexity.label ? `\`complexity: ${complexity.label}\`` : 'no complexity label'
    lines.push(
      '',
      '### Complexity',
      '',
      `- The FR page now says \`${complexity.proposed}\`; the Story carries ${carried}. Retag with \`workflow-cli.sh retag ${ticket.number} ${complexity.proposed}\` if it is right.`
    )
  }
  return lines.join('\n')
}

/**
 * The comment that records what a re-sync did, or tells a Story past Backlog what the FR says now. Its first line is the marker a rerun finds.
 * `takes`: whether the ticket tool takes a text as it is. Jira takes less than GitHub, and a longer comment goes there as one block of code,
 * where no rerun finds the marker: the same comment would be posted each time.
 */
export function renderSyncComment(plan: StoryPlan, fresh: FreshStory, frPageUrl: string, takes?: (text: string) => boolean): string {
  for (const cap of takes ? [SNIPPET_CAP, 1500, 400] : [SNIPPET_CAP]) {
    const text = renderBody(plan, fresh, frPageUrl, cap)
    if (text.length <= COMMENT_CAP && (takes?.(text) ?? true)) return text
  }
  return renderBody(plan, fresh, frPageUrl, takes ? 100 : 400)
}

// ── Choosing the Story ───────────────────────────────────────────────────────────────────────────

/** A Story the run reports: open, to be read and planned, or closed, which is only named. */
export interface StoryRef {
  number: string
  state: 'OPEN' | 'CLOSED'
  boardStatus: string | null
}

export type Selection = { refs: StoryRef[] } | { error: string; code: number }

const URL_IN_BODY = /https?:\/\/[^\s()<>[\]]+/g

/** Whether a body links the FR's page, the way the board's inspection finds the Story of an FR. */
export function linksFrPage(body: string, frPageUrl: string): boolean {
  const wanted = canonicalSrsIdentity(frPageUrl)
  return (body.match(URL_IN_BODY) ?? []).some((link) => canonicalSrsIdentity(link.replace(/[.,;]+$/, '')) === wanted)
}

/**
 * The Story to re-sync. The board's search finds the candidates; two open ones are an ambiguity the run will not resolve, and a
 * closed one is only named. `only` is `--ticket`: it skips the search, which can lag, and is refused when the ticket is not the
 * Story of this FR.
 */
export function selectStories(frId: string, frPageUrl: string, candidates: ExistingSrsTicket[], only: string | undefined, io: TicketIO): Selection {
  if (only) {
    const ticket = io.readTicket(only)
    if (!linksFrPage(ticket.body, frPageUrl)) return { code: 2, error: `${showTicket(only)} does not link the page of ${frId} (${frPageUrl}): it is not the Story spawned from it.` }
    if (/^<!--\s*sf-srs-amendment:/.test(ticket.body.trimStart()))
      return { code: 2, error: `${showTicket(only)} is the Story of an SRS amendment, not the Story spawned from ${frId}: it is not re-synced.` }
    const marker = parseStoryBody(ticket.body, ticket.revision !== undefined).marker
    if (marker && !sameText(marker.frId, frId)) return { code: 2, error: `${showTicket(only)} carries the sync marker of ${marker.frId}, not of ${frId}.` }
    return { refs: [{ number: ticket.number, state: ticket.state, boardStatus: ticket.boardStatus }] }
  }
  const open = candidates.filter((candidate) => candidate.state === 'OPEN')
  if (open.length > 1) {
    return { code: 2, error: `${frId} has several open Stories (${open.map((candidate) => showTicket(candidate.number)).join(', ')}): name the one to re-sync with --ticket <n>.` }
  }
  return { refs: candidates.map((candidate) => ({ number: candidate.number, state: candidate.state, boardStatus: candidate.boardStatus })) }
}

// ── Running it ───────────────────────────────────────────────────────────────────────────────────

export interface ResyncField {
  field: string
  heading: string
  outcome: 'unchanged' | 'would-rewrite' | 'rewritten' | 'held'
  reason?: string
}

export interface ResyncStory {
  number: string
  state: 'OPEN' | 'CLOSED'
  boardStatus: string | null
  mode: StoryMode | 'closed'
  /** Why the Story is in that mode. */
  modeReason?: string
  /** The title as it is and what a re-sync makes of it, when they differ. */
  title?: { outcome: ResyncField['outcome']; reason?: string; from: string; to: string }
  sections: ResyncField[]
  complexity?: { label?: Complexity; proposed?: Complexity; action: ComplexityPlan['action']; applied?: boolean }
  body: { status: 'unchanged' | 'would-write' | 'written' | 'refused' }
  comment: { status: 'none' | 'present' | 'would-post' | 'posted' }
  hint?: string
}

export interface ResyncResult {
  kind: 'resync-story'
  frId: string
  frPage: string
  dryRun: boolean
  stories: ResyncStory[]
}

export interface ResyncFailure {
  kind: 'resync-story'
  frId: string
  error: string
  applied: string[]
  pending: string[]
  rollbackHint: string
}

export type ResyncOutcome = { code: 0; result: ResyncResult; warning?: string } | { code: 2 | 5; message: string } | { code: 6; message: string; payload: ResyncFailure }

const CLOSED_HINT = 'A closed Story is not touched. An amendment of delivered work goes through an `srs:update` ticket and `sf srs spawn --amendment`.'

function describeFields(plan: StoryPlan, dryRun: boolean): Pick<ResyncStory, 'title' | 'sections'> {
  const named = (field: FieldResult): ResyncField => ({
    field: field.key,
    heading: field.heading,
    outcome: field.outcome === 'rewrite' ? (dryRun ? 'would-rewrite' : 'rewritten') : field.outcome,
    ...(field.reason ? { reason: field.reason } : {})
  })
  const [title, ...sections] = plan.sync.fields
  const renamed = title.outcome === 'unchanged' ? {} : { title: { outcome: named(title).outcome, ...(title.reason ? { reason: title.reason } : {}), from: title.current ?? '', to: title.fresh } }
  return { ...renamed, sections: sections.map(named) }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface ResyncRun {
  frId: string
  frPageUrl: string
  fresh: FreshStory
  /** The workflow's statuses, first to last, from the manifest. */
  statuses: string[]
  refs: StoryRef[]
  dryRun: boolean
  /** The ticket tool, as the manifest names it, for what a refusal says. */
  tool?: string
  /** The ticket tool never says what the author of a comment is to the project. */
  authorsUntold?: boolean
  /** Whether the ticket tool takes a comment as it is, for one that takes less than GitHub. */
  takesComment?: (text: string) => boolean
  /** Why the ticket tool cannot hold the body of the Story: it is then never rewritten, and only told by a comment. */
  unheld?: string
}

/** The adapter command each step is written with (`retag` sets the label with `set-complexity`). */
const STEP_COMMANDS: Record<string, string> = { comment: 'comment', 'title and body': 'edit-ticket', 'complexity label': 'set-complexity' }

/** Why these plans cannot be written with what the ticket tool declares, or `undefined` when they can. */
function undeclaredRefusal(plans: StoryPlan[], tool: string | undefined, io: TicketIO): { code: 2; message: string } | undefined {
  const wanted = plans.flatMap((plan) => stepsOf(plan).map((step) => ({ step, command: STEP_COMMANDS[step], ticket: showTicket(plan.ticket.number) })))
  if (wanted.length === 0) return undefined
  const missing = new Set(io.undeclaredCommands([...new Set(wanted.map(({ command }) => command))]))
  const blocked = wanted.filter(({ command }) => missing.has(command))
  if (blocked.length === 0) return undefined
  const what = blocked.map(({ step, command, ticket }) => `the ${step} of ${ticket} (\`${command}\`)`).join(', ')
  return {
    code: 2,
    message:
      `✗ resync-story: the ${tool ?? 'ticket tool'} adapter does not declare what this run needs, so it cannot write ${what}. Nothing was written, and no comment was posted.\n` +
      `  This is a limit of the ${tool ?? 'ticket tool'} adapter, not of the ticket. \`--dry-run\` shows what the FR page says now: change the ticket by hand in ${tool ?? 'the ticket tool'}.\n`
  }
}

/** The title and the body a plan would write, with the revision they were planned on when the tool gave one. Undefined when it writes neither. */
function changeOf({ writes, ticket }: StoryPlan): TicketChange | undefined {
  if (writes.title === undefined && writes.body === undefined) return undefined
  return {
    ...(writes.title !== undefined ? { title: writes.title } : {}),
    ...(writes.body !== undefined ? { body: writes.body } : {}),
    ...(ticket.revision !== undefined ? { revision: ticket.revision } : {})
  }
}

/**
 * What the ticket tool says of a change that is planned: `lost`, what it would take away, or why it would not take it (too long, changed
 * meanwhile). Asked only of a tool that can say so.
 */
function askEdit(plan: StoryPlan, io: TicketIO): { lost: string[] } | { refusal: { code: 2 | 5; message: string } } {
  const change = changeOf(plan)
  if (!change || plan.ticket.revision === undefined || !io.checkEdit) return { lost: [] }
  try {
    return { lost: io.checkEdit(plan.ticket.number, change) ?? [] }
  } catch (error) {
    // Exit 2 is a refusal of the adapter, which said why on stderr. Anything else is a ticket it could not read
    const refused = (error as { status?: unknown }).status === 2
    const why = refused ? 'the ticket tool refuses its new text, and says why above' : 'the ticket tool could not say whether it takes its new text'
    return { refusal: { code: refused ? 2 : 5, message: `✗ resync-story: ${showTicket(plan.ticket.number)} cannot be rewritten: ${why}. Nothing was written, and no comment was posted.\n` } }
  }
}

/** The steps a plan would write, in the order they are written. */
function stepsOf(plan: StoryPlan): string[] {
  return [
    ...(plan.comment === 'would-post' ? ['comment'] : []),
    ...(plan.writes.title !== undefined || plan.writes.body !== undefined ? ['title and body'] : []),
    ...(plan.writes.complexity ? ['complexity label'] : [])
  ]
}

/**
 * Plans every Story, then, unless it is a dry run, writes. Per Story and in this order: the comment (unless the latest of a
 * maintainer already records it), the title and body, the label. The ticket is read again just before, and refused when it is no
 * longer the one that was planned on. Nothing is written when a Story planned on cannot be read.
 */
export function runResync(run: ResyncRun, io: TicketIO): ResyncOutcome {
  const plans = new Map<string, StoryPlan>()
  const planOf = (ticket: TicketRecord, lost: string[] = []): StoryPlan => planStory(ticket, run.fresh, run.frPageUrl, run.statuses, run.authorsUntold, run.takesComment, lost)
  try {
    for (const ref of run.refs) {
      if (ref.state === 'CLOSED') continue
      const ticket = io.readTicket(ref.number)
      if (ticket.state === 'OPEN') plans.set(ref.number, planOf(ticket))
    }
  } catch (error) {
    return { code: 5, message: `✗ resync-story: could not read the Story of ${run.frId} — ${messageOf(error)}. Nothing was written.\n` }
  }

  if (run.unheld !== undefined && [...plans.values()].some((plan) => plan.mode === 'rewrite')) return { code: 2, message: run.unheld }

  let refusal: { code: 2 | 5; message: string } | undefined
  try {
    refusal = undeclaredRefusal([...plans.values()], run.tool, io)
  } catch (error) {
    refusal = { code: 5, message: `✗ resync-story: could not read what the adapter of the ticket tool declares — ${messageOf(error)}. Nothing was written.\n` }
  }
  // Asked before anything is told: a change that would take a person's look away is not made, and the comment gives that reason
  for (const [number, plan] of refusal ? [] : [...plans]) {
    const asked = askEdit(plan, io)
    if ('refusal' in asked) refusal ??= asked.refusal
    else if (asked.lost.length > 0) plans.set(number, planOf(plan.ticket, asked.lost))
  }

  const stories: ResyncStory[] = run.refs.map((ref) => {
    const plan = plans.get(ref.number)
    if (!plan) return { number: ref.number, state: 'CLOSED', boardStatus: ref.boardStatus, mode: 'closed', sections: [], body: { status: 'unchanged' }, comment: { status: 'none' }, hint: CLOSED_HINT }
    const writes = plan.writes.title !== undefined || plan.writes.body !== undefined
    return {
      number: ref.number,
      state: 'OPEN',
      boardStatus: plan.ticket.boardStatus,
      mode: plan.mode,
      modeReason: plan.modeReason,
      ...describeFields(plan, run.dryRun),
      ...(plan.complexity.action !== 'none' ? { complexity: { label: plan.complexity.label, proposed: plan.complexity.proposed, action: plan.complexity.action } } : {}),
      body: { status: writes && run.dryRun ? 'would-write' : 'unchanged' },
      comment: { status: plan.comment }
    }
  })
  const result: ResyncResult = { kind: 'resync-story', frId: run.frId, frPage: run.frPageUrl, dryRun: run.dryRun, stories }
  if (run.dryRun) return { code: 0, result, ...(refusal ? { warning: `The run without --dry-run is refused:\n${refusal.message}` } : {}) }
  // Before the first write: the comment says the body was re-synced, so it must not be posted when the body cannot be
  if (refusal) return refusal

  const applied: string[] = []
  const toWrite = stories.filter((story) => plans.has(story.number))
  for (const [index, story] of toWrite.entries()) {
    const plan = plans.get(story.number)!
    const done = new Set<string>()
    const stop = (error: string): ResyncOutcome => {
      const left = [
        ...stepsOf(plan)
          .filter((step) => !done.has(step))
          .map((step) => `${showTicket(story.number)} ${step}`),
        ...toWrite.slice(index + 1).flatMap((other) => stepsOf(plans.get(other.number)!).map((step) => `${showTicket(other.number)} ${step}`))
      ]
      const failure: ResyncFailure = {
        kind: 'resync-story',
        frId: run.frId,
        error,
        applied,
        pending: left,
        rollbackHint:
          "Run the same command again: a comment already recorded is not posted twice, and the body is rewritten from what the ticket holds then. The body as it was is in the ticket's edit history."
      }
      return { code: 6, message: `✗ resync-story: the re-sync of ${showTicket(story.number)} stopped — ${error}\n`, payload: failure }
    }
    try {
      if (stepsOf(plan).length > 0) {
        // Read again: someone may have edited the ticket since the plan
        const again = io.readTicket(story.number)
        if (again.state !== 'OPEN' || canon(again.body) !== canon(plan.ticket.body) || again.title.trim() !== plan.ticket.title.trim() || again.revision !== plan.ticket.revision) {
          story.body = { status: 'refused' }
          return stop('the ticket changed since it was read; run the command again')
        }
      }
      if (plan.comment === 'would-post' && plan.commentBody) {
        io.comment(story.number, plan.commentBody)
        story.comment = { status: 'posted' }
        done.add('comment')
        applied.push(`${showTicket(story.number)} comment`)
      }
      const change = changeOf(plan)
      if (change) {
        io.editTicket(story.number, change)
        story.body = { status: 'written' }
        done.add('title and body')
        applied.push(`${showTicket(story.number)} title and body`)
      }
      if (plan.writes.complexity) {
        io.setComplexity(story.number, plan.writes.complexity)
        if (story.complexity) story.complexity.applied = true
        done.add('complexity label')
        applied.push(`${showTicket(story.number)} complexity label`)
      }
    } catch (error) {
      return stop(messageOf(error))
    }
  }
  return { code: 0, result }
}
