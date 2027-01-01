'use strict'

/**
 * Dependency security policy: what blocks a pull request, what is only reported, and how the output of a native scanner
 * (npm audit, govulncheck) becomes findings.
 *
 * Everything here is a pure function: no file, process or network access. The scan script (dependency-scan.cjs) runs the
 * scanners and hands their output to this module, so each rule is tested on its own with canned output.
 *
 * The policy file is security/dependencies.json of the project. Its format (version 1):
 *
 *   {
 *     "version": 1,
 *     "scanners": { "npm": "11.21.3", "govulncheck": "v1.10.0" },   the pinned versions the scan runs
 *     "failOn": "high",                                              the lowest severity that blocks: low, moderate, high, critical
 *     "documentation": [],                                           directories whose dependencies only serve the documentation
 *     "exclude": [],                                                 directories where the scan looks for no lockfile and no go.mod
 *                                                                    (an npm workspace that a lockfile lists is audited with it, wherever it is)
 *     "reviewed": [ { "advisory": "GHSA-xxxx-xxxx-xxxx", "reason": "why it is accepted", "expires": "2027-01-31" } ]
 *   }
 *
 * What blocks: a finding of at least `failOn` severity in a dependency that ships with the project (a runtime dependency).
 * What is reported without failing: a development-only finding, a documentation-only finding, a finding below `failOn`, a Go
 * vulnerability that is imported but never called, and a finding the policy records as reviewed until its expiry date.
 */

const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical']
const FAIL_ON = ['low', 'moderate', 'high', 'critical']
const SEVERITY_ALIASES = { critical: 'critical', high: 'high', moderate: 'moderate', medium: 'moderate', low: 'low', info: 'info', informational: 'info', none: 'info' }

/**
 * The verdict of a scan and the exit code that goes with it. The values are the ones of the moltenterm report (schema 1), which
 * MoltenTerm's own scan writes and its reader falls back on: `blocked-policy` names the blocking findings of a report that marks
 * none of them, and `scanner-input-failure` says the scan could not run.
 */
const STATUS = { PASS: 'reported-only', BLOCKED: 'blocked-policy', INPUT_FAILURE: 'scanner-input-failure' }
const EXIT_CODES = { [STATUS.PASS]: 0, [STATUS.BLOCKED]: 1, [STATUS.INPUT_FAILURE]: 2 }

const POLICY_KEYS = ['version', 'scanners', 'failOn', 'documentation', 'exclude', 'reviewed']
const SCANNER_KEYS = ['npm', 'govulncheck']
const REVIEW_KEYS = ['advisory', 'reason', 'expires']
const NPM_PIN = /^\d+(?:\.\d+){0,2}$/
const GOVULNCHECK_PIN = /^v\d+\.\d+\.\d+$/
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const MAX_REASON = 300
const EXPIRY_WARNING_DAYS = 14
/** How far ahead a review may expire (#1526). A longer one is noted, never refused: a project's policy may already hold one. */
const REVIEW_LIMIT_DAYS = 90
const DAY_MS = 24 * 60 * 60 * 1000

/** A scan that could not give a verdict: the exit code 2, never 0. `code` is a stable name for the cause. */
class ScanInputError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ScanInputError'
    this.code = code
  }
}

/** The one spelling of an advisory id: GHSA ids with a lower case body, the others upper case. Empty when it is no plain id. */
function normalizeAdvisoryId(id) {
  const text = typeof id === 'string' ? id.trim() : ''
  if (text.length === 0 || text.length > 64 || !ID_PATTERN.test(text)) return ''
  return /^ghsa-/i.test(text) ? `GHSA-${text.slice(5).toLowerCase()}` : text.toUpperCase()
}

function normalizeSeverity(value) {
  return (
    SEVERITY_ALIASES[
      String(value ?? '')
        .toLowerCase()
        .trim()
    ] ?? 'unknown'
  )
}

/** A severity ranks from info (0) to critical (4); an unknown one ranks as the highest, since it cannot be shown to be low. */
function severityRank(severity) {
  const rank = SEVERITIES.indexOf(severity)
  return rank === -1 ? SEVERITIES.length : rank
}

/** The project-relative form of a directory: forward slashes, no leading `./`, no trailing slash; undefined when it leaves the project. */
function normalizeRelativeDirectory(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\\') || value.includes('\0')) return undefined
  if (/^(?:[A-Za-z]:|\/)/.test(value.trim())) return undefined
  const parts = []
  for (const part of value.trim().split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') return undefined
    parts.push(part)
  }
  return parts.length === 0 ? undefined : parts.join('/')
}

