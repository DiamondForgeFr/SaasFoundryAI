import { readFileSync } from 'fs'
import { resolve } from 'path'

import { QUEUE_LIMIT_DEFAULT, QUEUE_LIMIT_MAX, QUEUE_LIMIT_MIN, readQueueLimit, validateTestsConfig } from '../../../ci/queue-limit'

// #1330 — `modules.harness.tests.maxConcurrentFullRuns`: absent means one full run at a time, a hand-edited value that does not hold
// reads as the default and is reported, and the schema keeps the same bounds as the reader.

const manifestWith = (tests: unknown) => ({ modules: { harness: { version: 6, tests } } })

describe('readQueueLimit', () => {
  it('reads one at a time when the manifest records nothing', () => {
    expect(readQueueLimit(undefined)).toEqual({ limit: 1, source: 'default', issues: [] })
    expect(readQueueLimit({ modules: { harness: { version: 6 } } })).toEqual({ limit: 1, source: 'default', issues: [] })
    expect(readQueueLimit(manifestWith(undefined))).toEqual({ limit: 1, source: 'default', issues: [] })
  })

  it('reads the recorded limit', () => {
    expect(readQueueLimit(manifestWith({ maxConcurrentFullRuns: 2 }))).toEqual({ limit: 2, source: 'manifest', issues: [] })
  })

  it.each([
    ['zero', 0],
    ['above the maximum', QUEUE_LIMIT_MAX + 1],
    ['a string', '2'],
    ['a fraction', 1.5],
    ['an object', { n: 2 }]
  ])('reads the default and reports %s', (_label, value) => {
    const reading = readQueueLimit(manifestWith({ maxConcurrentFullRuns: value }))
    expect(reading.limit).toBe(QUEUE_LIMIT_DEFAULT)
    expect(reading.source).toBe('default')
    expect(reading.issues).toHaveLength(1)
    expect(reading.issues[0].path).toBe('modules.harness.tests.maxConcurrentFullRuns')
  })

  it('reports a tests block that is not an object', () => {
    const reading = readQueueLimit(manifestWith(3))
    expect(reading.limit).toBe(1)
    expect(reading.issues[0].path).toBe('modules.harness.tests')
  })

  it('never throws on a manifest that is not an object', () => {
    expect(readQueueLimit('nope')).toEqual({ limit: 1, source: 'default', issues: [] })
    expect(readQueueLimit(null)).toEqual({ limit: 1, source: 'default', issues: [] })
  })
})

describe('validateTestsConfig', () => {
  it('accepts the bounds and an empty block, and keeps unknown keys', () => {
    expect(() => validateTestsConfig({})).not.toThrow()
    expect(() => validateTestsConfig({ maxConcurrentFullRuns: QUEUE_LIMIT_MIN })).not.toThrow()
    expect(() => validateTestsConfig({ maxConcurrentFullRuns: QUEUE_LIMIT_MAX, later: true })).not.toThrow()
  })

  it('refuses a value out of the bounds', () => {
    expect(() => validateTestsConfig({ maxConcurrentFullRuns: 0 })).toThrow('maxConcurrentFullRuns must be a whole number from 1 to 16')
    expect(() => validateTestsConfig(['x'])).toThrow('expected an object')
  })
})

describe('schema parity', () => {
  it('keeps the schema bounds equal to the reader bounds', () => {
    const schema = JSON.parse(readFileSync(resolve(__dirname, '../../../../schemas/saasfoundry-manifest.schema.json'), 'utf8')) as {
      properties: { modules: { properties: { harness: { properties: { tests: { properties: { maxConcurrentFullRuns: { minimum: number; maximum: number } } } } } } } }
    }
    const field = schema.properties.modules.properties.harness.properties.tests.properties.maxConcurrentFullRuns
    expect(field.minimum).toBe(QUEUE_LIMIT_MIN)
    expect(field.maximum).toBe(QUEUE_LIMIT_MAX)
  })
})
