import { plainText } from '../lines/render'
import type { CiConfig, CiKind, CiKindNeeds, CiOverflow, CiPolicy, CiPolicyMode, CiResourceId } from '../types'
import { CI_CONSTRAINTS, runnerLimitsRefusal, type PlacementConstraint, type PlacementContext } from './constraints'
import { andList, isObject, orList, shown, type CiConfigIssue } from './config-issue'
import { CI_KIND_LABELS, CI_KINDS } from './kinds'
import { readCiNeeds } from './needs'
import { readCiOverflow } from './overflow'
import { CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, declaredResourceIds, readCiResources, reportUnlistedKeys, type CiResourcesReading } from './resources'

/**
 * Where each kind of work runs (#1415, FR-CIP-001, DS-CIP-002): `ci.placement` of `.saasfoundry.json` records, for each kind, the
 * resource it runs on (`ci.resources`), and `ci.policy` records how that placement was chosen. `fixed` is the policy of this release:
 * `sf ci policy set fixed <resource>` puts every kind on one resource, whatever the visibility of the repository. `auto`, where the
 * placement follows the repository and the machines, comes with the next release and is refused by the CLI.
 *
 * **The hard constraints (#1416, FR-CIP-002)** win over any policy: a pull request from a fork of a public repository never runs on a lent
 * machine or on this computer, a job that uses secrets runs only where they may go, a platform-bound job runs only on its platform
 * (`constraints.ts`). `resolvePlacement` is the one function that applies them, and `ci.placement` records the placement **as resolved**: a kind
 * that a constraint moved is recorded where it was moved to, so that a reader of the manifest (the bash gate, a workflow) reads what runs without
 * evaluating a constraint. The reader re-derives the reason, so that `sf ci placement` still names the constraint that moved a kind.
 *
 * **Absence is today's behaviour** (AC-3), which is a map and not one resource: the agent's tests while coding and the pull-request-ready
 * check run on this computer, the nightly full suites and the release builds run on GitHub. The block is optional and so is each key of it,
 * so a project that `sf update` has not reached, a hand edit and the bash gate still meet its absence. Migration 005 records the default so
 * that the developer sees it where it is changed; the three writers (the migration, `sf new` and legacy adoption) share `defaultCiBlock`. With
 * no `ci.needs` no constraint but the one on fork pull requests applies, so a kind never moves.
 *
 * Like `readCiOverflow`, the reader never throws: a block that does not hold is reported in `issues` and read as the default, which keeps the
 * pull-request-ready check on this computer, the stricter gate.
 */

export { CI_KIND_LABELS, CI_KINDS }
export type { PlacementConstraint, PlacementContext }

/** Where each kind ran before the placement existed: the one value migration 005, `sf new`, legacy adoption and the readers all use. */
export const DEFAULT_CI_PLACEMENT: Readonly<Record<CiKind, CiResourceId>> = {
  agentTests: CI_RESOURCE_LOCAL,
  prReady: CI_RESOURCE_LOCAL,
  nightly: CI_RESOURCE_GITHUB,
  release: CI_RESOURCE_GITHUB
}

export const CI_POLICY_MODES: readonly CiPolicyMode[] = ['fixed', 'auto']

/**
 * The keys this release knows in `ci` and in `ci.policy` (#1479). Another key is reported by its name, never read and never echoed, and it blocks
 * `sf ci policy set`, which would otherwise write it back: a later release that needs a key lists it here and in the schema.
 */
export const CI_KEYS: readonly string[] = ['resources', 'needs', 'policy', 'placement', 'overflow']
export const CI_POLICY_KEYS: readonly string[] = ['mode', 'resource']

/** The reason a placement is shown with when nobody chose it. */
const AS_BEFORE = 'as before the placement existed'

/** How the pull requests from a fork are named in a view: they are not a kind of work, they are the pull-request-ready check of another origin. */
export const FORK_PR_LABEL = 'from a fork'

/** The `ci` keys the default records, in this order. `overflow` and `needs` are not among them: absent, nothing overflows and nothing is needed. */
export function defaultCiBlock(): Required<Pick<CiConfig, 'resources' | 'policy' | 'placement'>> {
  return { resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: { ...DEFAULT_CI_PLACEMENT } }
}

