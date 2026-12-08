#!/usr/bin/env node
'use strict'

/**
 * Dependency security scan.
 *
 * Finds the project's ecosystems (every npm lockfile with its workspaces, every Go module), runs each one's native scanner at
 * the version the policy pins (npm audit, govulncheck) and applies the policy of security/dependencies.json:
 * a high or critical finding in a runtime dependency blocks, a development-only or documentation-only finding and a reviewed
 * one (advisory id, reason, expiry date) are reported without failing.
 *
 *   node scripts/saasfoundry/dependency-scan.cjs [--root <directory>] [--json] [--out <directory>]
 *
 * Exit codes: 0 no blocking finding, 1 at least one blocking finding, 2 the scan could not give a verdict (status
 * `scanner-input-failure`: no policy, a lockfile missing, a scanner of another version, the network refused). It is never 0
 * when part of the work did not run.
 *
 * With `--out <directory>` the scan also leaves its report there, whatever the verdict (the directory is created, and must be empty):
 * `report.json` (the moltenterm report, schema 1, validated by dependency-report.schema.json), `report.md` (the same verdict for a
 * person) and `raw/` (the redacted output of each native scanner). A scan that cannot start still writes the report, with the
 * status `scanner-input-failure`. The CI workflow uploads that directory as an artifact.
 *
 * The scan downloads its pinned scanners and sends the package coordinates to the advisory databases (the npm registry, the Go
 * vulnerability database); nothing else leaves the machine. It prints and writes no absolute path, environment value or token.
 *
 * `runScan` returns the whole result as an object (`report`, shaped as the moltenterm report schema 1: status, exitCode,
 * coverage, findings, reasons) and the raw output of each scanner (`raw`); the script prints a summary of it.
 */

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// ---------------------------------------------------------------------------------------------------------------------
// The report of a scan that could not start
//
// These helpers run before the policy module is loaded (it may be the very thing that is missing), so they need nothing from it, and
// nothing defined further down: the text of an error never goes into them, only a reason the caller wrote.
// ---------------------------------------------------------------------------------------------------------------------

/** Write a file so that it exists whole or not at all: a hidden temporary file (an artifact upload skips it), then a rename. */
function writeFileAtomically(file, text) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.tmp`)
  fs.writeFileSync(temporary, text)
  fs.renameSync(temporary, file)
}

/** The system code of an error (`ENOENT`, `MODULE_NOT_FOUND`), or `error`: never its message, which can carry a path. */
function errorCode(error) {
  return error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(error.code) ? error.code : 'error'
}

/** The value of `--out` on a command line, or undefined: read without the parser, which needs the policy module. */
function outDirectoryOf(argv) {
  const index = argv.lastIndexOf('--out')
  const value = index === -1 ? undefined : argv[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

/**
 * Leave a `scanner-input-failure` report (report.json and report.md) in the output directory of a scan that could not run, unless a
 * report is already there. It never throws: the directory may be the reason the scan failed, and the exit code still says 2.
 */
function writeFailureReport(outDirectory, reason) {
  try {
    const directory = path.resolve(outDirectory)
    fs.mkdirSync(directory, { recursive: true })
    if (fs.existsSync(path.join(directory, 'report.json'))) return
    const report = { schema: 1, status: 'scanner-input-failure', exitCode: 2, generatedAt: new Date().toISOString(), tools: { node: process.version }, coverage: [], findings: [], reasons: [reason], notes: [] }
    const markup = /[&<>|`[\]\r\n]/g
    const markdown = ['# Dependency security', '', 'Status: **scanner-input-failure** (exit code 2)', '', 'The scan could not give a verdict.', '', '## Reasons', '', `- ${reason.replace(markup, ' ')}`, ''].join('\n')
    writeFileAtomically(path.join(directory, 'report.md'), markdown)
    writeFileAtomically(path.join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  } catch {
    // the directory cannot be written: the exit code and the log still say what happened
  }
}

