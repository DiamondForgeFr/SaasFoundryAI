import { access, readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'

import {
  DEPENDENCY_POLICY_FILE,
  DEPENDENCY_REPORT_ARTIFACT_GLOB,
  DEPENDENCY_REPORT_FILE,
  DEPENDENCY_REPORT_FORMAT,
  DEPENDENCY_SCAN_SCRIPT,
  DEPENDENCY_SECURITY_NAME,
  DEPENDENCY_WORKFLOW_FILE
} from '../installers/dependency-security'
import type { SaaSFoundryManifest } from '../types'

/**
 * The declaration of the project's dependency security scan: the shape MoltenTerm reads from `ci.security` of `.molten/project.json`, which
 * `.saasfoundry.json` → `security.scan` repeats, so a tool that reads either one follows the scan without asking the developer.
 */

/** The report formats a declaration may name: the ones MoltenTerm reads (`secfix.Formats`). */
export const REPORT_FORMATS = ['moltenterm', 'govulncheck', 'npm-audit', 'osv'] as const

/** Where the scan leaves its report: the CI artifact of the run, the file inside it and its format. */
export interface DependencyScanReport {
  /** The artifact's name, or a glob of it (`dependency-security-*`) when the name carries the run number. */
  artifact: string
  /** The file inside the artifact, relative; `report.json` when left out. */
  file?: string
  /** One of `REPORT_FORMATS`; found from the file when left out. */
  format?: string
}

export interface DependencyScanDeclaration {
  /** The checks that are the scan, each as the check's name or `workflow / job` as a pull request shows it; `*` stands for any text. */
  checks: string[]
  report?: DependencyScanReport
  /** Files, beside the usual manifests and lockfiles, whose change counts as a dependency change: a path or a glob. */
  dependencyfiles?: string[]
}

/** Whose dependency scan the project runs: the harness's (`harness`) or its own (`project`). */
export type ScanChoiceKind = 'harness' | 'project'

/** The developer's answer to "keep your scan or replace it with the harness's", recorded once (#1387). */
export interface ScanChoiceRecord {
  scan: ScanChoiceKind
  /** When the answer was recorded (ISO 8601). */
  decidedAt: string
}

/** `security` of `.saasfoundry.json`. */
export interface SecurityConfig {
  scan?: DependencyScanDeclaration
  /** Which scan the project runs, once the developer said so (#1387). Absent means not asked: the harness installs no second scan beside another. */
  choice?: ScanChoiceRecord
}

/** The default report file of a declaration that does not name one (`secfix.DefaultReportFile`). */
const DEFAULT_REPORT_FILE = 'report.json'

/** The files of the scan whose change can change its verdict: the policy, and the script and policy module that read it. */
const DEPENDENCY_SCAN_FILES_GLOB = posix.join(posix.dirname(DEPENDENCY_SCAN_SCRIPT), 'dependency-*.cjs')

/**
 * The declaration of the scan the harness installs. It is built from the installer's own constants, so it cannot drift from the workflow
 * and the report that workflow leaves: the check is `<workflow name> / <job name>` as a pull request shows it, the artifact is the glob
 * the workflow's upload step matches.
 */
export function harnessScanDeclaration(): DependencyScanDeclaration {
  return {
    checks: [HARNESS_SCAN_CHECK],
    report: { artifact: DEPENDENCY_REPORT_ARTIFACT_GLOB, file: DEPENDENCY_REPORT_FILE, format: DEPENDENCY_REPORT_FORMAT },
    dependencyfiles: [DEPENDENCY_POLICY_FILE, DEPENDENCY_SCAN_FILES_GLOB]
  }
}

/** The check the harness's own scan shows on a pull request: `<workflow name> / <job name>`. */
export const HARNESS_SCAN_CHECK = `${DEPENDENCY_SECURITY_NAME} / ${DEPENDENCY_SECURITY_NAME}`

/** Is this declared check the one the harness's own scan shows (names compare as MoltenTerm compares them: spaces collapsed, case ignored)? */
export function isHarnessCheck(check: string): boolean {
  return normalizeCheck(check) === normalizeCheck(HARNESS_SCAN_CHECK)
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string')

export type ParsedDeclaration = { ok: true; declaration: DependencyScanDeclaration } | { ok: false; reason: string }

/**
 * A declaration read from a file, as the typed value: only the keys MoltenTerm reads are kept, and a value that is not of the shape the
 * declaration has (a string where a list goes) is refused with the reason. Whether the declaration is usable is `declarationProblems`.
 */
export function parseDeclaration(value: unknown): ParsedDeclaration {
  if (!isRecord(value)) return { ok: false, reason: 'it is not an object' }
  if (!isStringArray(value.checks)) return { ok: false, reason: 'checks must be a list of check names' }
  const declaration: DependencyScanDeclaration = { checks: [...value.checks] }
  if (value.report !== undefined && value.report !== null) {
    const report = value.report
    if (!isRecord(report)) return { ok: false, reason: 'report must be an object' }
    if (typeof report.artifact !== 'string') return { ok: false, reason: 'report.artifact must be a string' }
    if (report.file !== undefined && typeof report.file !== 'string') return { ok: false, reason: 'report.file must be a string' }
    if (report.format !== undefined && typeof report.format !== 'string') return { ok: false, reason: 'report.format must be a string' }
    declaration.report = { artifact: report.artifact, ...(report.file !== undefined ? { file: report.file } : {}), ...(report.format !== undefined ? { format: report.format } : {}) }
  }
  if (value.dependencyfiles !== undefined && value.dependencyfiles !== null) {
    if (!isStringArray(value.dependencyfiles)) return { ok: false, reason: 'dependencyfiles must be a list of paths or globs' }
    declaration.dependencyfiles = [...value.dependencyfiles]
  }
  return { ok: true, declaration }
}

/**
 * Does Go's `path.Match` accept the pattern? MoltenTerm validates the globs of a declaration with it, so the same verdict keeps this CLI
 * from writing a block MoltenTerm rejects: an unclosed class, an empty one, a range with a missing end, a trailing backslash.
 */
export function isValidGlob(pattern: string): boolean {
  const chars = Array.from(pattern)
  // Where the one (possibly escaped) character of a class ends, or -1 where Go reports a bad pattern.
  const classCharEnd = (at: number): number => {
    if (at >= chars.length || chars[at] === '-' || chars[at] === ']') return -1
    let next = at
    if (chars[next] === '\\') {
      next++
      if (next >= chars.length) return -1
    }
    next++
    return next >= chars.length ? -1 : next
  }
  let index = 0
  while (index < chars.length) {
    if (chars[index] === '\\') {
      if (index + 1 >= chars.length) return false
      index += 2
      continue
    }
    if (chars[index] !== '[') {
      index++
      continue
    }
    index++
    if (chars[index] === '^') index++
    let ranges = 0
    for (;;) {
      if (chars[index] === ']' && ranges > 0) {
        index++
        break
      }
      const low = classCharEnd(index)
      if (low < 0) return false
      index = low
      if (chars[index] === '-') {
        const high = classCharEnd(index + 1)
        if (high < 0) return false
        index = high
      }
      ranges++
    }
  }
  return true
}

function reportProblems(report: DependencyScanReport): string[] {
  const problems: string[] = []
  const artifact = report.artifact.trim()
  if (artifact === '') problems.push('report.artifact is required')
  else if (artifact.startsWith('-') || /[\r\n\0]/.test(artifact)) problems.push('report.artifact must be an artifact name or a glob of one')
  else if (!isValidGlob(artifact)) problems.push('report.artifact is not a valid glob')
  const file = report.file
  if (file !== undefined && file !== '' && (file.startsWith('/') || file.includes('\\') || file.includes('\0') || file.split('/').includes('..'))) {
    problems.push('report.file must be a relative path inside the artifact')
  }
  if (report.format !== undefined && report.format !== '' && !(REPORT_FORMATS as readonly string[]).includes(report.format)) {
    problems.push(`report.format must be one of ${REPORT_FORMATS.join(', ')} (got ${JSON.stringify(report.format)})`)
  }
  return problems
}

/**
 * What is wrong in a declaration, one sentence each; empty when MoltenTerm can use it. A mirror of the validation MoltenTerm runs on
 * `ci.security` (`Declaration.Problems`), which turns each problem into an error of the pipeline file.
 */
export function declarationProblems(declaration: DependencyScanDeclaration): string[] {
  const problems: string[] = []
  if (declaration.checks.length === 0) problems.push('checks must name at least one check')
  declaration.checks.forEach((check, index) => {
    if (check.trim() === '') problems.push(`checks[${index}] is empty`)
  })
  declaration.dependencyfiles?.forEach((glob, index) => {
    if (glob.trim() === '') problems.push(`dependencyfiles[${index}] is empty`)
    else if (!isValidGlob(glob)) problems.push(`dependencyfiles[${index}] is not a valid glob`)
  })
  if (declaration.report) problems.push(...reportProblems(declaration.report))
  return problems
}

/** A check name as MoltenTerm compares it: spaces collapsed, case ignored. */
const normalizeCheck = (name: string): string => name.replace(/\s+/g, ' ').trim().toLowerCase()
const sortedSet = (values: readonly string[] | undefined, normalize: (value: string) => string): string[] => [...new Set((values ?? []).map(normalize))].sort()

/**
 * Do two declarations say the same? The default report file is filled in, check names compare as MoltenTerm compares them (spaces
 * collapsed, case ignored), and the order of the lists does not count.
 */
export function sameDeclaration(a: DependencyScanDeclaration, b: DependencyScanDeclaration): boolean {
  if (sortedSet(a.checks, normalizeCheck).join('\n') !== sortedSet(b.checks, normalizeCheck).join('\n')) return false
  if (sortedSet(a.dependencyfiles, (value) => value.trim()).join('\n') !== sortedSet(b.dependencyfiles, (value) => value.trim()).join('\n')) return false
  if (!a.report || !b.report) return !a.report && !b.report
  const file = (report: DependencyScanReport) => posix.normalize(report.file || DEFAULT_REPORT_FILE)
  return a.report.artifact.trim() === b.report.artifact.trim() && file(a.report) === file(b.report) && (a.report.format ?? '') === (b.report.format ?? '')
}

/** A declaration on a few lines, for a notice or a status report. */
export function describeDeclaration(declaration: DependencyScanDeclaration): string[] {
  const lines = [`checks: ${declaration.checks.join('; ') || '(none)'}`]
  if (declaration.report) {
    lines.push(`report: artifact ${declaration.report.artifact}, file ${declaration.report.file || DEFAULT_REPORT_FILE}, format ${declaration.report.format || 'found from the file'}`)
  }
  if (declaration.dependencyfiles?.length) lines.push(`dependencyfiles: ${declaration.dependencyfiles.join(', ')}`)
  return lines
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false
  )
}

const indentOf = (line: string): number => line.length - line.trimStart().length
const unquote = (value: string): string =>
  value
    .replace(/\s+#.*$/, '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')

/**
 * Does this workflow run the harness's own scan under the names the declaration gives? A text check, because the workflow is YAML the
 * CLI does not parse at runtime: the workflow is named `Dependency security`, and one job, named the same, runs the scan script. A
 * same-named workflow the project wrote itself runs something else, so it is not the harness's.
 */
export function workflowRunsHarnessScan(workflow: string): boolean {
  const lines = workflow.split(/\r?\n/)
  const topName = lines.find((line) => /^name\s*:/.test(line))
  if (!topName || unquote(topName.replace(/^name\s*:/, '')) !== DEPENDENCY_SECURITY_NAME) return false
  const jobsAt = lines.findIndex((line) => /^jobs\s*:\s*(#.*)?$/.test(line))
  if (jobsAt < 0) return false
  const body: string[] = []
  for (const line of lines.slice(jobsAt + 1)) {
    if (line.trim() === '' || line.trim().startsWith('#')) {
      body.push(line)
      continue
    }
    if (indentOf(line) === 0) break
    body.push(line)
  }
  const significant = body.filter((line) => line.trim() !== '' && !line.trim().startsWith('#'))
  if (significant.length === 0) return false
  const jobIndent = indentOf(significant[0])
  const jobs: string[][] = []
  for (const line of body) {
    if (line.trim() !== '' && !line.trim().startsWith('#') && indentOf(line) === jobIndent) jobs.push([line])
    else jobs[jobs.length - 1]?.push(line)
  }
  return jobs.some((job) => {
    const content = job.filter((line) => line.trim() !== '' && !line.trim().startsWith('#'))
    const keyIndent = content.length > 1 ? indentOf(content[1]) : -1
    const name = content.find((line) => indentOf(line) === keyIndent && /^\s*name\s*:/.test(line))
    return name !== undefined && unquote(name.replace(/^\s*name\s*:/, '')) === DEPENDENCY_SECURITY_NAME && job.some((line) => line.includes(DEPENDENCY_SCAN_SCRIPT))
  })
}

/** Does this repository hold the harness's own scan: its script, and the workflow that runs it under the expected names? */
export async function harnessScanInstalled(repoDir: string): Promise<boolean> {
  if (!(await exists(join(repoDir, DEPENDENCY_SCAN_SCRIPT)))) return false
  const workflow = await readFile(join(repoDir, DEPENDENCY_WORKFLOW_FILE), 'utf8').catch(() => undefined)
  return workflow !== undefined && workflowRunsHarnessScan(workflow)
}

/** One repository of a project: where it is, relative to the project root, and how it reads in a notice. */
export interface ScanRepository {
  dir: string
  label: string
}

/**
 * The repositories of a project that can hold the scan: the project root, or each repository of a multirepo (the root of which holds
 * none). A manifest projected into one checkout of a multirepo is that checkout's own, so it names the root.
 */
export function scanRepositories(manifest: Pick<SaaSFoundryManifest, 'structure' | 'projectName' | 'projection'>): ScanRepository[] {
  if (manifest.structure === 'multirepo' && !manifest.projection) {
    return ['api', 'web'].map((app) => ({ dir: `apps/${manifest.projectName}-${app}`, label: `apps/${manifest.projectName}-${app}` }))
  }
  return [{ dir: '.', label: 'the project' }]
}
