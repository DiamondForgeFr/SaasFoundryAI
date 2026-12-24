import { isDeepStrictEqual } from 'node:util'

import type { CiKind, CiMachine, CiResourceId } from '../../types'
import { isObject } from '../config-issue'
import type { PlacementContext } from '../constraints'
import { planDefinitions } from '../definitions'
import { CI_KIND_LABELS, CI_KINDS } from '../kinds'
import { firstRefusal, planFixedPolicy, readCiPlacement, unplacedRemediation, type PlacedKind, type PlacementReason } from '../placement'
import { CiPlacementError, addedIssues, ciBlockWithoutMachine, referencesTo } from '../placement-record'
import { CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, declaredResourceIds, isMachineLabel, isReservedResourceId } from '../resources'
import { WORKFLOW_KINDS, placeText } from '../workflow-plan'

/**
 * What removing a machine does to the placement (#1421, FR-CIP-007, AC-1, AC-2), worked out before anything is written. It reads nothing but the project's own
 * generation settings (`.molten/project.json`, through `planDefinitions`), writes nothing and contacts nothing; `sf ci machine remove` (`remove.ts`) shows it and
 * writes it once the developer validated it.
 *
 * **What is placed, and what is not.** The placement of the manifest is read with the machine and again without it, and without anything that names it. A kind that ran on
 * the machine, or that `ci.placement` records on it, is *displaced* (wherever it runs now: a kind recorded on a machine that cannot take it runs nowhere, and still names
 * the machine), and the rules of the placement say where it goes without the machine: its default, or the next resource the constraints accept. Those rules can leave it
 * **no resource** (a release that signs, and the only trusted machine is the one that leaves): the kind is *unplaced*, and nothing is written until the developer names where
 * it goes (`--move <kind>=<resource>`), checked against the same constraints. A kind that had no resource before and has none after (*still unplaced*) is the project's
 * state, not the removal's: it is said, and it does not stop the removal. A kind that did not run on the machine stays exactly where it is, and is pinned there in
 * `ci.placement` when the rules alone would move it: removing a machine never moves work that was not on it.
 *
 * **What names the machine.** The resource of the policy, the resource of each kind in `ci.placement` and the target of the overflow are moved in the same change (`ciBlockWithoutMachine`):
 * a manifest that is left naming a machine that is not declared is a manifest that does not hold.
 *
 * **What the block that results must be.** It is read again, as the writer will read it, and it must carry no issue it did not carry, **where the placement stands against
 * the constraints included** (a state issue stops `sf ci generate`). A policy that stays places a kind that goes with the machine where `sf ci policy set` would put it (the
 * default of the kind only when the policy gives it nothing). One that no longer gives the placement that is recorded (`fixed on github`, the nightly suites moved to this
 * computer by the developer) is dropped, and said; when no policy to drop explains it, the removal does not hold. Last, `sf ci generate` must plan the project it leaves as
 * well as it planned it before: a refusal it did not make before is a refusal of the removal (exit 2; a refusal at the key of a kind that has a place now is told apart by
 * its words), and so is a workflow that would **move work that did not run on the machine** (a kind recorded as this computer reads as "nobody chose" once no policy stands
 * behind it, and the workflow runs it on GitHub): the removal cannot keep it where it is, and says which kind and what settles it.
 */

/** A resource the constraints refuse for a kind, with the words of the constraint. */
export interface RefusedResource {
  resource: CiResourceId
  reason: string
}

/** What removing the machine does to one kind of work. */
export interface KindRemoval {
  kind: CiKind
  label: string
  /** Where the kind runs now, `null` when no resource can take it. */
  before: CiResourceId | null
  /** Where it runs once the machine is removed, `null` when it has nowhere to run. */
  after: CiResourceId | null
  /** The kind ran on the machine, or `ci.placement` records it there (and then it may run nowhere now). */
  displaced: boolean
  /** Where it goes is what the developer named with `--move`. */
  chosen: boolean
  /** Had a resource, and neither the rules nor the developer give it one once the machine is gone: nothing is written until one is named. */
  unplaced: boolean
  /** Had no resource before, and has none after: said, never a reason to stop. */
  stillUnplaced: boolean
  /** The resources the hard constraints accept for a displaced kind once the machine is gone: the machines that are left, GitHub, then this computer. */
  accepted: CiResourceId[]
  /** The ones they refuse, and why. */
  refused: RefusedResource[]
  /** Why the kind is where it is after the removal: the rules of the placement, or that nothing can take it. Absent for a kind that stays, and for one the developer placed. */
  reason?: PlacementReason
}

