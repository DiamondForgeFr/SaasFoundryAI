import type { CiKind, CiMachine, CiResourceId } from '../../types'
import { isObject } from '../config-issue'
import type { PlacementContext } from '../constraints'
import { CI_KIND_LABELS, CI_KINDS } from '../kinds'
import { firstRefusal, readCiPlacement, unplacedRemediation, type CiPlacementReading, type PlacementReason } from '../placement'
import { CiPlacementError, ciBlockWithoutMachine, referencesTo } from '../placement-record'
import { CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, declaredResourceIds, isMachineLabel, isReservedResourceId } from '../resources'

/**
 * What removing a machine does to the placement (#1421, FR-CIP-007, AC-1, AC-2), worked out before anything is written. Pure: it reads nothing, writes nothing and
 * contacts nothing; `sf ci machine remove` (`remove.ts`) shows it and writes it once the developer validated it.
 *
 * **What is placed, and what is not.** The placement of the manifest is read with the machine and again without it, and without anything that names it. A kind that ran on
 * the machine is *displaced*, and the rules of the placement say where it goes without the machine: its default, or the next resource the constraints accept. Those rules
 * can leave it **no resource** (a release that signs, and the only trusted machine is the one that leaves): the kind is *unplaced*, and nothing is written until the developer
 * names where it goes (`--move <kind>=<resource>`), checked against the same constraints. A kind that did not run on the machine stays exactly where it is, and is pinned
 * there in `ci.placement` when the rules alone would move it: removing a machine never moves work that was not on it.
 *
 * **What names the machine.** The resource of the policy, the resource of each kind in `ci.placement` and the target of the overflow are moved in the same change (`ciBlockWithoutMachine`):
 * a manifest that is left naming a machine that is not declared is a manifest that does not hold.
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
  /** The kind ran on the machine. */
  displaced: boolean
  /** Where it goes is what the developer named with `--move`. */
  chosen: boolean
  /** Displaced, and neither the rules nor the developer give it a resource: nothing is written until one is named. */
  unplaced: boolean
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

export interface RemovalPlan {
  machine: CiMachine
  kinds: KindRemoval[]
  unplaced: KindRemoval[]
  references: RemovalReference[]
  fallback: FallbackChange[]
  /** The labels of the machines that are left and commit `whenBusy: next`: the only readers of the fallback order. */
  followers: string[]
  /** The `ci` block that is written, or `null` while a kind is left with nowhere to run. */
  next: Record<string, unknown> | null
  /** The context a resource is judged in: the machines that are left, what each kind needs. What `unplacedRemediation` reads. */
  judged: PlacementContext
}

const bad = (message: string, remediation: string): CiPlacementError => new CiPlacementError(message, 1, remediation)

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
 * and what is accepted: exit 1 for what is not a move at all, exit 2 for a move that the project says no to.
 */