/**
 * The policy module is a file of the project like the script: a project can lose or break it. A script that cannot start must say
 * so with the exit code 2 (the scan could not give a verdict), not with the code 1 Node gives an uncaught error, which means "blocked".
 */
function loadPolicyModule() {
  try {
    return require('./dependency-policy.cjs')
  } catch (error) {
    if (require.main !== module) throw error
    const reason = `policy-module: dependency-policy.cjs, which the scan needs beside itself, could not be loaded (${errorCode(error)})`
    process.stderr.write(`Dependency security: scanner-input-failure (exit 2)\n  - ${reason}\n`)
    const outDirectory = outDirectoryOf(process.argv.slice(2))
    if (outDirectory) writeFailureReport(outDirectory, reason)
    process.exit(2)
  }
}

const policyModule = loadPolicyModule()
const { STATUS, ScanInputError, buildReport, cleanLine, createRedactor, isInside, lockfileWorkspaces, normalizeGovulncheck, normalizeNpmAudit, pinMatches, validatePolicy } = policyModule

const POLICY_FILE = 'security/dependencies.json'
const NPM_AUDIT_TIMEOUT_MS = 3 * 60_000
const GO_INSTALL_TIMEOUT_MS = 5 * 60_000
const GOVULNCHECK_TIMEOUT_MS = 10 * 60_000
const VERSION_TIMEOUT_MS = 60_000
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024

/** Directories that hold other projects' files or build output, never the project's own manifests. Hidden directories are skipped too. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'vendor', 'testdata', 'dist', 'coverage'])
const OTHER_LOCKFILES = ['yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock']
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

/**
 * Run a command and collect its output, without a shell: `{ code, signal, stdout, stderr, error }`. `error` is the reason it
 * could not run (a system error code, `timeout` or `output-too-large`), never a message that could carry a path.
 */
function spawnRunner(command, args, { cwd, env, timeoutMs = 10 * 60_000, maxBytes = MAX_OUTPUT_BYTES } = {}) {
  return new Promise((resolve) => {
    const stdout = []
    const stderr = []
    let size = 0
    let reason
    let settled = false
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true })
    const stop = (why) => {
      reason = reason ?? why
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        // the process group already ended
      }
    }
    const timer = setTimeout(() => stop('timeout'), timeoutMs)
    const collect = (chunks) => (chunk) => {
      size += chunk.length
      if (size > maxBytes) stop('output-too-large')
      else chunks.push(chunk)
    }
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), ...result, error: result.error ?? reason })
    }
    child.once('error', (error) => finish({ code: null, signal: null, error: error.code ?? 'spawn-error' }))
    child.once('close', (code, signal) => finish({ code, signal }))
  })
}

const NETWORK_FAILURE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|socket hang up|request to \S+ failed/i

/** An `npm audit` that did not reach the registry: it timed out, or it printed the network error the registry call raised. */
function isTransientAuditFailure(result) {
  if (result.error === 'timeout') return true
  if (result.error || result.signal) return false
  try {
    const body = JSON.parse(result.stdout)
    return Boolean(body && body.error && NETWORK_FAILURE.test(String(body.message ?? '')))
  } catch {
    return false
  }
}

/** Did the command run to its end and exit with one of the codes the caller accepts? */
const ranWith = (result, codes) => !result.error && !result.signal && codes.includes(result.code)

function describeFailure(tool, result) {
  if (result.error) return `${tool} did not finish (${result.error})`
  if (result.signal) return `${tool} was stopped by ${result.signal}`
  return `${tool} exited with code ${result.code}`
}

const locationSlug = (location) => (location === '.' ? 'root' : location.replace(/[^A-Za-z0-9._-]+/g, '-'))
const joinRelative = (...parts) => parts.filter((part) => part && part !== '.').join('/') || '.'

function realpathOrSelf(target) {
  try {
    return fs.realpathSync(target)
  } catch {
    return target
  }
}

/**
 * Every ecosystem of the project: the directories with a package-lock.json (npm roots), with a go.mod (Go modules) and with a
 * package.json (to find the ones no lockfile covers). Symbolic links are not followed, hidden directories, dependency
 * directories and the policy's `exclude` are skipped, and nothing outside the root is read.
 */
