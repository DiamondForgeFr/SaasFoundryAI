import type { GithubRepository } from '../../lines/protection'
import type { CiMachine } from '../../types'
import { isObject } from '../config-issue'
import type { LocalPlatform, PlacementContext } from '../constraints'
import { readCiPlacement, unplacedRemediation } from '../placement'
import { CiPlacementError, readProjectManifest, recordMachineRemoval } from '../placement-record'
import { machineText } from '../placement-view'
import { blockingIssues } from '../policy-set'
import { localPlatformOf } from '../repo-context'
import { MAX_WORKFLOW_FILES } from '../declared-jobs'
import { workflowsNaming, type WorkflowNaming } from '../definitions'
import { checkMachineLabel, openMachineStore } from './command-support'
import { DROP_IN_FILE, LimitsError, UNIT_FOLDER, runnerServiceName } from './limits'
import { RemovalRefused, parseMoves, planMachineRemoval, type CiKeyChange, type KindRemoval, type RemovalPlan } from './remove-plan'
import { MachineStoreError, machineLocalOf, removeMachineLocal, type MachineLocal } from './store'

/**
 * `sf ci machine remove <label>` (#1421, FR-CIP-007, AC-1, AC-2): takes a machine the developer lends out of `ci.resources.machines`, with everything that names it,
 * and says first what that does to where each kind of work runs. It is the other half of `sf ci machine commit`, which adds one and shows where it could be used.
 *
 * **It names what has nowhere to run before it asks anything.** A kind of work that ran on the machine, or that `ci.placement` records on it, and that the constraints leave
 * no resource (a release that signs, when the machine is the only one trusted) is said first, with the resources the constraints accept for it and the command that names
 * one (`--move <kind>=<resource>`, checked against the same constraints), or with why none is accepted. Nothing is written while one stays unplaced: not with `--yes`,
 * which covers only what can be placed, and not at a prompt. When no resource accepts it, the command says so and stops. A kind that had nowhere to run before the removal
 * and has none after it is named too (`stillUnplaced`), and stops nothing: that state is not the removal's, and a machine that nothing can replace stays removable.
 *
 * **Nothing is written without the developer's validation**: `--yes` (the flag is the validation, a permission prompt asks for it, and a delegated agent is refused by
 * the guard), or a yes at a prompt that defaults to no. With no terminal, or with `--json`, and without `--yes`, it writes nothing and exits 2. `--dry-run` never writes.
 *
 * **One change.** The machine leaves the list, the policy that was fixed on it and the kinds recorded on it move, and the overflow that named it goes, in one write under
 * the lock of the manifest that every other writer uses; the write is refused when the `ci` block is no longer the one that was previewed, and what is written is read
 * back through the reader of the block. The keys it adds, changes or removes are listed from the block before and after, never from what the code means to do. What this
 * clone kept of the machine (its SSH alias, the addresses of its protected sites, the summary of its last analysis) goes with it, after the manifest, said in the preview
 * and never printed.
 *
 * **The project it leaves must still generate.** The block it writes is read again before it is written, and it may carry no issue the block did not carry, the placement
 * against the constraints included (an issue of that kind is what stops `sf ci generate`). A policy that stays places a kind that goes with the machine where it puts it;
 * one that no longer gives the placement that is recorded is dropped, and the preview says so; the planner of the definitions is then run on the result, and a refusal it
 * did not make before is a refusal of the removal, and so is a workflow that would move work that did not run on the machine (exit 2, `generation`).
 *
 * **What it cannot do, it says, with the commands**: it makes no SSH call and no request to GitHub, so a runner stays registered with the repository and its service stays
 * on the machine until the developer removes them, and a workflow that still names the label of the runner (any `.yml` or `.yaml` of the workflow folders, read within
 * bounds, what could not be read said; the label is looked for in the values a job chooses its runner from, not in any line) would wait for ever for it. For the workflow
 * that `sf ci generate` writes, that command renders it again (it writes at once, and its `--dry-run` shows first); for any other, it rewrites nothing, and the developer
 * edits it by hand. Every command it prints is built from a label the manifest holds and from constants; it holds no token and asks for none.
 *
 * Exit codes: `2` when it says no on purpose (a machine nobody recorded, a `ci` block that does not hold, a kind that the removal itself leaves with nowhere to run, a
 * project `sf ci generate` would refuse once the machine is gone, a `--move` the project refuses, a removal nobody validated), `1` when it cannot be used as given (a
 * label or an option that does not hold, a block that changed since the preview, a write that failed), `0` for a preview, a "no" at the prompt and a removal. A kind that
 * had nowhere to run before and still has none is said and does not change the code.
 */

