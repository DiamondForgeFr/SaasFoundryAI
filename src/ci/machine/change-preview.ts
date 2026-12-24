import type { CiKind, CiMachine, CiResourceId } from '../../types'
import { diffPlacement, firstRefusal, type CiPlacementReading, type PlacementChange } from '../placement'
import { machineText, windowText } from '../placement-view'

/**
 * What recording a machine changes (#1420, FR-CIP-006, NFR-CIP-003), shown before anything is written: the fields of the machine that differ, and the
 * kinds of work that would run somewhere else because of it. A machine that is added, or whose trust or platform changes, can move a kind (the hard
 * constraints walk the declared machines in order to find where a refused kind goes), and a move nobody was shown is a silent one. The text and the
 * JSON are built from the same change, so they cannot say two things; neither holds more than the manifest holds (no address, no user, no alias).
 *
 * #1421 (FR-CIP-007): adding a machine also says where it could be used. The placement of every kind is shown before and after (kind by kind, the ones that
 * stay too), and each kind the hard constraints accept the machine for is named, with the exact `sf ci policy set` command for the choice that is the
 * developer's. Nothing here records a placement.
 */

/** What the constraints say about the machine for one kind: where the kind runs once the change is made, and whether the machine could take it. */
export interface MachineCandidate {
  kind: CiKind
  label: string
  /** Where the kind runs after the change, or `null` when no resource can take it. */
  runsOn: CiResourceId | null
  /** The hard constraints accept the machine for this kind. */
  accepted: boolean
  /** Why they do not, in the words of the constraint, when `accepted` is false. */
  reason?: string
}

export interface MachineFieldChange {
  /** The key of the commitment, or `platform`, `trusted` or `via`. */
  field: string
  /** What was recorded, `null` when nothing was (or the machine is new). */
  before: string | null
  /** What is recorded after, `null` when the key goes away. */
  after: string | null
}

export interface MachineChange {
  label: string
  /** No machine of this label was recorded before. */
  isNew: boolean
  before: CiMachine | null
  after: CiMachine
  /** The fields that differ, in the order of the commitment: all the fields that are set when the machine is new, none when it is the same. */
  fields: MachineFieldChange[]
  /** For each kind, where it runs before and after the machine is recorded (what the constraints resolve, not what `ci.placement` records). */
  placement: PlacementChange[]
  /** The kinds that run somewhere else because of it. */
  moves: PlacementChange[]
  /** For each kind, whether the hard constraints accept the machine for it (#1421): where it could be used. */
  candidates: MachineCandidate[]
}

const yesNo = (value: boolean): string => (value ? 'yes' : 'no')
const platformOf = (machine: CiMachine): string => (machine.arch === undefined ? machine.platform : `${machine.platform} ${machine.arch}`)

type FieldReader = (machine: CiMachine) => string | undefined

/** The fields of a machine as text, in the order they are shown. A field the machine does not set reads `undefined`. */
const FIELDS: ReadonlyArray<{ field: string; label: string; read: FieldReader }> = [
  { field: 'platform', label: 'platform', read: platformOf },
  { field: 'trusted', label: 'trusted', read: (machine) => yesNo(machine.trusted) },
  // an executor drives a machine unless it says otherwise: only the other way is worth a word, as in machineText
  { field: 'via', label: 'driven as', read: (machine) => (machine.via === 'runner' ? 'self-hosted runner' : undefined) },
  { field: 'maxCores', label: 'cores', read: (machine) => (machine.commitment?.maxCores === undefined ? undefined : String(machine.commitment.maxCores)) },
  { field: 'maxMemoryGb', label: 'memory', read: (machine) => (machine.commitment?.maxMemoryGb === undefined ? undefined : `${machine.commitment.maxMemoryGb} GB`) },
  { field: 'maxDiskGb', label: 'disk', read: (machine) => (machine.commitment?.maxDiskGb === undefined ? undefined : `${machine.commitment.maxDiskGb} GB`) },
  { field: 'windows', label: 'windows', read: (machine) => machine.commitment?.windows?.map(windowText).join(' and ') },
  { field: 'timezone', label: 'time zone', read: (machine) => machine.commitment?.timezone },
  { field: 'lowPriority', label: 'low priority', read: (machine) => (machine.commitment?.lowPriority === undefined ? undefined : yesNo(machine.commitment.lowPriority)) },
  { field: 'maxLoadPerCore', label: 'load per core', read: (machine) => (machine.commitment?.maxLoadPerCore === undefined ? undefined : String(machine.commitment.maxLoadPerCore)) },
  {
    field: 'protect',
    label: 'protected sites',
    read: (machine) => machine.commitment?.protect?.map((site) => `${site.label} (under ${site.maxResponseMs} ms)`).join(' and ')
  },
  // what an executor does with a job when the machine is busy (#1423): `wait` is the default, but a value that is recorded is shown as it is
  { field: 'whenBusy', label: 'when busy', read: (machine) => machine.commitment?.whenBusy }
]

