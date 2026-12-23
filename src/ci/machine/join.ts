import { isDeepStrictEqual } from 'node:util'

import type { GithubRepository } from '../../lines/protection'
import type { CiMachine, CiMachineVia } from '../../types'
import { isObject } from '../config-issue'
import type { LocalPlatform, PlacementContext } from '../constraints'
import { readCiPlacement, type CiPlacementReading } from '../placement'
import { CiPlacementError, ciBlockWithMachine, readProjectManifest, recordMachine } from '../placement-record'
import { machineText } from '../placement-view'
import { blockingIssues } from '../policy-set'
import { prReadyGateSummary, resolvePrReadyGate, type PrReadyGate } from '../pr-ready-gate'
import { contextOf, localPlatformOf, type RepositoryFacts } from '../repo-context'
import { runnerVisibilityRefusal } from '../workflow-plan'
import { checkMachineLabel } from './command-support'
import { machineChangeJson, machineChangePreview, movesLines, type MachineChange } from './change-preview'
import { KIT_TOKEN_VARIABLE, KitError, renderRunnerKit, type KitSection, type RunnerKit } from './join-kit'

/**
 * `sf ci machine join <label> --as runner|executor` (#1420, FR-CIP-006): the last step of lending a machine, and the one with a consent of its own. A machine
 * that has a recorded commitment joins the CI one of two ways, and the command records which, in `via` of its entry in `ci.resources.machines`:
 *
 * - `--as runner`: the machine is registered as a GitHub self-hosted runner of the repository, under its label. **The CLI renders a kit and runs nothing**: the
 *   kit is a shell script (`join-kit.ts`) that the developer reads and runs ON the machine; the CLI connects to no machine, registers no runner and never sees
 *   the registration token (the kit reads it from an environment variable of the machine, and this command has no option, no prompt and no variable for it).
 * - `--as executor`: an executor that reaches the machine over SSH drives it. Nothing is rendered and nothing is run; the command records `via: executor` and says
 *   what the developer declares in the executor.
 *
 * **The same preview as the commitment.** It shows what changes in the entry of the machine (`driven as`), what that changes for the pull-request-ready gate (the
 * gate reads local statuses for a machine an executor drives and GitHub's required checks for a runner), and the kinds of work that would run somewhere else,
 * then writes only once the developer validated it (`--yes` or a yes at a prompt; `--json` never asks; `--dry-run` writes nothing). It records through the same
 * `recordMachine` as `commit`, and nothing else of the manifest: not `ci.placement`, not `ci.policy`.
 *
 * **A runner of a public repository is refused**, and so is one of a repository whose visibility could not be read (the safe side): a pull request from a fork
 * runs the workflow file it carries, so no condition of a workflow keeps a fork's code off a runner. It reads the visibility the way `sf ci generate` does and
 * refuses with its words (`runnerVisibilityRefusal`); no option lifts it, `--yes` and `--dry-run` included. A kit for a repository that is not a GitHub.com one is
 * not rendered either: the pinned runner release and its checksums are the ones of github.com.
 *
 * **What it does not do.** The caps, windows and priority of the commitment are recorded and are not applied to the machine by this command or by the kit; the
 * kit's own section for the system limits (`kitLimits`, below) is the seam where the next ticket of the epic (#1423) renders them. The refusals say so.
 *
 * Exit codes: `2` when it says no on purpose (a machine with no recorded commitment, a runner of a repository that may not have one, a system the kit does not
 * cover, a change nobody validated, a `ci` block that does not hold), `1` when it cannot be used as given (a label, `--as`, an option that does not hold, a kit
 * that cannot be rendered, a block that changed since the preview, a write that failed).
 */

export type JoinMode = 'runner' | 'executor'

export const JOIN_MODES: readonly JoinMode[] = ['runner', 'executor']

export interface MachineJoinOptions {
  /** `runner` or `executor`: how the machine joins. */
  as?: string
  yes?: boolean
  dryRun?: boolean
  json?: boolean
  /**
   * Options the command declares only to refuse them (hidden from the help): a registration token is never an argument of this command, and a parser that does
   * not know an option echoes it back, value included. Whatever value they hold is never read, said or kept.
   */
  token?: unknown
  registrationToken?: unknown
}

