import type { CiMachine, CiPlatform } from '../../types'
import type { MachineCapacity } from './analysis'
import { MACHINE_FIELDS } from './change-preview'
import type { StoredAnalysis } from './store'

/**
 * Where the values of a machine come from, and whether the caps hold against the machine (#1420, FR-CIP-006): what `sf ci machine commit` shows beside the
 * change, so that a developer who validates it knows which value the analysis proposed, which one a flag gave and which one was already recorded, and
 * whether a cap was ever compared to what the machine has. The text and the JSON are built from the same facts. Nothing here holds an address, a user or
 * an alias: the facts are numbers, keys of the commitment and a date.
 */

/** An analysis older than this many days is said to be old: the machine may have changed since. */
export const STALE_AFTER_DAYS = 7

const DAY_MS = 86_400_000

/** Who gave the value: what the manifest already records, the proposal of the analysis, a flag of this run, a `--clear`, or the default of a new machine. */
export type Source = 'recorded' | 'proposed' | 'passed' | 'cleared' | 'default'

export interface FieldSource {
  /** The key of the commitment, or `platform`, `trusted` or `via`. */
  field: string
  source: Source
  /** The text of the recorded value that this one replaces, `null` when nothing was recorded or it is the same. */
  replaces: string | null
  /** The value is a window that the analysis proposed as a default: it was not measured on this machine. */
  notMeasured?: true
}

export interface AnalysisFacts {
  /** When the analysis ran (ISO 8601). */
  at: string
  status: StoredAnalysis['status']
  /** Whole days between the analysis and now, never negative. */
  ageDays: number
  stale: boolean
}

/** The caps that are compared to what the machine has. */
export type CapField = 'maxCores' | 'maxMemoryGb' | 'maxDiskGb'

/** A cap already recorded, that this run leaves as it is and that is above what the machine has. */
export interface RecordedCapAbove {
  field: CapField
  /** The cap in the manifest. */
  recorded: number
  /** What the analysis measured of the same size. */
  measured: number
}

export interface CapacityFacts {
  /** What the analysis measured, when it is the analysis of this platform; `null` when there is none to compare to. */
  measured: MachineCapacity | null
  /** When that analysis ran, or `null`. */
  analysisAt: string | null
  /** The caps that this run sets, that were compared to the machine and hold. */
  checked: CapField[]
  /**
   * The caps that are already recorded, that this run does not touch and that are above what the machine has. A warning and never a refusal: this run did not
   * set them, and a developer who only changes a window must not be stopped by a value that was recorded before the machine was measured.
   */
  recordedAbove: RecordedCapAbove[]
  /** The caps that this run sets, that could not be compared, and why. */
  notChecked: Array<{ field: CapField; reason: string }>
}

export interface Provenance {
  /** The analysis the values were taken from, or `null` when `--from-analysis` was not given. */
  analysis: AnalysisFacts | null
  fields: FieldSource[]
  capacity: CapacityFacts
}

export const analysisFacts = (analysis: Pick<StoredAnalysis, 'at' | 'status'>, now: Date): AnalysisFacts => {
  const ageDays = Math.max(0, Math.floor((now.getTime() - Date.parse(analysis.at)) / DAY_MS))
  return { at: analysis.at, status: analysis.status, ageDays, stale: ageDays > STALE_AFTER_DAYS }
}

const dateOf = (at: string): string => at.slice(0, 10)

// ── where each value comes from ─────────────────────────────────────────────

export interface SourceInputs {
  existing: CiMachine | undefined
  next: CiMachine
  /** The fields a flag of this run sets. */
  passed: ReadonlySet<string>
  /** The fields the analysis proposes (when it is read). */
  proposed: ReadonlySet<string>
  /** The fields a `--clear` of this run removes. */
  cleared: ReadonlySet<string>
  /** The windows the analysis proposes were not measured: a default. */
  windowIsDefault: boolean
}

