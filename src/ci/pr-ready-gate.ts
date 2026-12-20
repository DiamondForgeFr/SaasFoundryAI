import { localCiGateSummary, resolveLocalCiGate, type LocalCiGateResult } from '../local-ci-gate'
import { readMoltenCiJobs } from '../molten-pipeline'
import type { CiMachineVia, CiResourceId, SaaSFoundryManifest } from '../types'
import { isObject, type CiConfigIssue } from './config-issue'
import { readCiPlacement, type CiPlacementReading } from './placement'
import { localPlatformOf } from './repo-context'
import { CI_MACHINE_VIA_DEFAULT, CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL } from './resources'

/**
 * The pull-request-ready gate follows the placement (#1417, FR-CIP-003, DS-CIP-003). `ci.placement.prReady` of `.saasfoundry.json` says where
 * the check that makes a pull request ready runs, and the gate (`github-projects-cli.sh`: `local-ci-gate`, `ready-pr`, `create-pr`) reads
 * the check there:
 *
 * | placed on                                      | mode       | what the gate requires                                                          |
 * | ---------------------------------------------- | ---------- | ------------------------------------------------------------------------------- |
 * | `local`, or nothing recorded                   | `statuses` | the local statuses of `resolveLocalCiGate`, published from this computer, or from the overflow target |
 * | a machine an executor drives (`via` executor)  | `statuses` | the same statuses, published by the executor from that machine                  |
 * | `github`                                       | `forge`    | the required status checks of the base branch, green on the exact head          |
 * | a machine registered as a runner (`via` runner)| `forge`    | the same                                                                        |
 *
 * A placement that cannot be used (a `prReady` that is not a string or not a declared resource, a machine the reader drops, a `ci` or a
 * `ci.placement` that is not an object) falls back to `local`, with the reason in `fallback`: the reader says it does not hold, and `local`
 * is where the check ran before the placement existed.
 *
 * **The manifest is not authoritative on its own.** The placement is the one the reader gives (`readCiPlacement`), which applies the
 * constraints of the CI to what is recorded: a recorded placement that no longer holds (a machine that stopped being trusted, a check no
 * resource can take) is reported as a `state` issue while the manifest keeps its old value. The gate then refuses (`stateIssues`) and does
 * not guess where the check was meant to run. Only the issues about the check itself (`ci.placement.prReady`) count: another kind of work,
 * and the pull requests of a fork (`ci.placement.forkPullRequests`), are no concern of a gate that never serves a fork's pull request.
 * The shell gate does not read `ci.placement` from the manifest either: it asks `sf ci placement --json` (`resolve_pr_ready_placement`),
 * and the two are kept equal by `github-projects-cli.pr-ready-placement.spec.ts`, which runs both on the same fixtures. The shell also
 * fails closed when that reader cannot be asked (no CLI, a failing CLI, an answer it does not know): it falls back to the local statuses
 * only when the manifest itself puts the check on this computer, and refuses otherwise; this module reads the placement in process, so it
 * has no such case. A pull request from a fork never reaches the gate: the shell refuses it before it reads any evidence.
 *
 * This is also the one place the words of the gate come from for what renders them (`sf status`, `sf workflow show`, `sf ci placement`).
 */

export type PrReadyGateMode = 'statuses' | 'forge'

export interface PrReadyGate {
  /** The resource the check is placed on: `local` when nothing usable is recorded. */
  resource: CiResourceId
  mode: PrReadyGateMode
  /** How the machine is driven, when the check is placed on one. */
  via?: CiMachineVia
  /** `statuses` mode: the required statuses, as `resolveLocalCiGate` resolves them. Absent in `forge` mode, where `workflow.localCi.requiredStatuses` is not read. */
  statuses?: LocalCiGateResult
  /** The overflow target of `ci.overflow` when it holds, which a status may say it ran on while the check is placed on this computer. */
  overflow: string | null
  /** Where a required status may say it ran (rule P of the shell gate); empty in `forge` mode, where GitHub says where each check ran. */
  allowedProvenance: string[]
  /** Whether `.saasfoundry.json` records a placement the reader could use: when it records none, the placement is the default, as before the placement existed. */
  recorded: boolean
  /** Why the placement fell back to `local`, when it did. */
  fallback?: string
  /**
   * Where the recorded placement of the check stands against the constraints of the CI, when it no longer holds (the `state` issues of the
   * reader about `ci.placement.prReady`, and a check that no resource can take): the gate refuses while there is one, whatever the mode.
   */
  stateIssues: PrReadyStateIssue[]
}

/** One thing the reader reports about where the recorded placement stands, with how to fix it. */
export interface PrReadyStateIssue {
  path: string
  issue: string
  remediation: string
}

/** The paths of the issues of `readCiPlacement` that make the gate fall back to the local statuses. */
const FALLBACK_PATHS = ['ci', 'ci.placement', 'ci.placement.prReady']

/** The path of the issues about the check that makes a pull request ready (the placement of the project's own pull requests). */
const PR_READY_PATH = 'ci.placement.prReady'

/** The kind of an issue: `state` says where the recorded placement stands against the constraints, anything else is a value that does not hold. */
const isStateIssue = (issue: CiConfigIssue): boolean => issue.kind === 'state'

/**
 * A state issue about the check itself. The ones about another kind of work, and the one about the pull requests of a fork
 * (`ci.placement.forkPullRequests`, which this gate never serves: a fork's pull request is refused before the gate), do not concern it.
 */
