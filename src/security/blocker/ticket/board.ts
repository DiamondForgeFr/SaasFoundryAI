import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { WORKFLOW_SKILL_DIR } from '../../../installers/workflow-skill.installer'
import { runWorkflowCli, type Outcome } from '../../../lines/run-workflow-cli'
import { installedAdapterPath } from '../../../utils/board-adapter-contract'
import { readCreatedTicket } from '../../../srs/spawn/creation'
import type { TicketKeyStyle } from '../../../workflow/ticket-key'
import { REQUIRED_COMMANDS, type RequiredCommand, type UnsupportedReason } from './contract'
import { parseFound, type FindResult, type FoundTicket, type TicketId } from './found'

/**
 * The ticket tool, as `sf security ticket` asks it (#1523, AC-6, DS-WORKFLOW-02): a port, so that the decisions of the command (`run.ts`) are specified
 * against a stand-in, and the scripts of the project (`workflow-cli.sh` and the adapter of its ticket tool) are specified apart.
 *
 * What it asks of the project's scripts, and through which:
 *
 * - **`workflow-cli.sh create-ticket issue … --complexity bug`**: the creation goes through the rules of ticket creation like any other (rule 8 and its exempt
 *   kinds, what a ticket cannot be), and never with a hatch: a bug needs no SRS page, and a project that does not exempt bugs refuses, which is its rule.
 *   `workflow-cli.sh edit-ticket` rewrites a body, which it reads on its standard input.
 * - **the adapter itself, `find-tickets` and `close-duplicate`**: the optional capability `find-or-create`, which `capabilities --json` declares. The command
 *   reads that declaration first, and a tool that does not declare every command of the flow creates nothing.
 *
 * Nothing the tool answers is trusted as text: it is read by `found.ts`, and the project's scripts are started with an argument list, never a shell.
 */

export interface BoardErrorDetail {
  /**
   * `create`: the creation rules of the project refused the ticket (rule 8, the SRS ticket gate, or a rule file that could not be read): nothing was created, and
   * running it again changes nothing. Any other failure of a creation (a time limit, a signal, an exit that printed no number) is not a refusal, and does not say
   * whether the issue exists: it may, so the run looks for it before it says anything.
   */
  rules?: boolean
  /** `write`: the ticket is no longer the one that was read, and nothing was sent. */
  changed?: boolean
  /** `write`: what the body holds that the tool cannot write again, so that a rewrite would destroy it, in the adapter's words (`media`, `table`). Nothing was sent. */
  locked?: string[]
  /** `write`: nobody can say whether the body was written. */
  uncertain?: boolean
}

export class BoardError extends Error {
  constructor(
    readonly kind: 'search' | 'create' | 'write',
    readonly detail: BoardErrorDetail = {}
  ) {
    super(kind)
  }
}

export type BoardCapabilities = { ok: true } | { ok: false; reason: UnsupportedReason; missing: string[] }

/** Which tickets a search reads: the open ones, the closed ones, or both. */
export type SearchState = 'open' | 'closed' | 'all'

/** How a duplicate was closed: as a duplicate of the earlier ticket, or (a `gh` that has no `--duplicate-of`) with a comment that says so and as not planned. */
export type CloseMode = 'duplicate' | 'not-planned'

export interface TicketBoard {
  /** The search of the tool names a ticket some time after its creation, and says nothing of one it does not name yet (Jira). */
  readonly late?: boolean
  /** Can the ticket tool do everything the flow needs? Local: it asks no ticket. */
  capabilities(): Promise<BoardCapabilities>
  /** The tickets whose body holds `contains`, updated since `since` when given, in the `state` given (all by default). Throws `BoardError('search')`. */
  find(query: { contains: string; since?: string; state?: SearchState }): Promise<FindResult>
  /**
   * One ticket, read fresh (never from a search index), or `null` when there is none (a pull request is none). Throws `BoardError('search')`. With `edits`, the
   * answer also carries what the forge recorded of the saves of its body (`FoundTicket.edits`), `null` when the forge gives none; without it the call is shorter,
   * which matters just before a write.
   */
  read(ticket: TicketId, options?: { edits?: boolean }): Promise<FoundTicket | null>
  /** The column of the board a ticket is in, `''` when it is on none (the core `status` command of the adapter). Throws `BoardError('search')` when it cannot be read. */
  status(ticket: TicketId): Promise<string>
  /**
   * The text as the tool will give it back once it is written, `null` when the tool cannot hold it (it is too long). GitHub gives a text back as it was sent;
   * Jira keeps another format. A text is compared in this form, and always sent as it is. Local: it asks no ticket. Throws `BoardError('search')`.
   */
  held(text: string): Promise<string | null>
  /** Create the bug. `complete` is `false` when the ticket exists but a step after its creation (milestone, label, board) failed. Throws `BoardError('create')` when no ticket exists. */
  create(input: { title: string; body: string; milestone: string | null }): Promise<{ ticket: TicketId; complete: boolean }>
  /** Rewrite the body of a ticket, made from the body `read`. A tool that can refuses the write when the ticket holds another one by then. Throws `BoardError('write')`. */
  edit(ticket: TicketId, body: string, read: string): Promise<void>
  /** Comment on a ticket and close it as a duplicate of another, and say how it was closed. Throws `BoardError('write')`. */
  closeDuplicate(ticket: TicketId, of: TicketId, comment: string): Promise<CloseMode>
}

