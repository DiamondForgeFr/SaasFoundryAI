import { plainText } from '../lines/render'

/**
 * What the readers of the `ci` block of `.saasfoundry.json` (`readCiResources`, `readCiPlacement`, `readCiOverflow`) share. The CLI does not
 * run the schema at run time, so a hand-edited value that does not hold is reported, never thrown, and read as the safe default.
 */

/** A hand-edited value a reader could not use: where it is, what is wrong with it, and how to fix it. */
export interface CiConfigIssue {
  path: string
  issue: string
  remediation: string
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