/** Why a kind runs where it does: the policy, the default, the constraint that forced it, or the constraint that left it no resource. */
export interface PlacementReason {
  type: 'policy' | 'default' | 'constraint' | 'unplaced'
  detail: string
}

/** One kind of work and where it runs. `resource` is `null` when no resource can take it (a constraint left none), and the reason says why. */
export interface PlacedKind {
  kind: CiKind
  label: string
  resource: CiResourceId | null
  reason: PlacementReason
}

/** The constraints that refuse a resource for a kind, each with its reason, in the order of the constraints. */
function refusals(kind: CiKind, resource: CiResourceId, context: PlacementContext, constraints: readonly PlacementConstraint[]): { id: string; reason: string }[] {
  const refused: { id: string; reason: string }[] = []
  for (const constraint of constraints) {
    const verdict = constraint.check(kind, resource, context)
    if (verdict !== undefined && !verdict.ok) refused.push({ id: constraint.id, reason: verdict.reason })
  }
  return refused
}

/** The first constraint that refuses `resource` for `kind`, or `undefined` when none does. */
export function firstRefusal(
  kind: CiKind,
  resource: CiResourceId,
  context: PlacementContext,
  constraints: readonly PlacementConstraint[] = CI_CONSTRAINTS
): { id: string; reason: string } | undefined {
  return refusals(kind, resource, context, constraints)[0]
}

/**
 * Where a kind goes when a constraint refuses its resource. A constraint that names where it sends work (`targets`) decides the candidates
 * (the intersection of the targets of every constraint that refused). Otherwise they are the machines the project declares, in the order
 * declared, then GitHub: **never this computer**, because a constraint never moves work onto the computer the agents work on.
 */
function candidatesFor(kind: CiKind, refused: readonly PlacementConstraint[], context: PlacementContext): CiResourceId[] {
  const named = refused.map((constraint) => constraint.targets?.(kind, context)).filter((targets): targets is CiResourceId[] => targets !== undefined)
  if (named.length > 0) return named.reduce((common, targets) => common.filter((candidate) => targets.includes(candidate)))
  return [...(context.resources?.machines ?? []).map((machine) => machine.label), CI_RESOURCE_GITHUB]
}

/**
 * The resources the hard constraints accept for a kind, in fallback order (#1423, D9): the machines the project declares, in the order declared, then GitHub,
 * each one only when no constraint refuses it for this kind. **Never this computer**, as in `candidatesFor`: no rule moves work onto the computer the agents work
 * on, so an executor that sends a job to "the next allowed resource" never sends it there. `sf ci placement --json` carries it as `kinds[].allowed`, and it is the
 * whole of what an executor may choose from: a machine whose commitment says `whenBusy: next` hands its job to the first resource of this list, other than itself,
 * that is free, and to nothing outside it. It is a list of what is accepted, not a decision: where a kind runs stays `kinds[].resource`.
 */
export function allowedResources(kind: CiKind, context: PlacementContext, constraints: readonly PlacementConstraint[] = CI_CONSTRAINTS): CiResourceId[] {
  const candidates = [...(context.resources?.machines ?? []).map((machine) => machine.label), CI_RESOURCE_GITHUB]
  return candidates.filter((candidate) => refusals(kind, candidate, context, constraints).length === 0)
}

function resolveKind(placed: PlacedKind, context: PlacementContext, constraints: readonly PlacementConstraint[]): PlacedKind {
  if (placed.resource === null) return placed
  const from = placed.resource
  const refused = refusals(placed.kind, from, context, constraints)
  if (refused.length === 0) return placed
  const first = refused[0]
  const refusing = constraints.filter((constraint) => refused.some((verdict) => verdict.id === constraint.id))
  const to = candidatesFor(placed.kind, refusing, context).find((candidate) => candidate !== from && refusals(placed.kind, candidate, context, constraints).length === 0)
  if (to !== undefined) return { ...placed, resource: to, reason: { type: 'constraint', detail: `${first.id}: ${first.reason}; moved from ${from}` } }
  const requires = constraints.map((constraint) => constraint.requires?.(placed.kind, context)).filter((text): text is string => text !== undefined)
  const meets = requires.length > 0 ? `no declared resource is ${andList(requires)}` : 'no declared resource meets it'
  return { ...placed, resource: null, reason: { type: 'unplaced', detail: `${first.id}: ${first.reason}; ${meets}` } }
}