export interface MachineRemoveOptions {
  /** `nightly=github`, repeatable: where a kind that ran on the machine goes. */
  move?: string[]
  yes?: boolean
  dryRun?: boolean
  json?: boolean
}

export interface MachineRemoveDeps {
  /** Whether a person can answer a prompt: both the input and the output are a terminal. */
  interactive: boolean
  confirm(message: string): Promise<boolean>
  out(text: string): void
  /** The platform of this computer, which a kind that runs here is placed against. Absent: what Node reports. */
  localPlatform?: LocalPlatform
  /** The GitHub repository the project pushes to, read from the local remote and never from the network, to name the service of a runner. Absent: it is not named. */
  readRepository?(): Promise<GithubRepository | null>
}

export type MachineRemoveOutcome = 'written' | 'previewed' | 'declined'

export const REMOVAL_VERSION = 1

/** Why a removal was refused, as `--json` says it. */
export type RemoveRefusal = 'no-machine' | 'unplaced' | 'no-resource' | 'move-refused' | 'generation' | 'unvalidated'

const bad = (message: string, remediation: string): CiPlacementError => new CiPlacementError(message, 1, remediation)
const no = (message: string, remediation: string): CiPlacementError => new CiPlacementError(message, 2, remediation)

const issueWhere = (issues: ReadonlyArray<{ path: string }>): string => [...new Set(issues.map((issue) => issue.path))].join(', ')
const pad = (text: string, width: number): string => text.padEnd(width)

// ── what this clone keeps ──────────────────────────────────────────────────

/** What the clone keeps of a machine, as the facts that go and never as their values: an alias and an address resolve to the machine. */
interface LocalKept {
  alias: boolean
  sites: number
  analysis: boolean
}

function keptOf(local: MachineLocal | undefined): LocalKept | undefined {
  if (local === undefined) return undefined
  return { alias: local.ssh !== undefined, sites: Object.keys(local.sites ?? {}).length, analysis: local.analysis !== undefined }
}

function keptLines(kept: LocalKept | undefined, writes: boolean): string[] {
  if (kept === undefined) return ['Nothing is kept in this clone for it.']
  const parts = [
    ...(kept.alias ? ['its SSH alias'] : []),
    ...(kept.sites > 0 ? [`the ${kept.sites === 1 ? 'address' : 'addresses'} of ${kept.sites} protected ${kept.sites === 1 ? 'site' : 'sites'}`] : []),
    ...(kept.analysis ? ['the summary of its last analysis'] : [])
  ]
  const what = parts.length === 0 ? 'what this clone kept of it' : parts.join(', ')
  return [`${writes ? 'Will be removed' : 'Would be removed'} from this clone too (in its Git directory, never in the manifest): ${what}. Their values are not shown.`]
}

// ── what the command cannot do ─────────────────────────────────────────────

/** The one file the limits script of a runner wrote, for the service of this runner, or in the words of the placeholder when the repository is not known. */
function dropInOf(label: string, repository: GithubRepository | null): string {
  try {
    if (repository !== null) return `${UNIT_FOLDER}/${runnerServiceName(repository.owner, repository.repo, label)}.d/${DROP_IN_FILE}`
  } catch (error) {
    if (!(error instanceof LimitsError)) throw error
  }
  return `${UNIT_FOLDER}/actions.runner.<owner>-<repository>.${label}.service.d/${DROP_IN_FILE}`
}

/**
 * What the removal leaves to the developer: the CLI connects to nothing, so a runner that was registered stays registered, and what is installed on the machine stays
 * installed. The steps are GitHub's for a runner (https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/remove-runners) and the runner's own
 * (`./config.sh remove`), as `sf ci machine join` says them. No removal token is held, asked for or printed.
 */
