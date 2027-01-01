// The acceptance criteria of an FR, and how an amendment names them (#1445).
//
// A page stores a list of texts and no id: an entry is known by the label it opens with
// ("AC1: …", "AC-2 — …") when it has one, and by its position otherwise. Both read `AC-<n>`, so
// a patch, the Changes line of the FR page and the Story an amendment spawns speak of the same
// criterion.

/** `AC1`, `AC-2`, `ac 3` at the start of an entry, and the separator that follows it. */
const LABEL = /^\s*AC[- ]?(\d+)(?!\w)\s*[:.)–—-]*\s*/i

/** A written id: `AC-2`, `AC2`, `ac 2`. */
const WRITTEN_ID = /^\s*AC[- ]?(\d+)\s*$/i

export function acId(n: number): string {
  return `AC-${n}`
}

/** `AC-2` from `AC2` or `ac-2`, or undefined when the text is not an AC id. */
export function normalizeAcId(value: string): string | undefined {
  const match = WRITTEN_ID.exec(value)
  return match ? acId(Number(match[1])) : undefined
}

export interface AcEntry {
  /** `AC-<n>`: the entry's own label, else its 1-based position. */
  id: string
  /** 1-based position in the list. */
  position: number
  /** True when the id is the entry's own label. */
  labelled: boolean
  text: string
  /** The label as written, with its separator (`AC2: `); empty when the entry has none. */
  prefix: string
}

export function readAcEntries(list: string[]): AcEntry[] {
  return list.map((text, index) => {
    const match = LABEL.exec(text)
    return {
      id: match ? acId(Number(match[1])) : acId(index + 1),
      position: index + 1,
      labelled: match !== null,
      text,
      prefix: match ? match[0] : ''
    }
  })
}

/** What a patch did to a criterion. */
export type AcChangeKind = 'replaced' | 'added' | 'removed'

export interface AcChange {
  id: string
  kind: AcChangeKind
  /** A removed criterion's text, which no page holds any more. */
  was?: string
}

const BRACKET_LABEL = 'acceptance criteria:'

/** `[acceptance criteria: AC-2 replaced, AC-18 added, AC-4 removed (was: "text")]`; empty when nothing changed. */
export function formatAcChanges(changes: AcChange[]): string {
  if (changes.length === 0) return ''
  const parts = changes.map((change) => `${change.id} ${change.kind}${change.was ? ` (was: "${change.was}")` : ''}`)
  return `[${BRACKET_LABEL} ${parts.join(', ')}]`
}

/** The changes a line carries in its closing bracket, in the order it lists them. */
export function parseAcChanges(line: string): AcChange[] {
  const bracket = new RegExp(`\\[${BRACKET_LABEL}\\s*(.*)\\]\\s*$`, 'i').exec(line)
  if (!bracket) return []
  const changes: AcChange[] = []
  const token = /(AC-\d+) (replaced|added|removed)(?: \(was: "(.*?)"\))?(?=, AC-\d+ |$)/g
  for (const match of bracket[1].trim().matchAll(token)) {
    changes.push({ id: match[1], kind: match[2] as AcChangeKind, ...(match[3] !== undefined ? { was: match[3] } : {}) })
  }
  return changes
}

/**
 * What a line says once a later patch of the same ticket is recorded on it: the changes it held, then those of the
 * patch it did not hold. A change is the same when its criterion and its kind are, so a patch applied again adds nothing.
 */
export function mergeAcChanges(recorded: AcChange[], incoming: AcChange[]): AcChange[] {
  const merged = [...recorded]
  for (const change of incoming) {
    if (!merged.some((held) => held.id === change.id && held.kind === change.kind)) merged.push(change)
  }
  return merged
}

/** The line without its closing acceptance-criteria bracket. */
export function withoutAcChanges(line: string): string {
  return line.replace(new RegExp(`\\s*\\[${BRACKET_LABEL}.*\\]\\s*$`, 'i'), '').trim()
}