/**
 * Apply the constraints to a wanted placement: the one function that decides where a kind runs and why. A kind whose resource satisfies every
 * constraint stays. One that a constraint refuses goes to the first candidate that satisfies **all** of them (so that a move made for one
 * constraint can never land on a resource that breaks another), with the constraint as its reason, or is left with no resource and the reason
 * says why.
 */
export function resolvePlacement(wanted: readonly PlacedKind[], context: PlacementContext = {}, constraints: readonly PlacementConstraint[] = []): PlacedKind[] {
  return wanted.map((placed) => resolveKind(placed, context, constraints))
}

export interface CiPlacementReading {
  /** `manifest` when `ci` records resources, a policy or a placement, `default` when it records none of them. */
  source: 'manifest' | 'default'
  resources: CiResourcesReading
  /** What each kind needs (`ci.needs`): the kinds that state a need. */
  needs: Partial<Record<CiKind, CiKindNeeds>>
  policy: CiPolicy
  /** For each kind, the resource it runs on once the constraints are applied, or `null` when none can take it. A reader never reads a resource for a kind that has none. */
  placement: Record<CiKind, CiResourceId | null>
  kinds: PlacedKind[]
  /**
   * Where a pull request from a fork of the repository runs, when it is not where the pull-request-ready check runs: the fork rule moves it to
   * GitHub-hosted runners (or leaves it no resource). `null` when the check already runs there, or when the repository is known not to be public.
   * Derived, never recorded.
   */
  forkPullRequests: PlacedKind | null
  /** For each kind, the resources the constraints accept for it, in fallback order (`allowedResources`). It lists what an executor may choose from, never where the kind runs. */
  allowed: Record<CiKind, CiResourceId[]>
  /** The same for the pull requests from a fork (`forkPullRequests`): `null` when there is no fork row. */
  forkPullRequestsAllowed: CiResourceId[] | null
  overflow: CiOverflow | null
  /**
   * Every value that does not hold, in `ci` itself (a key it never holds), `ci.resources`, `ci.needs`, `ci.policy`, `ci.placement` and `ci.overflow`, in
   * that order, with where the placement stands against the constraints.
   */
  issues: CiConfigIssue[]
}

/** What `readCiPlacement` takes beside the manifest: what is read where the placement is read, and the constraints to apply (the hard ones by default). */
export interface CiPlacementOptions {
  context?: PlacementContext
  constraints?: readonly PlacementConstraint[]
}

/** The policy a manifest records, and what in it does not hold. */
function readPolicy(ci: Record<string, unknown>, declared: readonly string[], issues: CiConfigIssue[]): CiPolicy {
  const block = ci.policy
  if (block === undefined) return { mode: 'fixed' }
  const stays = 'the placement is read as recorded, with no policy chosen'
  if (!isObject(block)) {
    issues.push({
      path: 'ci.policy',
      issue: `ci.policy is ${shown(block)}, which is not an object: ${stays}.`,
      remediation: 'Make ci.policy an object such as { "mode": "fixed" } in .saasfoundry.json, or remove it.'
    })
    return { mode: 'fixed' }
  }
  // a key the policy never holds is reported and left out: the mode and the resource are still read
  reportUnlistedKeys(block, CI_POLICY_KEYS, 'ci.policy', 'a policy holds a mode and a resource', issues, false)
  if (block.mode === 'auto') {
    issues.push({
      path: 'ci.policy.mode',
      issue: `ci.policy.mode is "auto", which comes with a later release: ${stays}.`,
      remediation: 'Set ci.policy.mode to fixed with sf ci policy set fixed <resource>, or remove ci.policy.'
    })
    return { mode: 'fixed' }
  }
  if (block.mode !== 'fixed') {
    issues.push({
      path: 'ci.policy.mode',
      issue: block.mode === undefined ? `ci.policy.mode is missing: ${stays}.` : `ci.policy.mode is ${shown(block.mode)}, which is not fixed: ${stays}.`,
      remediation: 'Set ci.policy.mode to fixed with sf ci policy set fixed <resource>, or remove ci.policy.'
    })
    return { mode: 'fixed' }
  }
  const resource = block.resource
  if (resource === undefined) return { mode: 'fixed' }
  if (typeof resource !== 'string' || !declared.includes(resource)) {
    issues.push({
      path: 'ci.policy.resource',
      issue: `ci.policy.resource is ${shown(resource)}, which is not a declared resource (${declared.join(', ')}): ${stays}.`,
      remediation: `Set ci.policy.resource to ${orList(declared)} with sf ci policy set fixed <resource>, or remove ci.policy.`
    })
    return { mode: 'fixed' }
  }
  return { mode: 'fixed', resource }
}

