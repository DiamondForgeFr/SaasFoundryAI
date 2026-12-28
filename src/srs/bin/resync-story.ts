import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

import { isOwnTicket, ownTickets } from '../../builders/srs/ticket-refs'
import { SrsAdapter } from '../../builders/srs/types'
import { CAPABILITIES_TIMEOUT_MS, declaredCommands } from '../../security/blocker/ticket/board'
import { installedAdapterPath, LEGACY_UNDECLARED_TOOL } from '../../utils/board-adapter-contract'
import { expectedForm, readTicketKey, showTicket, TicketKeyStyle } from '../../workflow/ticket-key'
import { heldApart, heldFresh, HeldText, heldTextOf, TextNotHeld } from '../held-text'
import { createSrsAdapter, SrsConfigError, SrsManifestSubset } from '../index'
import { parseEpicPage, parseFrPage } from '../spawn/page-content'
import { ExistingSrsTicket, findTicketsForFr, ReconciliationRequirement } from '../spawn/reconciliation'
import { storySpecFromPages } from '../spawn/story-spec'
import { freshStory } from '../story-body'
import { ResyncResult, ResyncStory, runResync, selectStories, TicketChange, TicketIO, TicketRecord } from '../story-resync'
import { SrsTree, SrsTreeFr } from '../tree/walk'
import { locateFr, readSrsTree } from '../version-extension'
import { readManifestJson, rejectUnknownOption, runFromCommandLine, SrsUsageError } from './args'

// `sf srs resync-story` (#1057): brings the Story spawned from an FR back in line with the FR page as it reads now, after the FR is
// amended there (by `apply-update`, or by hand). Only a Story in the first status of the workflow has its body rewritten; any other
// open Story is told by a comment what the FR says now. See `../story-resync.ts`. `--dry-run` reads everything and writes nothing.

export interface ResyncOptions {
  frId: string
  /** The FR's own page, to take when its id is carried by several. */
  pageId?: string
  /** The Story to re-sync, skipping the board's search (which can lag). */
  ticket?: string
  dryRun: boolean
  manifestPath: string
}

/** The manifest, as far as a re-sync reads it: the SRS backend and the statuses of the workflow. */
interface ResyncManifest extends SrsManifestSubset {
  tools?: { srs?: { backend?: string; rootPage?: { id?: string } } }
  workflow?: { tool?: string; statuses?: Array<{ name?: string } | string> }
}

export interface ResyncIO extends TicketIO {
  stdout: (chunk: string) => void
  stderr: (chunk: string) => void
  /** The tickets on the board that carry these FRs: the Story an FR page was spawned into. */
  inspectTickets: (requirements: ReconciliationRequirement[]) => ExistingSrsTicket[]
  /** The text as the ticket tool gives it back, or an error when it cannot hold it. Without one, a text comes back as it is. */
  heldText?: HeldText
}

function takeValue(argv: string[], i: number, flag: string): string {
  const next = argv[i + 1]
  if (next === undefined || next.startsWith('--')) throw new SrsUsageError(`resync-story: ${flag} requires a value`)
  return next
}

/** Refuses a `--ticket` that is not written as the project writes its tickets. Number style keeps the words it always had. */
function assertTicketForm(ticket: string, key: TicketKeyStyle): void {
  if (key.style === 'key') {
    if (!isOwnTicket(ticket, key)) throw new SrsUsageError(`resync-story: --ticket must be ${expectedForm(key)} (got "${ticket}")`)
  } else if (!/^[1-9][0-9]*$/.test(ticket)) {
    throw new SrsUsageError(`resync-story: --ticket must be a ticket number (got "${ticket.replace(/^#/, '')}")`)
  }
}

export function parseArgs(argv: string[]): ResyncOptions {
  const opts: ResyncOptions = { frId: '', dryRun: false, manifestPath: '.saasfoundry.json' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]
    const value = (): string => {
      if (inline !== undefined) {
        if (!inline) throw new SrsUsageError(`resync-story: ${flag}= requires a value`)
        return inline
      }
      i++
      return takeValue(argv, i - 1, flag)
    }
    if (flag === '--dry-run' && inline === undefined) opts.dryRun = true
    else if (flag === '--fr') opts.frId = value().trim().toUpperCase()
    else if (flag === '--page') opts.pageId = value()
    else if (flag === '--manifest') opts.manifestPath = value()
    else if (flag === '--ticket') {
      // Whether the project writes its tickets as numbers or as keys is in the manifest, read later: the ticket is checked there
      opts.ticket = value()
        .trim()
        .replace(/^#(?=[0-9]+$)/, '')
    } else rejectUnknownOption('resync-story', arg)
  }
  if (!opts.frId) throw new SrsUsageError('resync-story: missing --fr <FR-ID>')
  return opts
}