/** `dir` is `base` or sits under it; both are project-relative. */
function isInside(dir, base) {
  return dir === base || dir.startsWith(`${base}/`)
}

function isCalendarDate(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false
  const date = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text
}

/** The day (`YYYY-MM-DD`, UTC) of a date or an RFC 3339 moment an advisory database gives; undefined for any other text. */
function advisoryDay(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (isCalendarDate(text)) return text
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) return undefined
  const moment = new Date(text)
  return Number.isNaN(moment.getTime()) ? undefined : moment.toISOString().slice(0, 10)
}

/**
 * Check the content of security/dependencies.json and return it with its paths and advisory ids normalised. Throws a
 * ScanInputError (`policy-invalid`) naming every problem at once: a typo in a key must never be ignored silently, since the
 * policy is what decides whether a pull request may merge.
 */
function validatePolicy(raw) {
  const problems = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new ScanInputError('policy-invalid', 'the policy must be a JSON object')
  for (const key of Object.keys(raw)) if (!POLICY_KEYS.includes(key)) problems.push(`unknown key "${key}"`)
  if (raw.version !== 1) problems.push('"version" must be 1')

  const scanners = {}
  const scannersInput = raw.scanners ?? {}
  if (scannersInput === null || typeof scannersInput !== 'object' || Array.isArray(scannersInput)) {
    problems.push('"scanners" must be an object')
  } else {
    for (const key of Object.keys(scannersInput)) if (!SCANNER_KEYS.includes(key)) problems.push(`unknown scanner "${key}"`)
    if (scannersInput.npm !== undefined) {
      if (typeof scannersInput.npm === 'string' && NPM_PIN.test(scannersInput.npm)) scanners.npm = scannersInput.npm
      else problems.push('"scanners.npm" must be a version such as "11.21.3" (or "11" for any 11.x)')
    }
    if (scannersInput.govulncheck !== undefined) {
      if (typeof scannersInput.govulncheck === 'string' && GOVULNCHECK_PIN.test(scannersInput.govulncheck)) scanners.govulncheck = scannersInput.govulncheck
      else problems.push('"scanners.govulncheck" must be an exact version such as "v1.10.0"')
    }
  }

  const failOn = raw.failOn ?? 'high'
  if (!FAIL_ON.includes(failOn)) problems.push(`"failOn" must be one of ${FAIL_ON.join(', ')}`)

  const directories = (name) => {
    const value = raw[name] ?? []
    if (!Array.isArray(value)) {
      problems.push(`"${name}" must be an array of project directories`)
      return []
    }
    const normalized = []
    value.forEach((entry, index) => {
      const directory = normalizeRelativeDirectory(entry)
      if (directory) normalized.push(directory)
      else problems.push(`"${name}[${index}]" must be a directory inside the project, relative and without "..": got ${JSON.stringify(typeof entry === 'string' ? entry.slice(0, 80) : entry)}`)
    })
    return [...new Set(normalized)].sort()
  }
  const documentation = directories('documentation')
  const exclude = directories('exclude')

  const reviewed = []
  const reviewedInput = raw.reviewed ?? []
  if (!Array.isArray(reviewedInput)) {
    problems.push('"reviewed" must be an array')
  } else {
    const seen = new Set()
    reviewedInput.forEach((entry, index) => {
      const label = `reviewed[${index}]`
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        problems.push(`${label} must be an object with advisory, reason and expires`)
        return
      }
      for (const key of Object.keys(entry)) if (!REVIEW_KEYS.includes(key)) problems.push(`${label} has an unknown key "${key}"`)
      const advisory = normalizeAdvisoryId(entry.advisory)
      if (!advisory) problems.push(`${label}.advisory must be an advisory id such as GHSA-xxxx-xxxx-xxxx, CVE-2026-0001 or GO-2026-0001`)
      else if (seen.has(advisory)) problems.push(`${label}.advisory ${advisory} is reviewed twice`)
      else seen.add(advisory)
      const reason = typeof entry.reason === 'string' ? entry.reason.trim() : ''
      if (!reason) problems.push(`${label}.reason must say why the finding is accepted`)
      else if (reason.length > MAX_REASON) problems.push(`${label}.reason must stay under ${MAX_REASON} characters`)
      if (!isCalendarDate(entry.expires)) problems.push(`${label}.expires must be a calendar date such as 2027-01-31`)
      if (advisory && reason && reason.length <= MAX_REASON && isCalendarDate(entry.expires)) reviewed.push({ advisory, reason, expires: entry.expires })
    })
  }

  if (problems.length > 0) throw new ScanInputError('policy-invalid', `security/dependencies.json is not valid: ${problems.join('; ')}`)
  return { version: 1, scanners, failOn, documentation, exclude, reviewed }
}