function discover(root, policy) {
  const found = { npmRoots: [], goModules: [], manifests: [], foreignLocks: new Map(), unreadable: [] }
  const visit = (relative) => {
    let entries
    try {
      entries = fs.readdirSync(relative === '.' ? root : path.join(root, relative), { withFileTypes: true })
    } catch {
      found.unreadable.push(relative)
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isFile()) {
        if (entry.name === 'package-lock.json') found.npmRoots.push(relative)
        else if (entry.name === 'go.mod') found.goModules.push(relative)
        else if (entry.name === 'package.json') found.manifests.push(relative)
        else if (OTHER_LOCKFILES.includes(entry.name)) found.foreignLocks.set(relative, [...(found.foreignLocks.get(relative) ?? []), entry.name])
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.') || SKIPPED_DIRECTORIES.has(entry.name)) continue
      const child = joinRelative(relative, entry.name)
      if (policy.exclude.some((base) => isInside(child, base))) continue
      visit(child)
    }
  }
  visit('.')
  return found
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** The parsed package-lock.json of an npm root, or a ScanInputError saying why it cannot be read. */
function loadLockfile(root, location) {
  const label = joinRelative(location, 'package-lock.json')
  let lock
  try {
    lock = readJson(path.join(root, location === '.' ? '' : location, 'package-lock.json'))
  } catch {
    throw new ScanInputError('lockfile-invalid', `${label} is not valid JSON`)
  }
  if (lock === null || typeof lock !== 'object' || typeof lock.lockfileVersion !== 'number' || lock.lockfileVersion < 2 || lock.packages === null || typeof lock.packages !== 'object') {
    throw new ScanInputError('lockfile-unsupported', `${label} has no "packages" map (lockfileVersion 2 or 3 is required): regenerate it with npm 7 or later`)
  }
  return lock
}

function hasDependencies(manifest) {
  return DEPENDENCY_FIELDS.some((field) => manifest && typeof manifest[field] === 'object' && manifest[field] !== null && Object.keys(manifest[field]).length > 0)
}

/**
 * Run the scan on a project.
 *
 * @param {object} options
 * @param {string} [options.root] the project directory (default: the current one)
 * @param {Date} [options.now] the clock, for the review expiry dates
 * @param {NodeJS.ProcessEnv} [options.env] the environment the scanners run with
 * @param {Function} [options.runner] runs a command (see spawnRunner); tests give a fake one
 * @param {Function} [options.log] receives one progress line at a time
 * @returns {Promise<{ report: object, raw: Array<{ name: string, scanner: string, location: string, text: string }> }>}
 */
async function runScan({ root = process.cwd(), now = new Date(), env = process.env, runner = spawnRunner, log = () => {} } = {}) {
  const rootPath = path.resolve(root)
  const redact = createRedactor({ roots: [rootPath, realpathOrSelf(rootPath)], env })
  const failures = []
  const coverage = []
  const findings = []
  const raw = []
  const tools = { node: process.version }
  let policy
  let toolsDirectory

  const fail = (code, message) => failures.push({ code, message: cleanLine(redact(message), 300) })
  const failFrom = (error, fallbackCode = 'scanner-failed') => fail(error instanceof ScanInputError ? error.code : fallbackCode, error instanceof Error ? error.message : String(error))
  const run = (command, args, options) => runner(command, args, { env, ...options })

  try {
    try {
      policy = validatePolicy(readJson(path.join(rootPath, POLICY_FILE)))
    } catch (error) {
      if (error instanceof ScanInputError) failFrom(error)
      else if (error && error.code === 'ENOENT') fail('policy-missing', `${POLICY_FILE} does not exist: the scan has no policy to apply`)
      else fail('policy-invalid', `${POLICY_FILE} is not valid JSON`)
    }

    if (policy) {
      const found = discover(rootPath, policy)
      for (const directory of found.unreadable) fail('discovery-failed', `the directory ${directory} could not be read`)
      if (found.npmRoots.length === 0 && found.goModules.length === 0) fail('no-ecosystem', 'no package-lock.json and no go.mod found: there is nothing to scan')

      // npm: one audit per lockfile, workspaces included.
      const locks = new Map()
      const npmEntries = []
      for (const location of found.npmRoots) {
        const entry = { ecosystem: 'npm', scanner: 'npm-audit', location, file: joinRelative(location, 'package-lock.json'), workspaces: [], status: 'failed' }
        coverage.push(entry)
        npmEntries.push(entry)
        try {
          const lock = loadLockfile(rootPath, location)
          locks.set(location, lock)
          entry.workspaces = lockfileWorkspaces(lock).map((workspace) => joinRelative(location, workspace))
        } catch (error) {
          failFrom(error)
          entry.code = error instanceof ScanInputError ? error.code : 'lockfile-invalid'
        }
      }

      let npmReady = false
      if (npmEntries.length > 0) {
        if (!policy.scanners.npm) {
          fail('policy-invalid', `${POLICY_FILE} must pin "scanners.npm": a package-lock.json is present`)
        } else {
          const version = await run('npm', ['--version'], { cwd: rootPath, timeoutMs: VERSION_TIMEOUT_MS })
          if (!ranWith(version, [0])) {
            fail('scanner-failed', `npm could not run: ${describeFailure('npm', version)}`)
          } else {
            tools.npm = cleanLine(version.stdout, 40)
            if (pinMatches(policy.scanners.npm, tools.npm)) npmReady = true
            else fail('scanner-version', `npm ${policy.scanners.npm} is required, found ${tools.npm}: install the pinned npm before the scan`)
          }
        }
      }

      for (const entry of npmEntries) {
        const lock = locks.get(entry.location)
        if (!npmReady || !lock) {
          entry.code ??= 'scanner-not-run'
          continue
        }
        log(`npm audit: ${entry.location} (${entry.file}${entry.workspaces.length > 0 ? `, ${entry.workspaces.length} workspaces` : ''})`)
        const args = ['audit', '--json', '--include=dev', '--include=optional', '--include=peer', ...(entry.workspaces.length > 0 ? ['--workspaces', '--include-workspace-root'] : [])]
        const auditOptions = { cwd: path.join(rootPath, entry.location === '.' ? '' : entry.location), timeoutMs: NPM_AUDIT_TIMEOUT_MS }
        let result = await run('npm', args, auditOptions)
        // The registry is a network call: one that stalled or was reset gets one more try before it counts as a failure.
        if (isTransientAuditFailure(result)) {
          log(`npm audit: ${entry.location}: the registry did not answer, trying once more`)
          result = await run('npm', args, auditOptions)
        }
        raw.push({ name: `npm-audit-${locationSlug(entry.location)}`, scanner: 'npm-audit', location: entry.location, text: result.stdout })
        if (result.error || result.signal || ![0, 1].includes(result.code)) {
          fail('scanner-failed', `${describeFailure('npm audit', result)} for ${entry.location}`)
          entry.code = 'scanner-failed'
          continue
        }
        try {
          const audit = normalizeNpmAudit({ output: result.stdout, lock, lockRoot: entry.location, policy })
          if (result.code === 1 && audit.packages === 0) throw new ScanInputError('scanner-output', 'npm audit failed without reporting a vulnerability or an error')
          findings.push(...audit.findings)
          entry.status = 'scanned'
        } catch (error) {
          failFrom(error)
          entry.code = error instanceof ScanInputError ? error.code : 'scanner-output'
        }
      }

      // A package.json with dependencies that no lockfile covers cannot be scanned: the verdict would be silent about it.
      const covered = new Set(found.npmRoots)
      for (const entry of npmEntries) for (const workspace of entry.workspaces) covered.add(workspace)
      for (const location of found.manifests) {
        if (covered.has(location)) continue
        let manifest
        try {
          manifest = readJson(path.join(rootPath, location === '.' ? '' : location, 'package.json'))
        } catch {
          fail('manifest-invalid', `${joinRelative(location, 'package.json')} is not valid JSON`)
          continue
        }
        if (!hasDependencies(manifest)) continue
        const other = (found.foreignLocks.get(location) ?? []).join(' and ')
        fail(
          'missing-lockfile',
          `${joinRelative(location, 'package.json')} declares dependencies but there is no package-lock.json${other ? ` (${other} found: this scan reads npm lockfiles only)` : ''}; add one, or list ${location === '.' ? 'the directory' : location} in "exclude"`
        )
        coverage.push({ ecosystem: 'npm', scanner: 'npm-audit', location, file: joinRelative(location, 'package.json'), workspaces: [], status: 'failed', code: 'missing-lockfile' })
      }

      // Go: govulncheck at the pinned version, installed beside the scan.
      const goEntries = found.goModules.map((location) => ({ ecosystem: 'go', scanner: 'govulncheck', location, file: joinRelative(location, 'go.mod'), status: 'failed' }))
      coverage.push(...goEntries)
      if (goEntries.length > 0) {
        const pin = policy.scanners.govulncheck
        let binary
        if (!pin) {
          fail('policy-invalid', `${POLICY_FILE} must pin "scanners.govulncheck": a go.mod is present`)
        } else {
          const goVersion = await run('go', ['env', 'GOVERSION'], { cwd: rootPath, timeoutMs: VERSION_TIMEOUT_MS })
          if (!ranWith(goVersion, [0])) {
            fail('scanner-failed', `go could not run: ${describeFailure('go', goVersion)}`)
          } else {
            tools.go = cleanLine(goVersion.stdout, 40)
            toolsDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-dependency-scan-'))
            log(`go install govulncheck ${pin}`)
            const install = await run('go', ['install', `golang.org/x/vuln/cmd/govulncheck@${pin}`], {
              cwd: toolsDirectory,
              env: { ...env, GOBIN: toolsDirectory, GOFLAGS: '' },
              timeoutMs: GO_INSTALL_TIMEOUT_MS
            })
            if (ranWith(install, [0])) {
              binary = path.join(toolsDirectory, process.platform === 'win32' ? 'govulncheck.exe' : 'govulncheck')
              tools.govulncheck = pin
            } else {
              fail('scanner-failed', `govulncheck ${pin} could not be installed: ${describeFailure('go install', install)}${install.stderr ? ` (${cleanLine(redact(install.stderr), 160)})` : ''}`)
            }
          }
        }
        for (const entry of goEntries) {
          if (!binary) {
            entry.code = 'scanner-not-run'
            continue
          }
          log(`govulncheck: ${entry.location} (${entry.file})`)
          const result = await run(binary, ['-json', './...'], { cwd: path.join(rootPath, entry.location === '.' ? '' : entry.location), timeoutMs: GOVULNCHECK_TIMEOUT_MS })
          raw.push({ name: `govulncheck-${locationSlug(entry.location)}`, scanner: 'govulncheck', location: entry.location, text: result.stdout })
          if (!ranWith(result, [0, 3])) {
            fail('scanner-failed', `${describeFailure('govulncheck', result)} for ${entry.location}${result.stderr ? ` (${cleanLine(redact(result.stderr), 160)})` : ''}`)
            entry.code = 'scanner-failed'
            continue
          }
          try {
            findings.push(...normalizeGovulncheck({ output: result.stdout, location: entry.location, policy, expectedVersion: pin }))
            entry.status = 'scanned'
          } catch (error) {
            failFrom(error)
            entry.code = error instanceof ScanInputError ? error.code : 'scanner-output'
          }
        }
      }
    }
  } catch (error) {
    failFrom(error, 'internal-error')
  } finally {
    if (toolsDirectory) fs.rmSync(toolsDirectory, { recursive: true, force: true })
  }

  const fallbackPolicy = { version: 1, scanners: {}, failOn: 'high', documentation: [], exclude: [], reviewed: [] }
  const report = redactDeep(buildReport({ policy: policy ?? fallbackPolicy, coverage, failures, findings, tools, now }), redact)
  return { report, raw: raw.map((entry) => ({ ...entry, text: redact(entry.text) })) }
}

/** The same value with every string made safe to print (see createRedactor): the report never holds a path, an environment value or a token. */
function redactDeep(value, redact) {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, redact))
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item, redact)]))
  return value
}

