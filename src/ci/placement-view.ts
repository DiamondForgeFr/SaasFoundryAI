import type { CiKind, CiKindNeeds, CiMachine } from '../types'
import type { CiConfigIssue } from './config-issue'
import { CI_KIND_LABELS, CI_KINDS } from './kinds'
import { FORK_PR_LABEL, type CiPlacementReading, type PlacedKind, type PlacementChange } from './placement'
import type { LocalPlatform } from './constraints'
import { prReadyGateSummary, type PrReadyGate } from './pr-ready-gate'
import type { RepositoryFacts } from './repo-context'
import { CI_DAYS, CI_MACHINE_VIA_DEFAULT, CI_RESOURCE_GITHUB, CI_RESOURCE_LOCAL, CI_WHEN_BUSY_DEFAULT, type CiResourcesReading } from './resources'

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

/** `mon-fri 20:00-07:00`, or `sat,sun 08:00-12:00`: a window as the manifest's reader and the preview of a machine say it. */
export const windowText = (window: { days: string[]; from: string; to: string }): string => {
  const indexes = window.days.map((day) => (CI_DAYS as readonly string[]).indexOf(day)).sort((a, b) => a - b)
  const consecutive = indexes.length > 2 && indexes.every((index, position) => position === 0 || index === indexes[position - 1] + 1)
  const days = consecutive ? `${CI_DAYS[indexes[0]]}-${CI_DAYS[indexes[indexes.length - 1]]}` : indexes.map((index) => CI_DAYS[index]).join(',')
  return `${days} ${window.from}-${window.to}`
}

/**
 * A machine on one line: its platform, architecture and trust, then what its owner commits. A commitment that holds none of the keys of #1420
 * (`timezone`, `maxLoadPerCore`, `protect`) or `whenBusy` set to `next` (#1423) prints as it always did. The sites to protect are shown by label and threshold: their addresses are not in
 * the manifest.
 */
export function machineText(machine: CiMachine): string {
  const parts: string[] = [machine.arch ? `${machine.platform} ${machine.arch}` : machine.platform, machine.trusted ? 'trusted' : 'not trusted']
  // an executor drives a machine unless it says otherwise (#1417): only the other way is worth a word
  if (machine.via === 'runner') parts.push('self-hosted runner')
  const commitment = machine.commitment
  if (commitment?.maxCores !== undefined) parts.push(`${commitment.maxCores} core${commitment.maxCores === 1 ? '' : 's'} at most`)
  if (commitment?.maxMemoryGb !== undefined) parts.push(`${commitment.maxMemoryGb} GB memory at most`)
  if (commitment?.maxDiskGb !== undefined) parts.push(`${commitment.maxDiskGb} GB disk at most`)
  // the zone belongs to the windows: with none, it is only stated, since nothing reads it yet
  if (commitment?.windows !== undefined) parts.push(`only ${commitment.windows.map(windowText).join(' and ')}${commitment.timezone === undefined ? '' : ` (${commitment.timezone})`}`)
  else if (commitment?.timezone !== undefined) parts.push(`time zone ${commitment.timezone}`)
  if (commitment?.lowPriority) parts.push('low priority')
  if (commitment?.maxLoadPerCore !== undefined) parts.push(`no job above a load of ${commitment.maxLoadPerCore} per core`)
  if (commitment?.protect !== undefined) parts.push(`protects ${commitment.protect.map((site) => `${site.label} (under ${site.maxResponseMs} ms)`).join(' and ')}`)
  // waiting is what an executor does unless it is told otherwise (#1423): only the other way is worth a word, and only where an executor reads it
  if (commitment?.whenBusy === 'next' && machine.via !== 'runner') parts.push('when busy, work goes to the next resource its kind may run on')
  return parts.join(', ')
}

/** `macos arm64`, or `macos` when the architecture is not one the manifest names. */
const platformText = (platform: LocalPlatform): string => (platform.arch === undefined ? platform.platform : `${platform.platform} ${platform.arch}`)

/** What GitHub is as a resource: its plan, and whether the project keeps the secrets of its jobs there. */
function githubText(github: CiResourcesReading['github']): string {
  const facts = [github.plan === undefined ? undefined : `plan ${github.plan}`, github.trusted === true ? 'trusted' : undefined].filter((fact) => fact !== undefined)
  return facts.length === 0 ? CI_RESOURCE_GITHUB : `${CI_RESOURCE_GITHUB} (${facts.join(', ')})`
}