/** Does a pinned version cover the installed one? A pin of fewer segments ("11") covers every version that starts with it. */
function pinMatches(pin, installed) {
  const version = String(installed ?? '')
    .trim()
    .replace(/^v/, '')
  const wanted = String(pin ?? '')
    .trim()
    .replace(/^v/, '')
  if (!wanted || !version) return false
  return version === wanted || version.startsWith(`${wanted}.`)
}

// Text from a scanner or an advisory database is data, never trusted for what it prints: it is cleaned and bounded before it
// reaches a report, and anything that looks like a machine path, an environment value or a token is removed.

// A whole word of the name, so that GIT_AUTHOR_NAME is not taken for an AUTH secret
const SECRET_NAME = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|API_?KEY|AUTH|AUTHORIZATION|PRIVATE|COOKIE|PAT)(?:_|$)/i
/** The first directory of an absolute path of a machine: what a leaked path starts with, as opposed to a route such as /api/proxy. */
const MACHINE_ROOTS = 'tmp|home|Users|var|etc|usr|opt|root|private|mnt|srv|proc|run|snap|nix|Volumes|github|__w|builds|workspaces?|cygdrive'
const TOKEN_PATTERNS = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g
]

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Build the function that makes a text safe to print or to write into a report: the project root becomes `.`, every other
 * absolute path becomes `[path]`, the value of a secret-looking environment variable and every token or credential become
 * `***`. `roots` are the project directory as the scan knows it (resolved and real path).
 */
