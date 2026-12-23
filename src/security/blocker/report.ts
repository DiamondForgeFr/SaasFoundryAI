import { posix } from 'node:path'

import type { BlockingAdvisory } from './contract'
import { hasUnsafeCharacter } from './text'

/**
 * The report of the dependency scan (`report.json` of the artifact, schema 1), read as what it is: a file written by a job that whoever opened the pull
 * request may have changed (#1522). The contract of the format is `scaffolds/shared/security/dependency-report.schema.json`; this is the reader of it that
 * runs in the CLI, which has no JSON Schema validator at run time, so it checks the same things by hand and a spec holds the two together.
 *
 * What it does with the file:
 *
 * - **Bounded.** Over `REPORT_MAX_BYTES`, or with more entries than the lists below allow, it is `report-too-large`: never read in part.
 * - **Strict.** Every field it reads has the type, the length and the pattern the schema gives it; a path is relative, inside the project, without a
 *   backslash, and a text holds no character a terminal acts on. A field it does not read is not looked at, as the schema's own description says of a
 *   reader that does not know them.
 * - **Whole.** A report whose counts do not match its list, whose blocking advisory names a directory no scanned lockfile or module covers, or that says
 *   `blocked-policy` while an entry of its coverage failed, was cut or written by something else: `report-invalid`, never classified.
 * - **Never executed, never followed.** A `location` is compared with the paths of the diff as text; it is not opened. Nothing in the file is run.
 */

export const REPORT_MAX_BYTES = 8 * 1024 * 1024
export const REPORT_MAX_FINDINGS = 10_000
export const REPORT_MAX_COVERAGE = 1000
export const REPORT_MAX_WORKSPACES = 10_000
/** More blocking advisories than this is not a block a person reads advisory by advisory: the answer lists them all or none, so the report is too large. */
export const REPORT_MAX_BLOCKING = 500

const STATUSES = ['reported-only', 'blocked-policy', 'scanner-input-failure'] as const
type ReportStatus = (typeof STATUSES)[number]
const EXIT_CODES: Record<ReportStatus, number> = { 'reported-only': 0, 'blocked-policy': 1, 'scanner-input-failure': 2 }
const ECOSYSTEMS = ['npm', 'go'] as const
const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical', 'unknown'] as const
const SURFACES = ['shipped-runtime', 'developer-build-install', 'docs-only'] as const
const SCOPES = ['runtime', 'documentation', 'development'] as const
const DISPOSITIONS = ['blocking', 'reviewed', 'reported'] as const
const VERDICTS = ['blocked', 'reported'] as const
const GENERATED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
const ADVISORY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const WHY = /^(development-only|documentation-only|not-called|below-threshold|runtime-(info|low|moderate|high|critical|unknown))$/
const RELATIVE_PATH = /^(?!\/|~|[A-Za-z]:|file:)(?!(?:.*\/)?\.\.(?:\/|$))[^\\]+$/

export interface ScanCoverage {
  ecosystem: 'npm' | 'go'
  /** The directory of the lockfile or the module, normalised (`.` for the root). */
  location: string
  /** The file the scanner read (the lockfile of an npm directory, the `go.mod` of a module), relative to the project root, normalised. */
  file: string
  /** The directories of the npm workspaces the lockfile covers, relative to the project root, normalised. */
  workspaces: string[]
  status: 'scanned' | 'failed'
}

export interface ScanReport {
  status: ReportStatus
  generatedAt: string
  coverage: ScanCoverage[]
  /** The blocking advisories, in the order of the report. Empty unless the status is `blocked-policy`. */
  blocking: BlockingAdvisory[]
}

export type ReportRead = { ok: true; report: ScanReport } | { ok: false; reason: 'report-invalid' | 'report-too-large'; detail: string }

class Problem extends Error {
  constructor(
    message: string,
    readonly tooLarge = false
  ) {
    super(message)
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** A directory as the diff names it: `./api/` and `api` are the same place. */
export const normalizeDirectory = (path: string): string => posix.normalize(path).replace(/\/+$/, '') || '.'

function text(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') throw new Problem(`${field} is not a string`)
  if (value.length < min || value.length > max) throw new Problem(`${field} is not ${min} to ${max} characters long`)
  if (hasUnsafeCharacter(value)) throw new Problem(`${field} holds a control character`)
  return value
}

function optionalText(value: unknown, field: string, min: number, max: number): string | null {
  return value === undefined ? null : text(value, field, min, max)
}

function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) throw new Problem(`${field} is not one of ${allowed.join(', ')}`)
  return value as T
}

function relativePath(value: unknown, field: string): string {
  const path = text(value, field, 1, 400)
  if (!RELATIVE_PATH.test(path)) throw new Problem(`${field} is not a path inside the project`)
  return path
}

function count(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Problem(`${field} is not a whole number`)
  return value
}

function list(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new Problem(`${field} is not a list`)
  if (value.length > max) throw new Problem(`${field} has more than ${max} entries`, true)
  return value
}

function readCoverage(value: unknown, index: number): ScanCoverage {
  const field = `coverage[${index}]`
  if (!isRecord(value)) throw new Problem(`${field} is not an object`)
  const ecosystem = oneOf(value.ecosystem, `${field}.ecosystem`, ECOSYSTEMS)
  oneOf(value.scanner, `${field}.scanner`, ['npm-audit', 'govulncheck'] as const)
  const location = normalizeDirectory(relativePath(value.location, `${field}.location`))
  const file = posix.normalize(relativePath(value.file, `${field}.file`))
  const status = oneOf(value.status, `${field}.status`, ['scanned', 'failed'] as const)
  const workspaces =
    value.workspaces === undefined ? [] : list(value.workspaces, `${field}.workspaces`, REPORT_MAX_WORKSPACES).map((entry, at) => normalizeDirectory(relativePath(entry, `${field}.workspaces[${at}]`)))
  return { ecosystem, location, file, workspaces, status }
}

