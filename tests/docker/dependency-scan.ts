import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join, relative } from 'node:path'

import { AssertionResult } from './assertions'

/**
 * The production dependency audit of the lifecycle lane, as the generated project runs it itself: the lane calls the
 * dependency security scan the project was given (`scripts/saasfoundry/dependency-scan.cjs`, policy
 * `security/dependencies.json`) instead of keeping an `npm audit` of its own, so the policy has one source. A runtime
 * dependency with a high or critical advisory that the policy does not record as reviewed fails the lane; a scan that
 * could not run is an error of the lane, never a pass.
 *
 * The lane reads the scan's report files, as the project's CI uploads them: `report.json` is checked against the schema the project
 * carries (`scripts/saasfoundry/dependency-report.schema.json`), so a real scan gives evidence that the report holds its format,
 * `report.md` and each raw output the report lists must exist, and the verdict is the report's `exitCode`, never a status name.
 */

const SCAN_SCRIPT = 'scripts/saasfoundry/dependency-scan.cjs'
const REPORT_SCHEMA = 'scripts/saasfoundry/dependency-report.schema.json'
const POLICY_FILE = 'security/dependencies.json'
const SCAN_TIMEOUT_MS = 20 * 60_000
const INSTALL_TIMEOUT_MS = 5 * 60_000
const VERSION_TIMEOUT_MS = 60_000

export interface ScanProcess {
  status: number | null
  stdout: string
  stderr: string
  error?: string
}

export type ScanRunner = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => ScanProcess

