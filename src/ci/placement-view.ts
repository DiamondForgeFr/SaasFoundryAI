import type { CiMachine } from '../types'
import type { CiConfigIssue } from './config-issue'
import type { CiPlacementReading, PlacedKind, PlacementChange } from './placement'
import { CI_DAYS, CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, type CiResourcesReading } from './resources'

/**
 * What `sf ci placement`, `sf ci resources list` and the preview of `sf ci policy set` print, as text and as JSON. The text and the JSON of
 * a view are built from the same reading, so they cannot say two things. The JSON carries a version (`placementVersion`, `resourcesVersion`,
 * `policyVersion`), because the bash gate and MoltenTerm read it.
 */

export const PLACEMENT_VERSION = 1
export const RESOURCES_VERSION = 1
export const POLICY_VERSION = 1

/** `local` shown with what it is. */
const THIS_COMPUTER = 'this computer'

const pad = (text: string, width: number) => text.padEnd(width)

/** The reason column: `<type>: <why>`. */
function reasonText(placed: PlacedKind): string {
  return `${placed.reason.type}: ${placed.reason.detail}`
}

/** `fixed on local`, or `fixed, default placement` when nobody chose a resource. */
export function policyText(reading: Pick<CiPlacementReading, 'policy'>): string {
  const { policy } = reading
  return policy.resource === undefined ? `${policy.mode}, default placement` : `${policy.mode} on ${policy.resource}`
}

const windowText = (window: { days: string[]; from: string; to: string }): string => {
  const indexes = window.days.map((day) => (CI_DAYS as readonly string[]).indexOf(day)).sort((a, b) => a - b)
  const consecutive = indexes.length > 2 && indexes.every((index, position) => position === 0 || index === indexes[position - 1] + 1)
  const days = consecutive ? `${CI_DAYS[indexes[0]]}-${CI_DAYS[indexes[indexes.length - 1]]}` : indexes.map((index) => CI_DAYS[index]).join(',')
  return `${days} ${window.from}-${window.to}`
}

/** A machine on one line: its platform, architecture and trust, then what its owner commits. */
export function machineText(machine: CiMachine): string {
  const parts: string[] = [machine.arch ? `${machine.platform} ${machine.arch}` : machine.platform, machine.trusted ? 'trusted' : 'not trusted']
  const commitment = machine.commitment
  if (commitment?.maxCores !== undefined) parts.push(`${commitment.maxCores} core${commitment.maxCores === 1 ? '' : 's'} at most`)
  if (commitment?.maxMemoryGb !== undefined) parts.push(`${commitment.maxMemoryGb} GB memory at most`)
  if (commitment?.maxDiskGb !== undefined) parts.push(`${commitment.maxDiskGb} GB disk at most`)
  if (commitment?.windows !== undefined) parts.push(`only ${commitment.windows.map(windowText).join(' and ')}`)
  if (commitment?.lowPriority) parts.push('low priority')
  return parts.join(', ')
}

/** `github (plan free), local (this computer), mac-mini (macos arm64, trusted)`. */
export function resourcesLine(resources: CiResourcesReading): string {
  const github = resources.github.plan === undefined ? CI_RESOURCE_GITHUB : `${CI_RESOURCE_GITHUB} (plan ${resources.github.plan})`
  return [github, `${CI_RESOURCE_LOCAL} (${THIS_COMPUTER})`, ...resources.machines.map((machine) => `${machine.label} (${machineText(machine)})`)].join(', ')
}

/** The line `sf ci placement` prints about the overflow. */
export function overflowLine(reading: Pick<CiPlacementReading, 'overflow'>): string {
  return reading.overflow === null
    ? 'Overflow: none declared (the jobs stay where the placement puts them)'
    : `Overflow: when this computer is ${reading.overflow.when}, the work of this computer may run on ${reading.overflow.to} (ci.overflow)`
}

