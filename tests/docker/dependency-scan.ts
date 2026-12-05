import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, relative } from 'node:path'

import { AssertionResult } from './assertions'

/**
 * The production dependency audit of the lifecycle lane, as the generated project runs it itself: the lane calls the
 * dependency security scan the project was given (`scripts/saasfoundry/dependency-scan.cjs`, policy
 * `security/dependencies.json`) instead of keeping an `npm audit` of its own, so the policy has one source. A runtime
 * dependency with a high or critical advisory that the policy does not record as reviewed fails the lane; a scan that
 * could not run is an error of the lane, never a pass.
 */

const SCAN_SCRIPT = 'scripts/saasfoundry/dependency-scan.cjs'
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
  reasons: string[]
  counts: { total: number; blocking: number; reviewed: number; reported: number }
  coverage: Array<{ ecosystem: string; location: string; status: string }>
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

function scanOne(projectDir: string, runner: ScanRunner, baseEnv: NodeJS.ProcessEnv): AssertionResult[] {
  const env = scanEnvironment(projectDir, runner, baseEnv)
  const result = runner('node', [SCAN_SCRIPT, '--json'], { cwd: projectDir, env, timeoutMs: SCAN_TIMEOUT_MS })
  let report: ScanReport
  try {
    report = JSON.parse(result.stdout) as ScanReport
  } catch {
    throw new Error(`The installed dependency scan printed no report (exit ${result.status ?? result.error ?? 'unknown'}): ${(result.stderr || result.stdout).slice(-500)}`)
  }

  if (report.status === 'scanner-input-failure') throw new Error(`The installed dependency scan could not run: ${report.reasons.join('; ')}`)
  if (report.status === 'blocked') return [{ passed: false, message: `FAIL: the installed dependency scan blocks this project\n${report.reasons.map((reason) => `  - ${reason}`).join('\n')}` }]
  const scanned = report.coverage.filter((entry) => entry.status === 'scanned').map((entry) => `${entry.ecosystem} ${entry.location}`)
  return [{ passed: true, message: `OK: the installed dependency scan found no blocking finding (${scanned.join(', ')}; ${report.counts.reported} reported, ${report.counts.reviewed} reviewed)` }]
}

/**
 * Give a directory the scan a generated project holds, from the templates of this CLI: for the source lockfiles the lane checks
 * before any project is generated, which have no project around them to carry the scan.
 */
export function installScanForValidation(root: string, templatesDirectory: string): void {
  for (const [source, target] of [
    ['dependency-scan.cjs', SCAN_SCRIPT],
    ['dependency-policy.cjs', 'scripts/saasfoundry/dependency-policy.cjs'],
    ['dependencies.json', POLICY_FILE]
  ]) {
    mkdirSync(join(root, target, '..'), { recursive: true })
    copyFileSync(join(templatesDirectory, source), join(root, target))
  }
}
