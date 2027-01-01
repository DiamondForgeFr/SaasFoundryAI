import { resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../../..')
export const SECURITY_DIR = resolve(ROOT, 'scaffolds/shared/security')

/** A finding as the scanners' output becomes it, before the policy: the policy module's own names (`fixed`, `summary`). */
export interface Finding {
  id: string
  aliases: string[]
  ecosystem: string
  package: string
  version?: string
  fixed?: string
  fixAvailable?: boolean
  severity: string
  summary: string
  published?: string
  url?: string
  scope: string
  location: string
  reachability?: string
  paths?: string[]
  disposition?: string
  why?: string
  review?: { reason: string; expires: string }
  reviewExpired?: { reason: string; expires: string }
}

/** A finding as the report holds it: the names MoltenTerm's reader takes (`fixedVersion`, `title`, `surface`, `verdict`) beside the scan's own. */
export interface ReportFinding {
  id: string
  aliases: string[]
  ecosystem: string
  package: string
  version?: string
  fixedVersion?: string
  severity: string
  title?: string
  surface: string
  published?: string
  verdict: string
  disposition: string
  why: string
  scope: string
  location: string
  url?: string
  reachability?: string
  paths?: string[]
  review?: { reason: string; expires: string }
  reviewExpired?: { reason: string; expires: string }
}

export interface Policy {
  version: 1
  scanners: { npm?: string; govulncheck?: string }
  failOn: string
  documentation: string[]
  exclude: string[]
  reviewed: Array<{ advisory: string; reason: string; expires: string }>
}

export interface Report {
  schema: number
  status: string
  exitCode: number
  generatedAt: string
  tools: Record<string, string>
  policy: { file: string; failOn: string; reviewed: number }
  coverage: Array<{ ecosystem: string; scanner: string; location: string; file: string; workspaces?: string[]; status: string; code?: string }>
  counts: { total: number; blocking: number; reviewed: number; reported: number }
  findings: ReportFinding[]
  reasons: string[]
  notes: string[]
  raw?: Array<{ scanner: string; location: string; file: string }>
}

export interface RunnerResult {
  code: number | null
  signal?: string | null
  stdout: string
  stderr: string
  error?: string
}

export type Runner = (command: string, args: string[], options: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number }) => Promise<RunnerResult>

export interface PolicyModule {
  EXIT_CODES: Record<string, number>
  REVIEW_LIMIT_DAYS: number
  STATUS: { PASS: string; BLOCKED: string; INPUT_FAILURE: string }
  SURFACES: Record<string, string>
  ScanInputError: new (code: string, message: string) => Error & { code: string }
  buildReport: (input: { policy: Policy; coverage: unknown[]; failures: Array<{ code: string; message: string }>; findings: Finding[]; tools: Record<string, string>; now?: Date }) => Report
  cleanLine: (text: unknown, limit?: number) => string
  createRedactor: (options?: { roots?: string[]; env?: Record<string, string | undefined> }) => (text: unknown) => string
  evaluatePolicy: (findings: Finding[], policy: Policy, now?: Date, options?: { complete?: boolean }) => { findings: Finding[]; counts: Report['counts']; reasons: string[]; notes: string[] }
  fixedFromRange: (range: unknown) => string | undefined
  lockfileWorkspaces: (lock: unknown) => string[]
  normalizeAdvisoryId: (id: unknown) => string
  normalizeGovulncheck: (input: { output: string; location: string; policy: Policy; expectedVersion?: string }) => Finding[]
  normalizeNpmAudit: (input: { output: string; lock: unknown; lockRoot: string; policy: Policy }) => { findings: Finding[]; packages: number }
  parseJsonStream: (text: string) => Array<Record<string, unknown>>
  pinMatches: (pin: unknown, installed: unknown) => boolean
  toReportFinding: (finding: Finding) => ReportFinding
  validatePolicy: (raw: unknown) => Policy
}

export interface RawOutput {
  name: string
  scanner: string
  location: string
  text: string
}

export interface ScanModule {
  POLICY_FILE: string
  discover: (root: string, policy: Policy) => { npmRoots: string[]; goModules: string[]; manifests: string[]; unreadable: string[] }
  formatMarkdown: (report: Report) => string
  formatSummary: (report: Report) => string
  main: (argv: string[], io?: { out?: (text: string) => void; err?: (text: string) => void; runner?: Runner; env?: Record<string, string | undefined>; now?: Date }) => Promise<number>
  parseArguments: (argv: string[]) => { root?: string; json?: boolean; out?: string; help?: boolean; error?: string }
  prepareOutDirectory: (directory: string) => string
  runScan: (options: { root?: string; now?: Date; env?: Record<string, string | undefined>; runner?: Runner; log?: (line: string) => void }) => Promise<{ report: Report; raw: RawOutput[] }>
  writeFailureReport: (outDirectory: string, reason: string) => void
  writeReportFiles: (directory: string, report: Report, raw: RawOutput[]) => Report
}

export const policyModule = require(resolve(SECURITY_DIR, 'dependency-policy.cjs')) as PolicyModule
export const scanModule = require(resolve(SECURITY_DIR, 'dependency-scan.cjs')) as ScanModule

export const defaultPolicy = (overrides: Partial<Policy> = {}): Policy => ({
  version: 1,
  scanners: { npm: '11.21.3', govulncheck: 'v1.10.0' },
  failOn: 'high',
  documentation: [],
  exclude: [],
  reviewed: [],
  ...overrides
})

/**
 * A monorepo lockfile (version 3): a root with one development dependency, a web workspace with runtime dependencies (one of
 * them pulling a nested transitive one), and a docs workspace.
 */