export function notDoneLines(machine: CiMachine, repository: GithubRepository | null): string[] {
  const label = machine.label
  const lead =
    machine.via === 'runner'
      ? `${label} is registered as a self-hosted runner of the repository: it stays registered, and keeps taking the jobs that name the label ${label}, until it is removed.`
      : `${label} is driven by an executor: remove it from the executor's own configuration too (its address, user and key stay there, never in this repository). If you ever registered a runner on it with the kit, that runner is still registered with the repository, and keeps taking the jobs that name the label ${label}, until it is removed.`
  return [
    'This command removes nothing on the machine and nothing on GitHub: it makes no SSH call, no request to GitHub, and it holds no token.',
    lead,
    `To remove a runner, on the machine, in the folder actions-runner-${label} of the home folder of the user who ran the kit:`,
    `  - if its service was installed: sudo ./svc.sh stop, then sudo ./svc.sh uninstall. If you ran the limits script, also remove its one file, ${dropInOf(label, repository)} (not the folder around it, which may hold other drop-ins), then run sudo systemctl daemon-reload;`,
    '  - then ./config.sh remove: it asks for a removal token, which you paste there and never put on a command line. GitHub gives it under Settings, Actions, Runners, the runner, Remove (it expires);',
    '  - the same page has Force remove this runner for a machine that cannot be reached.'
  ]
}

// ── the preview ────────────────────────────────────────────────────────────

/** The reason a kind is where it is once the machine is gone, in the words the placement uses. */
function noteOf(entry: KindRemoval): string {
  // the constraint that leaves it no resource is said above the table, once, with what is accepted instead
  if (entry.unplaced) return 'nowhere to run'
  if (entry.chosen) return `your choice, --move ${entry.kind}=${entry.after}`
  if (entry.displaced && entry.reason !== undefined) return `${entry.reason.type}: ${entry.reason.detail}`
  return 'unchanged'
}

/** One row per kind: where it runs before and after the machine is gone, and why it goes where it does. */
function rows(kinds: readonly KindRemoval[]): string[] {
  const width = Math.max(...kinds.map((entry) => entry.label.length))
  const resourceWidth = Math.max(...kinds.map((entry) => (entry.before ?? 'none').length))
  return kinds.map((entry) => {
    const head = `  ${pad(entry.label, width)}  ${pad(entry.before ?? 'none', resourceWidth)}`
    // nowhere to run before and after: not a change the removal makes, and not one to read as "unchanged" either
    if (entry.stillUnplaced) return `${head}     (nowhere to run, as before)`
    return entry.before === entry.after && !entry.unplaced ? `${head}     (unchanged)` : `${head}  -> ${entry.after ?? 'none'} (${noteOf(entry)})`
  })
}

/** What no resource is left to take, said first: why, what the constraints accept, and the command that names one. */
function nowhereLines(plan: RemovalPlan): string[] {
  const label = plan.machine.label
  const lines = [`Once ${label} is gone, ${plan.unplaced.length === 1 ? 'this kind of work has' : 'these kinds of work have'} nowhere to run:`]
  for (const entry of plan.unplaced) {
    lines.push(`  ${entry.label} (it ran on ${label})${entry.reason === undefined ? '' : `: ${entry.reason.detail}`}`)
    if (entry.accepted.length > 0) lines.push(`    the constraints accept: ${entry.accepted.join(', ')}`)
    else lines.push(`    no resource accepts it: ${entry.refused.map((refused) => `${refused.resource} (${refused.reason})`).join('; ')}`)
  }
  const nameable = plan.unplaced.filter((entry) => entry.accepted.length > 0)
  if (nameable.length > 0) {
    lines.push(`Name where ${nameable.length === 1 ? 'it goes' : 'each goes'}, for example: ${moveCommand(label, nameable)} (it shows the result again, and writes nothing until you validate it).`)
  }
  for (const entry of plan.unplaced.filter((candidate) => candidate.accepted.length === 0)) lines.push(`${entry.label}: ${unplacedRemediation(entry.kind, plan.judged)}, then run it again.`)
  return lines
}

/**
 * What had no resource before the removal and has none after it: said, with why and what to declare, and never a reason to stop. The removal does not make it worse
 * or better, and a machine that nothing can replace must still be removable.
 */