/** The recorded placement, kind by kind: a value that holds, or nothing (the default then applies to that kind). */
function readRecordedPlacement(ci: Record<string, unknown>, declared: readonly string[], issues: CiConfigIssue[]): Partial<Record<CiKind, CiResourceId>> {
  const block = ci.placement
  if (block === undefined) return {}
  if (!isObject(block)) {
    issues.push({
      path: 'ci.placement',
      issue: `ci.placement is ${shown(block)}, which is not an object: every kind runs where it ran before the placement existed.`,
      remediation: 'Make ci.placement an object with the kinds of work as keys, or remove it, in .saasfoundry.json.'
    })
    return {}
  }
  const recorded: Partial<Record<CiKind, CiResourceId>> = {}
  for (const key of Object.keys(block)) {
    if (!(CI_KINDS as readonly string[]).includes(key))
      issues.push({
        path: `ci.placement.${plainText(key)}`,
        issue: `ci.placement.${shown(key)} is not a kind of work (${CI_KINDS.join(', ')}): it is ignored.`,
        remediation: `Remove ${shown(key)} from ci.placement in .saasfoundry.json, or rename it to one of ${CI_KINDS.join(', ')}.`
      })
  }
  for (const kind of CI_KINDS) {
    const value = block[kind]
    if (value === undefined) continue
    if (typeof value === 'string' && declared.includes(value)) {
      recorded[kind] = value
      continue
    }
    issues.push({
      path: `ci.placement.${kind}`,
      issue: `ci.placement.${kind} is ${shown(value)}, which is not a declared resource (${declared.join(', ')}): the ${CI_KIND_LABELS[kind]} runs on ${DEFAULT_CI_PLACEMENT[kind]}, as before the placement existed.`,
      remediation: `Set ci.placement.${kind} to ${orList(declared)} in .saasfoundry.json (a machine is declared in ci.resources.machines), or remove the key.`
    })
  }
  return recorded
}

/** What to do when no declared resource can take a kind: the sentence that follows "Declare". */
export function unplacedRemediation(kind: CiKind, context: PlacementContext): string {
  const need = context.needs?.[kind]
  const machine = ['a', need?.secrets === true ? 'trusted' : '', need?.platform ?? '', need?.arch ?? '', 'machine in ci.resources.machines'].filter((word) => word !== '').join(' ')
  const github = need?.secrets === true ? ', or set ci.resources.github.trusted to true when the secrets are kept in GitHub' : ''
  // a Mac or a Windows machine recorded as a self-hosted runner is the one thing that leaves a kind no place without a machine being missing (#1423): say how it gets one
  const unheld = (context.resources?.machines ?? []).filter((candidate) => candidate.via === 'runner' && runnerLimitsRefusal(candidate.platform) !== undefined).map((candidate) => candidate.label)
  const executor = unheld.length === 0 ? '' : `, or drive ${andList(unheld)} through an executor (${unheld.map((label) => `sf ci machine join ${label} --as executor`).join('; ')})`
  return `Declare ${machine}${github}${executor}`
}