const isCheckStateIssue = (issue: CiConfigIssue): boolean => isStateIssue(issue) && issue.path === PR_READY_PATH

/**
 * The gate the placement gives, with the statuses it requires when they are statuses. `manifest` is whatever was parsed from
 * `.saasfoundry.json`, and `reading` the placement read from it (what `sf ci placement --json` says), which a caller that read the
 * repository too (the visibility) passes in. Without one, the placement is read against the platform of this computer, and no network.
 */
export function resolvePrReadyGate(projectRoot: string, manifest: unknown, reading: CiPlacementReading = readCiPlacement(manifest, { context: { localPlatform: localPlatformOf() } })): PrReadyGate {
  const fallback = reading.issues.find((issue) => !isStateIssue(issue) && FALLBACK_PATHS.includes(issue.path))
  // a kind that no resource can take has no resource (`null`): the gate has nowhere to read it, and the reader says why in a state issue
  const placedOn = reading.placement.prReady as CiResourceId | null
  const resource = placedOn ?? CI_RESOURCE_LOCAL
  const machine = reading.resources.machines.find((candidate) => candidate.label === resource)
  const via = machine === undefined ? undefined : (machine.via ?? CI_MACHINE_VIA_DEFAULT)
  const mode: PrReadyGateMode = resource === CI_RESOURCE_GITHUB || via === 'runner' ? 'forge' : 'statuses'
  const overflow = reading.overflow?.to ?? null
  const manifestObject = isObject(manifest) ? (manifest as unknown as SaaSFoundryManifest) : null
  const stateIssues: PrReadyStateIssue[] = reading.issues.filter(isCheckStateIssue).map(({ path, issue, remediation }) => ({ path, issue, remediation }))
  // the reader says why a kind has no resource in an issue of its own: the gate adds its own sentence only when the reader said nothing about the check
  if (placedOn === null && stateIssues.length === 0) {
    stateIssues.push({
      path: PR_READY_PATH,
      issue: 'The pull-request-ready check cannot be placed: no resource can take it.',
      remediation: 'Run sf ci placement to see which constraint leaves it none.'
    })
  }

  return {
    resource,
    mode,
    ...(via !== undefined ? { via } : {}),
    ...(mode === 'statuses' ? { statuses: resolveLocalCiGate(projectRoot, manifestObject) } : {}),
    overflow,
    allowedProvenance: allowedProvenance(mode, resource, overflow),
    recorded: fallback === undefined && reading.source === 'manifest',
    ...(fallback !== undefined ? { fallback: fallback.issue } : {}),
    stateIssues
  }
}

/** Rule P: where a status may say it ran. Placed on this computer: this computer, and the overflow target. Placed on a machine: that machine. */
function allowedProvenance(mode: PrReadyGateMode, resource: CiResourceId, overflow: string | null): string[] {
  if (mode === 'forge') return []
  if (resource === CI_RESOURCE_LOCAL) return overflow === null ? [CI_RESOURCE_LOCAL] : [CI_RESOURCE_LOCAL, overflow]
  return [resource]
}

/** The gate on one line, for `sf status`, `sf workflow show` and `sf ci placement`. */
export function prReadyGateSummary(gate: PrReadyGate): string {
  if (gate.stateIssues.length > 0) return 'refused: the placement recorded in .saasfoundry.json no longer holds against the constraints of the CI (sf ci placement says why)'
  const note = gate.fallback === undefined ? '' : `; the placement cannot be used, so the local CI is checked (${gate.fallback})`
  if (gate.mode === 'forge') {
    return gate.via === 'runner'
      ? `the required checks of the base branch on GitHub, run on ${gate.resource}, a self-hosted runner (ci.placement.prReady: ${gate.resource})`
      : `the required checks of the base branch on GitHub (ci.placement.prReady: ${CI_RESOURCE_GITHUB})`
  }
  const statuses = gate.statuses === undefined ? 'unreadable' : localCiGateSummary(gate.statuses)
  if (gate.resource === CI_RESOURCE_LOCAL) return `${statuses}${note}`
  return `${statuses}, published from ${gate.resource} (ci.placement.prReady: ${gate.resource})`
}

/**
 * The command a refusal names, as the shell gate names it: `gh workflow run` in `forge` mode, the pipeline or the suite that publishes the
 * required statuses otherwise. `branch` is the branch of the ticket.
 */
export function prReadyGateRemedy(gate: PrReadyGate, projectRoot: string, branch = '<branch>'): string {
  if (gate.mode === 'forge') return `gh workflow run <workflow> --ref ${branch}`
  const statuses = gate.statuses
  if (statuses === undefined || 'error' in statuses) return 'sf workflow validate'
  const onMachine = gate.resource === CI_RESOURCE_LOCAL ? '' : `, on ${gate.resource}`
  switch (statuses.source) {
    case 'molten':
      return `molten ci run ${branch}${onMachine}`
    case 'manifest':
      return hasMoltenJobs(projectRoot) ? `molten ci run ${branch}${onMachine}` : `the project's local CI${onMachine}`
    case 'agent':
      return `the project's suite${onMachine}, then workflow-cli.sh ai-status <ticket> "Local CI" success`
    case 'manifest-none':
      return 'nothing: no local CI is declared'
  }
}

function hasMoltenJobs(projectRoot: string): boolean {
  try {
    return (readMoltenCiJobs(projectRoot) ?? []).length > 0
  } catch {
    return false
  }
}