export const monorepoLock = {
  name: 'root',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': { name: 'root', workspaces: ['apps/web', 'docs'], devDependencies: { minimist: '0.0.8', 'dev-tool': '1.0.0' } },
    'apps/web': { name: 'web', dependencies: { lodash: '4.17.20', wrapper: '1.0.0' }, optionalDependencies: { 'native-extra': '1.0.0' } },
    docs: { name: 'docs', dependencies: { marked: '0.3.5' } },
    'node_modules/web': { resolved: 'apps/web', link: true },
    'node_modules/docs': { resolved: 'docs', link: true },
    'node_modules/lodash': { version: '4.17.20' },
    'node_modules/wrapper': { version: '1.0.0', dependencies: { inner: '2.0.0' } },
    'node_modules/wrapper/node_modules/inner': { version: '2.0.0' },
    'node_modules/inner': { version: '1.0.0', dev: true },
    'node_modules/native-extra': { version: '1.0.0', optional: true },
    'node_modules/marked': { version: '0.3.5' },
    'node_modules/minimist': { version: '0.0.8', dev: true },
    'node_modules/dev-tool': { version: '1.0.0', dev: true, dependencies: { 'dev-dep': '1.0.0' } },
    'node_modules/dev-dep': { version: '1.0.0', dev: true }
  }
}

interface AuditAdvisory {
  source: number
  url?: string
  title: string
  severity: string
  range: string
}

export function auditVulnerability(name: string, advisories: AuditAdvisory[], nodes: string[], fixAvailable: unknown = false) {
  return {
    name,
    severity: advisories.map((advisory) => advisory.severity)[0],
    isDirect: true,
    via: advisories.map((advisory) => ({ ...advisory, name, dependency: name })),
    effects: [],
    range: advisories[0]?.range,
    nodes,
    fixAvailable
  }
}

/** The JSON `npm audit --json` prints for a report of version 2. */
export function auditReport(vulnerabilities: Record<string, unknown> = {}): string {
  return JSON.stringify({ auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: { total: Object.keys(vulnerabilities).length } } })
}

export const LODASH_HIGH: AuditAdvisory = {
  source: 1106913,
  url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm',
  title: 'Command Injection in lodash',
  severity: 'high',
  range: '<4.17.21'
}

export const LODASH_MODERATE: AuditAdvisory = {
  source: 1108258,
  url: 'https://github.com/advisories/GHSA-29mw-wpgm-hmr9',
  title: 'Regular Expression Denial of Service (ReDoS) in lodash',
  severity: 'moderate',
  range: '>=4.0.0 <4.17.21'
}

export const MARKED_HIGH: AuditAdvisory = {
  source: 1093522,
  url: 'https://github.com/advisories/GHSA-x5pg-88wf-qq4p',
  title: 'Regular Expression Denial of Service in marked',
  severity: 'high',
  range: '<0.3.9'
}

export const MINIMIST_CRITICAL: AuditAdvisory = {
  source: 1097677,
  url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h',
  title: 'Prototype Pollution in minimist',
  severity: 'critical',
  range: '<0.2.4'
}

/** The lines of a `govulncheck -json` run, as the scanner prints them: pretty printed objects one after the other. */
export function govulncheckStream(options: { version?: string; osvs?: Array<Record<string, unknown>>; findings?: Array<Record<string, unknown>> } = {}): string {
  const { version = 'v1.10.0', osvs = [], findings = [] } = options
  const messages: Array<Record<string, unknown>> = [
    { config: { protocol_version: 'v1.0.0', scanner_name: 'govulncheck', scanner_version: version, db: 'https://vuln.go.dev', go_version: 'go1.27.1', scan_level: 'symbol', scan_mode: 'source' } },
    { progress: { message: 'Scanning your code and 12 packages across 2 dependent modules for known vulnerabilities...' } },
    ...osvs.map((osv) => ({ osv })),
    ...findings.map((finding) => ({ finding }))
  ]
  return messages.map((message) => JSON.stringify(message, null, 2)).join('\n')
}

export const TEXT_OSV = {
  id: 'GO-2021-0113',
  aliases: ['CVE-2021-38561', 'GHSA-ppp9-7jff-5vj2'],
  summary: 'Out-of-bounds read in golang.org/x/text/language',
  details: 'Some `{braces}` and "quotes" in the details must not confuse the stream splitter.',
  database_specific: { url: 'https://pkg.go.dev/vuln/GO-2021-0113' }
}

/** The same advisory with the day the Go vulnerability database published it: an RFC 3339 moment, as `govulncheck -json` prints it. */
export const PUBLISHED_TEXT_OSV = { ...TEXT_OSV, published: '2021-10-06T17:51:21Z' }

export const calledFinding = {
  osv: 'GO-2021-0113',
  fixed_version: 'v0.3.7',
  trace: [
    { module: 'golang.org/x/text', version: 'v0.3.5', package: 'golang.org/x/text/language', function: 'Parse' },
    { module: 'example.com/app', package: 'example.com/app', function: 'main' }
  ]
}

export const importedFinding = {
  osv: 'GO-2022-1059',
  fixed_version: 'v0.3.8',
  trace: [{ module: 'golang.org/x/text', version: 'v0.3.5', package: 'golang.org/x/text/language' }]
}

export const requiredFinding = {
  osv: 'GO-2026-5970',
  fixed_version: 'v0.39.0',
  trace: [{ module: 'golang.org/x/text', version: 'v0.3.5' }]
}

export const importedOsv = { id: 'GO-2022-1059', aliases: ['CVE-2022-32149'], summary: 'Denial of service via crafted Accept-Language header' }
export const requiredOsv = { id: 'GO-2026-5970', aliases: [], summary: 'Infinite loop on invalid input in golang.org/x/text' }