/** The source of each field the machine sets after the run, and of each one a `--clear` takes away, in the order they are shown. */
export function fieldSources({ existing, next, passed, proposed, cleared, windowIsDefault }: SourceInputs): FieldSource[] {
  const sources: FieldSource[] = []
  for (const { field, read } of MACHINE_FIELDS) {
    const now = read(next)
    const was = existing === undefined ? undefined : read(existing)
    if (cleared.has(field)) {
      sources.push({ field, source: 'cleared', replaces: was ?? null })
      continue
    }
    if (now === undefined) continue
    const replaces = was !== undefined && was !== now ? was : null
    if (passed.has(field)) sources.push({ field, source: 'passed', replaces })
    else if (proposed.has(field) && was !== now) {
      sources.push({ field, source: 'proposed', replaces, ...(field === 'windows' && windowIsDefault ? { notMeasured: true as const } : {}) })
    } else if (existing !== undefined && was === now) sources.push({ field, source: 'recorded', replaces: null })
    else sources.push({ field, source: 'default', replaces: null })
  }
  return sources
}

const SOURCE_WORDS: Readonly<Record<Source, string>> = {
  recorded: 'recorded',
  proposed: 'proposed by the analysis',
  passed: 'passed with a flag',
  cleared: 'cleared',
  default: 'the default of a new machine'
}

/** The lines that say where each value comes from, under the analysis it was taken from. */
export function provenanceLines(provenance: Provenance, next: CiMachine): string[] {
  const { analysis, fields } = provenance
  if (analysis === null) return []
  const lines = [`Where the values come from: the analysis of ${dateOf(analysis.at)} (${analysis.status === 'done' ? 'complete' : 'interrupted'}), then your flags.`]
  const labelWidth = Math.max(...fields.map(({ field }) => MACHINE_FIELDS.find((entry) => entry.field === field)?.label.length ?? field.length), 0)
  const valueTexts = fields.map(({ field, source }) => (source === 'cleared' ? 'none' : (MACHINE_FIELDS.find((entry) => entry.field === field)?.read(next) ?? 'none')))
  const valueWidth = Math.max(...valueTexts.map((text) => text.length), 0)
  fields.forEach((entry, index) => {
    const label = MACHINE_FIELDS.find((candidate) => candidate.field === entry.field)?.label ?? entry.field
    let words = SOURCE_WORDS[entry.source]
    if (entry.source === 'cleared') words = entry.replaces === null ? 'cleared (nothing was recorded)' : `cleared (was ${entry.replaces})`
    else if (entry.replaces !== null) words += ` (replaces ${entry.replaces}, which was recorded)`
    if (entry.notMeasured) words += ': a default, not measured on this machine'
    lines.push(`  ${label.padEnd(labelWidth)}  ${valueTexts[index].padEnd(valueWidth)}  ${words}`)
  })
  if (analysis.stale) {
    lines.push('', `Note: this analysis is from ${dateOf(analysis.at)}, ${analysis.ageDays} days ago: the machine may have changed since. sf ci machine analyze reads it again.`)
  }
  return lines
}

// ── the caps against the machine ────────────────────────────────────────────

const CAP_NAMES: Readonly<Record<CapField, { flag: string; unit: string; word: string; measure: keyof MachineCapacity }>> = {
  maxCores: { flag: '--max-cores', unit: 'cores', word: 'cores', measure: 'cores' },
  maxMemoryGb: { flag: '--max-memory-gb', unit: 'GB of memory', word: 'memory', measure: 'memoryGb' },
  maxDiskGb: { flag: '--max-disk-gb', unit: 'GB of disk', word: 'disk', measure: 'diskGb' }
}

export const CAP_FIELDS: readonly CapField[] = ['maxCores', 'maxMemoryGb', 'maxDiskGb']

export interface CapSetting {
  value: number
  /** Who set it: the flag, or the proposal of the analysis. */
  by: 'flag' | 'proposal'
}

export interface CapCheck {
  facts: CapacityFacts
  /** A cap above what the machine has: the refusal, in words. Never set for a cap that could not be compared. */
  refusal?: { message: string; remediation: string }
}