function stillNowhereLines(plan: RemovalPlan): string[] {
  const lines = [`Still nowhere to run once ${plan.machine.label} is gone (they had none before, and the removal does not change it):`]
  for (const entry of plan.stillUnplaced) {
    lines.push(`  ${entry.label}${entry.reason === undefined ? '' : `: ${entry.reason.detail}`}`)
    // a kind that the machine named, and that a resource would take: said with the command that names it (a kind that did not run on the machine takes no --move)
    if (entry.accepted.length > 0) {
      lines.push(
        `    the constraints accept: ${entry.accepted.join(', ')}.`,
        `    Name where it goes, for example: ${moveCommand(plan.machine.label, [entry])} (it shows the result again, and writes nothing until you validate it).`
      )
    } else lines.push(`    ${unplacedRemediation(entry.kind, plan.judged)}.`)
  }
  return lines
}

/** The keys of `ci` the removal adds, changes or removes, one line each, with the value when it is an id the manifest holds. */
function writeLines(writes: readonly CiKeyChange[]): string[] {
  const width = Math.max(...writes.map((change) => change.path.length))
  return writes.map((change) => {
    const what =
      change.change === 'added'
        ? `added${change.now === undefined ? '' : `: ${change.now}`}`
        : change.change === 'removed'
          ? `removed${change.was === undefined ? '' : ` (was ${change.was})`}`
          : change.was !== undefined && change.now !== undefined
            ? `${change.was} -> ${change.now}`
            : 'changed'
    return `  ${pad(change.path, width)}  ${what}`
  })
}

/** The command that names, for each kind given, the first resource the constraints accept for it. Built from a label the manifest holds and from ids that are closed lists. */
function moveCommand(label: string, kinds: readonly KindRemoval[]): string {
  return `sf ci machine remove ${label} ${kinds.map((entry) => `--move ${entry.kind}=${entry.accepted[0]}`).join(' ')}`
}

interface Preview {
  plan: RemovalPlan | undefined
  label: string
  kept: LocalKept | undefined
  workflows: WorkflowNaming
  repository: GithubRepository | null
  writes: boolean
}

/** What `sf ci generate` is said to do: it writes at once, and only `--dry-run` shows what changes first. */
const GENERATE_FIRST = 'sf ci generate --dry-run shows what changes first'

/** What the search of the workflows says: the files that still name the label, what could not be read, and the limit that was passed. */
function workflowLines(workflows: WorkflowNaming, label: string): string[] {
  const lines: string[] = []
  const { generated, unread, incomplete } = workflows
  const byHand = workflows.paths.filter((path) => !generated.includes(path))
  const waits = 'a job that asks for it waits for ever for a runner that is not there'
  if (generated.length > 0) {
    lines.push(`${generated.join(', ')} still ${generated.length === 1 ? 'names' : 'name'} the label ${label}: ${waits}. Run sf ci generate once the machine is removed (${GENERATE_FIRST}).`)
  }
  // `sf ci generate` rewrites the workflow it generates and no other: a file of the developer's own that names the label is theirs to edit
  if (byHand.length > 0) {
    lines.push(
      `${byHand.join(', ')} still ${byHand.length === 1 ? 'names' : 'name'} the label ${label}: ${waits}. sf ci generate rewrites only the workflow it generates, not ${byHand.length === 1 ? 'this one' : 'these'}: edit ${byHand.length === 1 ? 'it' : 'them'} by hand.`
    )
  }
  if (unread.length > 0) {
    lines.push(
      `Could not read: ${unread.map((file) => `${file.path} (${file.because})`).join(', ')}. A job in ${unread.length === 1 ? 'it' : 'them'} that names the label ${label} would not be found here.`
    )
  }
  if (incomplete.length > 0) lines.push(`Not everything was read: ${incomplete.join(', ')} (the first ${MAX_WORKFLOW_FILES} were read).`)
  return lines
}

