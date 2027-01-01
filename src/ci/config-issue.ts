import { plainText } from '../lines/render'

/**
 * What the readers of the `ci` block of `.saasfoundry.json` (`readCiResources`, `readCiPlacement`, `readCiOverflow`) share. The CLI does not
 * run the schema at run time, so a hand-edited value that does not hold is reported, never thrown, and read as the safe default.
 */

/**
 * A hand-edited value a reader could not use: where it is, what is wrong with it, and how to fix it.
 *
 * `kind` says what the issue is about (#1416). `shape` (the default) is a value that does not hold: it blocks `sf ci policy set`, which would
 * otherwise write beside it. `state` describes where the recorded placement stands against the constraints (a kind no resource can take, a
 * recorded value that is no longer what the policy gives): that is what `sf ci policy set` exists to fix, so it never blocks it. `key` is a key
 * the manifest never holds where it is (#1479): it blocks `sf ci policy set` wherever it is, `ci.overflow` included, since the command writes
 * the rest of the block back as it was recorded, the key with it.
 */
export interface CiConfigIssue {
  path: string
  issue: string
  remediation: string
  kind?: 'shape' | 'state' | 'key'
}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * A value as it appears in a message: JSON, so that no line break gets through, then `plainText`, so that no DEL, C1 control
 * or bidirectional override does either (the value is whatever was typed in a file that other people commit), and cut so
 * that a pasted blob does not flood the output.
 */
export function shown(value: unknown): string {
  const text = Array.from(plainText(JSON.stringify(value) ?? String(value)))
  return text.length > 60 ? `${text.slice(0, 57).join('')}...` : text.join('')
}

/** `a`, `a or b`, `a, b or c`. */
export function orList(items: readonly string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`
}

/** `a`, `a and b`, `a, b and c`. */
export function andList(items: readonly string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}