/**
 * Where a pull request from a fork runs, when it is not where the pull-request-ready check runs: the check resolved again as the check of a pull
 * request from a fork. `null` when the check already runs there (on GitHub, or the repository is known not to be public) or runs nowhere.
 */
function forkPullRequestsOf(kinds: readonly PlacedKind[], facts: PlacementContext, constraints: readonly PlacementConstraint[]): PlacedKind | null {
  const prReady = kinds.find((placed) => placed.kind === 'prReady')
  if (prReady === undefined || prReady.resource === null || prReady.resource === CI_RESOURCE_GITHUB) return null
  const [forked] = resolvePlacement([{ ...prReady, label: FORK_PR_LABEL }], { ...facts, isForkPr: true }, constraints)
  return forked.resource === prReady.resource ? null : forked
}

/**
 * The issue for pull requests from a fork that have nowhere to run (the check needs secrets, and GitHub, the only place a fork's pull request may
 * run, is not trusted): said once, where the placement is read with the visibility asked, never when the repository is known not to be public.
 * The validation of the manifest asks GitHub nothing, so it does not say it.
 */
function forkPullRequestsIssue(fork: PlacedKind | null, facts: PlacementContext): CiConfigIssue | undefined {
  if (fork === null || fork.resource !== null) return undefined
  if (facts.visibility !== 'public' && !(facts.visibility === undefined && facts.visibilityAsked === true)) return undefined
  // GitHub hosts every platform, so the one thing that leaves a fork's pull request nowhere to run is a check that needs secrets where GitHub is not trusted with them
  const unread = facts.visibility === undefined ? ' (visibility not read: treated as public)' : ''
  // its own path: it is about the pull requests of a fork, which the check of the project's own pull requests (`ci.placement.prReady`) never serves,
  // so a reader that routes that check can tell the two apart without reading the text (#1417)
  return stateIssue(
    'ci.placement.forkPullRequests',
    `Pull requests from a fork cannot be placed: they run on GitHub-hosted runners only, and the pull-request-ready check needs secrets while GitHub is not trusted (ci.resources.github.trusted is not true)${unread}.`,
    `Set ci.resources.github.trusted to true when the secrets of the pull-request-ready check are kept in GitHub (a fork's pull requests run there only), or remove ci.needs.prReady.secrets when it uses none.`
  )
}

/** A state issue: where the recorded placement stands against the constraints. It never blocks `sf ci policy set`, which is what fixes it. */
function stateIssue(path: string, issue: string, remediation: string): CiConfigIssue {
  return { path, issue, remediation, kind: 'state' }
}

/**
 * The placement a manifest declares: for each kind, the resource it runs on and why. `manifest` is whatever was parsed from
 * `.saasfoundry.json`: the reader never throws, and a value that does not hold is reported and read as the default for that kind. The
 * constraints apply to what is recorded, with what the caller read about the repository and this computer (`options.context`: pure, no network).
 */