function previewLines(preview: Preview): string[] {
  const { plan, label, kept, workflows, repository, writes } = preview
  const lines: string[] = []
  if (plan === undefined) {
    lines.push(
      `Machine ${label}: not recorded in ci.resources.machines, so nothing is removed from .saasfoundry.json.`,
      '',
      ...keptLines(kept, writes),
      '',
      `The manifest does not name it, and ${writes ? 'this removes' : 'this would remove'} only what this clone still keeps of it.`
    )
    return lines
  }
  if (plan.unplaced.length > 0) lines.push(...nowhereLines(plan), '')
  if (plan.stillUnplaced.length > 0) lines.push(...stillNowhereLines(plan), '')
  lines.push(`Machine ${plan.machine.label}: remove`, `  ${machineText(plan.machine)}`, '', 'Where each kind of work runs, before and after:', ...rows(plan.kinds))
  if (plan.references.length > 0) {
    lines.push('', 'Named in .saasfoundry.json besides its own entry, and what becomes of it:')
    const width = Math.max(...plan.references.map((reference) => reference.path.length))
    for (const reference of plan.references) lines.push(`  ${pad(reference.path, width)}  ${reference.was} -> ${reference.becomes}`)
  }
  if (plan.policyDropped !== null) {
    const { was, kinds } = plan.policyDropped
    lines.push(
      '',
      `The policy is fixed on ${was}, and once ${plan.machine.label} is gone it no longer gives the placement shown above${kinds.length === 0 ? '' : ` for ${kinds.map((entry) => entry.label).join(', ')}`}. Left as it is, sf ci generate would refuse the project. ci.policy.resource is dropped: every kind stays placed as ci.placement records it, and sf ci policy set fixed <resource> chooses a resource again.`
    )
  }
  if (plan.overflow !== null) {
    lines.push(
      '',
      `ci.overflow stays (when this computer is loaded, its work may run on ${plan.overflow.to}), and now applies to ${plan.overflow.appliesTo.map((entry) => entry.label).join(', ')}, which run on this computer once ${plan.machine.label} is gone.`
    )
  }
  if (plan.followers.length > 0 && plan.fallback.length > 0) {
    lines.push(
      '',
      `${plan.followers.join(', ')} ${plan.followers.length === 1 ? 'hands' : 'hand'} its work to the next resource its kind may run on when it is busy (whenBusy: next). What it may choose from changes:`
    )
    for (const change of plan.fallback) lines.push(`  ${change.label}: ${change.before.join(', ') || 'none'} -> ${change.after.join(', ') || 'none'}`)
  }
  lines.push('', ...keptLines(kept, writes))
  for (const line of workflowLines(workflows, plan.machine.label)) lines.push('', line)
  lines.push('', ...notDoneLines(plan.machine, repository))
  if (plan.unplaced.length === 0) {
    lines.push(
      '',
      `${writes ? 'Writes' : 'Would write'} in .saasfoundry.json, in one change; these are all the keys of ci it ${writes ? 'adds, changes or removes' : 'would add, change or remove'}, and nothing else of the file changes:`,
      ...writeLines(plan.writes)
    )
  }
  return lines
}

// ── the command ────────────────────────────────────────────────────────────

/**
 * Preview the removal and write it when the developer validated it. Returns what happened; a refusal or a failure is a `CiPlacementError` carrying its exit code
 * (2: the CLI says no on purpose; 1: the command cannot be used as given, or a write failed).
 */