const WORKFLOW_CLI = '.claude/skills/sf-workflow/workflow-cli.sh'

/** Every call goes through the workflow CLI, which routes to the ticket tool: a body travels on stdin, never in the arguments. */
function callWorkflow(args: string[], input?: string): string {
  return execFileSync(WORKFLOW_CLI, args, { encoding: 'utf8', ...(input !== undefined ? { input } : {}), stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'inherit'] })
}

function readTicketAnswer(output: string): TicketRecord {
  const parsed = JSON.parse(output.trim().split('\n').pop() ?? '') as Partial<Omit<TicketRecord, 'number'>> & { number?: number | string }
  if (parsed.number === undefined || typeof parsed.title !== 'string' || typeof parsed.body !== 'string' || (parsed.state !== 'OPEN' && parsed.state !== 'CLOSED')) {
    throw new Error('get-ticket returned an unexpected response')
  }
  return {
    number: String(parsed.number),
    title: parsed.title,
    body: parsed.body,
    state: parsed.state,
    stateReason: parsed.stateReason ?? null,
    url: parsed.url ?? '',
    labels: Array.isArray(parsed.labels) ? parsed.labels : [],
    boardStatus: parsed.boardStatus ?? null,
    comments: Array.isArray(parsed.comments) ? parsed.comments.map((comment) => ({ body: comment.body ?? '', authorAssociation: comment.authorAssociation ?? null })) : [],
    ...(typeof parsed.revision === 'string' ? { revision: parsed.revision } : {}),
    ...(Array.isArray(parsed.bodyLocked) ? { bodyLocked: parsed.bodyLocked.filter((kind) => /^[a-zA-Z]+$/.test(String(kind))) } : {})
  }
}

/** `edit-ticket`: the body on stdin. Only a tool that gives a revision is told the one the change was made on, so nothing changes for the others. */
function editTicket(number: string, { title, body, revision }: TicketChange, ...options: string[]): string {
  return callWorkflow(
    [
      'edit-ticket',
      number,
      ...(title !== undefined ? ['--title', title] : []),
      ...(body !== undefined ? ['--body-file', '-'] : []),
      ...(revision !== undefined ? ['--if-revision', revision] : []),
      ...options
    ],
    body
  )
}

/**
 * What the adapter of the project declares it does not implement among these commands. The GitHub adapter that predates the contract
 * declares nothing and implements them all; any other tool that does not answer stops the run, before a write.
 */
function undeclaredByAdapter(tool: string | undefined, commands: string[]): string[] {
  if (tool === undefined || tool === 'none') return []
  const legacy = tool === LEGACY_UNDECLARED_TOOL
  let answer: string
  try {
    answer = execFileSync('bash', [resolve(installedAdapterPath('.', tool)), 'capabilities', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: CAPABILITIES_TIMEOUT_MS })
  } catch (error) {
    if (legacy) return []
    throw error
  }
  if (legacy && answer.trim() === '') return []
  const declared = declaredCommands(JSON.parse(answer))
  if (declared === undefined) throw new Error('its declaration is not a contract this command reads')
  return commands.filter((command) => !declared.has(command))
}

/** What `edit-ticket --check` says the write would take away: a line `Loses: <kind>, <kind>`, of kinds the adapter names. */
function losesOf(output: string): string[] {
  const kinds = /^Loses: (.+)$/m.exec(output)?.[1].split(', ') ?? []
  return kinds.filter((kind) => /^[a-zA-Z]+$/.test(kind))
}

function defaultIO(tool: string | undefined): ResyncIO {
  return {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
    inspectTickets: (requirements) => {
      const output = callWorkflow(['inspect-srs-tickets', '--no-parent', ...requirements.flatMap((requirement) => ['--fr', `${requirement.frId}=${requirement.frPageUrl}`])])
      const parsed = JSON.parse(output) as unknown
      if (!Array.isArray(parsed)) throw new Error('inspect-srs-tickets returned a non-array response')
      return parsed as ExistingSrsTicket[]
    },
    readTicket: (number) => readTicketAnswer(callWorkflow(['get-ticket', number, '--json'])),
    editTicket: (number, change) => void editTicket(number, change),
    checkEdit: (number, change) => losesOf(editTicket(number, change, '--check')),
    heldText: heldTextOf(tool),
    comment: (number, body) => {
      callWorkflow(['comment', number, '-'], body)
    },
    setComplexity: (number, level) => {
      callWorkflow(['retag', number, level])
    },
    undeclaredCommands: (commands) => undeclaredByAdapter(tool, commands)
  }
}