const MAX_LISTED = 40

/** A short summary of a report for a terminal or a CI log. */
function formatSummary(report) {
  const lines = []
  lines.push(`Dependency security: ${report.status} (exit ${report.exitCode})`)
  const scanned = report.coverage.filter((entry) => entry.status === 'scanned')
  lines.push(`Scanned: ${scanned.length > 0 ? scanned.map((entry) => `${entry.ecosystem} ${entry.location}`).join(', ') : 'nothing'}`)
  const section = (title, items) => {
    if (items.length === 0) return
    lines.push('', `${title} (${items.length})`)
    for (const finding of items.slice(0, MAX_LISTED)) {
      const target = `${finding.package}${finding.version ? `@${finding.version}` : ''}`
      const fix = finding.fixedVersion ? `, fixed in ${finding.fixedVersion}` : ''
      const review = finding.disposition === 'reviewed' ? `, reviewed until ${finding.review.expires}: ${finding.review.reason}` : ''
      lines.push(`  ${finding.severity} ${finding.id} ${target} [${finding.location}] ${finding.why}${fix}${review}${finding.title ? ` - ${finding.title}` : ''}`)
    }
    if (items.length > MAX_LISTED) lines.push(`  ... and ${items.length - MAX_LISTED} more`)
  }
  section(
    'Blocking',
    report.findings.filter((finding) => finding.disposition === 'blocking')
  )
  section(
    'Reviewed',
    report.findings.filter((finding) => finding.disposition === 'reviewed')
  )
  section(
    'Reported, not blocking',
    report.findings.filter((finding) => finding.disposition === 'reported')
  )
  if (report.reasons.length > 0) lines.push('', 'Reasons', ...report.reasons.map((reason) => `  - ${reason}`))
  if (report.notes.length > 0) lines.push('', 'Notes', ...report.notes.map((note) => `  - ${note}`))
  return lines.join('\n')
}