/** A place in the manifest that names the machine, and what becomes of it. */
export interface RemovalReference {
  path: string
  was: string
  becomes: string
}

/** The resources that a kind may be handed to when a machine that says `whenBusy: next` is over its commitment (`kinds[].allowed`), before and after. */
export interface FallbackChange {
  kind: CiKind
  label: string
  before: CiResourceId[]
  after: CiResourceId[]
}

/** A key of the `ci` block that the removal adds, changes or removes, with the value when it is an id the manifest holds (a resource, a mode), never any other. */
export interface CiKeyChange {
  path: string
  change: 'added' | 'changed' | 'removed'
  was?: string
  now?: string
}

/** The policy that stays when the machine goes and no longer gives the placement recorded: it is dropped, for these kinds. */
export interface PolicyDropped {
  /** The resource the policy was fixed on. */
  was: string
  kinds: KindRemoval[]
}

/** An overflow that stays and starts to apply to kinds that run on this computer once the machine is gone. */
export interface OverflowApplies {
  to: string
  appliesTo: KindRemoval[]
}

export interface RemovalPlan {
  machine: CiMachine
  kinds: KindRemoval[]
  /** The kinds that the removal itself leaves with nowhere to run: the only ones that stop it. */
  unplaced: KindRemoval[]
  /** The kinds that had nowhere to run before and have none after. */
  stillUnplaced: KindRemoval[]
  references: RemovalReference[]
  fallback: FallbackChange[]
  /** The labels of the machines that are left and commit `whenBusy: next`: the only readers of the fallback order. */
  followers: string[]
  /** The `ci` block that is written, or `null` while a kind is left with nowhere to run. */
  next: Record<string, unknown> | null
  /** Every key of `ci` that `next` adds, changes or removes, computed from the two blocks. Empty while a kind is left with nowhere to run. */
  writes: CiKeyChange[]
  /** The policy that stays and no longer holds, which is dropped. */
  policyDropped: PolicyDropped | null
  overflow: OverflowApplies | null
  /** The context a resource is judged in: the machines that are left, what each kind needs. What `unplacedRemediation` reads. */
  judged: PlacementContext
}

const bad = (message: string, remediation: string): CiPlacementError => new CiPlacementError(message, 1, remediation)

/** A refusal of the removal that the project causes and not the developer's option: exit 2, with the reason the `--json` says. */
export class RemovalRefused extends CiPlacementError {
  constructor(
    message: string,
    remediation: string,
    readonly reason: 'move-refused' | 'generation'
  ) {
    super(message, 2, remediation)
  }
}

/** A label of a kind at the start of a sentence. */
const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/** The word a developer types for a kind, read without regard to case and to `-` or `_`: `nightly`, `prReady`, `pr-ready`, `agent_tests`. */
const wordOf = (text: string): string => text.toLowerCase().replace(/[-_]/g, '')

/**
 * The `--move <kind>=<resource>` options as a map from a kind to the resource named for it. A refusal names the option and never says back what was typed: it may
 * be an address that was meant for something else.
 */
export function parseMoves(values: readonly string[] | undefined): Map<CiKind, string> {
  const moves = new Map<CiKind, string>()
  for (const value of values ?? []) {
    const at = value.indexOf('=')
    const kind = at < 0 ? undefined : CI_KINDS.find((candidate) => wordOf(candidate) === wordOf(value.slice(0, at)))
    const resource = at < 0 ? '' : value.slice(at + 1)
    if (kind === undefined || !(isMachineLabel(resource) || isReservedResourceId(resource))) {
      throw bad(
        '--move does not hold.',
        `--move takes a kind of work and the resource it moves to, as in --move nightly=github: the kind is one of ${CI_KINDS.join(', ')}, the resource is github, local or the label of a machine.`
      )
    }
    if (moves.has(kind)) throw bad(`--move names ${kind} twice.`, 'Name each kind once, with the resource it moves to.')
    moves.set(kind, resource)
  }
  return moves
}