/**
 * Compare the caps this run sets to what the analysis kept measured on this machine. A cap is a promise to stay under what the machine has, so one above it
 * is refused (the machine's own readings are never the thing that sets a cap: they only bound it). With no analysis, one of another platform, or one that did
 * not read the size, there is nothing to compare to: the cap is let through and said not to have been checked.
 *
 * The caps already recorded that this run leaves alone (`recorded`) are held against the same measure, but only to be warned of, never refused.
 */
export function checkCaps(input: {
  settings: Partial<Record<CapField, CapSetting>>
  recorded?: Partial<Record<CapField, number>>
  analysis: StoredAnalysis | undefined
  platform: CiPlatform
  label: string
}): CapCheck {
  const { settings, analysis, platform, label } = input
  const recorded = input.recorded ?? {}
  const facts: CapacityFacts = { measured: null, analysisAt: null, checked: [], recordedAbove: [], notChecked: [] }
  const set = CAP_FIELDS.filter((field) => settings[field] !== undefined)
  if (analysis === undefined) {
    facts.notChecked = set.map((field) => ({ field, reason: 'no analysis of this machine is kept in this clone' }))
    return { facts }
  }
  facts.analysisAt = analysis.at
  if (analysis.platform !== platform) {
    facts.notChecked = set.map((field) => ({ field, reason: `the analysis kept is of another platform (${analysis.platform}, and this machine is ${platform})` }))
    return { facts }
  }
  facts.measured = analysis.capacity
  for (const field of set) {
    const setting = settings[field] as CapSetting
    const { flag, unit, word, measure } = CAP_NAMES[field]
    const measured = analysis.capacity[measure]
    if (measured === null) {
      facts.notChecked.push({ field, reason: `the analysis kept did not read the ${word} of this machine` })
      continue
    }
    if (setting.value > measured) {
      const who = setting.by === 'flag' ? `${flag} ${setting.value}` : `the proposal kept for this machine (${setting.value})`
      return {
        facts,
        refusal: {
          message: `${who} is above the ${measured} ${unit} that the analysis of ${dateOf(analysis.at)} measured on this machine.`,
          remediation: `A cap is a promise to stay under what the machine has: give ${measured} or less, or run sf ci machine analyze ${label} again if the machine changed.`
        }
      }
    }
    facts.checked.push(field)
  }
  for (const field of CAP_FIELDS) {
    const value = recorded[field]
    const measured = analysis.capacity[CAP_NAMES[field].measure]
    if (settings[field] === undefined && value !== undefined && measured !== null && value > measured) facts.recordedAbove.push({ field, recorded: value, measured })
  }
  return { facts }
}

/** The warning for the caps already recorded that are above what the machine has. Empty when there is none. */
export function recordedAboveLines(facts: CapacityFacts, label: string): string[] {
  const { recordedAbove, analysisAt } = facts
  if (recordedAbove.length === 0 || analysisAt === null) return []
  const one = recordedAbove.length === 1
  const items = recordedAbove.map(({ field, recorded, measured }) => `${CAP_NAMES[field].flag} ${recorded} (measured ${measured})`).join(', ')
  return [
    `Warning: ${one ? 'a cap already recorded for this machine is' : 'caps already recorded for this machine are'} above what the analysis of ${dateOf(analysisAt)} measured on it: ${items}. ` +
      `This run leaves ${one ? 'it' : 'them'} as ${one ? 'it is' : 'they are'} and refuses nothing: a cap is a promise to stay under what the machine has, so lower ${one ? 'it' : 'them'} with the same flag, or run sf ci machine analyze ${label} again if the machine changed.`
  ]
}

/** The note that says which caps were not compared to the machine, and why. Empty when every cap of this run was, or none was set. */
export function notCheckedLines(facts: CapacityFacts): string[] {
  if (facts.notChecked.length === 0) return []
  const reasons = [...new Set(facts.notChecked.map((entry) => entry.reason))]
  const fields = facts.notChecked.map((entry) => CAP_NAMES[entry.field].word).join(', ')
  return [`Note: the caps (${fields}) were not checked against the machine: ${reasons.join('; ')}. sf ci machine analyze measures it, with your consent.`]
}