/** The options a registration token could be passed with; the command registers them to refuse them without echoing what was given. */
export const TOKEN_OPTION_NAMES: readonly string[] = ['--token', '--registration-token']

export interface MachineJoinDeps {
  /** Whether a person can answer a prompt: both the input and the output are a terminal. */
  interactive: boolean
  confirm(message: string): Promise<boolean>
  out(text: string): void
  /** What is known about the repository (the visibility GitHub answers) and this computer. Read for `--as runner` only. It never throws; a rejection is read as "not read". */
  readFacts(): Promise<RepositoryFacts>
  /** The GitHub repository the project pushes to, or `null` when its push remote is not one. Read for `--as runner` only. */
  readRepository(): Promise<GithubRepository | null>
  /** The platform of this computer, which a kind that runs here is placed against. Absent: what Node reports. */
  localPlatform?: LocalPlatform
}

export type MachineJoinOutcome = 'written' | 'unchanged' | 'previewed' | 'declined'

export const JOIN_VERSION = 1

/** Why a join was refused, as `--json` says it. */
export type JoinRefusal = 'no-machine' | 'no-commitment' | 'public-repository' | 'visibility-unread' | 'unsupported-platform' | 'unsupported-repository' | 'unvalidated'

const bad = (message: string, remediation: string): CiPlacementError => new CiPlacementError(message, 1, remediation)
const no = (message: string, remediation: string): CiPlacementError => new CiPlacementError(message, 2, remediation)

/**
 * The seam for the system limits (#1423, the next slice of the epic): the part of the kit that applies the caps and the priority of the commitment to the
 * runner's service. It renders nothing today, so the kit applies no limit and says so. A later release returns a section here, built from the validated
 * numbers of the commitment and nothing else, and the kit places it between the registration and its last words.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the machine is what a later release reads its limits from
export function kitLimits(_machine: CiMachine): KitSection | undefined {
  return undefined
}

/** `--as`, or a refusal that names the two forms and never repeats what was passed. */
function joinMode(value: unknown): JoinMode {
  if (value === 'runner' || value === 'executor') return value
  throw bad('--as is missing or does not hold.', '--as takes runner (register the machine as a GitHub self-hosted runner) or executor (an executor drives it over SSH).')
}

const sameLabel = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
const machineIn = (reading: CiPlacementReading, label: string): CiMachine | undefined => reading.resources.machines.find((machine) => sameLabel(machine.label, label))
const issueWhere = (issues: ReadonlyArray<{ path: string }>): string => [...new Set(issues.map((issue) => issue.path))].join(', ')

/** How a machine is driven, in words: what is not stated is an executor, the default. */
const viaWords = (via: CiMachineVia | undefined): string => (via === 'runner' ? 'a self-hosted runner' : via === 'executor' ? 'an executor, stated' : 'an executor (the default: it is not stated)')

/** A recorded commitment says at least one thing: a machine that records `{}` commits to nothing. */
const hasCommitment = (machine: CiMachine): boolean => machine.commitment !== undefined && Object.keys(machine.commitment).length > 0

// ── the pull-request-ready gate ────────────────────────────────────────────

interface GateChange {
  placedOnMachine: boolean
  changed: boolean
  before: string
  after: string
}

function gateChange(label: string, before: PrReadyGate, after: PrReadyGate): GateChange {
  const beforeText = prReadyGateSummary(before)
  const afterText = prReadyGateSummary(after)
  return { placedOnMachine: sameLabel(after.resource, label), changed: beforeText !== afterText, before: beforeText, after: afterText }
}

function gateLines(label: string, gate: GateChange): string[] {
  if (!gate.placedOnMachine) {
    return ['', `The pull-request-ready check is not placed on ${label}, so the gate does not change: it reads ${gate.after}.`]
  }
  if (!gate.changed) return ['', `The pull-request-ready check is placed on ${label}, and the gate does not change: it reads ${gate.after}.`]
  return ['', `The pull-request-ready check is placed on ${label}, and what the gate reads changes:`, `  before  ${gate.before}`, `  after   ${gate.after}`]
}

// ── what the developer does next ───────────────────────────────────────────