export function defaultScanRunner(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }): ScanProcess {
  const result = spawnSync(command, args, { cwd: options.cwd, env: options.env, encoding: 'utf8', timeout: options.timeoutMs, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error?.message }
}

interface ScanReport {
  status: string
  exitCode: number
  reasons: string[]
  counts: { total: number; blocking: number; reviewed: number; reported: number }
  coverage: Array<{ ecosystem: string; location: string; status: string }>
  raw?: Array<{ file: string }>
}

interface SchemaValidator {
  (data: unknown): boolean
  errors?: Array<{ instancePath: string; message?: string }> | null
}

/**
 * Compile the schema of the report with the ajv of the CLI: the lane runs from its own folder, whose runtime has no ajv, and the CLI
 * (`CLI_PATH`) is installed with its development dependencies. Beside that, the repository this file sits in is the CLI too, which is
 * where the unit specs find it, whatever directory they run from.
 */
function compileReportSchema(schemaFile: string): SchemaValidator {
  const bases = [join(process.env.CLI_PATH || '/cli', 'package.json'), join(__dirname, '..', '..', 'package.json'), join(process.cwd(), 'package.json')]
  const failures: string[] = []
  for (const base of bases) {
    let Ajv: new (options: { allErrors: boolean }) => { compile(schema: unknown): SchemaValidator }
    try {
      const loaded = createRequire(base)('ajv') as { default?: typeof Ajv } & typeof Ajv
      Ajv = loaded.default ?? loaded
    } catch (error) {
      failures.push((error as Error).message.split('\n')[0])
      continue
    }
    return new Ajv({ allErrors: true }).compile(JSON.parse(readFileSync(schemaFile, 'utf8')))
  }
  throw new Error(`ajv, which checks the report of the dependency scan against its schema, could not be loaded from the CLI (${failures.join('; ')})`)
}

/** A pin of fewer segments ("11") covers every version that starts with it, like the scan's own check. */
function matchesPin(pin: string, installed: string): boolean {
  const version = installed.trim().replace(/^v/, '')
  const wanted = pin.trim().replace(/^v/, '')
  return version !== '' && wanted !== '' && (version === wanted || version.startsWith(`${wanted}.`))
}

const pinnedNpmPrefixes = new Map<string, string>()

/** Remove the temporary directories that hold the pinned npm the lane installed: at the end of the process, or when a spec asks. */
export function removePinnedNpmPrefixes(): void {
  for (const prefix of pinnedNpmPrefixes.values()) rmSync(prefix, { recursive: true, force: true })
  pinnedNpmPrefixes.clear()
}

/**
 * The environment the scan runs in: the lane's own, with the npm the policy pins first on the PATH when the lane's npm is
 * another one. The scan refuses any other npm (`scanner-version`), and the image's npm moves with its Node release.
 */
function scanEnvironment(projectDir: string, runner: ScanRunner, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  let pin: string | undefined
  try {
    pin = (JSON.parse(readFileSync(join(projectDir, POLICY_FILE), 'utf8')) as { scanners?: { npm?: string } }).scanners?.npm
  } catch {
    return baseEnv
  }
  if (!pin) return baseEnv

  const installed = runner('npm', ['--version'], { cwd: projectDir, env: baseEnv, timeoutMs: VERSION_TIMEOUT_MS })
  if (installed.status === 0 && matchesPin(pin, installed.stdout)) return baseEnv

  let prefix = pinnedNpmPrefixes.get(pin)
  if (!prefix) {
    prefix = mkdtempSync(join(tmpdir(), 'sf-lane-npm-'))
    const install = runner('npm', ['install', '--prefix', prefix, `npm@${pin}`, '--no-audit', '--no-fund'], { cwd: projectDir, env: baseEnv, timeoutMs: INSTALL_TIMEOUT_MS })
    if (install.status !== 0) throw new Error(`The npm ${pin} the dependency scan pins could not be installed for the lane: ${(install.stderr || install.error || '').slice(-500)}`)
    if (pinnedNpmPrefixes.size === 0) process.once('exit', removePinnedNpmPrefixes)
    pinnedNpmPrefixes.set(pin, prefix)
  }
  return { ...baseEnv, PATH: `${join(prefix, 'node_modules', '.bin')}${delimiter}${baseEnv.PATH ?? ''}` }
}

const carriesScan = (directory: string): boolean => existsSync(join(directory, SCAN_SCRIPT)) && existsSync(join(directory, POLICY_FILE))
const holdsDependencies = (directory: string): boolean => ['package.json', 'package-lock.json', 'go.mod'].some((name) => existsSync(join(directory, name)))

/**
 * The directories of a generated project that carry the scan: the project root (a monorepo, or a single repository), else each
 * repository under `apps/` (a multirepo, where every repository is a project of its own). A repository under `apps/` that holds
 * dependencies and does not carry the scan is reported apart: a builder that stopped depositing it must fail the lane, not shrink it.
 */
function scanRoots(projectDir: string): { roots: string[]; uncovered: string[] } {
  if (carriesScan(projectDir)) return { roots: [projectDir], uncovered: [] }
  const apps = join(projectDir, 'apps')
  if (!existsSync(apps)) return { roots: [], uncovered: [] }
  const repositories = readdirSync(apps, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(apps, entry.name))
    .sort()
  return { roots: repositories.filter(carriesScan), uncovered: repositories.filter((directory) => !carriesScan(directory) && holdsDependencies(directory)) }
}

/**
 * Run the installed scan on a generated project (on each repository of a multirepo) and turn its verdict into assertions: a pass is
 * an OK, a blocking finding is a FAIL naming it, and a scan that could not run throws (the lane reports it as an error, as it did
 * for an unreachable registry).
 */
export function runInstalledDependencyScan(projectDir: string, options: { runner?: ScanRunner; env?: NodeJS.ProcessEnv } = {}): AssertionResult[] {
  const runner = options.runner ?? defaultScanRunner
  const { roots, uncovered } = scanRoots(projectDir)
  if (roots.length === 0 && uncovered.length === 0) {
    return [{ passed: false, message: `FAIL: the generated project has no dependency scan (${SCAN_SCRIPT} and ${POLICY_FILE} are both expected, at its root or in each repository under apps/)` }]
  }
  const missing: AssertionResult[] = uncovered.map((directory) => ({
    passed: false,
    message: `FAIL: ${relative(projectDir, directory)} holds dependencies and has no dependency scan (${SCAN_SCRIPT} and ${POLICY_FILE} are both expected)`
  }))
  return [...missing, ...scanRepositories(projectDir, roots, runner, options.env ?? process.env)]
}

function scanRepositories(projectDir: string, roots: string[], runner: ScanRunner, env: NodeJS.ProcessEnv): AssertionResult[] {
  return roots.flatMap((root) => {
    const label = root === projectDir ? '' : `${relative(projectDir, root)}: `
    try {
      return scanOne(root, runner, env).map((result) => ({ ...result, message: result.message.replace(/^(OK|FAIL): /, `$1: ${label}`) }))
    } catch (error) {
      throw new Error(`${label}${(error as Error).message}`)
    }
  })
}

/** What a scan left in its output directory: its report, checked against the schema, and the files the report names. */
function readScanReport(outDirectory: string, validate: SchemaValidator, result: ScanProcess): ScanReport {
  const reportFile = join(outDirectory, 'report.json')
  if (!existsSync(reportFile))
    throw new Error(`The installed dependency scan wrote no report.json (exit ${result.status ?? result.error ?? 'unknown'}): ${(result.stderr || result.stdout).slice(-500)}`)
  let report: ScanReport
  try {
    report = JSON.parse(readFileSync(reportFile, 'utf8')) as ScanReport
  } catch {
    throw new Error('The installed dependency scan wrote a report.json that is not JSON')
  }
  if (!validate(report)) {
    const problems = (validate.errors ?? []).slice(0, 5).map((error) => `${error.instancePath || '/'} ${error.message ?? 'is not valid'}`)
    throw new Error(`The report.json of the installed dependency scan does not validate against ${REPORT_SCHEMA}: ${problems.join('; ')}`)
  }
  if (!existsSync(join(outDirectory, 'report.md'))) throw new Error('The installed dependency scan wrote no report.md')
  for (const entry of report.raw ?? []) {
    if (!existsSync(join(outDirectory, entry.file))) throw new Error(`The installed dependency scan lists ${entry.file} in its report and wrote no such file`)
  }
  if (result.status !== report.exitCode) throw new Error(`The installed dependency scan exited ${result.status ?? result.error ?? 'unknown'} and its report says ${report.exitCode}`)
  return report
}

function scanOne(projectDir: string, runner: ScanRunner, baseEnv: NodeJS.ProcessEnv): AssertionResult[] {
  const schemaFile = join(projectDir, REPORT_SCHEMA)
  if (!existsSync(schemaFile)) return [{ passed: false, message: `FAIL: the generated project carries no ${REPORT_SCHEMA}, which checks the report of its dependency scan` }]
  const validate = compileReportSchema(schemaFile)
  const env = scanEnvironment(projectDir, runner, baseEnv)
  const outDirectory = mkdtempSync(join(tmpdir(), 'sf-lane-report-'))
  try {
    const result = runner('node', [SCAN_SCRIPT, '--out', outDirectory], { cwd: projectDir, env, timeoutMs: SCAN_TIMEOUT_MS })
    const report = readScanReport(outDirectory, validate, result)

    // The verdict is the exit code of the report: a status name that changes must never turn a blocked project into a pass.
    if (report.exitCode === 2) throw new Error(`The installed dependency scan could not run: ${report.reasons.join('; ')}`)
    if (report.exitCode !== 0) return [{ passed: false, message: `FAIL: the installed dependency scan blocks this project\n${report.reasons.map((reason) => `  - ${reason}`).join('\n')}` }]
    const scanned = report.coverage.filter((entry) => entry.status === 'scanned').map((entry) => `${entry.ecosystem} ${entry.location}`)
    return [
      {
        passed: true,
        message: `OK: the installed dependency scan found no blocking finding (${scanned.join(', ')}; ${report.counts.reported} reported, ${report.counts.reviewed} reviewed; report.json valid against its schema, report.md written)`
      }
    ]
  } finally {
    rmSync(outDirectory, { recursive: true, force: true })
  }
}

/**
 * Give a directory the scan a generated project holds, from the templates of this CLI: for the source lockfiles the lane checks
 * before any project is generated, which have no project around them to carry the scan.
 */
export function installScanForValidation(root: string, templatesDirectory: string): void {
  for (const [source, target] of [
    ['dependency-scan.cjs', SCAN_SCRIPT],
    ['dependency-policy.cjs', 'scripts/saasfoundry/dependency-policy.cjs'],
    ['dependency-report.schema.json', REPORT_SCHEMA],
    ['dependencies.json', POLICY_FILE]
  ]) {
    mkdirSync(join(root, target, '..'), { recursive: true })
    copyFileSync(join(templatesDirectory, source), join(root, target))
  }
}