/** The text of `sf ci placement`, as lines. `gate` is the pull-request-ready gate in one line, shown beside that kind. */
export function placementLines(reading: CiPlacementReading, gate?: string): string[] {
  const origin = reading.source === 'manifest' ? 'recorded in .saasfoundry.json' : 'the default, nothing is recorded in .saasfoundry.json'
  const width = Math.max(...reading.kinds.map((placed) => placed.label.length))
  const resourceWidth = Math.max(...reading.kinds.map((placed) => (placed.resource ?? 'none').length))
  const rows = reading.kinds.map((placed) => {
    const row = `  ${pad(placed.label, width)}  ${pad(placed.resource ?? 'none', resourceWidth)}  ${reasonText(placed)}`
    return placed.kind === 'prReady' && gate !== undefined ? `${row} (gate: ${gate})` : row
  })
  return [`CI placement (policy: ${policyText(reading)}; ${origin})`, '', ...rows, '', `Resources: ${resourcesLine(reading.resources)}`, overflowLine(reading)]
}

/** The issues of a reading, one per line, as `sf ci queue status` prints its own. */
export function issueLines(issues: readonly CiConfigIssue[]): string[] {
  return issues.map(({ issue, remediation }) => `  ${issue} ${remediation}`)
}

/** The versioned JSON of `sf ci placement`. */
export function placementJson(reading: CiPlacementReading): Record<string, unknown> {
  return {
    placementVersion: PLACEMENT_VERSION,
    source: reading.source,
    policy: reading.policy,
    resources: resourcesJson(reading.resources),
    kinds: reading.kinds.map(({ kind, label, resource, reason }) => ({ kind, label, resource, reason })),
    overflow: reading.overflow,
    issues: reading.issues
  }
}

function resourcesJson(resources: CiResourcesReading): Record<string, unknown> {
  return { github: resources.github, local: {}, machines: resources.machines }
}

/** The versioned JSON of `sf ci resources list`. */
export function resourcesJsonView(resources: CiResourcesReading): Record<string, unknown> {
  return { resourcesVersion: RESOURCES_VERSION, source: resources.source, ...resourcesJson(resources), issues: resources.issues }
}

/** The text of `sf ci resources list`, as lines. */
export function resourcesLines(resources: CiResourcesReading): string[] {
  const origin = resources.source === 'manifest' ? 'recorded in .saasfoundry.json' : 'the default, nothing is recorded in .saasfoundry.json'
  const plan = resources.github.plan === undefined ? 'plan not stated' : `plan ${resources.github.plan}`
  const lines = [
    `CI resources (${origin})`,
    '',
    `  ${pad(CI_RESOURCE_GITHUB, 12)}  the repository's own runners (${plan})`,
    `  ${pad(CI_RESOURCE_LOCAL, 12)}  ${THIS_COMPUTER}, whichever one drives the ticket`
  ]
  for (const machine of resources.machines) lines.push(`  ${pad(machine.label, 12)}  ${machineText(machine)}`)
  if (resources.machines.length === 0) lines.push('', 'No machine is lent to the CI.')
  return lines
}

/** The text of the preview of a policy: what changes for each kind. */
export function previewLines(reading: CiPlacementReading, resource: string, changes: readonly PlacementChange[]): string[] {
  const width = Math.max(...changes.map((change) => change.label.length))
  const resourceWidth = Math.max(...changes.map((change) => (change.from ?? 'none').length))
  const rows = changes.map((change) =>
    change.changed
      ? `  ${pad(change.label, width)}  ${pad(change.from ?? 'none', resourceWidth)}  -> ${change.to ?? 'none'}`
      : `  ${pad(change.label, width)}  ${pad(change.to ?? 'none', resourceWidth)}     (unchanged)`
  )
  return [`Policy: fixed on ${resource} (was: ${policyText(reading)})`, '', ...rows, '', 'Writes ci.policy and ci.placement in .saasfoundry.json.']
}

/** The versioned JSON of `sf ci policy set`: the preview, and whether it was written. */
export function policyJson(params: { resource: string; changes: readonly PlacementChange[]; written: boolean; refused?: boolean; unchanged?: boolean }): Record<string, unknown> {
  return {
    policyVersion: POLICY_VERSION,
    policy: { mode: 'fixed', resource: params.resource },
    changes: params.changes.map(({ kind, label, from, to, changed }) => ({ kind, label, from, to, changed })),
    written: params.written,
    ...(params.unchanged ? { unchanged: true } : {}),
    ...(params.refused ? { refused: true } : {})
  }
}
