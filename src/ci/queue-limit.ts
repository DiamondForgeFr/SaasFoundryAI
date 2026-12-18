/**
 * `modules.harness.tests` of `.saasfoundry.json` (#1330): how many full test runs of delegated agents may go at once in one
 * clone. `maxConcurrentFullRuns` is written only by `sf ci queue limit`; absence means 1, the value that keeps two full
 * suites from fighting for the cores of one computer.
 *
 * The key is optional and **absence means 1**, in a new project and in one that was already there, so nothing is written
 * at update time and no migration is needed (see .claude/docs/migration-framework.md, "When NOT to add a migration"). The
 * CLI reads the value without running the schema, so a hand-edited value that does not hold is unusable: it reads as the
 * default and is reported in `issues`, which `sf workflow validate` and `sf ci queue status` print.
 */

/** The limit when the manifest records none: one full run at a time in the clone. */
export const QUEUE_LIMIT_DEFAULT = 1

/** The bounds of `maxConcurrentFullRuns`, in the schema as in the reader. */
export const QUEUE_LIMIT_MIN = 1
export const QUEUE_LIMIT_MAX = 16

/** `modules.harness.tests` in `.saasfoundry.json`. */
export interface HarnessTests {
  maxConcurrentFullRuns?: number
}

export interface QueueLimitIssue {
  path: string
  issue: string
  remediation: string
}

export interface QueueLimitReading {
  limit: number
  /** `manifest`: a usable value is recorded. `default`: none is recorded, or the recorded one is unusable. */
  source: 'manifest' | 'default'
  issues: QueueLimitIssue[]
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

export const isQueueLimit = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= QUEUE_LIMIT_MIN && (value as number) <= QUEUE_LIMIT_MAX

/** Read the limit a manifest records. Never throws: anything unusable is the default, reported in `issues`. */
export function readQueueLimit(manifest: unknown): QueueLimitReading {
  const harness = isObject(manifest) && isObject(manifest.modules) ? manifest.modules.harness : undefined
  const tests = isObject(harness) ? harness.tests : undefined
  if (tests === undefined) return { limit: QUEUE_LIMIT_DEFAULT, source: 'default', issues: [] }
  const issues: QueueLimitIssue[] = []
  if (!isObject(tests)) {
    issues.push({
      path: 'modules.harness.tests',
      issue: 'modules.harness.tests is not an object: the default of one full run at a time applies.',
      remediation: 'Remove modules.harness.tests from .saasfoundry.json, or run sf ci queue limit <n>.'
    })
    return { limit: QUEUE_LIMIT_DEFAULT, source: 'default', issues }
  }
  const value = tests.maxConcurrentFullRuns
  if (value === undefined) return { limit: QUEUE_LIMIT_DEFAULT, source: 'default', issues }
  if (!isQueueLimit(value)) {
    issues.push({
      path: 'modules.harness.tests.maxConcurrentFullRuns',
      issue: `modules.harness.tests.maxConcurrentFullRuns is ${JSON.stringify(value) ?? String(value)}, which is not a whole number from ${QUEUE_LIMIT_MIN} to ${QUEUE_LIMIT_MAX}: the default of ${QUEUE_LIMIT_DEFAULT} applies.`,
      remediation: `Run sf ci queue limit <${QUEUE_LIMIT_MIN}-${QUEUE_LIMIT_MAX}|default>, or remove the key.`
    })
    return { limit: QUEUE_LIMIT_DEFAULT, source: 'default', issues }
  }
  return { limit: value, source: 'manifest', issues }
}

/** Validate the recorded block: a key this release does not know is kept, so that a later release can add one. */
export function validateTestsConfig(value: unknown): void {
  if (!isObject(value)) throw new Error('Invalid manifest harness tests: expected an object.')
  if (value.maxConcurrentFullRuns !== undefined && !isQueueLimit(value.maxConcurrentFullRuns)) {
    throw new Error(`Invalid manifest harness tests: maxConcurrentFullRuns must be a whole number from ${QUEUE_LIMIT_MIN} to ${QUEUE_LIMIT_MAX}.`)
  }
}