function createRedactor({ roots = [], env = {} } = {}) {
  const secretValues = [
    ...new Set(
      Object.entries(env)
        .filter(([name, value]) => SECRET_NAME.test(name) && typeof value === 'string' && value.trim().length >= 6)
        .map(([, value]) => value.trim())
    )
  ].sort((a, b) => b.length - a.length)
  const rootPaths = [...new Set(roots.filter((root) => typeof root === 'string' && root.length > 1).map((root) => root.replace(/[\\/]+$/, '')))].sort((a, b) => b.length - a.length)

  return function redact(input) {
    let text = String(input ?? '')
    for (const value of secretValues) text = text.split(value).join('***')
    for (const pattern of TOKEN_PATTERNS) text = text.replace(pattern, '***')
    text = text
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:'"]+(?::[^\s/@'"]*)?@/gi, '$1***@')
      .replace(/(_auth(?:Token)?|_password|:_authToken)=\S+/gi, '$1=***')
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 ***')
      .replace(/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY)[A-Za-z0-9_]*)=[^\s'"]+/gi, '$1=***')
    for (const root of rootPaths) {
      const escaped = escapeRegExp(root)
      text = text.replace(new RegExp(`${escaped}[\\\\/]+`, 'g'), '').replace(new RegExp(`${escaped}(?![\\w.-])`, 'g'), '.')
    }
    return text
      .replace(/file:\/\/[^\s'"`<>]*/gi, '[path]')
      .replace(/\b[A-Za-z]:(?:\\\\|\\|\/)[^\s'"`<>]*/g, '[path]')
      .replace(/(?<![\w.:/~@-])~[\\/][^\s'"`<>]*/g, '[path]')
      .replace(new RegExp(`(?<![\\w.:/~@%+-])\\/(?:${MACHINE_ROOTS})(?![\\w.-])[^\\s'"\`<>()[\\]{},;|]*`, 'g'), '[path]')
  }
}

/** One short line: control characters, markup and backticks removed, whitespace collapsed, bounded. */
function cleanLine(text, limit = 160) {
  const line = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/[`<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const characters = [...line]
  return characters.length > limit ? `${characters.slice(0, limit).join('').trim()}…` : line
}

const stripV = (version) => (typeof version === 'string' ? version.replace(/^v/, '') : undefined)

// ---------------------------------------------------------------------------------------------------------------------
// npm
// ---------------------------------------------------------------------------------------------------------------------

/** A workspace pattern of package.json (`apps/*`, `packages/**`) as a test on a lockfile directory. */
function workspacePatternTest(pattern) {
  const normalized = pattern.trim().replace(/^\.\//, '').replace(/\/+$/, '')
  const source = normalized
    .split('/')
    .map((segment) => (segment === '**' ? '.*' : segment.split('*').map(escapeRegExp).join('[^/]*')))
    .join('/')
  const test = new RegExp(`^${source}$`)
  return (directory) => test.test(directory)
}

/**
 * The directories of the npm workspaces a lockfile lists. A lockfile lists more than workspaces under its `packages`: a `file:`
 * dependency is there too (`../shared`, `vendor/lib`), linked like a workspace. A directory is a workspace only when it sits inside the
 * lockfile root and a workspace pattern of the root declares it, so `npm audit --workspaces` is never asked for workspaces the project
 * does not have (npm answers "No workspaces found!").
 */
function lockfileWorkspaces(lock) {
  const declared = lock.packages?.['']?.workspaces
  const patterns = (Array.isArray(declared) ? declared : Array.isArray(declared?.packages) ? declared.packages : []).filter((pattern) => typeof pattern === 'string' && pattern.trim() !== '')
  const included = patterns.filter((pattern) => !pattern.startsWith('!')).map(workspacePatternTest)
  const excluded = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => workspacePatternTest(pattern.slice(1)))
  if (included.length === 0) return []
  return Object.keys(lock.packages ?? {})
    .filter((key) => key !== '' && !key.includes('node_modules/') && !key.startsWith('../') && !key.startsWith('/') && !/^[A-Za-z]:/.test(key))
    .filter((key) => included.some((test) => test(key)) && !excluded.some((test) => test(key)))
    .sort()
}

/** The production edges of a lockfile entry: dependencies, optional dependencies and the peers npm installs. */
function productionEdges(entry) {
  const names = new Set([...Object.keys(entry.dependencies ?? {}), ...Object.keys(entry.optionalDependencies ?? {})])
  for (const name of Object.keys(entry.peerDependencies ?? {})) if (entry.peerDependenciesMeta?.[name]?.optional !== true) names.add(name)
  return names
}

/** Where `name` resolves from the package at `fromPath`: the nearest node_modules directory up the tree, like Node and npm do. */
function resolveDependency(packages, fromPath, name) {
  let base = fromPath
  for (;;) {
    const candidate = `${base ? `${base}/` : ''}node_modules/${name}`
    if (packages[candidate]) return candidate
    if (base === '') return undefined
    const index = base.lastIndexOf('node_modules/')
    base = index <= 0 ? '' : base.slice(0, index - 1)
  }
}

/** Every lockfile path reachable from a workspace (or the root, `''`) through production edges only. */
function reachableFrom(packages, start) {
  const seen = new Set()
  const queue = [start]
  while (queue.length > 0) {
    const current = queue.pop()
    const entry = packages[current]
    if (!entry) continue
    for (const name of productionEdges(entry)) {
      const found = resolveDependency(packages, current, name)
      if (!found || seen.has(found)) continue
      seen.add(found)
      const target = packages[found]
      queue.push(target?.link && typeof target.resolved === 'string' ? target.resolved : found)
      if (target?.link && typeof target.resolved === 'string') seen.add(target.resolved)
    }
  }
  return seen
}

/**
 * What an npm lockfile says about where a dependency is used: `runtime` (it ships with the project), `documentation` (it only
 * serves a documentation workspace) or `development` (only development tooling needs it). `lockRoot` is the project-relative
 * directory of the lockfile; the policy's `documentation` directories decide which workspaces serve the documentation.
 */
function createNpmScopeResolver(lock, lockRoot, policy) {
  const packages = lock.packages ?? {}
  const isDocumentation = (workspace) => {
    const directory = [lockRoot === '.' ? '' : lockRoot, workspace].filter(Boolean).join('/')
    return directory !== '' && policy.documentation.some((base) => isInside(directory, base))
  }
  const owners = ['', ...lockfileWorkspaces(lock)].map((workspace) => ({ workspace, documentation: isDocumentation(workspace), reach: reachableFrom(packages, workspace) }))

  return function scopeOf(nodePath) {
    const reachedBy = owners.filter((owner) => owner.reach.has(nodePath))
    if (reachedBy.some((owner) => !owner.documentation)) return 'runtime'
    if (reachedBy.length > 0) return 'documentation'
    // No production edge leads here: the lockfile says so itself when it flags the package as development only. Anything the
    // lockfile cannot place counts as runtime, since the scan must not hide a finding it could not classify.
    return packages[nodePath]?.dev === true ? 'development' : 'runtime'
  }
}

const SCOPE_ORDER = ['runtime', 'documentation', 'development']
const strongestScope = (scopes) => SCOPE_ORDER.find((scope) => scopes.includes(scope)) ?? 'runtime'

/** The first version that fixes an advisory, when its vulnerable range says it ("<4.17.21", ">=4.0.0 <4.17.21"). */
function fixedFromRange(range) {
  const match = /(?:^|\s)<(\d+\.\d+\.\d+[\w.+-]*)\s*$/.exec(String(range ?? ''))
  return match ? match[1] : undefined
}

function advisoryIdsOf(via) {
  const github = /GHSA(?:-[0-9a-z]{4}){3}/i.exec(String(via.url ?? ''))
  const source = via.source !== undefined && via.source !== null ? `NPM-${String(via.source).replace(/[^A-Za-z0-9]/g, '')}` : ''
  const primary = github ? normalizeAdvisoryId(github[0]) : normalizeAdvisoryId(source)
  const aliases = [source].map(normalizeAdvisoryId).filter((id) => id && id !== primary)
  return { id: primary, aliases }
}

/**
 * Turn the JSON of `npm audit --json` (report version 2) into findings, one per advisory, package and installed version, and
 * count the vulnerable packages the report lists. `lock` is the parsed package-lock.json the audit ran against and `lockRoot`
 * its project-relative directory.
 */
function normalizeNpmAudit({ output, lock, lockRoot, policy }) {
  let audit
  try {
    audit = JSON.parse(output)
  } catch {
    throw new ScanInputError('scanner-output', 'npm audit did not print JSON')
  }
  if (audit === null || typeof audit !== 'object' || Array.isArray(audit)) throw new ScanInputError('scanner-output', 'npm audit did not print a JSON report')
  if (audit.error) {
    const code = typeof audit.error.code === 'string' && /^E[A-Z0-9_]+$/.test(audit.error.code) ? ` (${audit.error.code})` : ''
    const detail = cleanLine(audit.error.summary || audit.message || 'no detail', 160)
    throw new ScanInputError('scanner-failed', `npm audit failed${code}: ${detail}`)
  }
  if (audit.auditReportVersion !== 2 || audit.vulnerabilities === null || typeof audit.vulnerabilities !== 'object') {
    throw new ScanInputError(
      'scanner-output',
      audit.message ? `npm audit reported: ${cleanLine(audit.message, 160)}` : 'npm audit printed a report this scan does not read (expected auditReportVersion 2)'
    )
  }

  const scopeOf = createNpmScopeResolver(lock, lockRoot, policy)
  const packages = lock.packages ?? {}
  const findings = []
  for (const [name, vulnerability] of Object.entries(audit.vulnerabilities)) {
    const nodes = Array.isArray(vulnerability.nodes) ? vulnerability.nodes.filter((node) => typeof node === 'string') : []
    const byVersion = new Map()
    for (const node of nodes) {
      const version = typeof packages[node]?.version === 'string' ? packages[node].version : ''
      if (!byVersion.has(version)) byVersion.set(version, [])
      byVersion.get(version).push(node)
    }
    if (byVersion.size === 0) byVersion.set('', [])
    const packageFix = vulnerability.fixAvailable && typeof vulnerability.fixAvailable === 'object' && vulnerability.fixAvailable.name === name ? stripV(vulnerability.fixAvailable.version) : undefined
    // npm can have a fix it names no version of this package for: a transitive one, fixed by a parent or by the lockfile
    const fixAvailable = vulnerability.fixAvailable ? true : undefined

    for (const via of Array.isArray(vulnerability.via) ? vulnerability.via : []) {
      if (via === null || typeof via !== 'object') continue // a package that is only vulnerable through another one: the finding is on that one
      const { id, aliases } = advisoryIdsOf(via)
      if (!id) continue
      for (const [version, versionNodes] of byVersion) {
        findings.push({
          id,
          aliases,
          ecosystem: 'npm',
          package: name,
          version: version || undefined,
          fixed: fixedFromRange(via.range) ?? packageFix,
          fixAvailable,
          severity: normalizeSeverity(via.severity ?? vulnerability.severity),
          summary: cleanLine(via.title ?? ''),
          url: typeof via.url === 'string' && via.url.startsWith('https://') ? via.url : undefined,
          scope: strongestScope(versionNodes.length > 0 ? versionNodes.map(scopeOf) : ['runtime']),
          location: lockRoot,
          paths: versionNodes.slice(0, 5)
        })
      }
    }
  }
  return { findings, packages: Object.keys(audit.vulnerabilities).length }
}

// ---------------------------------------------------------------------------------------------------------------------
// govulncheck
// ---------------------------------------------------------------------------------------------------------------------

/** The JSON values of a stream such as `govulncheck -json` prints: objects one after the other, whatever their layout. */
function parseJsonStream(text) {
  const values = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
    } else if (character === '"') {
      inString = true
    } else if (character === '{') {
      if (depth === 0) start = index
      depth += 1
    } else if (character === '}') {
      depth -= 1
      if (depth < 0) throw new ScanInputError('scanner-output', 'govulncheck printed output that is not a JSON stream')
      if (depth === 0) values.push(JSON.parse(text.slice(start, index + 1)))
    }
  }
  if (depth !== 0 || inString) throw new ScanInputError('scanner-output', 'govulncheck printed a truncated JSON stream')
  return values
}

const GO_LEVELS = ['required', 'imported', 'called']

function goLevel(finding) {
  const frame = Array.isArray(finding.trace) ? finding.trace[0] : undefined
  if (frame?.function) return 'called'
  if (frame?.package) return 'imported'
  return 'required'
}

function osvSeverity(osv) {
  const declared = osv?.database_specific?.severity
  return declared ? normalizeSeverity(declared) : 'unknown'
}

/**
 * Turn the output of `govulncheck -json` into findings, one per vulnerability and module. A vulnerability whose function the
 * project's code calls is `called`; one in a package it only imports, or a module it only requires, is reported by
 * govulncheck but cannot be reached, and the policy does not block on it. `expectedVersion` is the pinned scanner version.
 */
function normalizeGovulncheck({ output, location, policy, expectedVersion }) {
  const messages = parseJsonStream(output)
  const config = messages.find((message) => message && message.config)?.config
  if (!config || config.scanner_name !== 'govulncheck') throw new ScanInputError('scanner-output', 'govulncheck did not start: its output has no configuration message')
  if (expectedVersion && config.scanner_version !== expectedVersion) {
    throw new ScanInputError('scanner-version', `govulncheck ${expectedVersion} is required, but ${cleanLine(config.scanner_version ?? 'another version', 40)} ran`)
  }

  const osvs = new Map(messages.filter((message) => message && message.osv && message.osv.id).map((message) => [message.osv.id, message.osv]))
  const groups = new Map()
  for (const message of messages) {
    const finding = message?.finding
    if (!finding || typeof finding.osv !== 'string') continue
    const frame = Array.isArray(finding.trace) ? finding.trace[0] : undefined
    if (!frame || typeof frame.module !== 'string') continue
    const key = `${finding.osv}\u0000${frame.module}\u0000${frame.version ?? ''}`
    const group = groups.get(key) ?? { osv: finding.osv, frame, fixed: undefined, level: 'required' }
    if (finding.fixed_version && !group.fixed) group.fixed = stripV(finding.fixed_version)
    if (GO_LEVELS.indexOf(goLevel(finding)) > GO_LEVELS.indexOf(group.level)) group.level = goLevel(finding)
    groups.set(key, group)
  }

  const isDocumentation = location !== '.' && policy.documentation.some((base) => isInside(location, base))
  const findings = []
  for (const group of groups.values()) {
    const osv = osvs.get(group.osv)
    const id = normalizeAdvisoryId(group.osv)
    if (!id) continue
    const url = osv?.database_specific?.url
    findings.push({
      id,
      aliases: (Array.isArray(osv?.aliases) ? osv.aliases : []).map(normalizeAdvisoryId).filter((alias) => alias && alias !== id),
      ecosystem: 'go',
      package: group.frame.module,
      version: stripV(group.frame.version),
      fixed: group.fixed,
      severity: osvSeverity(osv),
      summary: cleanLine(osv?.summary ?? ''),
      published: advisoryDay(osv?.published),
      url: typeof url === 'string' && url.startsWith('https://') ? url : undefined,
      scope: isDocumentation ? 'documentation' : 'runtime',
      reachability: group.level,
      location
    })
  }
  return findings
}

// ---------------------------------------------------------------------------------------------------------------------
// The verdict
// ---------------------------------------------------------------------------------------------------------------------

/** Today as an ISO date, in UTC: a review is valid through its expiry date, and blocks again the day after. */
function isoDay(now) {
  return now.toISOString().slice(0, 10)
}

const SCOPE_RANK = { runtime: 0, documentation: 1, development: 2 }
const DISPOSITION_RANK = ['blocking', 'reviewed', 'reported']

/**
 * What the policy says of a finding before any review: whether it blocks, and why or why not. A vulnerability whose severity is
 * unknown (govulncheck gives none) blocks when it is reachable, since it cannot be shown to be below `failOn`.
 */
function classifyFinding(finding, policy) {
  if (finding.scope === 'development') return { blocking: false, why: 'development-only' }
  if (finding.scope === 'documentation') return { blocking: false, why: 'documentation-only' }
  if (finding.ecosystem === 'go' && finding.reachability !== 'called') return { blocking: false, why: 'not-called' }
  if (severityRank(finding.severity) < severityRank(policy.failOn)) return { blocking: false, why: 'below-threshold' }
  return { blocking: true, why: `runtime-${finding.severity}` }
}

/** The packages a review accepts although they can be fixed: at a version the scanner names, or through a fix npm says it has. */
function fixablePackages(evaluated, advisory) {
  const covered = evaluated.filter((finding) => finding.disposition === 'reviewed' && (finding.fixed || finding.fixAvailable) && [finding.id, ...(finding.aliases ?? [])].includes(advisory))
  return [...new Set(covered.map((finding) => `${finding.package}${finding.location === '.' ? '' : ` in ${finding.location}`} (${finding.fixed ? `fixed in ${finding.fixed}` : 'npm has a fix'})`))]
}

/** A few of them by name and the rest by count: a note of the report stays under its length, whatever an advisory reaches. */
function listed(items, limit = 3, room = 700) {
  let shown = items.slice(0, limit)
  while (shown.length > 1 && shown.join(', ').length > room) shown = shown.slice(0, -1)
  return items.length > shown.length ? `${shown.join(', ')} and ${items.length - shown.length} more` : shown.join(', ')
}

/**
 * Apply the policy to the findings: which block, which are reported, which a review accepts. Returns the findings with their
 * `disposition` (`blocking`, `reviewed` or `reported`) and the `why` of it, the counts, the reasons a status needs and the
 * notes about the policy itself (a review nothing needs any more, expired or about to expire, running past the limit, or
 * accepting an advisory that has a fix). A scan that did not run everything (`complete: false`) cannot tell that a review is unused, so it says nothing of it.
 */
function evaluatePolicy(findings, policy, now = new Date(), { complete = true } = {}) {
  const today = isoDay(now)
  const reviews = new Map(policy.reviewed.map((review) => [review.advisory, review]))
  const matched = new Set()
  const reasons = []

  const evaluated = findings.map((finding) => {
    const review = [finding.id, ...(finding.aliases ?? [])].map((id) => reviews.get(id)).find(Boolean)
    if (review) matched.add(review.advisory)
    const accepted = review ? { reason: review.reason, expires: review.expires } : undefined

    const { blocking, why } = classifyFinding(finding, policy)
    if (!blocking) return { ...finding, disposition: 'reported', why, ...(accepted ? { review: accepted } : {}) }
    // A review accepts a blocking finding through its expiry date; the day after, the finding blocks again.
    if (accepted && accepted.expires >= today) return { ...finding, disposition: 'reviewed', why, review: accepted }
    return { ...finding, disposition: 'blocking', why, ...(accepted ? { reviewExpired: accepted } : {}) }
  })

  evaluated.sort(
    (a, b) =>
      DISPOSITION_RANK.indexOf(a.disposition) - DISPOSITION_RANK.indexOf(b.disposition) ||
      severityRank(b.severity) - severityRank(a.severity) ||
      SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] ||
      a.ecosystem.localeCompare(b.ecosystem) ||
      a.location.localeCompare(b.location) ||
      a.package.localeCompare(b.package) ||
      a.id.localeCompare(b.id) ||
      String(a.version).localeCompare(String(b.version))
  )

  for (const finding of evaluated) {
    if (finding.disposition !== 'blocking') continue
    const what = `${finding.severity} ${finding.id} in ${finding.package}${finding.version ? `@${finding.version}` : ''} (${finding.location})`
    const cause = finding.ecosystem === 'go' ? 'called from the project code' : 'a runtime dependency'
    reasons.push(finding.reviewExpired ? `the review of ${finding.id} expired on ${finding.reviewExpired.expires}: ${what} blocks again` : `${what}: ${cause}`)
  }

  const notes = []
  for (const review of policy.reviewed) {
    if (!matched.has(review.advisory)) {
      if (complete) notes.push(`the review of ${review.advisory} matches no finding: remove it from security/dependencies.json`)
    } else if (review.expires < today) notes.push(`the review of ${review.advisory} expired on ${review.expires}`)
    else {
      const ahead = Date.parse(`${review.expires}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)
      if (ahead > REVIEW_LIMIT_DAYS * DAY_MS) notes.push(`the review of ${review.advisory} runs until ${review.expires}, more than ${REVIEW_LIMIT_DAYS} days ahead: shorten it`)
      else if (ahead <= EXPIRY_WARNING_DAYS * DAY_MS) notes.push(`the review of ${review.advisory} expires on ${review.expires}`)
      const fixable = fixablePackages(evaluated, review.advisory)
      // A review is for what cannot be bumped: with a fix, only a bump that breaks the build justifies it, which no scan can tell
      if (fixable.length > 0) notes.push(`the review of ${review.advisory} covers ${listed(fixable)}: bump, unless the bump breaks the build and the reason says so`)
    }
  }

  const counts = {
    total: evaluated.length,
    blocking: evaluated.filter((finding) => finding.disposition === 'blocking').length,
    reviewed: evaluated.filter((finding) => finding.disposition === 'reviewed').length,
    reported: evaluated.filter((finding) => finding.disposition === 'reported').length
  }
  return { findings: evaluated, counts, reasons, notes }
}

/** How far a dependency reaches, in the words of the moltenterm report: what ships, what only a developer's build installs, what only the documentation loads. */
const SURFACES = { runtime: 'shipped-runtime', development: 'developer-build-install', documentation: 'docs-only' }

/**
 * A finding as the report holds it. The fields MoltenTerm's reader takes are named as it names them (`fixedVersion`, `title`,
 * `surface`, `published`, `verdict`: a finding blocks or is only reported, and a reviewed one is reported); the others (`disposition`,
 * `why`, `scope`, `location`, `aliases`, `reachability`, `url`, `paths`, `review`, `reviewExpired`) say more to a person and are
 * ignored by a reader that does not know them. A value that is not known is left out.
 */
function toReportFinding(finding) {
  const entry = {
    ecosystem: finding.ecosystem,
    id: finding.id,
    package: finding.package,
    version: finding.version,
    fixedVersion: finding.fixed,
    severity: finding.severity,
    title: finding.summary || undefined,
    surface: SURFACES[finding.scope],
    published: finding.published,
    verdict: finding.disposition === 'blocking' ? 'blocked' : 'reported',
    disposition: finding.disposition,
    why: finding.why,
    scope: finding.scope,
    location: finding.location,
    aliases: finding.aliases,
    reachability: finding.reachability,
    url: finding.url,
    paths: finding.paths,
    review: finding.review,
    reviewExpired: finding.reviewExpired
  }
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined))
}

/**
 * The result of a scan, the content of the moltenterm report (schema 1): `status`, `exitCode`, `coverage`, `findings` and
 * `reasons`, with the tool versions, the counts and the notes. A scan that could not run part of its work is
 * `scanner-input-failure` (exit 2) whatever it found elsewhere, and is never a pass.
 */
function buildReport({ policy, coverage, failures, findings, tools, now = new Date() }) {
  const verdict = evaluatePolicy(findings, policy, now, { complete: failures.length === 0 })
  const status = failures.length > 0 ? STATUS.INPUT_FAILURE : verdict.counts.blocking > 0 ? STATUS.BLOCKED : STATUS.PASS
  return {
    schema: 1,
    status,
    exitCode: EXIT_CODES[status],
    generatedAt: now.toISOString(),
    tools,
    policy: { file: 'security/dependencies.json', failOn: policy.failOn, reviewed: policy.reviewed.length },
    coverage,
    counts: verdict.counts,
    findings: verdict.findings.map(toReportFinding),
    reasons: [...failures.map((failure) => `${failure.code}: ${failure.message}`), ...verdict.reasons],
    notes: verdict.notes
  }
}

module.exports = {
  EXIT_CODES,
  FAIL_ON,
  REVIEW_LIMIT_DAYS,
  SEVERITIES,
  STATUS,
  SURFACES,
  ScanInputError,
  buildReport,
  cleanLine,
  createRedactor,
  evaluatePolicy,
  fixedFromRange,
  isInside,
  lockfileWorkspaces,
  normalizeAdvisoryId,
  normalizeGovulncheck,
  normalizeNpmAudit,
  normalizeRelativeDirectory,
  parseJsonStream,
  pinMatches,
  toReportFinding,
  validatePolicy
}