const sameLabel = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** The resource as the manifest spells it, or `undefined` when none of the declared ones is it: `GitHub` is `github`, and a machine is read as it is declared. */
const declaredSpelling = (declared: readonly CiResourceId[], text: string): CiResourceId | undefined => declared.find((id) => sameLabel(id, text))

/**
 * Plan the removal of the machine `label` from the manifest. The caller has checked that the `ci` block holds and that the machine is declared. A `--move` that names a
 * kind that did not run on the machine, a resource that is not declared once it is gone, or one that the constraints refuse for the kind, is a refusal that says which
 * and what is accepted: exit 1 for what is not a move at all, exit 2 for a move that the project says no to. `root` is the project, whose generation settings
 * `sf ci generate` reads.
 */
export function planMachineRemoval(input: { manifest: unknown; label: string; moves: ReadonlyMap<CiKind, string>; context: PlacementContext; root: string }): RemovalPlan {
  const { manifest, label, moves, context, root } = input
  const before = readCiPlacement(manifest, { context })
  const machine = before.resources.machines.find((candidate) => sameLabel(candidate.label, label))
  if (machine === undefined) throw bad('no machine is recorded under this label.', 'Nothing was removed.')
  const ci = isObject(manifest) ? manifest.ci : undefined

  // the manifest as the rules read it without the machine and without anything that names it: where the displaced kinds go on their own
  const named = CI_KINDS.filter((kind) => referencesTo(ci, machine.label).includes(`ci.placement.${kind}`))
  const forgotten: Partial<Record<CiKind, string | null>> = {}
  for (const kind of named) forgotten[kind] = null
  const bare = ciBlockWithoutMachine(ci, machine.label, forgotten)
  const ruled = readCiPlacement({ ...(manifest as Record<string, unknown>), ci: bare }, { context })
  const declared = declaredResourceIds(ruled.resources)
  const judged: PlacementContext = { ...context, resources: ruled.resources, needs: ruled.needs, isForkPr: false }
  // a policy that stays (it is not fixed on the machine) still places a kind that goes with the machine: where `sf ci policy set fixed <resource>` puts it, a constraint's move
  // included. The rules alone know only the default of the kind, which the policy would then disagree with.
  const policyResource = ruled.policy.resource
  const fixed = policyResource === undefined ? undefined : planFixedPolicy(ruled, policyResource, context)
  const byPolicy: PlacedKind[] = fixed !== undefined && (fixed.ok || fixed.reason === 'unplaced') ? fixed.kinds : []

  // a kind is displaced when it runs on the machine, or when its key names it, wherever it runs now: a kind recorded on a machine that cannot take it (a Mac that is
  // a self-hosted runner, an untrusted machine for a check that needs secrets) runs nowhere, and still names the machine
  const displacedKinds = CI_KINDS.filter((kind) => {
    const was = before.placement[kind]
    return named.includes(kind) || (was !== null && sameLabel(was, machine.label))
  })

  const kinds = CI_KINDS.map((kind): KindRemoval => {
    const was = before.placement[kind]
    const displaced = displacedKinds.includes(kind)
    const rule = ruled.kinds.find((placed) => placed.kind === kind)
    const moved = moves.get(kind)
    const base = { kind, label: CI_KIND_LABELS[kind], before: was, displaced }
    if (!displaced) {
      if (moved !== undefined)
        throw bad(
          `--move names ${kind}, which does not run on ${machine.label}: there is nothing to move.`,
          `Only a kind that runs on ${machine.label}, or that ci.placement records on it, moves with it: ${displacedKinds.length === 0 ? 'none does' : displacedKinds.join(', ')}.`
        )
      const stillUnplaced = was === null
      return { ...base, after: was, chosen: false, unplaced: false, stillUnplaced, accepted: [], refused: [], ...(stillUnplaced && rule !== undefined ? { reason: rule.reason } : {}) }
    }
    // the resources the constraints accept for it once the machine is gone, in the order they are proposed: the machines that are left, GitHub, then this computer
    const order = [...ruled.resources.machines.map((candidate) => candidate.label), CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL]
    const accepted: CiResourceId[] = []
    const refused: RefusedResource[] = []
    for (const resource of order) {
      const refusal = firstRefusal(kind, resource, judged)
      if (refusal === undefined) accepted.push(resource)
      else refused.push({ resource, reason: refusal.reason })
    }
    if (moved === undefined) {
      // the policy that stays gives the kind its place when it can; the rules (its default, or the next resource the constraints accept) only when it gives it none
      const given = byPolicy.find((placed) => placed.kind === kind)
      const decided = given !== undefined && given.resource !== null ? given : rule
      const after = decided?.resource ?? null
      return {
        ...base,
        after,
        chosen: false,
        // the removal causes the lack of a place only for a kind that had one: a kind that had none before has none still, and that is said, not refused
        unplaced: after === null && was !== null,
        stillUnplaced: after === null && was === null,
        accepted,
        refused,
        ...(decided === undefined ? {} : { reason: decided.reason })
      }
    }
    const resource = declaredSpelling(declared, moved)
    if (resource === undefined) {
      throw new RemovalRefused(
        `--move names a resource for ${kind} that is not declared once ${machine.label} is gone (declared: ${declared.join(', ')}).`,
        `Name one of ${declared.join(', ')}; the constraints accept ${accepted.length === 0 ? 'none of them for this kind' : accepted.join(', ')}.`,
        'move-refused'
      )
    }
    const refusal = firstRefusal(kind, resource, judged)
    if (refusal !== undefined) {
      throw new RemovalRefused(
        `${sentence(CI_KIND_LABELS[kind])} cannot run on ${resource}: ${refusal.reason}.`,
        accepted.length === 0 ? `${unplacedRemediation(kind, judged)}, then run it again.` : `The constraints accept ${accepted.join(', ')} for it. Name one of them.`,
        'move-refused'
      )
    }
    return { ...base, after: resource, chosen: true, unplaced: false, stillUnplaced: false, accepted, refused }
  })

  const unplaced = kinds.filter((entry) => entry.unplaced)
  const stillUnplaced = kinds.filter((entry) => entry.stillUnplaced)
  const references = referenceLines(ci, machine.label, kinds)
  const followers = ruled.resources.machines.filter((candidate) => candidate.commitment?.whenBusy === 'next' && candidate.via !== 'runner').map((candidate) => candidate.label)
  const fallback = CI_KINDS.flatMap((kind): FallbackChange[] => {
    const was = before.allowed[kind]
    const now = ruled.allowed[kind]
    return was.join(',') === now.join(',') ? [] : [{ kind, label: CI_KIND_LABELS[kind], before: was, after: now }]
  })

  const plan = { machine, kinds, unplaced, stillUnplaced, references, fallback, followers, judged }
  if (unplaced.length > 0) return { ...plan, next: null, writes: [], policyDropped: null, overflow: null }

  // what is recorded: a kind that was on the machine goes where it was placed; a kind that was not on it stays where it runs, pinned when the rules alone would not keep it
  const edits: Partial<Record<CiKind, string | null>> = {}
  for (const entry of kinds) {
    if (entry.displaced || ruled.placement[entry.kind] !== entry.after) edits[entry.kind] = entry.after
  }
  let next = ciBlockWithoutMachine(ci, machine.label, edits)

  // what is written must read back, through the reader of the block, as exactly this: the machine gone, every kind where it was shown, and no issue it did not carry
  // before, where the placement stands against the constraints included (it is what stops `sf ci generate`)
  const readBlock = (block: Record<string, unknown>) => readCiPlacement({ ...(manifest as Record<string, unknown>), ci: block }, { context })
  let held = readBlock(next)
  let added = addedIssues(before, held)
  let policyDropped: PolicyDropped | null = null
  const policy = isObject(next.policy) ? next.policy : undefined
  if (added.some((issue) => issue.kind === 'state') && policy !== undefined && typeof policy.resource === 'string') {
    // the policy that stays no longer gives what is recorded (what the developer chose for a kind with `--move`, a kind that a rule moved because the machine is gone):
    // recorded kind by kind, the placement does not need it, and a block in which they disagree is one that nothing accepts
    const { resource: fixedOn, ...rest } = policy
    const without = { ...next, policy: rest }
    const heldWithout = readBlock(without)
    if (addedIssues(before, heldWithout).length === 0) {
      const paths = new Set(added.filter((issue) => issue.kind === 'state').map((issue) => issue.path))
      policyDropped = { was: String(fixedOn), kinds: kinds.filter((entry) => paths.has(`ci.placement.${entry.kind}`)) }
      next = without
      held = heldWithout
      added = []
    }
  }
  const drifted = kinds.filter((entry) => held.placement[entry.kind] !== entry.after)
  if (held.resources.machines.some((candidate) => sameLabel(candidate.label, machine.label)) || referencesTo(next, machine.label).length > 0 || added.length > 0 || drifted.length > 0) {
    throw bad(
      `the removal does not hold: ${added.length > 0 ? [...new Set(added.map((issue) => issue.path))].join(', ') : drifted.length > 0 ? drifted.map((entry) => entry.kind).join(', ') : 'the machine is still named'}.`,
      'Nothing was written. A project that reaches this has a ci block that this release cannot move a machine out of: sf workflow validate says what is wrong.'
    )
  }

  // the project it leaves must be one that `sf ci generate` plans as it planned the one that is there: against a private repository, since the question is the placement
  // and not the visibility (which only GitHub can say); a refusal it already made is the project's, a new one is the removal's
  const asked: PlacementContext = { ...context, visibility: 'private' }
  const planned = planDefinitions(manifest, root, asked)
  const stoodPaths = new Set(planned.ok ? [] : planned.refusals.map((refusal) => refusal.path))
  const stoodTexts = new Set(planned.ok ? [] : planned.refusals.map((refusal) => `${refusal.path}\n${refusal.issue}`))
  const left = planDefinitions({ ...(manifest as Record<string, unknown>), ci: next }, root, asked)
  // a refusal is the project's when it was made before: the same words at the same key, or (for the place of a kind that has none still) the same key, since the words then
  // say why nothing can take it. The key of a kind that has a place now is not known by its path alone: a refusal there is another one, with another reason.
  const knownRefusal = (refusal: { path: string; issue: string }): boolean => {
    const kind = CI_KINDS.find((candidate) => refusal.path === `ci.placement.${candidate}`)
    if (kind === undefined) return stoodPaths.has(refusal.path)
    return stoodTexts.has(`${refusal.path}\n${refusal.issue}`) || (stoodPaths.has(refusal.path) && held.placement[kind] === null)
  }
  const fresh = left.ok ? [] : left.refusals.filter((refusal) => !knownRefusal(refusal))
  if (fresh.length > 0) {
    const where = [...new Set(fresh.map((refusal) => refusal.path))].join(', ')
    throw new RemovalRefused(
      `not written: once ${machine.label} is gone, sf ci generate would refuse the project (${where}): ${fresh[0].issue}`,
      `${fresh[0].remediation}${displacedKinds.length === 0 ? '' : ` Or name where ${displacedKinds.length === 1 ? 'it goes' : 'each goes'} instead: ${displacedKinds.map((kind) => `--move ${kind}=<resource>`).join(' ')}.`}`,
      'generation'
    )
  }

  // and the work that did not run on the machine stays where the workflow runs it: dropping the policy, or pinning a kind, can move it with no refusal and no word in the
  // preview (a kind recorded as this computer reads as "nobody chose" once no policy stands behind it, and the workflow runs it on GitHub). A removal that cannot keep it is refused
  if (planned.ok && left.ok) {
    const moved = WORKFLOW_KINDS.filter((kind) => !displacedKinds.includes(kind) && !isDeepStrictEqual(planned.plan.places[kind], left.plan.places[kind]))
    if (moved.length > 0) {
      const policyGives = (kind: CiKind): CiResourceId | null => byPolicy.find((placed) => placed.kind === kind)?.resource ?? null
      const settle = kinds
        .filter((entry) => entry.chosen && policyGives(entry.kind) !== null && policyGives(entry.kind) !== entry.after)
        .map((entry) => `--move ${entry.kind}=${policyGives(entry.kind)}`)
      const movedNames = moved.map((kind) => `the ${CI_KIND_LABELS[kind]} from ${placeText(planned.plan.places[kind])} to ${placeText(left.plan.places[kind])}`).join('; ')
      throw new RemovalRefused(
        `not written: ${policyDropped === null ? `once ${machine.label} is gone` : `the policy fixed on ${policyDropped.was} could not stay once ${machine.label} is gone, and without it`}, sf ci generate would move ${movedNames}: ${moved.length === 1 ? 'it did not run' : 'none of them ran'} on ${machine.label}, and a removal does not move work that was not on the machine.`,
        `${settle.length > 0 ? `Keep the policy by placing each kind where it puts it: ${settle.join(' ')}. Or choose` : 'Choose'} where the work runs first with sf ci policy set fixed <resource>, then run the removal again.`,
        'generation'
      )
    }
  }

  const writes: CiKeyChange[] = []
  keyChanges('ci', ci, next, writes)
  const loaded = held.overflow === null ? [] : kinds.filter((entry) => entry.after === CI_RESOURCE_LOCAL && entry.before !== CI_RESOURCE_LOCAL)
  const overflow: OverflowApplies | null = held.overflow !== null && loaded.length > 0 ? { to: held.overflow.to, appliesTo: loaded } : null
  return { ...plan, next, writes, policyDropped, overflow }
}

