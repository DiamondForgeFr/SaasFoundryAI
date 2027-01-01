import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import Ajv from 'ajv'

import { readScanReport, REPORT_MAX_BLOCKING, REPORT_MAX_BYTES, REPORT_MAX_FINDINGS } from '../../../security/blocker/report'
import { blockedReport, finding } from '../../helpers/blocker-forge'

// #1522 — report.json is written by a job the pull request may have changed. The reader takes what the schema of the report allows, bounded and whole,
// and refuses everything else as `report-invalid` or `report-too-large`: a report that is not read is never a shared blocker.

const schema = JSON.parse(readFileSync(resolve(__dirname, '../../../../scaffolds/shared/security/dependency-report.schema.json'), 'utf8')) as Record<string, unknown>
const validate = new Ajv({ allErrors: true }).compile(schema)

const read = (report: unknown) => readScanReport(Buffer.from(typeof report === 'string' ? report : JSON.stringify(report)))
const invalid = (report: unknown) => {
  const result = read(report)
  expect(result.ok).toBe(false)
  return result.ok ? undefined : result
}

describe('the reader of report.json (#1522)', () => {
  it('reads a blocked-policy report: its blocking advisories, and what the scan covered', () => {
    const result = read(
      blockedReport([
        finding(),
        finding({ id: 'GHSA-reviewed', disposition: 'reviewed', extra: { review: { reason: 'not reachable', expires: '2027-01-01' } } }),
        finding({ id: 'GHSA-go', ecosystem: 'go', package: 'stdlib', location: 'svc', fixedVersion: undefined })
      ])
    )
    expect(result.ok && result.report.status).toBe('blocked-policy')
    expect(result.ok && result.report.blocking.map((advisory) => `${advisory.id} ${advisory.ecosystem} ${advisory.location}`)).toEqual(['GHSA-aaaa-bbbb-cccc npm .', 'GHSA-go go svc'])
    expect(result.ok && result.report.coverage.map((entry) => `${entry.ecosystem} ${entry.location}`)).toEqual(['npm .', 'go svc'])
    expect(result.ok && result.report.blocking[0]).toEqual({
      id: 'GHSA-aaaa-bbbb-cccc',
      ecosystem: 'npm',
      package: 'lodash',
      version: '4.17.20',
      fixedVersion: '4.17.21',
      severity: 'high',
      surface: 'shipped-runtime',
      location: '.'
    })
  })

  it('holds what it reads to the schema of the report: what the schema accepts, it reads; the reports the scan writes validate', () => {
    const report = blockedReport([finding(), finding({ id: 'GHSA-two', location: 'web' })])
    expect(validate(report)).toBe(true)
    expect(read(report).ok).toBe(true)
    // a field the schema refuses is a field this reader refuses, one by one
    const refused: Array<[string, (report: Record<string, unknown>) => void]> = [
      ['an unknown status', (r) => (r.status = 'passed')],
      ['an exit code that does not go with the status', (r) => (r.exitCode = 0)],
      ['a schema other than 1', (r) => (r.schema = 2)],
      ['a date that is not UTC', (r) => (r.generatedAt = '2026-12-23 05:17:00')],
      ['a severity the schema does not know', (r) => ((r.findings as Array<Record<string, unknown>>)[0].severity = 'catastrophic')],
      ['a surface the schema does not know', (r) => ((r.findings as Array<Record<string, unknown>>)[0].surface = 'everywhere')],
      ['an absolute location', (r) => ((r.findings as Array<Record<string, unknown>>)[0].location = '/etc')],
      ['a location that leaves the project', (r) => ((r.findings as Array<Record<string, unknown>>)[0].location = 'a/../../b')],
      ['a location with a backslash', (r) => ((r.findings as Array<Record<string, unknown>>)[0].location = 'a\\b')],
      ['an id with a space', (r) => ((r.findings as Array<Record<string, unknown>>)[0].id = 'GHSA 1')],
      ['an id longer than 64 characters', (r) => ((r.findings as Array<Record<string, unknown>>)[0].id = 'G'.repeat(65))],
      ['a verdict that does not go with the disposition', (r) => ((r.findings as Array<Record<string, unknown>>)[0].verdict = 'reported')]
    ]
    for (const [what, edit] of refused) {
      const broken = blockedReport([finding(), finding({ id: 'GHSA-two', location: 'web' })], edit)
      expect([what, validate(broken)]).toEqual([what, false])
      expect([what, read(broken).ok]).toEqual([what, false])
    }
  })

  it('reads a scanner-input-failure and a reported-only report as far as their status: they name no advisory to classify', () => {
    const failure = {
      schema: 1,
      status: 'scanner-input-failure',
      exitCode: 2,
      generatedAt: '2026-12-23T05:17:00Z',
      coverage: [],
      findings: [],
      reasons: ['workflow: the scan wrote no report'],
      notes: []
    }
    expect(validate(failure)).toBe(true)
    expect(read(failure)).toEqual({ ok: true, report: { status: 'scanner-input-failure', generatedAt: '2026-12-23T05:17:00Z', coverage: [], blocking: [] } })
    expect(read({ ...failure, status: 'reported-only', exitCode: 0 })).toMatchObject({ ok: true, report: { status: 'reported-only', blocking: [] } })
  })

  it('refuses a report that is not JSON, is cut, is not UTF-8 or is not an object', () => {
    const whole = JSON.stringify(blockedReport())
    expect(invalid(whole.slice(0, whole.length - 40))?.reason).toBe('report-invalid')
    expect(invalid('not json')?.reason).toBe('report-invalid')
    expect(invalid('[]')?.reason).toBe('report-invalid')
    expect(invalid('null')?.reason).toBe('report-invalid')
    expect(readScanReport(Buffer.from([0x7b, 0xff, 0xfe, 0x7d]))).toMatchObject({ ok: false, reason: 'report-invalid' })
    expect(readScanReport(Buffer.alloc(0))).toMatchObject({ ok: false, reason: 'report-invalid' })
  })

  it('refuses a report whose counts do not match its list: the list was cut, or something else wrote it', () => {
    expect(invalid(blockedReport([finding(), finding({ id: 'GHSA-two' })], (r) => ((r.counts as Record<string, number>).blocking = 3)))?.detail).toContain('counts')
    expect(invalid(blockedReport([finding(), finding({ id: 'GHSA-two' })], (r) => ((r.counts as Record<string, number>).total = 5)))?.detail).toContain('counts')
    expect(invalid(blockedReport([finding()], (r) => delete r.counts))?.reason).toBe('report-invalid')
    expect(invalid(blockedReport([finding()], (r) => ((r.findings as unknown[]).length = 0)))?.reason).toBe('report-invalid')
  })

  it('refuses a blocked-policy report that holds no blocking advisory, or whose coverage failed or misses the advisory', () => {
    const none = blockedReport([finding({ disposition: 'reported' })])
    expect(invalid(none)?.detail).toContain('no blocking advisory')
    expect(invalid(blockedReport([finding()], (r) => ((r.coverage as Array<Record<string, unknown>>)[0].status = 'failed')))?.detail).toContain('not scanned')
    expect(invalid(blockedReport([finding()], (r) => (r.coverage = [])))?.detail).toContain('no scanned lockfile or module covers')
    expect(invalid(blockedReport([finding({ location: 'api' })], (r) => ((r.coverage as Array<Record<string, unknown>>)[0].location = 'web')))?.detail).toContain('covers')
  })

  it('refuses a field with a character a terminal acts on: an escape, a control, a bidirectional override', () => {
    for (const bad of ['lodash\u001b[31m', 'lodash\u0007', 'lodash\u202e', 'lodash\u0085', 'lodash\u200b', 'lodash\n']) {
      expect([bad, invalid(blockedReport([finding({ package: bad })]))?.reason]).toEqual([bad, 'report-invalid'])
    }
    expect(invalid(blockedReport([finding({ extra: { fixedVersion: '1\u001b]0;x\u0007' } })]))?.reason).toBe('report-invalid')
  })

  it('refuses a report that is too large, or has more entries than it reads, as too large and never in part', () => {
    expect(readScanReport(Buffer.alloc(REPORT_MAX_BYTES + 1, 0x20))).toMatchObject({ ok: false, reason: 'report-too-large' })
    const many = Array.from({ length: REPORT_MAX_BLOCKING + 1 }, (_, index) => finding({ id: `GHSA-${index}` }))
    expect(invalid(blockedReport(many))?.reason).toBe('report-too-large')
    expect(invalid(blockedReport([finding()], (r) => (r.findings = Array.from({ length: REPORT_MAX_FINDINGS + 1 }, () => ({})))))?.reason).toBe('report-too-large')
    expect(read(blockedReport(many.slice(0, REPORT_MAX_BLOCKING))).ok).toBe(true)
  })

  it('does not look at fields it does not read, and keeps none of them', () => {
    const result = read(
      blockedReport([finding({ extra: { title: 'a title\u001b[2J', url: 'javascript:alert(1)', paths: ['../../x'], somethingNew: { nested: true } } })], (r) => (r.somethingElse = 1))
    )
    expect(result.ok).toBe(true)
    expect(JSON.stringify(result)).not.toContain('javascript')
    expect(JSON.stringify(result)).not.toContain('title')
  })

  it('normalises a directory the way the diff names it, and a root lockfile stays the root', () => {
    const result = read(blockedReport([finding({ location: './api/' }), finding({ id: 'GHSA-root', location: '.' })]))
    expect(result.ok && result.report.blocking.map((advisory) => advisory.location)).toEqual(['api', '.'])
  })
})