/** `github (plan free), local (this computer, macos arm64), mac-mini (macos arm64, trusted)`. */
export function resourcesLine(resources: CiResourcesReading, localPlatform?: LocalPlatform): string {
  const local = localPlatform === undefined ? THIS_COMPUTER : `${THIS_COMPUTER}, ${platformText(localPlatform)}`
  return [githubText(resources.github), `${CI_RESOURCE_LOCAL} (${local})`, ...resources.machines.map((machine) => `${machine.label} (${machineText(machine)})`)].join(', ')
}

/** What a kind needs, in a few words: `secrets, macos arm64`. */
function needText(need: CiKindNeeds): string {
  return [need.secrets === true ? 'secrets' : undefined, need.platform, need.arch].filter((part) => part !== undefined).join(', ')
}

/** The line `sf ci placement` prints about what the kinds need, or `undefined` when none states a need (a project that declares nothing sees no such line). */
export function needsLine(needs: Partial<Record<CiKind, CiKindNeeds>>): string | undefined {
  const stated = CI_KINDS.filter((kind) => needs[kind] !== undefined && needText(needs[kind] as CiKindNeeds) !== '')
  return stated.length === 0 ? undefined : `Needs: ${stated.map((kind) => `${CI_KIND_LABELS[kind]}: ${needText(needs[kind] as CiKindNeeds)}`).join('; ')}`
}

/** The line `sf ci placement` prints about the repository: what GitHub said, or that it could not be read and is treated as public. */
export function repositoryLine(facts: RepositoryFacts): string {
  return facts.visibility === undefined ? 'Repository: visibility not read (treated as public for fork pull requests)' : `Repository: ${facts.visibility} (read from GitHub)`
}

/** The line `sf ci placement` prints about the overflow. */
export function overflowLine(reading: Pick<CiPlacementReading, 'overflow'>): string {
  return reading.overflow === null
    ? 'Overflow: none declared (the jobs stay where the placement puts them)'
    : `Overflow: when this computer is ${reading.overflow.when}, the work of this computer may run on ${reading.overflow.to} (ci.overflow)`
}

/**
 * The text of `sf ci placement`, as lines. `gate` is the pull-request-ready gate in one line, shown beside that kind. `facts` is what was read
 * about the repository and this computer: with it, the view says where the repository stands and what this computer is.
 */
export function placementLines(reading: CiPlacementReading, gate?: string, facts?: RepositoryFacts): string[] {
  const origin = reading.source === 'manifest' ? 'recorded in .saasfoundry.json' : 'the default, nothing is recorded in .saasfoundry.json'
  const width = Math.max(...reading.kinds.map((placed) => placed.label.length))
  const resourceWidth = Math.max(...[...reading.kinds, ...(reading.forkPullRequests ? [reading.forkPullRequests] : [])].map((placed) => (placed.resource ?? 'none').length))
  const rows = reading.kinds.flatMap((placed) => {
    const row = `  ${pad(placed.label, width)}  ${pad(placed.resource ?? 'none', resourceWidth)}  ${reasonText(placed)}`
    const shown = placed.kind === 'prReady' && gate !== undefined ? `${row} (gate: ${gate})` : row
    const fork = placed.kind === 'prReady' ? reading.forkPullRequests : null
    return fork === null ? [shown] : [shown, `    ${pad(FORK_PR_LABEL, width - 2)}  ${pad(fork.resource ?? 'none', resourceWidth)}  ${reasonText(fork)}`]
  })
  const needs = needsLine(reading.needs)
  return [
    `CI placement (policy: ${policyText(reading)}; ${origin})`,
    '',
    ...rows,
    '',
    `Resources: ${resourcesLine(reading.resources, facts?.localPlatform)}`,
    ...(needs !== undefined ? [needs] : []),
    ...(facts !== undefined ? [repositoryLine(facts)] : []),
    overflowLine(reading)
  ]
}

/** The issues of a reading, one per line, as `sf ci queue status` prints its own. */
export function issueLines(issues: readonly CiConfigIssue[]): string[] {
  return issues.map(({ issue, remediation }) => `  ${issue} ${remediation}`)
}