export function readCiPlacement(manifest: unknown, options: CiPlacementOptions = {}): CiPlacementReading {
  const issues: CiConfigIssue[] = []
  const ci = isObject(manifest) ? manifest.ci : undefined
  if (isObject(ci)) reportUnlistedKeys(ci, CI_KEYS, 'ci', 'the ci block names resources and says where the work runs, it holds no address or credential', issues)
  const resources = readCiResources(manifest)
  issues.push(...resources.issues)
  const needs = readCiNeeds(manifest)
  issues.push(...needs.issues)
  const declared = declaredResourceIds(resources)

  let policy: CiPolicy = { mode: 'fixed' }
  let recorded: Partial<Record<CiKind, CiResourceId>> = {}
  let source: CiPlacementReading['source'] = 'default'
  if (isObject(ci)) {
    policy = readPolicy(ci, declared, issues)
    recorded = readRecordedPlacement(ci, declared, issues)
    if (ci.resources !== undefined || ci.policy !== undefined || ci.placement !== undefined) source = 'manifest'
  }

  const constraints = options.constraints ?? CI_CONSTRAINTS
  const facts: PlacementContext = { ...options.context, resources, needs: needs.needs }
  const own: PlacementContext = { ...facts, isForkPr: false }

  // What `sf ci policy set fixed <resource>` would record now: the policy's resource, resolved.
  const fromPolicy =
    policy.resource === undefined
      ? undefined
      : resolvePlacement(
          CI_KINDS.map((kind) => ({ kind, label: CI_KIND_LABELS[kind], resource: policy.resource as string, reason: { type: 'policy' as const, detail: `fixed on ${policy.resource}` } })),
          own,
          constraints
        )

  const stale: CiConfigIssue[] = []
  const kinds = CI_KINDS.map((kind): PlacedKind => {
    const value = recorded[kind]
    const planned = fromPolicy?.find((placed) => placed.kind === kind)
    // The recorded value is what the policy gives (the constraint that moved the kind is the reason): the placement as `sf ci policy set` wrote it.
    if (value !== undefined && planned !== undefined && planned.resource === value) return planned

    const base = { kind, label: CI_KIND_LABELS[kind] }
    const start = value ?? DEFAULT_CI_PLACEMENT[kind]
    const reason: PlacementReason =
      value === undefined
        ? { type: 'default', detail: AS_BEFORE }
        : policy.resource !== undefined
          ? { type: 'policy', detail: value === policy.resource ? `fixed on ${policy.resource}` : 'recorded in ci.placement' }
          : value === DEFAULT_CI_PLACEMENT[kind]
            ? { type: 'default', detail: AS_BEFORE }
            : { type: 'policy', detail: 'recorded in ci.placement' }
    const placed = resolveKind({ ...base, resource: start, reason }, own, constraints)

    const path = `ci.placement.${kind}`
    if (value !== undefined && planned !== undefined && placed.resource !== null) {
      // (a kind that no resource can take is reported once, below, whatever the policy gave)
      const gives = planned.resource === null ? 'no resource can take it' : planned.resource
      stale.push(
        stateIssue(
          path,
          `${path} is ${shown(value)}, which is not what fixed on ${policy.resource} gives now (${gives}): a hand edit, or a machine, a need or a constraint changed since it was written.`,
          `Run sf ci policy set fixed ${policy.resource} again to record the placement as it is now, or set ${path} by hand.`
        )
      )
    } else if (placed.resource !== null && placed.resource !== start) {
      const refusal = firstRefusal(kind, start, own, constraints)
      stale.push(
        stateIssue(
          path,
          `${path} is ${shown(start)}${value === undefined ? ' (the default of its kind)' : ''}, which a constraint refuses (${refusal?.id}: ${refusal?.reason}): the ${CI_KIND_LABELS[kind]} run on ${placed.resource}.`,
          `Set ${path} to ${placed.resource} in .saasfoundry.json, or choose where the work runs with sf ci policy set fixed <resource>.`
        )
      )
    }
    return placed
  })
  for (const placed of kinds) {
    if (placed.resource !== null) continue
    stale.push(
      stateIssue(
        `ci.placement.${placed.kind}`,
        `${placed.label} cannot be placed: ${placed.reason.detail}.`,
        `${unplacedRemediation(placed.kind, own)}, then run sf ci policy set fixed <resource> again.`
      )
    )
  }

  const forkPullRequests = forkPullRequestsOf(kinds, facts, constraints)
  const forkIssue = forkPullRequestsIssue(forkPullRequests, facts)
  if (forkIssue !== undefined) stale.push(forkIssue)
  issues.push(...stale)

  const overflow = readCiOverflow(manifest)
  issues.push(...overflow.issues)

  const placement = Object.fromEntries(kinds.map((placed) => [placed.kind, placed.resource])) as Record<CiKind, CiResourceId | null>
  const allowed = Object.fromEntries(CI_KINDS.map((kind) => [kind, allowedResources(kind, own, constraints)])) as Record<CiKind, CiResourceId[]>
  const forkPullRequestsAllowed = forkPullRequests === null ? null : allowedResources('prReady', { ...facts, isForkPr: true }, constraints)
  return { source, resources, needs: needs.needs, policy, placement, kinds, forkPullRequests, allowed, forkPullRequestsAllowed, overflow: overflow.overflow, issues }
}