// ---------------------------------------------------------------------------------------------------------------------
// The report files: report.json, report.md and raw/
// ---------------------------------------------------------------------------------------------------------------------

const MARKDOWN_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '|': '&#124;', '`': '&#96;', '[': '&#91;', ']': '&#93;', '\r': ' ', '\n': ' ', '\u2028': ' ', '\u2029': ' ' }

/**
 * A value from an advisory or a scanner, made safe for a Markdown table cell or line: no markup, no link, no break of the table or of
 * the line. The report is data written by a CI job, shown in a job summary and read by people and tools.
 */
function escapeMarkdown(value) {
  return String(value ?? '').replace(/[&<>|`[\]\r\n\u2028\u2029]/g, (character) => MARKDOWN_ESCAPES[character])
}

const MARKDOWN_VERDICTS = {
  'reported-only': 'No finding blocks.',
  'blocked-policy': 'At least one finding blocks: the check fails.',
  'scanner-input-failure': 'The scan could not give a verdict: the check fails, and this is never a pass.'
}
const FINDING_COLUMNS = ['Severity', 'Advisory', 'Package', 'Fixed in', 'Surface', 'Why', 'Title']

function findingCells(finding) {
  const target = `${finding.package}${finding.version ? `@${finding.version}` : ''} (${finding.location})`
  const why =
    finding.disposition === 'reviewed' && finding.review
      ? `reviewed until ${finding.review.expires}: ${finding.review.reason}`
      : finding.reviewExpired
        ? `${finding.why}; the review expired on ${finding.reviewExpired.expires}`
        : finding.why
  return [finding.severity, finding.id, target, finding.fixedVersion ?? '', finding.surface, why, finding.title ?? '']
}

/**
 * The verdict of a report for a person, as Markdown: the status and exit code first, what was scanned, a table each for the blocking,
 * the reviewed and the reported findings, then the reasons and the notes. A table lists at most MAX_LISTED findings and says how many
 * more report.json holds, so the text stays far under the 1 MiB GitHub accepts for a job summary however many advisories there are.
 */
function formatMarkdown(report) {
  const lines = ['# Dependency security', '', `Status: **${escapeMarkdown(report.status)}** (exit code ${escapeMarkdown(report.exitCode)})`, '', MARKDOWN_VERDICTS[report.status] ?? '', '']
  const scanned = report.coverage.filter((entry) => entry.status === 'scanned')
  lines.push(`Scanned: ${escapeMarkdown(scanned.length > 0 ? scanned.map((entry) => `${entry.ecosystem} ${entry.location}`).join(', ') : 'nothing')}`)
  const tools = Object.entries(report.tools ?? {}).map(([name, version]) => `${name} ${version}`)
  if (tools.length > 0) lines.push('', `Tools: ${escapeMarkdown(tools.join(', '))}`)
  if (report.counts) lines.push('', `Findings: ${report.counts.total} (${report.counts.blocking} blocking, ${report.counts.reviewed} reviewed, ${report.counts.reported} reported)`)
  lines.push('')

  const more = (count) => `_and ${count - MAX_LISTED} more in report.json_`
  const table = (title, items) => {
    if (items.length === 0) return
    lines.push(`## ${title} (${items.length})`, '', `| ${FINDING_COLUMNS.join(' | ')} |`, `| ${FINDING_COLUMNS.map(() => '---').join(' | ')} |`)
    for (const finding of items.slice(0, MAX_LISTED)) lines.push(`| ${findingCells(finding).map(escapeMarkdown).join(' | ')} |`)
    if (items.length > MAX_LISTED) lines.push('', more(items.length))
    lines.push('')
  }
  const list = (title, items) => {
    if (items.length === 0) return
    lines.push(`## ${title}`, '', ...items.slice(0, MAX_LISTED).map((item) => `- ${escapeMarkdown(item)}`))
    if (items.length > MAX_LISTED) lines.push('', more(items.length))
    lines.push('')
  }
  table(
    'Blocking',
    report.findings.filter((finding) => finding.disposition === 'blocking')
  )
  table(
    'Reviewed',
    report.findings.filter((finding) => finding.disposition === 'reviewed')
  )
  table(
    'Reported, not blocking',
    report.findings.filter((finding) => finding.disposition === 'reported')
  )
  list('Reasons', report.reasons)
  list('Notes', report.notes)
  return `${lines.join('\n').trimEnd()}\n`
}

/**
 * Create the output directory of a report, and refuse one that already holds something: a stale file would be uploaded beside the new
 * report, as if the scan had written it. Throws a ScanInputError that names the cause, never the path.
 */
function prepareOutDirectory(directory) {
  const resolved = path.resolve(directory)
  try {
    fs.mkdirSync(resolved, { recursive: true })
    if (fs.readdirSync(resolved).length > 0) throw new ScanInputError('out-directory', '--out must name an empty directory: a file left there would be uploaded with the new report')
  } catch (error) {
    if (error instanceof ScanInputError) throw error
    throw new ScanInputError('out-directory', `--out could not be used as a directory (${errorCode(error)})`)
  }
  return resolved
}

/** A file name that no earlier one took: two locations can give the same slug (`a/b` and `a-b`), and the second must not overwrite the first. */
function uniqueName(name, taken) {
  let candidate = name
  for (let counter = 2; taken.has(candidate); counter += 1) candidate = `${name}-${counter}`
  taken.add(candidate)
  return candidate
}

/**
 * Write the files of a scan into its output directory (see prepareOutDirectory): the redacted output of each scanner under `raw/`,
 * `report.md`, and `report.json` last, so that a report.json that exists is a whole one. Returns the report as written, which lists
 * the raw files by their path inside the directory.
 */
function writeReportFiles(directory, report, raw) {
  const taken = new Set()
  const index = []
  const kept = raw.filter((entry) => entry.text.trim() !== '')
  if (kept.length > 0) fs.mkdirSync(path.join(directory, 'raw'), { recursive: true })
  for (const entry of kept) {
    const name = uniqueName(entry.name, taken)
    writeFileAtomically(path.join(directory, 'raw', `${name}.json`), entry.text)
    index.push({ scanner: entry.scanner, location: entry.location, file: `raw/${name}.json` })
  }
  const written = { ...report, raw: index }
  writeFileAtomically(path.join(directory, 'report.md'), formatMarkdown(written))
  writeFileAtomically(path.join(directory, 'report.json'), `${JSON.stringify(written, null, 2)}\n`)
  return written
}

const USAGE =
  'Usage: node dependency-scan.cjs [--root <directory>] [--json] [--out <directory>]\n  --out writes report.json, report.md and raw/ into an empty directory.\n  Exit codes: 0 no blocking finding, 1 a blocking finding, 2 the scan could not give a verdict.'

/** Parse the command line: `{ root, json, out }`, or `{ help }`, or `{ error }`. */
function parseArguments(argv) {
  const options = { root: undefined, json: false, out: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--json') options.json = true
    else if (argument === '--help' || argument === '-h') return { help: true }
    else if (argument === '--root') {
      const value = argv[(index += 1)]
      if (!value || value.startsWith('--')) return { error: '--root needs a directory' }
      options.root = value
    } else if (argument === '--out') {
      const value = argv[(index += 1)]
      if (!value || value.startsWith('--')) return { error: '--out needs a directory' }
      options.out = value
    } else return { error: `unknown argument ${cleanLine(argument, 40)}` }
  }
  return options
}

/**
 * Run the script: print the summary (or, with --json, the report), write the report files when --out names a directory, and return
 * the exit code. A scan whose files could not be written exits 2: its artifact is part of its verdict.
 */
async function main(argv, { out = (text) => process.stdout.write(`${text}\n`), err = (text) => process.stderr.write(`${text}\n`), runner, env, now } = {}) {
  const options = parseArguments(argv)
  if (options.help) {
    out(USAGE)
    return 0
  }
  if (options.error) {
    err(`${options.error}\n${USAGE}`)
    return 2
  }
  let directory
  if (options.out) {
    try {
      directory = prepareOutDirectory(options.out)
    } catch (error) {
      err(`Dependency security: scanner-input-failure (exit 2)\n  - ${error.code}: ${error.message}`)
      return 2
    }
  }
  const result = await runScan({ root: options.root, runner, env, now, log: options.json ? err : out })
  let { report } = result
  let exitCode = report.exitCode
  let written = false
  if (directory) {
    try {
      report = writeReportFiles(directory, report, result.raw)
      written = true
    } catch (error) {
      err(`Dependency security: the report could not be written to the output directory (${errorCode(error)})`)
      exitCode = 2
    }
  }
  out(options.json ? JSON.stringify(report, null, 2) : formatSummary(report))
  if (written && !options.json) out(`\nReport files: report.json, report.md and ${report.raw.length} scanner output${report.raw.length === 1 ? '' : 's'} under raw/`)
  return exitCode
}

module.exports = { POLICY_FILE, STATUS, discover, formatMarkdown, formatSummary, main, parseArguments, prepareOutDirectory, runScan, spawnRunner, writeFailureReport, writeReportFiles }

if (require.main === module) {
  const argv = process.argv.slice(2)
  main(argv).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      const outDirectory = outDirectoryOf(argv)
      const redact = createRedactor({ roots: [process.cwd(), ...(outDirectory ? [path.resolve(outDirectory)] : [])], env: process.env })
      const message = cleanLine(redact(error && error.message ? error.message : error), 200)
      process.stderr.write(`Dependency security scan failed to run: ${message}\n`)
      if (outDirectory) writeFailureReport(outDirectory, `internal-error: ${message}`)
      process.exitCode = 2
    }
  )
}