const FIELD_LABELS: Readonly<Record<string, string>> = Object.fromEntries(FIELDS.map(({ field, label }) => [field, label]))

/** The fields of a machine, in the order they are shown: the key, the words that name it, and how it reads. For the lines that say where a value comes from. */
export const MACHINE_FIELDS: ReadonlyArray<{ field: string; label: string; read: FieldReader }> = FIELDS

function machineOf(reading: CiPlacementReading, label: string): CiMachine | undefined {
  return reading.resources.machines.find((machine) => machine.label.toLowerCase() === label.toLowerCase())
}

/**
 * The change that recording `label` makes, from the reading of the manifest as it is (`before`) and as it would be (`after`). The machine must be in
 * `after`: a reading that does not hold it is a defect of the caller, never a state of the project, so it throws.
 */
export function machineChangePreview(before: CiPlacementReading, after: CiPlacementReading, label: string): MachineChange {
  const next = machineOf(after, label)
  if (next === undefined) throw new Error('machineChangePreview: the machine to record is not in the reading that follows the change.')
  const current = machineOf(before, label) ?? null
  const fields = FIELDS.flatMap(({ field, read }): MachineFieldChange[] => {
    const was = current === null ? undefined : read(current)
    const now = read(next)
    return was === now ? [] : [{ field, before: was ?? null, after: now ?? null }]
  })
  const placement = diffPlacement(before.kinds, after.kinds)
  // a machine is judged by what it is (its platform, its trust, how it is driven) and by what each kind needs: neither the visibility of the repository nor the platform of this computer enters
  const own = { resources: after.resources, needs: after.needs, isForkPr: false }
  const candidates = after.kinds.map((placed): MachineCandidate => {
    const refusal = firstRefusal(placed.kind, next.label, own)
    return { kind: placed.kind, label: placed.label, runsOn: placed.resource, accepted: refusal === undefined, ...(refusal === undefined ? {} : { reason: refusal.reason }) }
  })
  return { label: next.label, isNew: current === null, before: current, after: next, fields, placement, moves: placement.filter((change) => change.changed), candidates }
}

const pad = (text: string, width: number): string => text.padEnd(width)

/** The text of the preview: the machine (new, changed field by field, or the same), then the kinds that move, or the statement that none does. */
export function machineChangeLines(change: MachineChange): string[] {
  const lines: string[] = []
  if (change.isNew) {
    lines.push(`Machine ${change.label}: new`, `  ${machineText(change.after)}`)
  } else if (change.fields.length === 0) {
    lines.push(`Machine ${change.label}: already recorded as shown`, `  ${machineText(change.after)}`)
  } else {
    const width = Math.max(...change.fields.map((field) => (FIELD_LABELS[field.field] ?? field.field).length))
    lines.push(`Machine ${change.label}: changes`)
    for (const field of change.fields) lines.push(`  ${pad(FIELD_LABELS[field.field] ?? field.field, width)}  ${field.before ?? 'none'} -> ${field.after ?? 'none'}`)
  }
  lines.push(...movesLines(change, change.isNew || change.fields.length > 0))
  // a preview of a change that changes nothing says nothing more of it; one that changes the machine shows the whole placement and where the machine could be used
  if (change.isNew || change.fields.length > 0) lines.push('', ...placementBlockLines('The placement of each kind of work, before and after:', change.placement), ...useLines(change))
  return lines
}

