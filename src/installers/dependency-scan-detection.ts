import { readdir, readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'

import { readMoltenSecurity } from '../security/molten-security'
import { isHarnessCheck, parseDeclaration, scanRepositories, type DependencyScanDeclaration } from '../security/scan-declaration'
import type { SaaSFoundryManifest } from '../types'
import { readManifestFileSafe } from '../manifest-file'
import { DEPENDENCY_SCAN_SCRIPT } from './dependency-security'

/**
 * Finding the dependency scan a project already has (#1387), before the harness writes its own: a second scan raises every advisory twice.
 * A scan is found in the GitHub workflows of the repository (a job that runs a known scanner), and in the declarations the project holds
 * (`security.scan` of the manifest, `ci.security` of `.molten/project.json`). The harness's own workflow is never one: it is the job that
 * runs the scan script.
 *
 * The workflows are read as text, line by line. This CLI has no YAML parser at run time (`js-yaml` is a development dependency), and the
 * few things it needs from a workflow are on lines of their own: the workflow's name, each job's id and name, and the `run:` and
 * `uses:` lines of its steps.
 */

/** One scanner the detection knows: what a `run:` command or a `uses:` action looks like. Data, so adding one is a line. */
export interface ScannerPattern {
  name: string
  /** Matches a shell command of a step. */
  command?: RegExp
  /** Matches the action of a `uses:` line (`owner/repo`, with an optional path and ref). */
  action?: RegExp
}

const action = (...repositories: string[]): RegExp => new RegExp(`^(?:${repositories.map((repository) => repository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?:[/@]|$)`, 'i')

/** The boundary before and after a command word in a shell line. */
const BEFORE = '(?:^|[\\s;&|(`"\'])'
const AFTER = '(?=$|[\\s;&|)`"\'])'
const command = (pattern: string): RegExp => new RegExp(`${BEFORE}${pattern}${AFTER}`, 'i')

/**
 * What may stand between `npm` and its verb: options (`--omit=dev`, `--prefix api`, `-w web`). Their value is a token of its own only after
 * the options that take one, so `npm install audit` is not an audit.
 */
const NPM_OPTIONS = '(?:\\s+(?:--?[\\w-]+(?:=\\S+)?|(?<=\\s(?:--prefix|--workspace|--cwd|-w|-C)\\s)[^\\s;&|]+))*'

// `yarn npm audit` holds `npm audit`: yarn comes first, so the scan is named after the tool the project runs
export const DEPENDENCY_SCANNERS: readonly ScannerPattern[] = [
  { name: 'yarn audit', command: command('yarn(?:\\s+npm)?\\s+audit') },
  { name: 'npm audit', command: command(`npm${NPM_OPTIONS}\\s+(?:run(?:-script)?\\s+)?audit(?:[:-][\\w:-]+)?`) },
  { name: 'pnpm audit', command: command('pnpm(?:\\s+--?[\\w-]+(?:=\\S+)?)*\\s+audit') },
  { name: 'audit-ci', command: command('audit-ci') },
  { name: 'better-npm-audit', command: command('better-npm-audit') },
  { name: 'govulncheck', command: command('govulncheck'), action: action('golang/govulncheck-action') },
  { name: 'snyk', command: command('snyk\\s+(?:test|monitor|code|iac|container)'), action: action('snyk/actions') },
  { name: 'osv-scanner', command: command('osv-scanner'), action: action('google/osv-scanner-action') },
  { name: 'trivy', command: command('trivy\\s+(?:fs|filesystem|repo|repository|rootfs|image|config|sbom)'), action: action('aquasecurity/trivy-action') },
  { name: 'anchore scan', action: action('anchore/scan-action') },
  { name: 'dependency review', action: action('actions/dependency-review-action') },
  { name: 'OWASP dependency-check', command: command('dependency-check(?:\\.sh|\\.bat)?'), action: action('dependency-check/Dependency-Check_Action') }
]

/** A scan the project already has. */
export interface ExistingScan {
  /** Where it was found: a workflow of the repository, or a declaration (the manifest's `security.scan`, a `.molten/project.json`). */
  source: 'workflow' | 'declaration'
  /** The repository it belongs to, relative to the project root: `.`, or `apps/<name>-api`. */
  repository: string
  /** The project-relative file: the workflow, `.saasfoundry.json` or `.molten/project.json`. */
  path: string
  /** The check, as a pull request shows it: `<workflow name> / <job name>`; a declaration gives the check it names. */
  check: string
  /** What it runs: the scanner for a workflow job, `declared` for a declaration. */
  scanner: string
  /**
   * The workflow file holds scan jobs only, so removing the file removes the scan and nothing else. Always false for a declaration, and for a
   * job that shares its file with other jobs: the CLI never edits a workflow.
   */
  wholeFile: boolean
}

export interface WorkflowJob {
  id: string
  name?: string
  lines: string[]
}

const isBlank = (line: string): boolean => line.trim() === '' || line.trim().startsWith('#')
const indentOf = (line: string): number => line.length - line.trimStart().length
const unquote = (value: string): string =>
  value
    .replace(/\s+#.*$/, '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')

/** A name as a pull request shows it: an expression (`${{ matrix.node }}`) can be anything, so it reads as `*`. */
const displayName = (value: string): string => value.replace(/\$\{\{.*?\}\}/g, '*')

/** The jobs of a workflow, and its name; the file's path stands for the name of a workflow that has none, as GitHub shows it. `sf ci events` reads the names of the jobs with it too. */
export function readWorkflow(text: string, path: string): { name: string; jobs: WorkflowJob[] } {
  const lines = text.split(/\r?\n/)
  const topName = lines.find((line) => /^name\s*:/.test(line))
  const name = topName ? displayName(unquote(topName.replace(/^name\s*:/, ''))) || path : path
  const jobsAt = lines.findIndex((line) => /^jobs\s*:\s*(#.*)?$/.test(line))
  if (jobsAt < 0) return { name, jobs: [] }
  const body: string[] = []
  for (const line of lines.slice(jobsAt + 1)) {
    if (!isBlank(line) && indentOf(line) === 0) break
    body.push(line)
  }
  const first = body.find((line) => !isBlank(line))
  if (first === undefined) return { name, jobs: [] }
  const jobIndent = indentOf(first)
  const jobs: WorkflowJob[] = []
  for (const line of body) {
    const start = !isBlank(line) && indentOf(line) === jobIndent ? /^\s*(?:"([^"]+)"|'([^']+)'|([\w.-]+))\s*:/.exec(line) : null
    if (start) jobs.push({ id: start[1] ?? start[2] ?? start[3], lines: [line] })
    else jobs[jobs.length - 1]?.lines.push(line)
  }
  for (const job of jobs) {
    const content = job.lines.slice(1).filter((line) => !isBlank(line))
    const keyIndent = content.length > 0 ? indentOf(content[0]) : -1
    const nameLine = content.find((line) => indentOf(line) === keyIndent && /^\s*name\s*:/.test(line))
    if (nameLine) job.name = displayName(unquote(nameLine.replace(/^\s*name\s*:/, '')))
  }
  return { name, jobs }
}

interface JobCommands {
  /** The shell text of every `run:` step, comments left out. */
  commands: string[]
  /** The action of every `uses:` line. */
  actions: string[]
}

/** The commands and actions of a job: the `run:` values (block scalars included) and the `uses:` lines. */
function jobCommands(job: WorkflowJob): JobCommands {
  const result: JobCommands = { commands: [], actions: [] }
  const { lines } = job
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const uses = /^\s*(?:-\s+)?uses\s*:\s*(.+)$/.exec(line)
    if (uses) {
      result.actions.push(unquote(uses[1]))
      continue
    }
    const run = /^(\s*)(-\s+)?run\s*:\s*(.*)$/.exec(line)
    if (!run) continue
    const keyColumn = run[1].length + (run[2]?.length ?? 0)
    const value = run[3].trim()
    if (/^[|>][+-]?\d?\s*(#.*)?$/.test(value)) {
      const block: string[] = []
      for (let next = index + 1; next < lines.length; next++) {
        if (lines[next].trim() !== '' && indentOf(lines[next]) <= keyColumn) break
        block.push(lines[next])
        index = next
      }
      result.commands.push(block.filter((entry) => !entry.trim().startsWith('#')).join('\n'))
    } else if (value !== '' && !value.startsWith('#')) {
      result.commands.push(unquote(value))
    }
  }
  return result
}

/** The scanner a job runs, or undefined: the first of `DEPENDENCY_SCANNERS` one of its commands or actions matches. */
function scannerOf(commands: JobCommands): string | undefined {
  const lines = commands.commands.flatMap((text) => text.split('\n')).map((line) => line.replace(/\s#.*$/, ''))
  for (const scanner of DEPENDENCY_SCANNERS) {
    if (scanner.command && lines.some((line) => scanner.command!.test(line))) return scanner.name
    if (scanner.action && commands.actions.some((uses) => scanner.action!.test(uses))) return scanner.name
  }
  return undefined
}

/** Does the job run the harness's own scan? Only its script says so: the job and the workflow may have been renamed. */
const runsHarnessScan = (job: WorkflowJob): boolean => job.lines.some((line) => line.includes(DEPENDENCY_SCAN_SCRIPT))

/** The workflow files of a repository: `.yml` and `.yaml`, the sidecars of a refresh (`<name>.saasfoundry.new`) left out. */
async function workflowFiles(repoDir: string): Promise<string[]> {
  const entries = await readdir(join(repoDir, '.github', 'workflows')).catch(() => [] as string[])
  return entries.filter((entry) => /\.ya?ml$/i.test(entry)).sort()
}

/** The scans a repository's workflows run: one entry per job that runs a known scanner, the harness's own job left out. */
export async function detectWorkflowScans(repoDir: string, repository: string): Promise<ExistingScan[]> {
  const found: ExistingScan[] = []
  for (const file of await workflowFiles(repoDir)) {
    const path = repository === '.' ? `.github/workflows/${file}` : `${repository}/.github/workflows/${file}`
    const text = await readFile(join(repoDir, '.github', 'workflows', file), 'utf8').catch(() => undefined)
    if (text === undefined) continue
    const workflow = readWorkflow(text, `.github/workflows/${file}`)
    const scans = workflow.jobs.flatMap((job) => {
      if (runsHarnessScan(job)) return []
      const scanner = scannerOf(jobCommands(job))
      return scanner === undefined ? [] : [{ job, scanner }]
    })
    // Whole-file: every job of the workflow is a scan, so removing the file leaves no other job without its workflow
    const wholeFile = scans.length > 0 && scans.length === workflow.jobs.length
    for (const { job, scanner } of scans) found.push({ source: 'workflow', repository, path, check: `${workflow.name} / ${job.name ?? job.id}`, scanner, wholeFile })
  }
  return found
}

const checksOf = (declaration: DependencyScanDeclaration | undefined): string[] => (declaration?.checks ?? []).filter((check) => !isHarnessCheck(check))

/** The scans the project declares for a repository: `security.scan` of its manifest and `ci.security` of its `.molten/project.json`, the harness's own check left out. */
export async function detectDeclaredScans(repoDir: string, repository: string, declared: DependencyScanDeclaration | undefined, manifestPath: string): Promise<ExistingScan[]> {
  const found: ExistingScan[] = checksOf(declared).map((check) => ({ source: 'declaration', repository, path: manifestPath, check, scanner: 'declared in security.scan', wholeFile: false }))
  const molten = await readMoltenSecurity(repoDir)
  if (molten.state === 'present') {
    const parsed = parseDeclaration(molten.security)
    if (parsed.ok) {
      const file = repository === '.' ? '.molten/project.json' : `${repository}/.molten/project.json`
      for (const check of checksOf(parsed.declaration)) found.push({ source: 'declaration', repository, path: file, check, scanner: 'declared in ci.security', wholeFile: false })
    }
  }
  return found
}

const normalizeName = (name: string): string => name.replace(/\s+/g, ' ').trim().toLowerCase()

/** What detection reads of a project: its root manifest, and where the project is on disk. */
export type DetectionManifest = Pick<SaaSFoundryManifest, 'structure' | 'projectName' | 'projection' | 'security'>

/** The `security.scan` a multirepo's repository holds in its own manifest, read without raising. */
async function repositoryDeclaration(repoDir: string): Promise<DependencyScanDeclaration | undefined> {
  try {
    const snapshot = await readManifestFileSafe(join(repoDir, '.saasfoundry.json'))
    return (JSON.parse(snapshot.bytes.toString('utf8')) as SaaSFoundryManifest).security?.scan
  } catch {
    return undefined
  }
}

/** The declaration that stands for a repository: the manifest's for a single repository, the repository's own manifest for each one of a multirepo. */
export async function declaredScanOf(projectDir: string, manifest: DetectionManifest, repository: string): Promise<DependencyScanDeclaration | undefined> {
  return repository === '.' ? manifest.security?.scan : repositoryDeclaration(join(projectDir, repository))
}

export interface DetectOptions {
  /** Leave the declarations out and look at the workflows only: the project said the harness's scan replaces whatever it declared. */
  workflowsOnly?: boolean
}

/**
 * The scans a repository already has. A declaration that names a check a workflow of the repository runs is that workflow, not a second
 * scan, and is not listed twice.
 */
export async function detectExistingScans(
  repoDir: string,
  repository: string,
  declared: DependencyScanDeclaration | undefined,
  { workflowsOnly = false }: DetectOptions = {}
): Promise<ExistingScan[]> {
  const workflows = await detectWorkflowScans(repoDir, repository)
  if (workflowsOnly) return workflows
  const named = new Set(workflows.map((scan) => normalizeName(scan.check)))
  const manifestPath = repository === '.' ? '.saasfoundry.json' : `${repository}/.saasfoundry.json`
  const declarations = await detectDeclaredScans(repoDir, repository, declared, manifestPath)
  return [...workflows, ...declarations.filter((scan) => !named.has(normalizeName(scan.check)))]
}

/** The scans of every repository of a project, by repository. */
export async function detectProjectScans(projectDir: string, manifest: DetectionManifest, options: DetectOptions = {}): Promise<Map<string, ExistingScan[]>> {
  const result = new Map<string, ExistingScan[]>()
  const repositories = scanRepositories(manifest)
  const multirepo = repositories.some((repository) => repository.dir !== '.')
  for (const repository of repositories) {
    const repoDir = repository.dir === '.' ? projectDir : join(projectDir, repository.dir)
    // The root manifest of a multirepo declares for the project; each repository's own manifest is the declaration that counts for it
    const declared = multirepo ? await repositoryDeclaration(repoDir) : manifest.security?.scan
    result.set(repository.dir, await detectExistingScans(repoDir, repository.dir, declared, options))
  }
  return result
}

/** A scan as a sentence, for a notice: its check, the file it is in and what it runs. */
export function describeExistingScan(scan: ExistingScan): string {
  return `${scan.check} (${scan.path}, ${scan.scanner})`
}

/** The project-relative path of a root's file: `scripts/…` of the project root, `apps/<name>-api/scripts/…` of a repository. */
export const inRepository = (repository: string, path: string): string => (repository === '.' ? path : posix.join(repository, path))
