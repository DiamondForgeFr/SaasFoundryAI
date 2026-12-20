import { localCiGateSummary, resolveLocalCiGate, type LocalCiGateResult } from '../local-ci-gate'
import { readMoltenCiJobs } from '../molten-pipeline'
import type { CiMachineVia, CiResourceId, SaaSFoundryManifest } from '../types'
import { isObject } from './config-issue'
import { readCiPlacement } from './placement'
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
 * `ci.placement` that is not an object) falls back to `local`, the stricter gate, with the reason in `fallback`. The shell gate reads the
 * manifest with `jq` alone (`resolve_pr_ready_placement`), so that a project without the CLI gets the same gate: the two are kept equal by
 * `github-projects-cli.pr-ready-placement.spec.ts`, which runs both on the same fixtures.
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
  /** Whether `ci.placement.prReady` holds a usable value: when it is not recorded the placement is the default, as before the placement existed. */
  recorded: boolean
  /** Why the placement fell back to `local`, when it did. */
  fallback?: string
}

/** The paths of the issues of `readCiPlacement` that make the gate fall back to the local statuses. */
const FALLBACK_PATHS = ['ci', 'ci.placement', 'ci.placement.prReady']

/** The gate the manifest places, with the statuses it requires when they are statuses. `manifest` is whatever was parsed from `.saasfoundry.json`. */
export function resolvePrReadyGate(projectRoot: string, manifest: unknown): PrReadyGate {
  const reading = readCiPlacement(manifest)
  const fallback = reading.issues.find((issue) => FALLBACK_PATHS.includes(issue.path))
  const resource = reading.placement.prReady
  const machine = reading.resources.machines.find((candidate) => candidate.label === resource)
  const via = machine === undefined ? undefined : (machine.via ?? CI_MACHINE_VIA_DEFAULT)
  const mode: PrReadyGateMode = resource === CI_RESOURCE_GITHUB || via === 'runner' ? 'forge' : 'statuses'
  const overflow = reading.overflow?.to ?? null
  const manifestObject = isObject(manifest) ? (manifest as unknown as SaaSFoundryManifest) : null
  const ci = isObject(manifest) ? manifest.ci : undefined
  const placement = isObject(ci) ? ci.placement : undefined
  const recorded = fallback === undefined && isObject(placement) && placement.prReady !== undefined

  return {
    resource,
    mode,
    ...(via !== undefined ? { via } : {}),
    ...(mode === 'statuses' ? { statuses: resolveLocalCiGate(projectRoot, manifestObject) } : {}),
    overflow,
    allowedProvenance: allowedProvenance(mode, resource, overflow),
    recorded,
    ...(fallback !== undefined ? { fallback: fallback.issue } : {})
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