const kindJson = ({ kind, label, resource, reason }: PlacedKind) => ({ kind, label, resource, reason })

/** A kind of `sf ci placement --json`: where it runs and why, then the resources the constraints accept for it, in fallback order (#1423). */
const placedKindJson = (placed: PlacedKind, allowed: readonly string[]) => ({ ...kindJson(placed), allowed })

/**
 * The versioned JSON of `sf ci placement`. `placementVersion` stays 1 (#1416): `needs`, `context` and `forkPullRequests` are added, and a kind's
 * `resource` may be `null` (reason `unplaced`); no field changes meaning. `context` says what the constraints were read against: the visibility
 * GitHub answered (`null` when it was not read, which the fork rule reads as public) and the platform of the computer that read the placement.
 *
 * #1423 adds one field to each kind and to the fork row, `allowed`: the resources the constraints accept for it, in fallback order (`allowedResources`,
 * `placement.ts`), so that an executor whose machine says `whenBusy: next` chooses among them and invents none. This is an addition of a field that no reader
 * of version 1 reads (the shell gate of the harness takes `kinds[].resource` and the issues, one jq field at a time), and nothing that was there changes
 * meaning or type, which is what version 1 allows (`placementVersion` stays 1). The journal of an executor is never read to build it: a job that an executor
 * rescheduled does not move a kind, and `sf ci events` is where such a job is told.
 *
 * #1425 adds `machineViews`, the same as `sf ci resources list --json` gives (how a machine is driven and what it does when busy, the defaults applied), and `gate`,
 * the gate of the pull-request-ready check the command resolved, with its one-line `summary` (the one the text prints beside that kind), so that who reads derives
 * nothing. A caller with no gate to give adds none, and no reader of version 1 takes either field. `placementVersion` comes first.
 */
export function placementJson(reading: CiPlacementReading, facts?: RepositoryFacts, gate?: PrReadyGate): Record<string, unknown> {
  return {
    placementVersion: PLACEMENT_VERSION,
    ...(gate === undefined ? {} : { gate: { ...gate, summary: prReadyGateSummary(gate) } }),
    source: reading.source,
    policy: reading.policy,
    resources: resourcesJson(reading.resources),
    machineViews: machineViews(reading.resources),
    needs: reading.needs,
    context: { visibility: facts?.visibility ?? null, visibilitySource: facts?.source ?? 'unknown', localPlatform: facts?.localPlatform ?? null },
    kinds: reading.kinds.map((placed) => placedKindJson(placed, reading.allowed[placed.kind])),
    forkPullRequests: reading.forkPullRequests === null ? null : placedKindJson(reading.forkPullRequests, reading.forkPullRequestsAllowed ?? []),
    overflow: reading.overflow,
    issues: reading.issues
  }
}

function resourcesJson(resources: CiResourcesReading): Record<string, unknown> {
  return { github: resources.github, local: {}, machines: resources.machines }
}

/**
 * What an interface needs to show a machine without knowing the defaults (#1425): how it is driven, what it does when busy (`null` for a self-hosted runner, which
 * GitHub queues and no executor reschedules) and the line the text prints. `machines` stays what the manifest records.
 */
const machineViews = (resources: CiResourcesReading) =>
  resources.machines.map((machine) => {
    const via = machine.via ?? CI_MACHINE_VIA_DEFAULT
    return { label: machine.label, via, whenBusy: via === 'runner' ? null : (machine.commitment?.whenBusy ?? CI_WHEN_BUSY_DEFAULT), summary: machineText(machine) }
  })

/** The versioned JSON of `sf ci resources list`. */
export function resourcesJsonView(resources: CiResourcesReading): Record<string, unknown> {
  return { resourcesVersion: RESOURCES_VERSION, source: resources.source, ...resourcesJson(resources), machineViews: machineViews(resources), issues: resources.issues }
}

/** The text of `sf ci resources list`, as lines. */
export function resourcesLines(resources: CiResourcesReading): string[] {
  const origin = resources.source === 'manifest' ? 'recorded in .saasfoundry.json' : 'the default, nothing is recorded in .saasfoundry.json'
  const plan = resources.github.plan === undefined ? 'plan not stated' : `plan ${resources.github.plan}`
  const kept = resources.github.trusted === true ? ', the secrets of the jobs are kept there' : ''
  const lines = [
    `CI resources (${origin})`,
    '',
    `  ${pad(CI_RESOURCE_GITHUB, 12)}  the repository's own runners (${plan}${kept})`,
    `  ${pad(CI_RESOURCE_LOCAL, 12)}  ${THIS_COMPUTER}, whichever one drives the ticket`
  ]
  for (const machine of resources.machines) lines.push(`  ${pad(machine.label, 12)}  ${machineText(machine)}`)
  if (resources.machines.length === 0) lines.push('', 'No machine is lent to the CI.')
  return lines
}

