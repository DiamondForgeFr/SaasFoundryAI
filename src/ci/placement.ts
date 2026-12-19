import { plainText } from '../lines/render'
import type { CiConfig, CiKind, CiOverflow, CiPolicy, CiPolicyMode, CiResourceId } from '../types'
import { isObject, orList, shown, type CiConfigIssue } from './config-issue'
import { readCiOverflow } from './overflow'
import { CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, declaredResourceIds, readCiResources, type CiResourcesReading } from './resources'

/**
 * Where each kind of work runs (#1415, FR-CIP-001, DS-CIP-002): `ci.placement` of `.saasfoundry.json` records, for each kind, the
 * resource it runs on (`ci.resources`), and `ci.policy` records how that placement was chosen. `fixed` is the policy of this release:
 * `sf ci policy set fixed <resource>` puts every kind on one resource, whatever the visibility of the repository. `auto`, where the
 * placement follows the repository and the machines, comes with the next release and is refused by the CLI.
 *
 * **Absence is today's behaviour** (AC-3), which is a map and not one resource: the agent's tests while coding and the pull-request-ready
 * check run on this computer, the nightly full suites and the release builds run on GitHub. The block is optional and so is each key of it,
 * so a project that `sf update` has not reached, a hand edit and the bash gate still meet its absence. Migration 005 records the default so
 * that the developer sees it where it is changed; the three writers (the migration, `sf new` and legacy adoption) share `defaultCiBlock`.
 *
 * Like `readCiOverflow`, the reader never throws: a block that does not hold is reported in `issues` and read as the default, which keeps the
 * pull-request-ready check on this computer, the stricter gate.
 */

/** The kinds of work, in the order they are shown. */
export const CI_KINDS: readonly CiKind[] = ['agentTests', 'prReady', 'nightly', 'release']

/** How a kind is named to the developer. */
export const CI_KIND_LABELS: Readonly<Record<CiKind, string>> = {
  agentTests: 'agent tests while coding',
  prReady: 'pull-request-ready check',
  nightly: 'nightly full suites',
  release: 'release builds'
}

/** Where each kind ran before the placement existed: the one value migration 005, `sf new`, legacy adoption and the readers all use. */
export const DEFAULT_CI_PLACEMENT: Readonly<Record<CiKind, CiResourceId>> = {
  agentTests: CI_RESOURCE_LOCAL,
  prReady: CI_RESOURCE_LOCAL,
  nightly: CI_RESOURCE_GITHUB,
  release: CI_RESOURCE_GITHUB
}

export const CI_POLICY_MODES: readonly CiPolicyMode[] = ['fixed', 'auto']

/** The reason a placement is shown with when nobody chose it. */
const AS_BEFORE = 'as before the placement existed'

/** The `ci` keys the default records, in this order. `overflow` is not among them: absent, nothing overflows. */
export function defaultCiBlock(): Required<Pick<CiConfig, 'resources' | 'policy' | 'placement'>> {
  return { resources: { github: {}, local: {} }, policy: { mode: 'fixed' }, placement: { ...DEFAULT_CI_PLACEMENT } }
}

/** Why a kind runs where it does: the policy, the default, or (from #1416) the constraint that forced it. */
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

/** What a constraint may look at about the repository (#1416 fills it in). */
export interface PlacementContext {
  visibility?: 'public' | 'private' | 'internal'
  isForkPr?: boolean
}

export interface ConstraintVerdict {
  /** The resource the kind goes to instead, or `null` when none can take it. */
  resource: CiResourceId | null
  reason: string
}

/**
 * A hard constraint on a placement (#1416: a release that needs secrets never goes to a machine that is not trusted, a pull request from a
 * fork never runs on this computer). `apply` says nothing (`undefined`) when the constraint does not concern the kind. #1415 resolves with
 * none, and leaves the seam.
 */
export interface PlacementConstraint {
  id: string
  apply(kind: CiKind, resource: CiResourceId, context: PlacementContext): ConstraintVerdict | undefined
}

/** Apply the constraints, in order, to a wanted placement: the one function that decides where a kind runs and why. */
export function resolvePlacement(wanted: readonly PlacedKind[], context: PlacementContext = {}, constraints: readonly PlacementConstraint[] = []): PlacedKind[] {
  return wanted.map((placed) => {
    let current = placed
    for (const constraint of constraints) {
      if (current.resource === null) break
      const verdict = constraint.apply(current.kind, current.resource, context)
      if (verdict === undefined || verdict.resource === current.resource) continue
      current =
        verdict.resource === null
          ? { ...current, resource: null, reason: { type: 'unplaced', detail: verdict.reason } }
          : { ...current, resource: verdict.resource, reason: { type: 'constraint', detail: verdict.reason } }
    }
    return current
  })
}