/** The names of the workflow's statuses, first to last. A project that declares none has no first status to name. */
function statusNames(manifest: ResyncManifest): string[] {
  return (manifest.workflow?.statuses ?? []).map((status) => (typeof status === 'string' ? status : (status.name ?? ''))).filter((name) => name.trim() !== '')
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The page the Story calls its Epic spec, as spawn names it: the version page, as listed under its feature, or, for a feature that
 * holds its FRs directly, the feature as the adapter resolves it (which is the URL spawn is given). The tree's own URL for the
 * feature stands in when the adapter cannot resolve it.
 */
async function holderUrlOf(adapter: SrsAdapter, tree: SrsTree, fr: SrsTreeFr): Promise<string | undefined> {
  const feature = tree.features.find((candidate) => candidate.pageId === fr.featurePageId)
  if (fr.versionPageId) return feature?.versions.find((candidate) => candidate.pageId === fr.versionPageId)?.url
  try {
    return (await adapter.resolveParent(fr.featurePageId)).url ?? feature?.url
  } catch {
    return feature?.url
  }
}

/** One line a person reads, on stderr: the JSON on stdout is for the caller. */
function summarize(story: ResyncStory, dryRun: boolean): string {
  const place = story.boardStatus ?? 'not on the board'
  if (story.mode === 'closed') return `  ${showTicket(story.number)} (closed): left as it is. ${story.hint ?? ''}\n`
  const fields = story.sections
    .filter((section) => section.outcome !== 'unchanged')
    .map((section) => `${section.heading} ${section.outcome.replace('would-rewrite', dryRun ? 'would be rewritten' : 'rewritten')}${section.reason ? ` (${section.reason})` : ''}`)
  if (story.title) fields.unshift(`title ${story.title.outcome.replace('would-rewrite', dryRun ? 'would be rewritten' : 'rewritten')}${story.title.reason ? ` (${story.title.reason})` : ''}`)
  if (story.complexity && story.complexity.action !== 'none' && story.complexity.action !== 'keep')
    fields.push(`complexity ${story.complexity.label ?? 'none'} → ${story.complexity.proposed} (${story.complexity.action})`)
  const what = fields.length > 0 ? fields.join('; ') : 'already what the FR page says'
  return `  ${showTicket(story.number)} (${place}; ${story.mode}): ${what}; comment ${story.comment.status}\n`
}

export async function runResyncStory(options: ResyncOptions, given?: ResyncIO): Promise<number> {
  let io = given ?? defaultIO(undefined)
  const manifestPath = resolve(options.manifestPath)
  let manifest: ResyncManifest
  try {
    manifest = readManifestJson(manifestPath, 'resync-story')
  } catch (error) {
    io.stderr(`resync-story: could not read ${manifestPath} — ${messageOf(error)}\n`)
    return 2
  }

  const tool = manifest.workflow?.tool
  io = given ?? defaultIO(tool)

  const style = readTicketKey(manifest)
  if (!style.ok) {
    io.stderr(`✗ resync-story: ${style.issue}.\n  ${style.remediation}\n`)
    return 2
  }
  const ticketKey = style.key
  if (options.ticket !== undefined) assertTicketForm(options.ticket, ticketKey)

  let adapter
  try {
    adapter = await createSrsAdapter(manifest)
    await adapter.init()
  } catch (error) {
    if (error instanceof SrsConfigError) {
      io.stderr(`✗ ${error.message}\n`)
      return error.code === 'missing' ? 3 : 4
    }
    io.stderr(`✗ resync-story: adapter init failed — ${messageOf(error)}\n`)
    return 5
  }

  const rootPageId = manifest.tools?.srs?.rootPage?.id
  if (!rootPageId) {
    io.stderr(`✗ resync-story: ${options.frId} is found by its id in the SRS tree, which needs \`.saasfoundry.json → tools.srs.rootPage.id\`.\n`)
    return 2
  }

  // Everything is read before anything is written: the FR page as it reads now, the page that holds it, the feature's UR and DS tables
  let fresh
  let frPageUrl: string
  try {
    const tree = await readSrsTree(adapter, rootPageId)
    if (!tree) {
      io.stderr('✗ resync-story: the SRS tree could not be read.\n')
      return 2
    }
    const found = locateFr(tree, options.frId, options.pageId)
    if (found.error !== undefined) {
      io.stderr(`✗ resync-story: ${found.error}\n`)
      return 2
    }
    const fr = found.fr
    const raw = await adapter.fetchPage(fr.pageId)
    // A page with no Field/Value table cannot be read as an FR page: a Story re-synced from it would lose its description
    if (!raw.blocks.some((block) => block.kind === 'table' && block.rows?.[0]?.[0]?.trim() === 'Field')) {
      io.stderr(`✗ resync-story: the page of ${fr.id} has no Field/Value table, so it cannot be read as an FR page. No Story was touched.\n`)
      return 2
    }
    const feature = parseEpicPage(await adapter.fetchPage(fr.featurePageId))
    const holderPageUrl = await holderUrlOf(adapter, tree, fr)
    frPageUrl = fr.url
    fresh = freshStory(fr.id, storySpecFromPages({ fr: { id: fr.id, title: fr.title }, page: parseFrPage(raw, ticketKey), feature, frPageUrl: fr.url, holderPageUrl }))
  } catch (error) {
    io.stderr(`✗ resync-story: could not read the SRS pages of ${options.frId} — ${messageOf(error)}. No Story was touched.\n`)
    return 5
  }

  const held = io.heldText
  // A Story that only gets a comment needs no body the tool can hold: which one it is, only its ticket says
  let unheld: string | undefined
  if (held) {
    try {
      fresh = heldFresh(fresh, held)
    } catch (error) {
      unheld = `✗ resync-story: the ticket tool cannot hold the text of ${fresh.frId} — ${messageOf(error)}\n  Nothing was written. If the text is too long, shorten the FR page.\n`
      try {
        if (!(error instanceof TextNotHeld)) throw error
        fresh = heldApart(fresh, held)
      } catch {
        io.stderr(unheld)
        return 2
      }
    }
  }

  let selection
  try {
    const requirement: ReconciliationRequirement = { frId: fresh.frId, title: fresh.title, frPageUrl }
    const candidates = options.ticket ? [] : findTicketsForFr(requirement, ownTickets(io.inspectTickets([requirement]), ticketKey))
    selection = selectStories(fresh.frId, frPageUrl, candidates, options.ticket, io)
    // `get-ticket` names the ticket every write below goes to
    if ('refs' in selection) ownTickets(selection.refs, ticketKey)
  } catch (error) {
    io.stderr(`✗ resync-story: the board could not be read for the Story of ${fresh.frId} (${messageOf(error)}). Nothing was written.\n`)
    return 5
  }
  if ('error' in selection) {
    io.stderr(`✗ resync-story: ${selection.error}\n`)
    return selection.code
  }
  if (selection.refs.length === 0) {
    io.stderr(`resync-story: no Story spawned from ${fresh.frId} was found on the board. The board's search can lag: name the Story with --ticket <n> if one exists.\n`)
    const empty: ResyncResult = { kind: 'resync-story', frId: fresh.frId, frPage: frPageUrl, dryRun: options.dryRun, stories: [] }
    io.stdout(`${JSON.stringify(empty, null, 2)}\n`)
    return 0
  }

  const statuses = statusNames(manifest)
  if (statuses.length === 0) io.stderr('resync-story: warning — the manifest declares no workflow.statuses: only a Story that is not on the board is rewritten, the others are commented.\n')
  // GitHub says of every author what they are to the repository, which may be public; a tool that says it of none is one whose people write
  const authorsUntold = tool !== undefined && tool !== 'none' && tool !== LEGACY_UNDECLARED_TOOL
  const takesComment = (text: string): boolean => {
    try {
      held?.(text)
      return true
    } catch {
      return false
    }
  }
  const outcome = runResync(
    {
      frId: fresh.frId,
      frPageUrl,
      fresh,
      statuses,
      refs: selection.refs,
      dryRun: options.dryRun,
      tool,
      authorsUntold,
      ...(unheld !== undefined ? { unheld } : {}),
      ...(authorsUntold && held ? { takesComment } : {})
    },
    io
  )
  if (outcome.code === 0) {
    io.stderr(`resync-story: ${fresh.frId} (${frPageUrl})${options.dryRun ? ' — dry run, nothing written' : ''}\n`)
    for (const story of outcome.result.stories) io.stderr(summarize(story, options.dryRun))
    if (outcome.warning) io.stderr(outcome.warning)
    io.stdout(`${JSON.stringify(outcome.result, null, 2)}\n`)
    return 0
  }
  io.stderr(outcome.message)
  if (outcome.code === 6) io.stdout(`${JSON.stringify(outcome.payload, null, 2)}\n`)
  return outcome.code
}

if (require.main === module) {
  runFromCommandLine('resync-story', (argv) => runResyncStory(parseArgs(argv)), 'Usage: resync-story.ts --fr <FR-ID> [--page <fr-page-id>] [--ticket <n>] [--dry-run] [--manifest <path>]')
}