/**
 * The text of the preview of a policy: what changes for each kind, and the constraint that moved a kind (or left it no resource) beside it. A
 * pull request from a fork that the fork rule keeps on GitHub is shown under the pull-request-ready check. `writes` says what the command writes
 * once validated; a placement that cannot be written (a kind left no resource) is shown without that line.
 */
export function previewLines(reading: CiPlacementReading, resource: string, changes: readonly PlacementChange[], forkPullRequests: PlacedKind | null = null, writes = true): string[] {
  const width = Math.max(...changes.map((change) => change.label.length))
  const resourceWidth = Math.max(...changes.map((change) => (change.from ?? 'none').length), forkPullRequests === null ? 0 : (forkPullRequests.resource ?? 'none').length)
  const rows = changes.flatMap((change) => {
    const why = change.reason === undefined ? '' : `${change.reason.type}: ${change.reason.detail}`
    const row = change.changed
      ? `  ${pad(change.label, width)}  ${pad(change.from ?? 'none', resourceWidth)}  -> ${change.to ?? 'none'}${why === '' ? '' : ` (${why})`}`
      : `  ${pad(change.label, width)}  ${pad(change.to ?? 'none', resourceWidth)}     (unchanged${why === '' ? '' : `; ${why}`})`
    if (change.kind !== 'prReady' || forkPullRequests === null) return [row]
    return [row, `    ${pad(FORK_PR_LABEL, width - 2)}  ${pad(forkPullRequests.resource ?? 'none', resourceWidth)}     (${reasonText(forkPullRequests)})`]
  })
  return [`Policy: fixed on ${resource} (was: ${policyText(reading)})`, '', ...rows, ...(writes ? ['', 'Writes ci.policy and ci.placement in .saasfoundry.json.'] : [])]
}

/**
 * The versioned JSON of `sf ci policy set`: the preview, and whether it was written. `policyVersion` stays 1 (#1416): `forkPullRequests` and
 * `unplaced` (the kinds no resource can take, which refuse the write) are added, and a change may carry the `reason` that moved it. A run that
 * recorded (or found recorded) the placement lists in `instructionsStale` the installed agent instructions `sf agents refresh` brings up to date (#1418).
 */
export function policyJson(params: {
  resource: string
  changes: readonly PlacementChange[]
  written: boolean
  refused?: boolean
  unchanged?: boolean
  forkPullRequests?: PlacedKind | null
  unplaced?: readonly CiKind[]
  instructionsStale?: readonly string[]
  /** Where the generated CI definitions stand against the placement just written (`sf ci generate` brings them up to date), #1419. */
  definitions?: string
  /** The kinds that move to a machine not trusted with secrets while nothing says whether they need them (#1425). */
  secretsUnanswered?: readonly CiKind[]
}): Record<string, unknown> {
  return {
    policyVersion: POLICY_VERSION,
    policy: { mode: 'fixed', resource: params.resource },
    changes: params.changes.map(({ kind, label, from, to, changed, reason }) => ({ kind, label, from, to, changed, ...(reason === undefined ? {} : { reason }) })),
    forkPullRequests: params.forkPullRequests ? kindJson(params.forkPullRequests) : null,
    written: params.written,
    ...(params.unchanged ? { unchanged: true } : {}),
    ...(params.refused ? { refused: true } : {}),
    ...(params.unplaced !== undefined && params.unplaced.length > 0 ? { unplaced: params.unplaced } : {}),
    ...(params.instructionsStale !== undefined && params.instructionsStale.length > 0 ? { instructionsStale: params.instructionsStale } : {}),
    ...(params.secretsUnanswered !== undefined && params.secretsUnanswered.length > 0 ? { secretsUnanswered: params.secretsUnanswered } : {}),
    ...(params.definitions !== undefined ? { definitions: params.definitions } : {})
  }
}