/** The version of the contract this reads: `WF_CONTRACT_VERSION` of `workflow-cli.sh`, which a spec keeps equal. */
export const CONTRACT_VERSION = 1

const TOOL_NAME = /^[a-z][a-z0-9-]{0,40}$/
const MILESTONE_NAME = /^[^\s-][^\u0000-\u001f\u007f]{0,99}$/

/** How long each call has: the search reads up to forty pages of issues, a write is one call. */
export const FIND_TIMEOUT_MS = 180_000
export const WRITE_TIMEOUT_MS = 90_000
export const CAPABILITIES_TIMEOUT_MS = 15_000
/** The adapter of a key tool looks by itself, for a minute, for a ticket whose creation did not answer: cut short, it would leave that to the next run. */
const KEY_CREATE_TIMEOUT_MS = 240_000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === 'string')

/** The commands a declaration holds (the core and every optional capability), or `undefined` when it is no contract this command reads. */
export function declaredCommands(declaration: unknown): Set<string> | undefined {
  if (!isRecord(declaration) || declaration.contract !== CONTRACT_VERSION || !isNames(declaration.commands)) return undefined
  const optional = declaration.optional === undefined ? {} : declaration.optional
  if (!isRecord(optional)) return undefined
  const groups = Object.values(optional)
  if (!groups.every(isNames)) return undefined
  return new Set<string>([...declaration.commands, ...groups.flat()])
}

/** What the flow cannot do with the commands a tool declares. */
export function missingCommands(declared: ReadonlySet<string>): string[] {
  return (Object.keys(REQUIRED_COMMANDS) as RequiredCommand[]).filter((command) => !declared.has(command))
}

export interface ScriptBoardOptions {
  projectRoot: string
  /** `workflow.tool` of the manifest, as it was read: unchecked. */
  tool: unknown
  /** How the project writes a ticket (`workflow.ticketKey`): a number without one. */
  key?: TicketKeyStyle
  env?: NodeJS.ProcessEnv
}

/** The ticket a creation answered with: the line of the GitHub adapter, or the object of `--json`, which holds a key as text. */
function createdTicket(stdout: string, key: TicketKeyStyle): TicketId | undefined {
  if (key.style === 'key') return readCreatedTicket(stdout, key, /(?!)/g) || undefined
  const number = /Ticket #(\d{1,9}) created/.exec(stdout)?.[1]
  return number === undefined ? undefined : Number(number)
}

/** A text given to a script as a file, removed whatever happens. */
async function withFile<T>(text: string, use: (file: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'sf-security-ticket-'))
  try {
    const file = path.join(dir, 'body.md')
    writeFileSync(file, text, { mode: 0o600 })
    return await use(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const ALL_REQUIRED = Object.keys(REQUIRED_COMMANDS)

/**
 * The environment of the project's scripts, less every escape hatch (`SF_WORKFLOW_BYPASS_*`): an escape hatch is the developer's to apply, for a case and with
 * a record (`escape-hatches.md` of the workflow skill), and this command applies none, so a hatch left in the shell reaches no ticket it creates.
 */
export function withoutEscapeHatches(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('SF_WORKFLOW_BYPASS_')))
}

const failedOutcome = (outcome: Outcome): boolean => outcome.kind !== 'exit' || outcome.code !== 0

/** The column in the answer of `status <n> --json`, or `undefined` when that is no answer about this ticket. */
export function parseStatus(text: string, ticket: TicketId): string | undefined {
  let answer: unknown
  try {
    answer = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(answer) || answer.ticket !== ticket || typeof answer.status !== 'string' || answer.status.length > 100) return undefined
  // a ticket of a key tool always has a status: with none, it is in one the workflow does not map, and nothing says whether somebody works on it
  if (typeof ticket === 'string' && answer.status === '') return undefined
  return answer.status
}