/** What a placement change does to one kind. */
export interface PlacementChange {
  kind: CiKind
  label: string
  from: CiResourceId | null
  to: CiResourceId | null
  changed: boolean
  /** Why, when a constraint moved the kind or left it no resource: what a preview shows beside the move. Absent when nobody forced it. */
  reason?: PlacementReason
}

/** For each kind, where it runs before and after: what the preview of a change shows, and what later tickets use to see which kinds moved. */
export function diffPlacement(before: readonly PlacedKind[], after: readonly PlacedKind[]): PlacementChange[] {
  return CI_KINDS.map((kind) => {
    const from = before.find((placed) => placed.kind === kind)?.resource ?? null
    const next = after.find((placed) => placed.kind === kind)
    const to = next?.resource ?? null
    const forced = next !== undefined && (next.reason.type === 'constraint' || next.reason.type === 'unplaced')
    return { kind, label: CI_KIND_LABELS[kind], from, to, changed: from !== to, ...(forced ? { reason: next.reason } : {}) }
  })
}

export type FixedPolicyPlan =
  | { ok: true; policy: CiPolicy; placement: Record<CiKind, CiResourceId>; kinds: PlacedKind[]; changes: PlacementChange[]; forkPullRequests: PlacedKind | null }
  | { ok: false; reason: 'undeclared'; declared: CiResourceId[] }
  /** The constraints leave a kind no resource: nothing can be written, and the preview still says why. */
  | { ok: false; reason: 'unplaced'; unplaced: PlacedKind[]; kinds: PlacedKind[]; changes: PlacementChange[]; forkPullRequests: PlacedKind | null; context: PlacementContext }

/**
 * The placement `sf ci policy set fixed <resource>` writes: every kind on the resource, then the hard constraints applied by the one function
 * that resolves a placement (a kind that a constraint moves is written where it was moved to). The resource must be declared: GitHub, this
 * computer or a machine of `ci.resources.machines`. A kind that no declared resource can take refuses the plan.
 */
export function planFixedPolicy(reading: CiPlacementReading, resource: string, context: PlacementContext = {}, constraints: readonly PlacementConstraint[] = CI_CONSTRAINTS): FixedPolicyPlan {
  const declared = declaredResourceIds(reading.resources)
  if (!declared.includes(resource)) return { ok: false, reason: 'undeclared', declared }
  const facts: PlacementContext = { ...context, resources: reading.resources, needs: reading.needs }
  const own: PlacementContext = { ...facts, isForkPr: false }
  const wanted: PlacedKind[] = CI_KINDS.map((kind) => ({ kind, label: CI_KIND_LABELS[kind], resource, reason: { type: 'policy', detail: `fixed on ${resource}` } }))
  const kinds = resolvePlacement(wanted, own, constraints)
  const changes = diffPlacement(reading.kinds, kinds)

  const forkPullRequests = forkPullRequestsOf(kinds, facts, constraints)

  const unplaced = kinds.filter((placed) => placed.resource === null)
  if (unplaced.length > 0) return { ok: false, reason: 'unplaced', unplaced, kinds, changes, forkPullRequests, context: own }
  const placement = Object.fromEntries(kinds.map((placed) => [placed.kind, placed.resource])) as Record<CiKind, CiResourceId>
  return { ok: true, policy: { mode: 'fixed', resource }, placement, kinds, changes, forkPullRequests }
}

/**
 * The `ci` block after a policy is set: the keys of the current block as written (`overflow` and `needs`: a key of `CI_KEYS` only, since
 * `sf ci policy set` refuses a block with any other, #1479), the resources as recorded or, when none are, the default, then the policy and the placement. A project that migration 005 has not reached is
 * written with the default resources too, so the migration leaves the block alone.
 */
export function nextCiBlock(current: unknown, plan: Extract<FixedPolicyPlan, { ok: true }>): Record<string, unknown> {
  const base = isObject(current) ? current : {}
  return { ...base, resources: base.resources ?? defaultCiBlock().resources, policy: plan.policy, placement: plan.placement }
}