export async function runMachineRemove(params: { root: string; label: string; options: MachineRemoveOptions }, deps: MachineRemoveDeps): Promise<MachineRemoveOutcome> {
  const { root, options } = params
  const json = options.json === true
  const label = checkMachineLabel(params.label)
  const moves = parseMoves(options.move)
  // the store is read before the manifest is touched: a store that does not hold stops the command with everything as it was
  const { path: storePath, store } = await openMachineStore(root)
  const local = machineLocalOf(store, label)

  // what a refusal says of the label is the recorded one: a label nobody recorded is whatever the developer typed, and a typo is not echoed
  const refuse = (reason: RemoveRefusal, error: CiPlacementError, recorded?: string): never => {
    if (json) deps.out(JSON.stringify({ removalVersion: REMOVAL_VERSION, ...(recorded === undefined ? {} : { label: recorded }), written: false, refused: true, reason }, null, 2))
    throw error
  }

  const manifest = await readProjectManifest(root)
  const current = isObject(manifest) ? manifest.ci : undefined
  if (current !== undefined && !isObject(current)) {
    throw no('ci in .saasfoundry.json is not an object, so no machine can be removed from it.', 'Fix it first, then run the command again (sf workflow validate says what is wrong).')
  }
  const early = readCiPlacement(manifest)
  const blocking = blockingIssues(early)
  if (blocking.length > 0) {
    throw no(
      `the ci block of .saasfoundry.json does not hold, so a machine removed beside it could not be trusted: ${issueWhere(blocking)}.`,
      'Fix it first, then run the command again (sf workflow validate says what is wrong).'
    )
  }
  const existing = early.resources.machines.find((machine) => machine.label.toLowerCase() === label.toLowerCase())
  if (existing === undefined && local === undefined) {
    return refuse(
      'no-machine',
      no('no machine is recorded under this label, and nothing is kept in this clone for it, so there is nothing to remove.', 'sf ci resources list says which machines are recorded.')
    )
  }
  if (existing === undefined && moves.size > 0) {
    throw bad(
      '--move names a kind that ran on a machine that is not recorded: there is nothing to move.',
      'Take --move out: the manifest does not name this machine, and only what this clone keeps of it is removed.'
    )
  }

  // the placement without the machine, and what it leaves with nowhere to run
  const platform = deps.localPlatform ?? localPlatformOf()
  const context: PlacementContext = platform === undefined ? {} : { localPlatform: platform }
  let plan: RemovalPlan | undefined
  if (existing !== undefined) {
    try {
      plan = planMachineRemoval({ manifest, label: existing.label, moves, context, root })
    } catch (error) {
      if (error instanceof CiPlacementError && error.exitCode === 2) refuse(error instanceof RemovalRefused ? error.reason : 'move-refused', error, existing.label)
      throw error
    }
  }
  const recorded = existing?.label ?? label
  const kept = keptOf(local)
  const workflows = await workflowsNaming(root, manifest, recorded)
  let repository: GithubRepository | null = null
  if (existing?.via === 'runner' && deps.readRepository !== undefined) {
    try {
      repository = await deps.readRepository()
    } catch {
      repository = null
    }
  }

  const show = (written: boolean, flags: { refused?: RemoveRefusal } = {}) => {
    if (!json) return
    deps.out(
      JSON.stringify(
        {
          removalVersion: REMOVAL_VERSION,
          label: recorded,
          recorded: existing !== undefined,
          ...(plan === undefined
            ? {}
            : {
                machine: plan.machine,
                kinds: plan.kinds.map(({ kind, label: name, before, after, displaced, chosen, unplaced, stillUnplaced, accepted, refused, reason }) => ({
                  kind,
                  label: name,
                  before,
                  after,
                  displaced,
                  chosen,
                  unplaced,
                  stillUnplaced,
                  ...(displaced ? { accepted, refused } : {}),
                  ...(reason === undefined ? {} : { reason })
                })),
                // what the removal itself leaves with nowhere to run (it stops the removal), and what had nowhere to run before and still has none (it does not)
                unplaced: plan.unplaced.map((entry) => entry.kind),
                stillUnplaced: plan.stillUnplaced.map((entry) => entry.kind),
                references: plan.references,
                policyDropped: plan.policyDropped === null ? null : { was: plan.policyDropped.was, kinds: plan.policyDropped.kinds.map((entry) => entry.kind) },
                overflow: plan.overflow === null ? null : { to: plan.overflow.to, appliesTo: plan.overflow.appliesTo.map((entry) => entry.kind) },
                fallback: plan.fallback,
                // every key of ci that the write adds, changes or removes
                writes: plan.writes
              }),
          local: { kept: kept ?? null, removed: written && kept !== undefined },
          // `generated`: `sf ci generate` rewrites the file; otherwise it is the developer's own, to edit by hand
          workflows: workflows.paths.map((path) => ({ path, namesLabel: true, generated: workflows.generated.includes(path) })),
          // what could not be read, and the limit that was passed: a file that was not read may name the label
          workflowsUnread: workflows.unread,
          workflowsIncomplete: workflows.incomplete,
          notDone: plan === undefined ? [] : notDoneLines(plan.machine, repository),
          written,
          ...(flags.refused === undefined ? {} : { refused: true, reason: flags.refused })
        },
        null,
        2
      )
    )
  }

  if (!json) deps.out(previewLines({ plan, label: recorded, kept, workflows, repository, writes: options.dryRun !== true }).join('\n'))

  // a kind with nowhere to run: nothing is written, with `--yes` or without, with `--dry-run` or without: the developer names where it goes first
  if (plan !== undefined && plan.unplaced.length > 0) {
    const nowhere = plan.unplaced.filter((entry) => entry.accepted.length === 0)
    const reason: RemoveRefusal = nowhere.length > 0 ? 'no-resource' : 'unplaced'
    show(false, { refused: reason })
    throw no(
      `not written: ${plan.unplaced.map((entry) => entry.label).join(', ')} would have nowhere to run once ${plan.machine.label} is gone.`,
      nowhere.length > 0
        ? `${[...new Set(nowhere.map((entry) => unplacedRemediation(entry.kind, plan.judged)))].join('; ')}, then run it again.`
        : `Name where ${plan.unplaced.length === 1 ? 'it goes' : 'each goes'}, as in ${moveCommand(plan.machine.label, plan.unplaced)}. --yes alone does not place a kind that has nowhere to run.`
    )
  }

  if (options.dryRun) {
    show(false)
    return 'previewed'
  }
  if (options.yes !== true) {
    if (!deps.interactive) {
      show(false, { refused: 'unvalidated' })
      throw no('not written: the developer validates the removal above.', 'Read it, then run it again with --yes. An agent shows the preview to the developer and passes --yes only on their answer.')
    }
    // `--json` has no room for a question: the output is the preview, which a prompt would hold back until it is answered
    if (json) {
      show(false, { refused: 'unvalidated' })
      throw no(
        'not written: --json does not ask for a confirmation, so nobody validated the removal above.',
        'Read it, then run it again with --yes to write it, or without --json to be asked. --dry-run --json only shows it.'
      )
    }
    if (!(await deps.confirm(`Remove the machine ${recorded}${existing === undefined ? ' from this clone' : ' from .saasfoundry.json'}?`))) {
      deps.out('Nothing written.')
      return 'declined'
    }
  }

  // the manifest first, in one change; this clone's own facts after it, since a manifest that still names a machine is the worse state to be left in
  if (plan !== undefined && plan.next !== null) {
    await recordMachineRemoval({ root, label: plan.machine.label, expected: current, next: plan.next, context })
    const held = readCiPlacement(await readProjectManifest(root), { context })
    const drifted = plan.kinds.filter((entry) => held.placement[entry.kind] !== entry.after)
    if (held.resources.machines.some((machine) => machine.label.toLowerCase() === recorded.toLowerCase()) || blockingIssues(held).length > 0 || drifted.length > 0) {
      throw bad(
        'the machine was removed, but .saasfoundry.json does not read back as it was shown.',
        'Run sf ci placement and sf workflow validate to see the block as it is now. Nothing else was changed, and what this clone kept of the machine was left as it was.'
      )
    }
  }
  if (kept !== undefined) {
    try {
      await removeMachineLocal(storePath, recorded)
    } catch (error) {
      if (!json && plan !== undefined) deps.out('Removed from .saasfoundry.json.')
      const why = error instanceof MachineStoreError ? error.message : 'nothing was removed from this clone: the store could not be written.'
      throw bad(
        plan === undefined ? why : `the machine is removed from .saasfoundry.json, but ${why}`,
        'Fix what the message says, then run the command again: it removes what is left in this clone, and nothing else.'
      )
    }
  }

  const byHandAfter = workflows.paths.filter((path) => !workflows.generated.includes(path))
  if (json) show(true)
  else {
    deps.out(
      [
        ...(plan === undefined ? [] : [`Removed from .saasfoundry.json: the machine ${plan.machine.label}${plan.references.length > 0 ? ' and what named it' : ''}. It reads back as shown.`]),
        ...(kept === undefined ? [] : [`Removed from this clone: what it kept of ${recorded}.`]),
        ...(workflows.generated.length > 0
          ? [`${workflows.generated.join(', ')} still ${workflows.generated.length === 1 ? 'names' : 'name'} ${recorded}: run sf ci generate (${GENERATE_FIRST}).`]
          : []),
        ...(byHandAfter.length > 0
          ? [
              `${byHandAfter.join(', ')} still ${byHandAfter.length === 1 ? 'names' : 'name'} ${recorded}: sf ci generate does not rewrite ${byHandAfter.length === 1 ? 'it' : 'them'}, edit ${byHandAfter.length === 1 ? 'it' : 'them'} by hand.`
            ]
          : []),
        'sf ci placement shows where each kind of work runs now; what is left on the machine and on GitHub is yours (the steps are above).'
      ].join('\n')
    )
  }
  return 'written'
}