function kitLines(kit: RunnerKit, label: string, writes: boolean): string[] {
  return [
    '',
    `The kit registers ${label} as a self-hosted runner. This command runs nothing on the machine, connects to nothing and never sees the registration token.`,
    `  1. Save the script below on the machine, and read it. Only its first values (the label, the repository, the system) are the machine's: the rest is the same for every machine.`,
    `  2. Get a registration token for the repository (Settings, Actions, Runners, New self-hosted runner: it expires after one hour), and put it in ${KIT_TOKEN_VARIABLE} in the shell of the machine`,
    `     (bash or zsh: read -rs ${KIT_TOKEN_VARIABLE}, then export ${KIT_TOKEN_VARIABLE}). It is never an argument of this command, and nothing here asks for it, reads it or prints it.`,
    '  3. Run it there as an ordinary user, never as root: sh <the file>. It downloads the pinned runner release, checks its checksum before it unpacks it, and registers the runner.',
    `The kit does not apply the caps, windows and priority of the commitment to the machine: they are recorded in the manifest and nothing keeps a job within them yet. It installs no service: it names the commands.`,
    `${writes ? 'Recording it registers nothing' : 'Nothing is registered by this command'}: until the kit has run, a job placed on ${label} waits for a runner that is not there.`,
    '',
    '-----8<----- the kit',
    kit.script.replace(/\n$/, ''),
    '-----8<----- end of the kit'
  ]
}

function executorLines(label: string, writes: boolean): string[] {
  return [
    '',
    `Nothing is installed or run on ${label}, and this command connects to nothing. What you declare in your executor (any executor that reads sf ci resources list --json):`,
    `  - the machine, under the label ${label}, and how to reach it: the address, the user and the key stay in the executor's own configuration or in your SSH configuration, on your computer, never in this repository;`,
    '  - nothing else of the commitment: the executor reads it from sf ci resources list --json (the caps, the windows and their time zone, the priority, the load limit, the sites to protect by label,',
    '    and whether secrets may go there) and keeps it. This command does not apply it to the machine;',
    '  - the address of each protected site: it is kept in this clone (sf ci machine commit --site-url), outside the manifest, and the executor keeps its own copy.',
    `sf ci placement says what the pull-request-ready gate reads for the work placed on ${label}.${writes ? '' : ' Nothing is recorded by a dry run.'}`
  ]
}

// ── the command ────────────────────────────────────────────────────────────

/**
 * Preview the join and record it when the developer validated it. Returns what happened; a refusal or a failure is a `CiPlacementError` carrying its exit code.
 */
