import chalk from 'chalk'

import { captureFromBranch } from './branches'
import { workflowCliMilestoneSource, type Milestone, type MilestoneRead, type MilestoneSource } from './milestones'
import { TICKET_ID_PATTERN, workflowCliOpenTicketSource, type OpenTicket, type OpenTicketRead, type OpenTicketSource } from './open-tickets'
import { plainText } from './render'
import { compareReleases, readLines, type Release } from './resolve'
import { readLineSettings, readReleasePattern } from './settings'
import { parseVersionTitle } from './version'

/**
 * The milestone gate of a line (#1436, FR-LINES-005): a release line is frozen out of the working branch, then released, and
 * neither happens while the milestone of its version still holds an open ticket. Before this, nothing said so: a tag was cut
 * over work that was promised for it and not done, and the release notes found out afterwards.
 *
 * The gate is one function, `runMilestoneGate`, so that every path that freezes or releases a line asks the same question and
 * gets the same answer: `sf workflow line gate` (the command), `workflow-cli.sh ready-pr` (the release of an RC branch) and the
 * freeze of `sf workflow line create --freeze` (#1437). `judgeMilestoneGate` is its pure core: it reads nothing, so every way the
 * answer can go has a spec.
 *
 * It amends the rule of Epic #542, which has a milestone report and refuse nothing, for a line that is tied to a milestone.
 * Nothing else changes: a milestone never blocks a ticket, `milestone readiness --acknowledge` still proceeds, and a project
 * whose ticket tool has no milestones, or whose line has none, is refused nothing.
 *
 * The verdict is `pass`, `refused` (a rule says no: open tickets, two milestones for one version) or `unknown` (the gate could
 * not tell). `unknown` refuses too, for a project that has milestones: not knowing is no reason to freeze over open work.
 * `schemas/line-gate.schema.json` is the contract of `--json`, kept equal to these types by a spec.
 */

export const GATE_SCHEMA_VERSION = 1

export const GATE_ACTIONS = ['freeze', 'release'] as const
export type GateAction = (typeof GATE_ACTIONS)[number]

export const GATE_VERDICTS = ['pass', 'refused', 'unknown'] as const
export type GateVerdict = (typeof GATE_VERDICTS)[number]

/** Every reason a verdict carries, with the verdict it belongs to. */
export const GATE_REASONS = {
  'no-milestones': 'pass',
  'no-milestone': 'pass',
  'milestone-clear': 'pass',
  'open-tickets': 'refused',
  'milestone-duplicate': 'refused',
  'milestones-unreadable': 'unknown',
  'open-tickets-unreadable': 'unknown',
  'lines-unreadable': 'unknown'
} as const satisfies Record<string, GateVerdict>
export type GateReason = keyof typeof GATE_REASONS

/** What can be done about an open ticket: it moves to another milestone, is cancelled, or is finished. */
export const WAY_OUT_KINDS = ['move', 'cancel', 'finish'] as const
export type WayOutKind = (typeof WAY_OUT_KINDS)[number]

export interface WayOut {
  kind: WayOutKind
  instruction: string
}

export interface GateTarget {
  /** The release branch the gate is about; `null` for a freeze, which cuts it, and when no line was named. */
  branch: string | null
  /** The version the gate is about, without a leading `v`; `null` when the working branch has no active milestone. */
  version: string | null
}

export interface GateMilestone {
  /** The title as the forge spells it. */
  title: string
  /** The version the title names, without a leading `v`. */
  version: string
}

export interface MilestoneGateResult {
  schemaVersion: typeof GATE_SCHEMA_VERSION
  action: GateAction
  target: GateTarget
  verdict: GateVerdict
  reason: GateReason
  /** The open milestone of the version; `null` when there is none, when two stand for it or when the tool has none. */
  milestone: GateMilestone | null
  /** The tickets that hold the line back: empty unless the verdict is `refused` for `open-tickets`. */
  openTickets: OpenTicket[]
  /** The open tickets that were not counted: the release ticket and what holds it, inside the milestone. */
  excluded: string[]
  /** What can be done about each of `openTickets`, one entry per kind. */
  waysOut: WayOut[]
  /** What was found, in a sentence; `null` when the reason says it all. */
  detail: string | null
  /** What to do next; `null` for a pass. */
  remediation: string | null
}