/** What in the `ci` block names the machine, and what it becomes: the policy, each kind recorded on it, the overflow. */
function referenceLines(ci: unknown, label: string, kinds: readonly KindRemoval[]): RemovalReference[] {
  return referencesTo(ci, label).map((path): RemovalReference => {
    if (path === 'ci.policy.resource') return { path, was: `fixed on ${label}`, becomes: 'fixed, no resource chosen (each kind is recorded in ci.placement)' }
    if (path === 'ci.overflow.to')
      return { path, was: `when this computer is loaded, its work may run on ${label}`, becomes: 'removed: nothing overflows, every job stays where the placement puts it' }
    const kind = path.slice('ci.placement.'.length)
    const entry = kinds.find((candidate) => candidate.kind === kind)
    // a kind that has nowhere to run is not recorded: when a resource would take it, it is named with --move, not "nothing can take it"
    const nowhere = entry !== undefined && entry.accepted.length > 0 ? `not recorded (nowhere to run until --move names one of: ${entry.accepted.join(', ')})` : 'not recorded (nothing can take it)'
    return { path, was: label, becomes: entry?.after ?? nowhere }
  })
}

// ── every key the removal writes ───────────────────────────────────────────

/** A value as it is shown beside its key: a resource or a mode the manifest holds, a number or a flag. Nothing else is ever printed of a value. */
function shownValue(value: unknown): string | undefined {
  if (typeof value === 'string') return /^[A-Za-z0-9][\w.-]{0,63}$/.test(value) ? value : undefined
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

const machineLabelOf = (machine: unknown): string | undefined => (isObject(machine) && typeof machine.label === 'string' ? machine.label : undefined)

/**
 * The keys of the block `after` that differ from the block `was`, key by key and down to the value: a key that is added, one that is removed and one that is changed.
 * The machines of `ci.resources.machines` are told apart by their label. Computed from the two blocks, so that what the preview says is written is what is written.
 */
function keyChanges(path: string, was: unknown, after: unknown, out: CiKeyChange[]): void {
  if (isDeepStrictEqual(was, after)) return
  if (path === 'ci.resources.machines' && Array.isArray(was) && Array.isArray(after)) {
    const labelsWas = was.map(machineLabelOf)
    const labelsNow = after.map(machineLabelOf)
    for (const entry of was) {
      const found = machineLabelOf(entry)
      if (found !== undefined && !labelsNow.includes(found)) out.push({ path: `${path}[${found}]`, change: 'removed' })
    }
    for (const entry of after) {
      const found = machineLabelOf(entry)
      if (found === undefined) continue
      if (!labelsWas.includes(found)) out.push({ path: `${path}[${found}]`, change: 'added' })
      else if (!isDeepStrictEqual(was[labelsWas.indexOf(found)], entry)) out.push({ path: `${path}[${found}]`, change: 'changed' })
    }
    return
  }
  const sides = [was, after].filter((side) => side !== undefined)
  if (sides.length > 0 && sides.every(isObject)) {
    const a = isObject(was) ? was : {}
    const b = isObject(after) ? after : {}
    for (const key of [...Object.keys(a), ...Object.keys(b).filter((candidate) => !(candidate in a))]) keyChanges(`${path}.${key}`, a[key], b[key], out)
    return
  }
  const had = shownValue(was)
  const has = shownValue(after)
  if (was === undefined) out.push({ path, change: 'added', ...(has === undefined ? {} : { now: has }) })
  else if (after === undefined) out.push({ path, change: 'removed', ...(had === undefined ? {} : { was: had }) })
  else out.push({ path, change: 'changed', ...(had === undefined ? {} : { was: had }), ...(has === undefined ? {} : { now: has }) })
}