export interface CiPlacementReading {
  /** `manifest` when `ci` records resources, a policy or a placement, `default` when it records none of them. */
  source: 'manifest' | 'default'
  resources: CiResourcesReading
  policy: CiPolicy
  /** For each kind, the resource it runs on: the recorded value when it holds, else the default. */
  placement: Record<CiKind, CiResourceId>
  kinds: PlacedKind[]
  overflow: CiOverflow | null
  /** Every value that does not hold, in `ci.resources`, `ci.policy`, `ci.placement` and `ci.overflow`, in that order. */
  issues: CiConfigIssue[]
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

/**
 * The placement a manifest declares: for each kind, the resource it runs on and why. `manifest` is whatever was parsed from
 * `.saasfoundry.json`: the reader never throws, and a value that does not hold is reported and read as the default for that kind.
 */
export function readCiPlacement(manifest: unknown): CiPlacementReading {
  const issues: CiConfigIssue[] = []
  const ci = isObject(manifest) ? manifest.ci : undefined
  const resources = readCiResources(manifest)
  issues.push(...resources.issues)
  const declared = declaredResourceIds(resources)

  let policy: CiPolicy = { mode: 'fixed' }
  let recorded: Partial<Record<CiKind, CiResourceId>> = {}
  let source: CiPlacementReading['source'] = 'default'
  if (isObject(ci)) {
    policy = readPolicy(ci, declared, issues)
    recorded = readRecordedPlacement(ci, declared, issues)
    if (ci.resources !== undefined || ci.policy !== undefined || ci.placement !== undefined) source = 'manifest'
  }

  const wanted: PlacedKind[] = CI_KINDS.map((kind) => {
    const value = recorded[kind]
    const base = { kind, label: CI_KIND_LABELS[kind] }
    if (value === undefined) return { ...base, resource: DEFAULT_CI_PLACEMENT[kind], reason: { type: 'default', detail: AS_BEFORE } }
    if (policy.resource !== undefined) {
      return { ...base, resource: value, reason: { type: 'policy', detail: value === policy.resource ? `fixed on ${policy.resource}` : 'recorded in ci.placement' } }
    }
    return { ...base, resource: value, reason: value === DEFAULT_CI_PLACEMENT[kind] ? { type: 'default', detail: AS_BEFORE } : { type: 'policy', detail: 'recorded in ci.placement' } }
  })
  const kinds = resolvePlacement(wanted)

  const overflow = readCiOverflow(manifest)
  issues.push(...overflow.issues)

  const placement = Object.fromEntries(kinds.map((placed) => [placed.kind, placed.resource ?? DEFAULT_CI_PLACEMENT[placed.kind]])) as Record<CiKind, CiResourceId>
  return { source, resources, policy, placement, kinds, overflow: overflow.overflow, issues }
}

/** What a placement change does to one kind. */
export interface PlacementChange {
  kind: CiKind
  label: string
  from: CiResourceId | null
  to: CiResourceId | null
  changed: boolean
}

/** For each kind, where it runs before and after: what the preview of a change shows, and what later tickets use to see which kinds moved. */
export function diffPlacement(before: readonly PlacedKind[], after: readonly PlacedKind[]): PlacementChange[] {
  return CI_KINDS.map((kind) => {
    const from = before.find((placed) => placed.kind === kind)?.resource ?? null
    const to = after.find((placed) => placed.kind === kind)?.resource ?? null
    return { kind, label: CI_KIND_LABELS[kind], from, to, changed: from !== to }
  })
}

export type FixedPolicyPlan =
  | { ok: true; policy: CiPolicy; placement: Record<CiKind, CiResourceId>; kinds: PlacedKind[]; changes: PlacementChange[] }
  | { ok: false; reason: 'undeclared'; declared: CiResourceId[] }

/**
 * The placement `sf ci policy set fixed <resource>` writes: every kind on the resource, then the constraints (#1416) applied by the one
 * function that resolves a placement. The resource must be declared: GitHub, this computer or a machine of `ci.resources.machines`.
 */
export function planFixedPolicy(reading: CiPlacementReading, resource: string, context: PlacementContext = {}, constraints: readonly PlacementConstraint[] = []): FixedPolicyPlan {
  const declared = declaredResourceIds(reading.resources)
  if (!declared.includes(resource)) return { ok: false, reason: 'undeclared', declared }
  const wanted: PlacedKind[] = CI_KINDS.map((kind) => ({ kind, label: CI_KIND_LABELS[kind], resource, reason: { type: 'policy', detail: `fixed on ${resource}` } }))
  const kinds = resolvePlacement(wanted, context, constraints)
  const placement = Object.fromEntries(kinds.map((placed) => [placed.kind, placed.resource ?? resource])) as Record<CiKind, CiResourceId>
  return { ok: true, policy: { mode: 'fixed', resource }, placement, kinds, changes: diffPlacement(reading.kinds, kinds) }
}

/**
 * The `ci` block after a policy is set: the keys of the current block as written (`overflow` and whatever a later release added), the resources
 * as recorded or, when none are, the default, then the policy and the placement. A project that migration 005 has not reached is written with the
 * default resources too, so the migration leaves the block alone.
 */
export function nextCiBlock(current: unknown, plan: Extract<FixedPolicyPlan, { ok: true }>): Record<string, unknown> {
  const base = isObject(current) ? current : {}
  return { ...base, resources: base.resources ?? defaultCiBlock().resources, policy: plan.policy, placement: plan.placement }
}