/** A ticket id for `--ticket`: the same shape as an id of the contract (a GitHub number, a Jira key). */
export const GATE_TICKET_PATTERN = TICKET_ID_PATTERN

// ---- the pure core ---------------------------------------------------------------------------------------------------------

export interface MilestoneGateJudgement {
  action: GateAction
  target: GateTarget
  /** The open milestones, as read. */
  milestones: MilestoneRead
  /** The titles of the milestones the streams own: outside the release order, so never "the next milestone". */
  streamMilestones?: string[]
  /** The open tickets of the milestone of the version; `undefined` when they were not asked for. */
  openTickets?: OpenTicketRead
  /** The release ticket: open while its line is released, so it never holds the line back, nor what holds it. */
  releaseTicket?: string
}

type GateFields = Partial<Pick<MilestoneGateResult, 'milestone' | 'openTickets' | 'excluded' | 'waysOut' | 'detail' | 'remediation'>>

/** A result with its verdict taken from its reason, and every field the contract names. */
function gateResult(action: GateAction, target: GateTarget, reason: GateReason, fields: GateFields = {}): MilestoneGateResult {
  return {
    schemaVersion: GATE_SCHEMA_VERSION,
    action,
    target,
    verdict: GATE_REASONS[reason],
    reason,
    milestone: null,
    openTickets: [],
    excluded: [],
    waysOut: [],
    detail: null,
    remediation: null,
    ...fields
  }
}

/** The open milestones titled for `version`. */
export function milestonesOfVersion(milestones: Milestone[], version: string): Milestone[] {
  return milestones.filter((milestone) => milestone.state === 'open' && parseVersionTitle(milestone.title)?.text === version)
}

const shownId = (id: string): string => (/^\d+$/.test(id) ? `#${id}` : id)