export async function runMachineJoin(params: { root: string; label: string; options: MachineJoinOptions }, deps: MachineJoinDeps): Promise<MachineJoinOutcome> {
  const { root, options } = params
  // the first thing, before anything is read: this command takes no token, and does not say what it was given
  if (options.token !== undefined || options.registrationToken !== undefined) {
    throw bad(
      'a registration token is never an argument of this command, and it was not read.',
      `The kit reads it from ${KIT_TOKEN_VARIABLE} on the machine, where you run it (bash or zsh: read -rs ${KIT_TOKEN_VARIABLE}, then export ${KIT_TOKEN_VARIABLE}). A registration token expires after one hour, so one that was typed on a command line stops working by itself; until then it is in your shell history.`
    )
  }
  const label = checkMachineLabel(params.label)
  const as = joinMode(options.as)
  const json = options.json === true
  // what a refusal says of the label is the recorded one: a label nobody recorded is whatever the developer typed, and a typo (or a secret pasted in its place) is not echoed
  const refusalFor =
    (recorded: string | undefined) =>
    (reason: JoinRefusal, error: CiPlacementError): never => {
      if (json) deps.out(JSON.stringify({ joinVersion: JOIN_VERSION, ...(recorded === undefined ? {} : { label: recorded }), as, written: false, refused: true, reason }, null, 2))
      throw error
    }

  const manifest = await readProjectManifest(root)
  const current = isObject(manifest) ? manifest.ci : undefined
  if (current !== undefined && !isObject(current)) {
    throw no('ci in .saasfoundry.json is not an object, so no machine can join beside it.', 'Fix it first, then run the command again (sf workflow validate says what is wrong).')
  }
  const early = readCiPlacement(manifest)
  const blocking = blockingIssues(early)
  if (blocking.length > 0) {
    throw no(
      `the ci block of .saasfoundry.json does not hold, so a machine joined beside it could not be trusted: ${issueWhere(blocking)}.`,
      'Fix it first, then run the command again (sf workflow validate says what is wrong).'
    )
  }

  // a machine joins within what its owner commits: with no recorded commitment there is nothing it has agreed to, and the command names the one that records it
  const existing = machineIn(early, label)
  if (existing === undefined) {
    return refusalFor(undefined)(
      'no-machine',
      no(
        'no machine is recorded under this label, so there is nothing to join.',
        'Record what you lend first: sf ci machine commit <label> (sf ci machine analyze <label> reads the machine first, with your consent), then join it.'
      )
    )
  }
  const refuse = refusalFor(existing.label)
  if (!hasCommitment(existing)) {
    return refuse(
      'no-commitment',
      no(
        `${existing.label} has no commitment recorded: a machine joins the CI within what its owner commits, and nothing is recorded for this one.`,
        `Record it first: sf ci machine commit ${existing.label} (it shows what it records before it writes).`
      )
    )
  }

  // ── the way of joining, and what it needs ──
  let facts: RepositoryFacts | undefined
  let kit: RunnerKit | undefined
  if (as === 'runner') {
    if (existing.platform === 'windows') {
      return refuse(
        'unsupported-platform',
        no(
          `${existing.label} is a Windows machine, and the kit is a shell script for Linux and macOS.`,
          'Register its runner by hand with the steps of the Runners page of the repository settings (Settings, Actions, Runners, New self-hosted runner), then set via to runner for it in .saasfoundry.json; or drive it through an executor (--as executor).'
        )
      )
    }
    // the visibility is read the way `sf ci generate` reads it, and a rejection of the reader is "not read", which is treated as public
    try {
      facts = await deps.readFacts()
    } catch {
      facts = { source: 'unknown' }
    }
    const refusal = runnerVisibilityRefusal([existing.label], facts.visibility)
    if (refusal !== undefined) {
      return refuse(
        refusal.unread ? 'visibility-unread' : 'public-repository',
        no(
          `not joined: ${refusal.issue}`,
          refusal.unread
            ? `Let the CLI read the repository (the push remote must be a GitHub repository, and gh must be signed in), then run it again; or drive the machine through an executor instead of a runner (sf ci machine join ${existing.label} --as executor).`
            : `No option lifts it. Drive the machine through an executor instead of a runner (sf ci machine join ${existing.label} --as executor), or make the repository private.`
        )
      )
    }
    let repository: GithubRepository | null
    try {
      repository = await deps.readRepository()
    } catch {
      repository = null
    }
    if (repository === null || repository.host !== 'github.com') {
      return refuse(
        'unsupported-repository',
        no(
          'the push remote of this checkout is not a repository on github.com, so there is no repository to register a runner with here.',
          'The kit registers a runner with github.com and downloads the release it pins from it. For another host, register the runner by hand with the steps of its Runners page, then set via to runner in .saasfoundry.json; or drive the machine through an executor (--as executor).'
        )
      )
    }
    try {
      const limits = kitLimits(existing)
      kit = renderRunnerKit({
        label: existing.label,
        platform: existing.platform,
        ...(existing.arch === undefined ? {} : { arch: existing.arch }),
        repository: { owner: repository.owner, name: repository.repo },
        ...(limits === undefined ? {} : { limits })
      })
    } catch (error) {
      if (error instanceof KitError)
        throw bad(
          `the kit cannot be rendered: ${error.message}`,
          'Nothing was written and nothing was run. A value of the manifest or of the remote does not hold: fix it, then run the command again.'
        )
      throw error
    }
  }

  // ── what is recorded, and that it reads back as exactly that ──
  const candidate: CiMachine = { ...existing, via: as }
  const localPlatform = deps.localPlatform ?? facts?.localPlatform ?? localPlatformOf()
  const context: PlacementContext = { ...(facts === undefined ? {} : contextOf(facts)), ...(localPlatform === undefined ? {} : { localPlatform }) }
  const known = new Set(early.issues.map((issue) => `${issue.path}\n${issue.issue}`))
  const nextBlock = ciBlockWithMachine(current, label, candidate as unknown as Record<string, unknown>)
  const held = readCiPlacement({ ...(manifest as Record<string, unknown>), ci: nextBlock }, { context })
  const next = machineIn(held, label)
  const added = held.issues.filter((issue) => !known.has(`${issue.path}\n${issue.issue}`) && issue.kind !== 'state')
  if (next === undefined || added.length > 0 || !isDeepStrictEqual(next, candidate)) {
    throw bad(
      `the machine does not hold: ${issueWhere(added.length > 0 ? added : [{ path: 'ci.resources.machines' }])}.`,
      'A machine holds a label, a platform, an architecture, whether secrets may go there, a commitment and how it is driven, and never an address, a user, a key or a token.'
    )
  }

  const before = readCiPlacement(manifest, { context })
  const change: MachineChange = machineChangePreview(before, held, label)
  const gate = gateChange(next.label, resolvePrReadyGate(root, manifest, before), resolvePrReadyGate(root, { ...(manifest as Record<string, unknown>), ci: nextBlock }, held))
  const manifestUnchanged = isDeepStrictEqual(nextBlock, current)

  const show = (written: boolean, flags: { refused?: boolean; unchanged?: boolean } = {}) => {
    if (!json) return
    deps.out(
      JSON.stringify(
        {
          joinVersion: JOIN_VERSION,
          label: next.label,
          as,
          driven: { before: existing.via ?? null, after: as },
          change: machineChangeJson(change),
          gate,
          commitment: { recorded: true, appliedToTheMachine: false },
          ...(kit === undefined
            ? { declaration: { source: 'sf ci resources list --json', connectsTo: 'nothing', runsOnTheMachine: 'nothing' } }
            : { kit: { format: 'sh', runnerVersion: kit.runnerVersion, tokenVariable: kit.tokenVariable, script: kit.script } }),
          written,
          ...(flags.unchanged ? { unchanged: true } : {}),
          ...(flags.refused ? { refused: true, reason: 'unvalidated' satisfies JoinRefusal } : {})
        },
        null,
        2
      )
    )
  }

  const writes = !options.dryRun && !manifestUnchanged
  if (!json) {
    const lines = [
      `${next.label} joins the CI ${as === 'runner' ? 'as a self-hosted runner of this repository' : 'as a machine an executor drives'}`,
      `  driven as  ${viaWords(existing.via)} -> ${viaWords(as)}`,
      `  ${machineText(next)}`,
      ...movesLines(change, true),
      ...gateLines(next.label, gate),
      ...(kit === undefined ? executorLines(next.label, !options.dryRun) : kitLines(kit, next.label, writes)),
      '',
      manifestUnchanged ? 'Writes nothing in .saasfoundry.json: it is recorded as shown.' : `Writes via: ${as} for this machine in ci.resources.machines of .saasfoundry.json, and nothing else of it.`
    ]
    deps.out(lines.join('\n'))
  }

  if (manifestUnchanged) {
    if (json) show(false, { unchanged: true })
    return 'unchanged'
  }
  if (options.dryRun) {
    show(false)
    return 'previewed'
  }
  if (options.yes !== true) {
    if (!deps.interactive) {
      show(false, { refused: true })
      throw no('not written: the developer validates the join above.', 'Read it, then run it again with --yes. An agent shows the preview to the developer and passes --yes only on their answer.')
    }
    // `--json` has no room for a question: the output is the preview, which a prompt would hold back until it is answered
    if (json) {
      show(false, { refused: true })
      throw no(
        'not written: --json does not ask for a confirmation, so nobody validated the join above.',
        'Read it, then run it again with --yes to write it, or without --json to be asked. --dry-run --json only shows it.'
      )
    }
    if (!(await deps.confirm(`Record that ${next.label} is driven as ${as === 'runner' ? 'a self-hosted runner' : 'a machine an executor drives'} in .saasfoundry.json?`))) {
      deps.out('Nothing written.')
      return 'declined'
    }
  }

  await recordMachine({ root, label, expected: current, next: candidate as unknown as Record<string, unknown> })
  if (json) show(true)
  else {
    deps.out(
      [
        `Recorded in .saasfoundry.json: ${next.label} is driven as ${as === 'runner' ? 'a self-hosted runner' : 'a machine an executor drives'}.`,
        as === 'runner'
          ? 'Run the kit on the machine to register the runner. sf ci generate writes the workflow that sends the validation to it (it shows what changes before it writes).'
          : 'Declare the machine in your executor, under the same label.',
        'sf ci placement shows where each kind of work runs now; sf ci policy set records a placement.'
      ].join('\n')
    )
  }
  return 'written'
}