export function planMachineRemoval(input: { manifest: unknown; label: string; moves: ReadonlyMap<CiKind, string>; context: PlacementContext }): RemovalPlan {
  const { manifest, label, moves, context } = input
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

  const kinds = CI_KINDS.map((kind): KindRemoval => {
    const was = before.placement[kind]
    const displaced = was !== null && sameLabel(was, machine.label)
    const rule = ruled.kinds.find((placed) => placed.kind === kind)
    const moved = moves.get(kind)
    const base = { kind, label: CI_KIND_LABELS[kind], before: was, displaced }
    if (!displaced) {
      if (moved !== undefined)
        throw bad(
          `--move names ${kind}, which does not run on ${machine.label}: there is nothing to move.`,
          `Only a kind that runs on ${machine.label} moves with it: ${displacedWords(before, machine.label)}.`
        )
      return { ...base, after: was, chosen: false, unplaced: false, accepted: [], refused: [] }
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
      const after = rule?.resource ?? null
      return { ...base, after, chosen: false, unplaced: after === null, accepted, refused, ...(rule === undefined ? {} : { reason: rule.reason }) }
    }
    const resource = declaredSpelling(declared, moved)
    if (resource === undefined) {
      throw new CiPlacementError(
        `--move names a resource for ${kind} that is not declared once ${machine.label} is gone (declared: ${declared.join(', ')}).`,
        2,
        `Name one of ${declared.join(', ')}; the constraints accept ${accepted.length === 0 ? 'none of them for this kind' : accepted.join(', ')}.`
      )
    }
    const refusal = firstRefusal(kind, resource, judged)
    if (refusal !== undefined) {
      throw new CiPlacementError(
        `${sentence(CI_KIND_LABELS[kind])} cannot run on ${resource}: ${refusal.reason}.`,
        2,
        accepted.length === 0 ? `${unplacedRemediation(kind, judged)}, then run it again.` : `The constraints accept ${accepted.join(', ')} for it. Name one of them.`
      )
    }
    return { ...base, after: resource, chosen: true, unplaced: false, accepted, refused }
  })

  const unplaced = kinds.filter((entry) => entry.unplaced)
  const references = referenceLines(ci, machine.label, kinds)
  const followers = ruled.resources.machines.filter((candidate) => candidate.commitment?.whenBusy === 'next' && candidate.via !== 'runner').map((candidate) => candidate.label)
  const fallback = CI_KINDS.flatMap((kind): FallbackChange[] => {
    const was = before.allowed[kind]
    const now = ruled.allowed[kind]
    return was.join(',') === now.join(',') ? [] : [{ kind, label: CI_KIND_LABELS[kind], before: was, after: now }]
  })

  if (unplaced.length > 0) return { machine, kinds, unplaced, references, fallback, followers, next: null, judged }

  // what is recorded: a kind that was on the machine goes where it was placed; a kind that was not on it stays where it runs, pinned when the rules alone would not keep it
  const edits: Partial<Record<CiKind, string | null>> = {}
  for (const entry of kinds) {
    const keyNamesMachine = named.includes(entry.kind)
    if (entry.displaced || keyNamesMachine || ruled.placement[entry.kind] !== entry.after) edits[entry.kind] = entry.after
  }
  const next = ciBlockWithoutMachine(ci, machine.label, edits)

  // what is written must read back, through the reader of the block, as exactly this: the machine gone, every kind where it was shown, no issue it did not carry before
  const held = readCiPlacement({ ...(manifest as Record<string, unknown>), ci: next }, { context })
  const known = new Set(before.issues.map((issue) => `${issue.path}\n${issue.issue}`))
  const added = held.issues.filter((issue) => !known.has(`${issue.path}\n${issue.issue}`) && issue.kind !== 'state')
  const drifted = kinds.filter((entry) => held.placement[entry.kind] !== entry.after)
  if (held.resources.machines.some((candidate) => sameLabel(candidate.label, machine.label)) || referencesTo(next, machine.label).length > 0 || added.length > 0 || drifted.length > 0) {
    throw bad(
      `the removal does not hold: ${added.length > 0 ? [...new Set(added.map((issue) => issue.path))].join(', ') : drifted.length > 0 ? drifted.map((entry) => entry.kind).join(', ') : 'the machine is still named'}.`,
      'Nothing was written. A project that reaches this has a ci block that this release cannot move a machine out of: sf workflow validate says what is wrong.'
    )
  }
  return { machine, kinds, unplaced, references, fallback, followers, next, judged }
}

/** The kinds that run on the machine, in words, for the refusal of a move that names another. */
function displacedWords(reading: CiPlacementReading, label: string): string {
  const on = reading.kinds.filter((placed) => placed.resource !== null && sameLabel(placed.resource, label)).map((placed) => placed.kind)
  return on.length === 0 ? 'none runs there now' : on.join(', ')
}

/** What in the `ci` block names the machine, and what it becomes: the policy, each kind recorded on it, the overflow. */
function referenceLines(ci: unknown, label: string, kinds: readonly KindRemoval[]): RemovalReference[] {
  return referencesTo(ci, label).map((path): RemovalReference => {
    if (path === 'ci.policy.resource') return { path, was: `fixed on ${label}`, becomes: 'fixed, no resource chosen (each kind is recorded in ci.placement)' }
    if (path === 'ci.overflow.to')
      return { path, was: `when this computer is loaded, its work may run on ${label}`, becomes: 'removed: nothing overflows, every job stays where the placement puts it' }
    const kind = path.slice('ci.placement.'.length)
    const entry = kinds.find((candidate) => candidate.kind === kind)
    return { path, was: label, becomes: entry?.after ?? 'not recorded (nothing can take it)' }
  })
}