const shellWord = (text: string): string => (/^[A-Za-z0-9._/+:@%=-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

/** The command that asks the gate again, with what it was asked. */
function rerun(input: MilestoneGateJudgement): string {
  const { action, target, releaseTicket } = input
  const what = action === 'release' ? (target.branch ?? target.version) : target.version
  const ticket = releaseTicket === undefined ? '' : ` --ticket ${releaseTicket}`
  return plainText(`sf workflow line gate ${action}${what === null ? '' : ` ${shellWord(what)}`}${ticket}`)
}

/**
 * The milestone a ticket moves to: the next open one in the release order, the order of the due dates and then of the versions
 * that `sf workflow line list` ships in. A milestone of a stream is outside that order, and a version with two open milestones
 * stands for none of them. `null` when none comes after `gated`.
 */
function nextMilestone(milestones: Milestone[], gated: Milestone, streamMilestones: string[]): string | null {
  const owned = new Set(streamMilestones)
  const releases: Release[] = []
  for (const milestone of milestones) {
    if (milestone.state !== 'open' || owned.has(milestone.title)) continue
    const version = parseVersionTitle(milestone.title)
    if (version !== null) releases.push({ milestone, version })
  }
  const unique = releases.filter((release) => releases.filter((other) => other.version.text === release.version.text).length === 1)
  const gatedVersion = parseVersionTitle(gated.title)
  if (gatedVersion === null) return null
  const reference: Release = { milestone: gated, version: gatedVersion }
  const later = unique.filter((release) => compareReleases(release, reference) > 0).sort(compareReleases)
  return later[0]?.milestone.title ?? null
}

/** The release ticket and, inside the list, every ticket that holds it up the `parent` chain (a cycle is walked once). */
function excludedTickets(tickets: OpenTicket[], releaseTicket: string | undefined): Set<string> {
  const byId = new Map(tickets.map((ticket) => [ticket.ticket, ticket]))
  const excluded = new Set<string>()
  let current = releaseTicket
  while (current !== undefined && byId.has(current) && !excluded.has(current)) {
    excluded.add(current)
    current = byId.get(current)?.parent ?? undefined
  }
  return excluded
}

function waysOut(next: string | null): WayOut[] {
  // `next` is the title of a milestone that names a version, so it holds letters, digits and `.`, `-`, `+` only: no shell reads it
  const moveTo = next === null ? 'another milestone' : `the next milestone, ${plainText(next)}`
  const target = next === null ? '<version>' : plainText(next)
  // `line move` changes the milestone and takes the work of the ticket to the line of that milestone (#1439): `milestone assign` alone leaves it on the line it was on
  return [
    { kind: 'move', instruction: `Move it to ${moveTo}: sf workflow line move <ticket> ${target}` },
    { kind: 'cancel', instruction: 'Cancel it in the ticket tool (on GitHub, close it as not planned): a cancelled ticket is no longer open.' },
    { kind: 'finish', instruction: 'Finish it: deliver it through the workflow until it is Done.' }
  ]
}

/**
 * The verdict of the gate from what was read, first match wins:
 *
 * 1. The milestones could not be read. The ticket tool has none (no workflow skill, an adapter that does not declare them): `pass`,
 *    today's behaviour. Any other reason, a ticket tool that cannot be read included (#1619), and a skill older than this CLI (the
 *    tool has milestones, this project cannot read them): `unknown`.
 * 2. No version to look for (the working branch has no active milestone), or no open milestone of that version: `pass`, the line
 *    is tied to no milestone. Two open milestones: `refused`, it cannot be told which one ships.
 * 3. The open tickets of the milestone could not be read: `unknown`.
 * 4. The release ticket and what holds it are left out; nothing left: `pass`, otherwise `refused` with the tickets and the three
 *    ways out.
 */
export function judgeMilestoneGate(input: MilestoneGateJudgement): MilestoneGateResult {
  const { action, target, milestones, openTickets } = input
  const result = (reason: GateReason, fields: GateFields = {}): MilestoneGateResult => gateResult(action, target, reason, fields)

  if (!milestones.ok) {
    // an `unsupported` read that carries a remediation is a skill older than this CLI: the tool does have milestones
    if (milestones.reason === 'unsupported' && milestones.remediation === undefined) {
      return result('no-milestones', { detail: `The ticket tool of this project has no milestones, so no line waits for one (${milestones.detail}).` })
    }
    const how = {
      offline: 'Run the gate with the network, so that the milestones are read.',
      unsupported: 'Run `sf update` to bring the skills of the project up to date, then run the gate again.',
      failed: 'Fix the call to the ticket tool (the detail above), then run the gate again.'
    }
    return result('milestones-unreadable', {
      detail: `The milestones could not be read (${milestones.detail}), so it cannot be told whether the line is tied to one.`,
      remediation: milestones.remediation ?? how[milestones.reason]
    })
  }

  if (target.version === null) {
    return result('no-milestone', { detail: 'The working branch has no active milestone, so no line is tied to one.' })
  }
  const matches = milestonesOfVersion(milestones.milestones, target.version)
  if (matches.length === 0) {
    return result('no-milestone', { detail: `No open milestone is titled for version ${target.version}: the line is tied to no milestone.` })
  }
  if (matches.length > 1) {
    return result('milestone-duplicate', {
      detail: `Version ${target.version} has ${matches.length} open milestones, ${matches.map((milestone) => `"${milestone.title}"`).join(', ')}: it cannot be told which one ships.`,
      remediation: 'Keep one open milestone per version: move the tickets of the duplicate to the other one and close or delete it on the forge, then run the gate again.'
    })
  }

  const [milestone] = matches
  const named = { title: milestone.title, version: target.version }
  if (openTickets === undefined) {
    return result('open-tickets-unreadable', {
      milestone: named,
      detail: `The open tickets of the milestone "${milestone.title}" were not read.`,
      remediation: 'Run the gate again.'
    })
  }
  if (!openTickets.ok) {
    return result('open-tickets-unreadable', {
      milestone: named,
      detail: `The open tickets of the milestone "${milestone.title}" could not be read (${openTickets.detail}): the project has milestones, so not knowing refuses.`,
      remediation: openTickets.remediation ?? 'Fix the call to the ticket tool (the detail above), then run the gate again.'
    })
  }

  const left = excludedTickets(openTickets.tickets, input.releaseTicket)
  const holding = openTickets.tickets.filter((ticket) => !left.has(ticket.ticket))
  const excluded = openTickets.tickets.filter((ticket) => left.has(ticket.ticket)).map((ticket) => ticket.ticket)
  if (holding.length === 0) {
    return result('milestone-clear', {
      milestone: named,
      excluded,
      detail: excluded.length === 0 ? `The milestone "${milestone.title}" has no open ticket.` : `The milestone "${milestone.title}" has no open ticket besides the release ticket and what holds it.`
    })
  }
  return result('open-tickets', {
    milestone: named,
    openTickets: holding,
    excluded,
    waysOut: waysOut(nextMilestone(milestones.milestones, milestone, input.streamMilestones ?? [])),
    detail: `The milestone "${milestone.title}" still has ${count(holding.length, 'open ticket')}.`,
    remediation: `Move, cancel or finish ${holding.length === 1 ? 'it' : 'each of them'}, then run the gate again: ${rerun(input)}`
  })
}

// ---- reading what the gate decides on --------------------------------------------------------------------------------------

export interface MilestoneGateOptions {
  projectRoot: string
  /** The parsed `.saasfoundry.json`, or whatever of it could be read. */
  manifest: unknown
  action: GateAction
  /**
   * `freeze`: the version about to be frozen (`1.6.0` or `v1.6.0`), the active milestone of the working branch when absent.
   * `release`: the release branch about to be released (`rc-1.6.0`), the release line when absent.
   */
  target?: string
  /** The release ticket (`--ticket`): open by construction while its line is released, so neither it nor what holds it counts. */
  releaseTicket?: string
  /** Where the milestones come from; the project's workflow CLI by default. */
  milestoneSource?: MilestoneSource
  /** Where the open tickets come from; the project's workflow CLI by default. */
  openTicketSource?: OpenTicketSource
  /** How long each call of the default sources may take; `DEFAULT_MILESTONE_TIMEOUT_MS` when absent. */
  timeoutMs?: number
  /** The environment of git and of the workflow CLI; the process's own by default. */
  env?: NodeJS.ProcessEnv
}

/** A gate that ran, or why it could not: `error` is a misuse (a version that is no version, no release line to name), and is printed to stderr. */
export type MilestoneGateRun = { ok: true; result: MilestoneGateResult } | { ok: false; error: string }

const misuse = (error: string): MilestoneGateRun => ({ ok: false, error })

/**
 * Asks the forge what the gate decides on, then judges. The open milestones are asked once (the lines of a default target are
 * resolved from the same answer), and the open tickets only when exactly one milestone stands for the version.
 */
export async function runMilestoneGate(options: MilestoneGateOptions): Promise<MilestoneGateRun> {
  const { projectRoot, manifest, action, env } = options
  const release = readReleasePattern(manifest)
  const streamMilestones = readLineSettings(manifest).settings.streams.flatMap((stream) => stream.milestones ?? [])

  if (options.releaseTicket !== undefined && !GATE_TICKET_PATTERN.test(options.releaseTicket)) {
    return misuse(`--ticket takes the identifier of the release ticket (a GitHub number or a Jira key), got ${JSON.stringify(options.releaseTicket)}.`)
  }

  // ---- the target the caller named
  let target: GateTarget = { branch: null, version: null }
  if (options.target !== undefined) {
    if (action === 'freeze') {
      const version = parseVersionTitle(options.target)
      if (version === null) return misuse(`${JSON.stringify(options.target)} is not a version: name the version to freeze, such as 1.6.0 or v1.6.0.`)
      target = { branch: null, version: version.text }
    } else {
      const capture = captureFromBranch(release.pattern, '{version}', options.target)
      if (capture === null) {
        return misuse(`${JSON.stringify(options.target)} does not follow the release branch pattern of the project (workflow.branchNaming.release: ${release.pattern}).`)
      }
      const version = parseVersionTitle(capture)
      if (version === null) return misuse(`${JSON.stringify(options.target)} names no version: ${JSON.stringify(capture)} is not one.`)
      target = { branch: options.target, version: version.text }
    }
  }

  const milestoneSource = options.milestoneSource ?? workflowCliMilestoneSource(projectRoot, { env, timeoutMs: options.timeoutMs })
  let open: MilestoneRead
  try {
    open = await milestoneSource.list('open')
  } catch (error) {
    open = { ok: false, reason: 'failed', detail: error instanceof Error ? error.message : String(error) }
  }

  // ---- the line it stands for, when the caller named none: read from the same milestones, never asked for twice
  if (open.ok && options.target === undefined) {
    const answered: MilestoneSource = { list: async (state) => (state === 'open' ? open : milestoneSource.list(state)) }
    let read: Awaited<ReturnType<typeof readLines>>
    try {
      read = await readLines({ projectRoot, manifest, network: true, milestoneSource: answered, env, distances: false })
    } catch (error) {
      read = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    const unknown = (reason: 'lines-unreadable' | 'milestones-unreadable', detail: string, remediation: string): MilestoneGateRun => ({
      ok: true,
      result: gateResult(action, target, reason, { detail, remediation })
    })
    if (!read.ok) {
      return unknown(
        'lines-unreadable',
        `The lines could not be read (${read.error}), so the line to gate cannot be told.`,
        'Run the gate from inside the git repository of the project, or name the version or the branch.'
      )
    }
    const { report } = read
    if (report.sources.milestones !== 'read') {
      const why = report.issues.find((issue) => issue.code === 'milestones-unavailable')
      return unknown('milestones-unreadable', why?.message ?? 'The milestones could not be read.', why?.remediation ?? 'Run the gate again, or name the version or the branch.')
    }
    if (action === 'freeze') {
      target = { branch: null, version: report.lines.find((line) => line.kind === 'working')?.milestone?.version ?? null }
    } else {
      const line = report.lines.find((candidate) => candidate.kind === 'release')
      if (line === undefined) {
        return misuse(`No release line is open, so none can be released: name its branch (sf workflow line gate release ${release.pattern.replace('{version}', '<version>')}).`)
      }
      target = { branch: line.branch, version: line.milestone?.version ?? null }
    }
  }

  // ---- the open tickets, of the one milestone that stands for the version
  let openTickets: OpenTicketRead | undefined
  const matches = open.ok && target.version !== null ? milestonesOfVersion(open.milestones, target.version) : []
  if (matches.length === 1) {
    const source = options.openTicketSource ?? workflowCliOpenTicketSource(projectRoot, { env, timeoutMs: options.timeoutMs })
    try {
      openTickets = await source.openTickets(matches[0].title)
    } catch (error) {
      openTickets = { ok: false, reason: 'failed', detail: error instanceof Error ? error.message : String(error) }
    }
  }

  return { ok: true, result: judgeMilestoneGate({ action, target, milestones: open, streamMilestones, openTickets, releaseTicket: options.releaseTicket }) }
}

// ---- for a person -----------------------------------------------------------------------------------------------------------

const PAINT: Record<GateVerdict, (text: string) => string> = { pass: chalk.green, refused: chalk.red, unknown: chalk.yellow }
const LABEL: Record<GateVerdict, string> = { pass: 'PASS', refused: 'REFUSED', unknown: 'UNKNOWN' }

/**
 * The result as text, ending with a blank line. What a ticket title, a URL, a branch or an adapter message holds is written by
 * whoever opened or pushed it: it reaches a terminal only through `plainText`.
 */
export function renderMilestoneGate(result: MilestoneGateResult): string {
  const subject = result.action === 'release' ? (result.target.branch ?? result.target.version) : result.target.version
  const out: string[] = ['', `${chalk.bold('Milestone gate')} (${plainText(result.action)}${subject === null ? '' : ` ${plainText(subject)}`})`, '']
  out.push(`${PAINT[result.verdict](LABEL[result.verdict])}  ${plainText(result.detail ?? result.reason)}`)

  if (result.openTickets.length > 0) {
    const width = Math.max(...result.openTickets.map((ticket) => shownId(ticket.ticket).length))
    out.push('')
    for (const ticket of result.openTickets) {
      const url = ticket.url === null ? '' : `  ${chalk.gray(plainText(ticket.url))}`
      out.push(`  ${plainText(shownId(ticket.ticket)).padEnd(width)}  ${plainText(ticket.title)}${url}`)
    }
  }
  if (result.excluded.length > 0) {
    out.push('', chalk.gray(`  Not counted: ${result.excluded.map((id) => plainText(shownId(id))).join(', ')} (the release ticket and what holds it).`))
  }
  if (result.waysOut.length > 0) {
    out.push('', 'For each ticket, one of:')
    const width = Math.max(...result.waysOut.map((way) => way.kind.length))
    for (const way of result.waysOut) out.push(`  ${way.kind.padEnd(width)}  ${plainText(way.instruction)}`)
  }
  if (result.remediation !== null) out.push('', `${chalk.gray('→')} ${plainText(result.remediation)}`)
  out.push('')
  return out.join('\n')
}