/** `from -> to` for a kind that moves, `to (unchanged)` for one that stays, one row per kind: the shape every preview of a placement change takes. */
export function changeRows(changes: readonly PlacementChange[]): string[] {
  const width = Math.max(...changes.map((change) => change.label.length))
  const resourceWidth = Math.max(...changes.map((change) => (change.from ?? 'none').length))
  return changes.map((change) => {
    const why = change.reason === undefined ? '' : `${change.reason.type}: ${change.reason.detail}`
    return change.changed
      ? `  ${pad(change.label, width)}  ${pad(change.from ?? 'none', resourceWidth)}  -> ${change.to ?? 'none'}${why === '' ? '' : ` (${why})`}`
      : `  ${pad(change.label, width)}  ${pad(change.to ?? 'none', resourceWidth)}     (unchanged${why === '' ? '' : `; ${why}`})`
  })
}

/** A title and the rows of a placement change under it. */
export function placementBlockLines(title: string, changes: readonly PlacementChange[]): string[] {
  return [title, ...changeRows(changes)]
}

/**
 * Where the machine could be used (#1421): the kinds the hard constraints accept it for, the ones they refuse it for and why, and the command that records a
 * placement. It proposes and never records: the choice is the developer's, and `sf ci policy set` shows the placement it gives before it writes it.
 */
export function useLines(change: MachineChange): string[] {
  const accepted = change.candidates.filter((candidate) => candidate.accepted)
  const refused = change.candidates.filter((candidate) => !candidate.accepted)
  const lines: string[] = ['']
  if (accepted.length === 0) lines.push(`No kind of work could run on ${change.label} under the constraints.`)
  else {
    const free = accepted.filter((candidate) => candidate.runsOn !== change.label)
    lines.push(
      free.length === 0
        ? `Every kind of work the constraints accept ${change.label} for already runs there.`
        : `${change.label} could take, under the constraints: ${free.map((candidate) => candidate.label).join(', ')}.`
    )
  }
  for (const candidate of refused) lines.push(`  not ${candidate.label}: ${candidate.reason}`)
  if (accepted.some((candidate) => candidate.runsOn !== change.label)) {
    lines.push(
      `This command moves none of them. To put work on ${change.label}, choose it with ${policyCommand(change.label)} (it shows the placement it gives, and writes only after you validate it).`
    )
  }
  return lines
}

/** The command that records where the work runs, for a label that is validated before anything is shown. */
export const policyCommand = (label: string): string => `sf ci policy set fixed ${label}`

/**
 * The part of the preview about the kinds of work that run somewhere else because of the change: the table of those that do, or, when none does, the statement
 * of it (`saidWhenNone`: a preview of a change that changes nothing says nothing of it). `sf ci machine join` shows it too (#1420).
 */
export function movesLines(change: MachineChange, saidWhenNone: boolean): string[] {
  if (change.moves.length === 0) return saidWhenNone ? ['', 'No kind of work runs somewhere else because of it.'] : []
  const width = Math.max(...change.moves.map((move) => move.label.length))
  const resourceWidth = Math.max(...change.moves.map((move) => (move.from ?? 'none').length))
  const lines = ['', 'Because of it, these kinds of work run somewhere else:']
  for (const move of change.moves) {
    const why = move.reason === undefined ? '' : ` (${move.reason.type}: ${move.reason.detail})`
    lines.push(`  ${pad(move.label, width)}  ${pad(move.from ?? 'none', resourceWidth)}  -> ${move.to ?? 'none'}${why}`)
  }
  lines.push('', 'The constraints decide it from what the manifest declares; this command writes neither ci.policy nor ci.placement. `sf ci policy set` records where each kind runs.')
  return lines
}

const placementJson = ({ kind, label, from, to, changed, reason }: PlacementChange): Record<string, unknown> => ({ kind, label, from, to, changed, ...(reason === undefined ? {} : { reason }) })

/** The JSON of the preview: the same facts as the text, with the keys of the commitment. It carries no address, no user and no alias. */
export function machineChangeJson(change: MachineChange): Record<string, unknown> {
  return {
    label: change.label,
    isNew: change.isNew,
    unchanged: !change.isNew && change.fields.length === 0,
    fields: change.fields,
    moves: change.moves.map(placementJson),
    placement: change.placement.map(placementJson),
    // where the machine could be used: each kind, whether the constraints accept the machine for it, and why not (#1421). The command is the developer's to run
    candidates: change.candidates.map(({ kind, label, runsOn, accepted, reason }) => ({ kind, label, runsOn, accepted, ...(reason === undefined ? {} : { reason }) })),
    ...(change.candidates.some((candidate) => candidate.accepted && candidate.runsOn !== change.label) ? { policyCommand: policyCommand(change.label) } : {})
  }
}
