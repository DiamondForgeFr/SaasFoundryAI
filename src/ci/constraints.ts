import type { CiArch, CiKind, CiKindNeeds, CiPlatform, CiResourceId } from '../types'
import { CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, type CiResourcesReading } from './resources'

/**
 * The hard constraints of a placement (#1416, FR-CIP-002, DS-CIP-002): rules that win over any policy, fixed or automatic. A placement that
 * breaks one is moved or refused, and the reason is shown.
 *
 * - `fork-pr-public`: a pull request from a fork of a public repository runs code from outside the project, so it never runs on a machine
 *   lent to the CI or on this computer: it stays on GitHub-hosted runners. A repository whose visibility could not be read is treated as
 *   public (the safe side).
 * - `secrets-trusted`: a job that uses secrets (signing certificates, keys) runs only where they may go: this computer, a machine marked
 *   `trusted`, or GitHub when the project says it keeps its secrets there (`ci.resources.github.trusted`).
 * - `platform-match`: a job bound to a platform (and an architecture) runs only on a resource of that platform.
 *
 * A constraint is a predicate, never a rewrite: `check` says whether a resource satisfies it. Where a kind goes when a constraint refuses its
 * resource is decided once, for all of them, by `resolvePlacement` (`placement.ts`), so that a move made for one constraint can never land on a
 * resource that breaks another.
 */

export type RepositoryVisibility = 'public' | 'private' | 'internal'

/** The platform and architecture of a computer. `arch` is absent when it is not one that the manifest names. */
export interface LocalPlatform {
  platform: CiPlatform
  arch?: CiArch
}

/** What a constraint may look at: the repository, the computer that reads the placement, and what the manifest declares. */
export interface PlacementContext {
  /** The visibility of the repository. Absent: not read, and read as public by the rule on fork pull requests. */
  visibility?: RepositoryVisibility
  /**
   * The caller tried to read the visibility, so an absent `visibility` means GitHub did not say (treated as public). Absent: nobody asked (the
   * validation of the manifest asks GitHub nothing), and what only a public repository makes a problem is not reported.
   */
  visibilityAsked?: boolean
  /** The placement is the one of a pull request from a fork of the repository. */
  isForkPr?: boolean
  /** The platform of the computer that reads the placement. Absent: this computer meets no platform need. */
  localPlatform?: LocalPlatform
  /** The resources the manifest declares. `readCiPlacement` fills it, so a constraint sees the facts without reading the manifest. */
  resources?: Pick<CiResourcesReading, 'github' | 'machines'>
  /** What each kind needs. `readCiPlacement` fills it. */
  needs?: Partial<Record<CiKind, CiKindNeeds>>
}

export type ConstraintCheck = { ok: true } | { ok: false; reason: string }

export interface PlacementConstraint {
  id: string
  /** `undefined` when the constraint does not concern this kind here. Otherwise whether `resource` satisfies it, and why not. */
  check(kind: CiKind, resource: CiResourceId, context: PlacementContext): ConstraintCheck | undefined
  /** Where the constraint sends a kind it refuses. `undefined`: anywhere that satisfies every constraint. */
  targets?(kind: CiKind, context: PlacementContext): CiResourceId[] | undefined
  /** What a resource must be for the kind to run on it, in a few words (`trusted`, `macos`), or `undefined` when the constraint does not concern the kind. */
  requires?(kind: CiKind, context: PlacementContext): string | undefined
}

const OK: ConstraintCheck = { ok: true }

/** How a resource is named in a reason. */
function nameOf(resource: CiResourceId): string {
  if (resource === CI_RESOURCE_LOCAL) return 'this computer'
  if (resource === CI_RESOURCE_GITHUB) return 'GitHub'
  return resource
}

const platformText = (platform: CiPlatform | undefined, arch: CiArch | undefined): string => [platform, arch].filter((part) => part !== undefined).join(' ')