/** What `get-ticket --json` says of a body just before it is rewritten. `revision` is what `edit-ticket --if-revision` takes. */
function parseHeld(text: string, ticket: TicketId): { body: string; revision: string; locked: string[] | null } | undefined {
  let answer: unknown
  try {
    answer = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(answer) || answer.number !== ticket || typeof answer.body !== 'string') return undefined
  if (typeof answer.revision !== 'string' || !/^[0-9]+-[0-9]+$/.test(answer.revision)) return undefined
  const { bodyLocked } = answer
  const locked = bodyLocked === undefined ? null : Array.isArray(bodyLocked) ? bodyLocked.filter((kind): kind is string => typeof kind === 'string') : []
  return { body: answer.body, revision: answer.revision, locked }
}

/** The ticket tool of a project, through its scripts. */
export function scriptBoard(options: ScriptBoardOptions): TicketBoard {
  const { projectRoot, key = { style: 'number' } } = options
  let declared: ReadonlySet<string> | undefined
  const tool = typeof options.tool === 'string' && TOOL_NAME.test(options.tool) && options.tool !== 'none' ? options.tool : undefined
  const workflow = path.join(projectRoot, WORKFLOW_SKILL_DIR, 'workflow-cli.sh')
  const adapter = tool === undefined ? undefined : installedAdapterPath(projectRoot, tool)
  const env: NodeJS.ProcessEnv = withoutEscapeHatches({ ...(options.env ?? process.env), NO_COLOR: '1', GH_PROMPT_DISABLED: '1' })

  const run = (script: string, args: string[], timeoutMs: number, input?: string): Promise<Outcome> =>
    runWorkflowCli(script, args, { cwd: projectRoot, env, timeoutMs, what: 'the answer of the ticket tool', input })

  const adapterScript = (): string => {
    if (adapter === undefined) throw new BoardError('search')
    return adapter
  }

  return {
    ...(key.style === 'key' ? { late: true } : {}),

    async capabilities() {
      if (tool === undefined || adapter === undefined) return { ok: false, reason: 'no-ticket-tool', missing: ALL_REQUIRED }
      if (!existsSync(adapter)) return { ok: false, reason: 'adapter-not-installed', missing: ALL_REQUIRED }
      const outcome = await run(adapter, ['capabilities', '--json'], CAPABILITIES_TIMEOUT_MS)
      // an adapter with no `capabilities` command answers "Unknown command" and exits non-zero, or prints nothing: it declares no contract
      if (outcome.kind !== 'exit' || outcome.code !== 0 || outcome.stdout.trim() === '') return { ok: false, reason: 'no-contract', missing: ALL_REQUIRED }
      let declaration: unknown
      try {
        declaration = JSON.parse(outcome.stdout)
      } catch {
        return { ok: false, reason: 'adapter-unreadable', missing: ALL_REQUIRED }
      }
      declared = declaredCommands(declaration)
      if (declared === undefined) return { ok: false, reason: 'adapter-unreadable', missing: ALL_REQUIRED }
      const missing = missingCommands(declared)
      // the revision of a text, which its rewrite is conditioned on
      if (key.style === 'key' && !declared.has('get-ticket')) missing.push('get-ticket')
      if (missing.length > 0) return { ok: false, reason: 'missing-capability', missing }
      // a creation goes through the rules of the workflow script: an adapter alone would create what the rules refuse
      if (!existsSync(workflow)) return { ok: false, reason: 'adapter-not-installed', missing: ['workflow-cli.sh'] }
      return { ok: true }
    },

    async find({ contains, since: from, state }) {
      // Jira's adapter takes whole seconds and refuses the rest: cut, so that nothing is left out
      const since = key.style === 'key' ? from?.replace(/\.\d+Z$/, 'Z') : from
      const args = ['find-tickets', '--contains', contains, ...(since === undefined ? [] : ['--since', since]), ...(state === undefined ? [] : ['--state', state])]
      const outcome = await run(adapterScript(), args, FIND_TIMEOUT_MS)
      if (failedOutcome(outcome) || outcome.kind !== 'exit') throw new BoardError('search')
      const found = parseFound(outcome.stdout, key)
      if (found === undefined) throw new BoardError('search')
      return found
    },

    async held(text) {
      // GitHub gives a text back as it was sent, and is asked nothing
      if (declared === undefined || !declared.has('normal-text')) return text
      return await withFile(text, async (file) => {
        const outcome = await run(adapterScript(), ['normal-text', file], CAPABILITIES_TIMEOUT_MS)
        if (outcome.kind === 'exit' && outcome.code === 2) return null
        if (failedOutcome(outcome) || outcome.kind !== 'exit') throw new BoardError('search')
        return outcome.stdout
      })
    },

    async read(ticket, readOptions = {}) {
      const outcome = await run(adapterScript(), ['find-tickets', '--ticket', String(ticket), ...(readOptions.edits === true ? ['--with-edits'] : [])], WRITE_TIMEOUT_MS)
      if (failedOutcome(outcome) || outcome.kind !== 'exit') throw new BoardError('search')
      const found = parseFound(outcome.stdout, key)
      if (found === undefined || found.tickets.length > 1) throw new BoardError('search')
      return found.tickets[0] ?? null
    },

    async status(ticket) {
      const outcome = await run(adapterScript(), ['status', String(ticket), '--json'], WRITE_TIMEOUT_MS)
      if (failedOutcome(outcome) || outcome.kind !== 'exit') throw new BoardError('search')
      const column = parseStatus(outcome.stdout, ticket)
      if (column === undefined) throw new BoardError('search')
      return column
    },

    async create({ title, body, milestone }) {
      return await withFile(body, async (file) => {
        // A bug (`issue`, `--complexity bug`) is exempt from the SRS ticket gate by the project's own rule: no `--bypass-srs`, ever.
        const args = ['create-ticket', 'issue', title, '--body-file', file, '--complexity', 'bug']
        if (key.style === 'key') args.push('--json')
        // an adapter older than #1580 takes no milestone, and does not declare it
        if (milestone !== null && MILESTONE_NAME.test(milestone) && (key.style === 'number' || declared?.has('milestone'))) args.push('--milestone', milestone)
        const outcome = await run(workflow, args, key.style === 'key' ? KEY_CREATE_TIMEOUT_MS : WRITE_TIMEOUT_MS)
        // the ticket is printed as soon as it exists: a step after it (milestone, label, board) that fails leaves a ticket, and a second one must not follow
        const ticket = outcome.kind === 'exit' ? createdTicket(outcome.stdout, key) : undefined
        if (ticket === undefined) {
          // exit 2 is the creation rules saying no (rule 8, an unreadable rule file): nothing was created. Any other end without a number says nothing
          // about the issue: a call that was cut never said, and one that exited with another code can have created it and failed to read its number back
          if (outcome.kind === 'exit' && outcome.code === 2) throw new BoardError('create', { rules: true })
          throw new BoardError('create')
        }
        return { ticket, complete: !failedOutcome(outcome) }
      })
    },

    async edit(ticket, body, read) {
      if (key.style === 'number') {
        const outcome = await run(workflow, ['edit-ticket', String(ticket), '--body-file', '-'], WRITE_TIMEOUT_MS, body)
        if (failedOutcome(outcome)) throw new BoardError('write')
        return
      }
      // A key tool rewrites a text only while it is still the one that was read: the revision it has now, if its body is the one the merge started from
      const now = await run(adapterScript(), ['get-ticket', String(ticket), '--json'], WRITE_TIMEOUT_MS)
      if (failedOutcome(now) || now.kind !== 'exit') throw new BoardError('search')
      const held = parseHeld(now.stdout, ticket)
      if (held === undefined) throw new BoardError('search')
      if (held.locked !== null) throw new BoardError('write', { locked: held.locked })
      if (held.body !== read) throw new BoardError('write', { changed: true })
      const outcome = await withFile(body, (file) => run(workflow, ['edit-ticket', String(ticket), '--body-file', file, '--if-revision', held.revision], WRITE_TIMEOUT_MS))
      if (!failedOutcome(outcome)) return
      // exit 2 is a refusal before anything is sent: the ticket changed in between. Any other end does not say whether the text was written
      throw new BoardError('write', outcome.kind === 'exit' && outcome.code === 2 ? { changed: true } : { uncertain: true })
    },

    async closeDuplicate(ticket, of, comment) {
      // a ticket is never the duplicate of itself: it would be closed for nothing
      if (ticket === of) throw new BoardError('write')
      const outcome = await run(adapterScript(), ['close-duplicate', String(ticket), '--of', String(of), '--comment', comment], WRITE_TIMEOUT_MS)
      if (failedOutcome(outcome) || outcome.kind !== 'exit') throw new BoardError('write')
      // the adapter says which way it closed: a `gh` older than `--duplicate-of` gets a comment and "not planned"
      return /closed as not planned/.test(outcome.stdout) ? 'not-planned' : 'duplicate'
    }
  }
}