/** A finding, with what the policy did with it. The fields a reader of the answer needs are kept; the others are checked where the schema bounds them and dropped. */
function readFinding(value: unknown, index: number): { advisory: BlockingAdvisory; disposition: (typeof DISPOSITIONS)[number] } {
  const field = `findings[${index}]`
  if (!isRecord(value)) throw new Problem(`${field} is not an object`)
  const ecosystem = oneOf(value.ecosystem, `${field}.ecosystem`, ECOSYSTEMS)
  const id = text(value.id, `${field}.id`, 1, 64)
  if (!ADVISORY_ID.test(id)) throw new Problem(`${field}.id is not an advisory id`)
  const pkg = text(value.package, `${field}.package`, 1, 256)
  const version = optionalText(value.version, `${field}.version`, 1, 64)
  const fixedVersion = optionalText(value.fixedVersion, `${field}.fixedVersion`, 1, 64)
  const severity = oneOf(value.severity, `${field}.severity`, SEVERITIES)
  const surface = oneOf(value.surface, `${field}.surface`, SURFACES)
  const verdict = oneOf(value.verdict, `${field}.verdict`, VERDICTS)
  const disposition = oneOf(value.disposition, `${field}.disposition`, DISPOSITIONS)
  if (!WHY.test(text(value.why, `${field}.why`, 1, 64))) throw new Problem(`${field}.why is not a reason the policy gives`)
  oneOf(value.scope, `${field}.scope`, SCOPES)
  const location = normalizeDirectory(relativePath(value.location, `${field}.location`))
  for (const [at, alias] of list(value.aliases, `${field}.aliases`, 200).entries())
    if (!ADVISORY_ID.test(text(alias, `${field}.aliases[${at}]`, 1, 64))) throw new Problem(`${field}.aliases[${at}] is not an advisory id`)
  if ((disposition === 'blocking') !== (verdict === 'blocked')) throw new Problem(`${field} says ${verdict} and ${disposition}`)
  return { advisory: { id, ecosystem, package: pkg, version, fixedVersion, severity, surface, location }, disposition }
}

/**
 * The report in `bytes`, or why it cannot be read. `scanner-input-failure` and `reported-only` reports are read as far as their status (they name no
 * advisory to classify); a `blocked-policy` report is read whole, and checked against itself.
 */
export function readScanReport(bytes: Buffer): ReportRead {
  if (bytes.length > REPORT_MAX_BYTES) return { ok: false, reason: 'report-too-large', detail: 'the report is larger than the limit' }
  try {
    return { ok: true, report: parse(bytes) }
  } catch (error) {
    if (error instanceof Problem) return { ok: false, reason: error.tooLarge ? 'report-too-large' : 'report-invalid', detail: error.message }
    return { ok: false, reason: 'report-invalid', detail: 'the report could not be read' }
  }
}

function parse(bytes: Buffer): ScanReport {
  let value: unknown
  try {
    // `fatal`: bytes that are not UTF-8 are a file that is not a report, not a report with a few `?`
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new Problem('the report is not JSON (or is cut)')
  }
  if (!isRecord(value)) throw new Problem('the report is not an object')
  if (value.schema !== 1) throw new Problem('the report is not of schema 1')
  const status = oneOf(value.status, 'status', STATUSES)
  if (value.exitCode !== EXIT_CODES[status]) throw new Problem('exitCode does not go with status')
  const generatedAt = text(value.generatedAt, 'generatedAt', 20, 40)
  if (!GENERATED_AT.test(generatedAt)) throw new Problem('generatedAt is not a UTC date')
  if (status !== 'blocked-policy') return { status, generatedAt, coverage: [], blocking: [] }

  const coverage = list(value.coverage, 'coverage', REPORT_MAX_COVERAGE).map(readCoverage)
  const findings = list(value.findings, 'findings', REPORT_MAX_FINDINGS).map(readFinding)
  if (!isRecord(value.counts)) throw new Problem('counts is missing: the report cannot be shown whole')
  const counts = { total: count(value.counts.total, 'counts.total'), blocking: count(value.counts.blocking, 'counts.blocking') }
  const blocking = findings.filter((finding) => finding.disposition === 'blocking').map((finding) => finding.advisory)
  if (counts.total !== findings.length || counts.blocking !== blocking.length) throw new Problem('the counts do not match the findings: the report was cut')
  if (blocking.length === 0) throw new Problem('the report is blocked-policy and holds no blocking advisory')
  if (blocking.length > REPORT_MAX_BLOCKING) throw new Problem(`the report holds more than ${REPORT_MAX_BLOCKING} blocking advisories`, true)
  if (coverage.some((entry) => entry.status !== 'scanned')) throw new Problem('the report is blocked-policy while a lockfile or a module was not scanned')
  const covered = new Set(coverage.map((entry) => `${entry.ecosystem}\n${entry.location}`))
  for (const advisory of blocking) if (!covered.has(`${advisory.ecosystem}\n${advisory.location}`)) throw new Problem('a blocking advisory names a directory that no scanned lockfile or module covers')
  return { status, generatedAt, coverage, blocking }
}