/** The fork rule concerns the pull-request-ready check of a pull request from a fork, unless the repository is known not to be public. */
function forkRuleConcerns(kind: CiKind, context: PlacementContext): boolean {
  return kind === 'prReady' && context.isForkPr === true && context.visibility !== 'private' && context.visibility !== 'internal'
}

const forkPrPublic: PlacementConstraint = {
  id: 'fork-pr-public',
  check(kind, resource, context) {
    if (!forkRuleConcerns(kind, context)) return undefined
    if (resource === CI_RESOURCE_GITHUB) return OK
    const unread = context.visibility === undefined ? ', visibility not read: treated as public' : ''
    return {
      ok: false,
      reason: `a pull request from a fork of a public repository runs code from outside the project, so it runs on GitHub-hosted runners only${unread}`
    }
  },
  targets: (kind, context) => (forkRuleConcerns(kind, context) ? [CI_RESOURCE_GITHUB] : undefined),
  requires: (kind, context) => (forkRuleConcerns(kind, context) ? 'GitHub-hosted' : undefined)
}

const secretsTrusted: PlacementConstraint = {
  id: 'secrets-trusted',
  check(kind, resource, context) {
    if (context.needs?.[kind]?.secrets !== true) return undefined
    if (resource === CI_RESOURCE_LOCAL) return OK
    if (resource === CI_RESOURCE_GITHUB) {
      return context.resources?.github.trusted === true ? OK : { ok: false, reason: `this work needs secrets, and ${nameOf(resource)} is not trusted (ci.resources.github.trusted is not true)` }
    }
    const machine = context.resources?.machines.find((candidate) => candidate.label === resource)
    if (machine === undefined) return { ok: false, reason: `this work needs secrets, and ${resource} is not a declared machine` }
    return machine.trusted ? OK : { ok: false, reason: `this work needs secrets, and ${resource} is not trusted` }
  },
  requires: (kind, context) => (context.needs?.[kind]?.secrets === true ? 'trusted' : undefined)
}

const platformMatch: PlacementConstraint = {
  id: 'platform-match',
  check(kind, resource, context) {
    const need = context.needs?.[kind]
    if (need === undefined || (need.platform === undefined && need.arch === undefined)) return undefined
    if (resource === CI_RESOURCE_GITHUB) return OK // GitHub hosts every platform and architecture
    const wanted = platformText(need.platform, need.arch)
    const machine = resource === CI_RESOURCE_LOCAL ? undefined : context.resources?.machines.find((candidate) => candidate.label === resource)
    const offered = resource === CI_RESOURCE_LOCAL ? context.localPlatform : machine
    if (offered === undefined) {
      return {
        ok: false,
        reason:
          resource === CI_RESOURCE_LOCAL
            ? `this work runs only on ${wanted}, and the platform of this computer is not known here`
            : `this work runs only on ${wanted}, and ${resource} is not a declared machine`
      }
    }
    const platformMeets = need.platform === undefined || offered.platform === need.platform
    const archMeets = need.arch === undefined || offered.arch === need.arch
    if (platformMeets && archMeets) return OK
    const has = platformText(offered.platform, offered.arch)
    const missing = need.arch !== undefined && offered.arch === undefined ? ' (no architecture recorded)' : ''
    return { ok: false, reason: `this work runs only on ${wanted}, and ${nameOf(resource)} is ${has}${missing}` }
  },
  requires: (kind, context) => {
    const need = context.needs?.[kind]
    return need === undefined || (need.platform === undefined && need.arch === undefined) ? undefined : platformText(need.platform, need.arch)
  }
}

/** The hard constraints, in the order their reasons are looked at first. */
export const CI_CONSTRAINTS: readonly PlacementConstraint[] = [forkPrPublic, secretsTrusted, platformMatch]

/** The ids of the hard constraints, as `sf ci placement` names them. */
export const CI_CONSTRAINT_IDS: readonly string[] = CI_CONSTRAINTS.map((constraint) => constraint.id)
