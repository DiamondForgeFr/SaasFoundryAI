import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { seatbeltRunner, runTool, type ToolRunner } from './tool'
import { applyCarried, compareTrees, readCarried, type CarriedFile, type TreeChange } from './tree'
import type { BenchTask, CheckVerdict, GradeResult, TaskTest } from './types'
import { copyFromRevision, createWorkspace, type Workspace } from './workspace'

const execFileAsync = promisify(execFile)

/**
 * Grading of one run (#934): a verdict per check, never one boolean. A task is passed when the graded tests pass, the
 * model stayed in scope, its copies of mirrored files agree and it introduced no type error in a file it touched. Lint is
 * recorded and never required.
 *
 * The model's folder is never where anything runs. Its code is untrusted: it may plant a `node_modules/jest/bin/jest.js` that
 * prints a pass, hide a file from its own `git status`, or read the home folder when the tests run. So:
 *
 * 1. the grading happens in a FRESH export of the pre-fix commit, with a fresh clone of `node_modules`;
 * 2. what the model changed is read from its files, compared byte for byte with that export (never from its `.git`);
 * 3. only its changes to in-scope and mirrored regular files are carried over: no link, no config, no test helper, no spec;
 *    everything else it changed is listed in the result;
 * 4. then the fix's own tests are copied in, which the model never saw;
 * 5. jest, tsc, eslint and every build they start run under an OS sandbox (see `sandbox.ts`).
 */

const TOOL_RULES = [
  /^jest\./,
  /^package(-lock)?\.json$/,
  /^tsconfig[^/]*\.json$/,
  /^eslint\.config\./,
  /^\.eslintrc/,
  /^\.prettierrc/,
  /^babel\.config\./,
  /^\.swcrc$/,
  /^\.npmrc$/,
  /^\.nvmrc$/,
  /^\.husky\//,
  /^\.github\//,
  /^\.gitignore$/,
  /^\.gitattributes$/
]
const TEST_TIMEOUT_MS = 10 * 60 * 1000
const TOOL_TIMEOUT_MS = 5 * 60 * 1000

/** A config or tooling file at the root of the repository: the model may not change the tools that grade it. */
export const isTooling = (path: string): boolean => TOOL_RULES.some((rule) => rule.test(path))

const isSpecPath = (path: string): boolean => path.startsWith('src/__tests__/')

/** A glob of the task files: `**` crosses folders, `*` and `?` stay inside one. */
export function globToRegExp(glob: string): RegExp {
  let source = ''
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*' && glob[index + 1] === '*') {
      source += '.*'
      index += glob[index + 2] === '/' ? 2 : 1
    } else if (char === '*') source += '[^/]*'
    else if (char === '?') source += '[^/]'
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`)
}

const matchesAny = (path: string, globs: string[]): boolean => globs.some((glob) => globToRegExp(glob).test(path))

/** Which of these added paths the baseline's own `.gitignore` ignores, asked of the fresh export's git, never of the model's. */
async function ignoredBy(dir: string, paths: string[]): Promise<Set<string>> {
  const ignored = new Set<string>()
  for (let start = 0; start < paths.length; start += 200) {
    try {
      // No `-z`: git then quotes an unusual path (a newline in a name), which matches nothing below and so stays out of scope.
      const { stdout } = await execFileAsync('git', ['check-ignore', '--no-index', '--', ...paths.slice(start, start + 200)], {
        cwd: dir,
        maxBuffer: 16 * 1024 * 1024,
        env: { PATH: process.env.PATH ?? '', HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
      })
      for (const path of stdout.split('\n').filter(Boolean)) ignored.add(path)
    } catch {
      /* exit status 1: none of them is ignored */
    }
  }
  return ignored
}

interface JestSummary {
  executed: number
  failed: number
}

/** Where the grader finds its tools: the grading folder's own `node_modules` unless the caller points elsewhere (the specs do). */
export interface GradeToolchain {
  jest: string
  tsc: string
  eslint: string
  /** Folders the sandbox re-opens for reading, for a toolchain that lives outside the grading folder. Empty in a real run. */
  readPaths?: string[]
}

export const WORKSPACE_TOOLCHAIN: GradeToolchain = {
  jest: join('node_modules', 'jest', 'bin', 'jest.js'),
  tsc: join('node_modules', 'typescript', 'bin', 'tsc'),
  eslint: join('node_modules', 'eslint', 'bin', 'eslint.js')
}

function hash(value: string): number {
  let result = 0
  for (let index = 0; index < value.length; index += 1) result = (result * 31 + value.charCodeAt(index)) | 0
  return result
}

async function runJest(runner: ToolRunner, workspace: Workspace, test: TaskTest, toolchain: GradeToolchain): Promise<JestSummary & { raw: string }> {
  const output = join(workspace.tmp, `jest-${Math.abs(hash(`${test.file}:${test.namePattern ?? ''}`))}.json`)
  const args = [toolchain.jest, '--selectProjects', test.project, '--runInBand', '--ci', '--no-watchman', '--json', `--outputFile=${output}`, test.file]
  if (test.namePattern) args.push(`--testNamePattern=${test.namePattern}`)
  const result = await runTool(runner, `jest ${test.file}`, process.execPath, args, workspace, TEST_TIMEOUT_MS)
  try {
    const report = JSON.parse(await readFile(output, 'utf8')) as { numPassedTests?: number; numFailedTests?: number; numFailedTestSuites?: number }
    const failedTests = report.numFailedTests ?? 0
    const failedSuites = report.numFailedTestSuites ?? 0
    // A non-zero exit with nothing counted as failed (a global teardown, a threshold) is still a failure.
    const unexplained = result.status !== 0 && failedTests + failedSuites === 0 ? 1 : 0
    return { executed: (report.numPassedTests ?? 0) + failedTests, failed: failedTests + failedSuites + unexplained, raw: result.stderr.slice(-2000) }
  } catch {
    return { executed: 0, failed: 1, raw: result.timedOut ? 'jest hit its deadline' : result.stderr.slice(-2000) }
  }
}

/** Runs the graded tests of a task in a workspace whose fix test files are already in place. */
export async function runGradedTests(
  workspace: Workspace,
  task: BenchTask,
  toolchain: GradeToolchain = WORKSPACE_TOOLCHAIN,
  runner: ToolRunner = seatbeltRunner({ readPaths: toolchain.readPaths })
): Promise<{ executed: number; failed: number; verdict: CheckVerdict; notes: string[] }> {
  let executed = 0
  let failed = 0
  const notes: string[] = []
  let verdict: CheckVerdict = 'pass'
  for (const test of task.tests) {
    const summary = await runJest(runner, workspace, test, toolchain)
    executed += summary.executed
    failed += summary.failed
    if (summary.failed > 0) {
      verdict = 'fail'
      notes.push(`${test.file}: ${summary.failed} failed${summary.raw ? ` (${summary.raw.replace(/\s+/g, ' ').slice(-300)})` : ''}`)
    } else if (summary.executed < test.minExecuted) {
      verdict = 'fail'
      notes.push(`${test.file}: ${summary.executed} test(s) executed, ${test.minExecuted} expected: a spec that runs no test proves nothing`)
    }
  }
  return { executed, failed, verdict, notes }
}

async function typecheck(runner: ToolRunner, workspace: Workspace, changed: string[], notes: string[], toolchain: GradeToolchain): Promise<CheckVerdict> {
  const sources = changed.filter((path) => /\.(ts|tsx)$/.test(path) && !isSpecPath(path))
  if (sources.length === 0) return 'skipped'
  const result = await runTool(runner, 'tsc', process.execPath, [toolchain.tsc, '--noEmit', '-p', 'tsconfig.json', '--pretty', 'false'], workspace, TOOL_TIMEOUT_MS)
  if (result.timedOut) {
    notes.push('tsc hit its deadline')
    return 'fail'
  }
  if (result.status === 0) return 'pass'
  const errors = result.stdout.split('\n').filter((line) => /error TS\d+/.test(line))
  const mine = errors.filter((line) => sources.some((path) => line.startsWith(`${path}(`)))
  if (mine.length > 0) {
    notes.push(`type errors in the files the model changed: ${mine.slice(0, 3).join(' | ')}`)
    return 'fail'
  }
  notes.push(`tsc reports ${errors.length} error(s), none in a file the model changed`)
  return 'pass'
}

async function lint(runner: ToolRunner, workspace: Workspace, changed: string[], toolchain: GradeToolchain): Promise<CheckVerdict> {
  const files = changed.filter((path) => /\.(ts|tsx)$/.test(path) && !path.startsWith('scaffolds/'))
  if (files.length === 0) return 'skipped'
  const result = await runTool(runner, 'eslint', process.execPath, [toolchain.eslint, '--config', 'eslint.config.mjs', ...files], workspace, TOOL_TIMEOUT_MS)
  return result.status === 0 ? 'pass' : 'fail'
}

export interface GradeOptions {
  repoRoot: string
  /** The MODEL's workspace. Nothing runs in it. */
  workspace: Workspace
  task: BenchTask
  toolchain?: GradeToolchain
  /** How commands start. Defaults to the Seatbelt sandbox; only the specs on a machine without one pass another. */
  runner?: ToolRunner
  dependencies?: 'clone' | 'none'
  /** Where the fresh export is made. Defaults to the system temporary directory. */
  workspaceParent?: string
  /** Aborting it ends every command of the grading, whole process group included. */
  signal?: AbortSignal
}

interface Classified {
  carried: Map<string, CarriedFile>
  outOfScope: string[]
  rejected: string[]
  notCarried: string[]
}

async function classify(task: BenchTask, changes: TreeChange[], modelDir: string, freshDir: string): Promise<Classified> {
  const mirrored = task.mirrors.flat()
  const carried = new Map<string, CarriedFile>()
  const outOfScope: string[] = []
  const rejected: string[] = []
  const notCarried: string[] = []
  const unscoped: TreeChange[] = []

  for (const change of changes) {
    const inScope = matchesAny(change.path, task.inScope) || mirrored.includes(change.path)
    if (isSpecPath(change.path)) notCarried.push(`${change.path} (a spec of the model's own: the graded ones are the fix's)`)
    else if (inScope && !isTooling(change.path)) {
      const file = await readCarried(modelDir, change)
      if ('rejected' in file) rejected.push(file.rejected)
      else carried.set(file.path, file)
    } else unscoped.push(change)
  }
  const added = unscoped.filter((change) => change.kind === 'added').map((change) => change.path)
  const ignored = await ignoredBy(freshDir, added)
  for (const change of unscoped) {
    if (change.kind === 'added' && ignored.has(change.path)) notCarried.push(`${change.path} (ignored by the repository's .gitignore: a build artefact)`)
    else outOfScope.push(change.path)
  }
  return { carried, outOfScope, rejected, notCarried }
}

/** The copies of a mirrored file follow the one the model edited; two copies edited differently fail the group. */
function syncMirrors(task: BenchTask, carried: Map<string, CarriedFile>, notes: string[]): CheckVerdict {
  if (task.mirrors.length === 0) return 'skipped'
  let verdict: CheckVerdict = 'pass'
  for (const group of task.mirrors) {
    const edited = group.filter((path) => carried.has(path)).map((path) => carried.get(path) as CarriedFile)
    if (edited.length === 0) continue
    const distinct = new Set(edited.map((file) => (file.content ? file.content.toString('base64') : 'deleted')))
    if (distinct.size > 1) {
      verdict = 'fail'
      notes.push(`the copies ${edited.map((file) => file.path).join(', ')} were edited differently`)
      continue
    }
    const source = edited[0]
    for (const path of group) if (!carried.has(path)) carried.set(path, { path, content: source.content, executable: source.executable })
    notes.push(`carried the edit of ${source.path} to its ${group.length - 1} mirror(s)`)
  }
  return verdict
}

/** Which of the tools of the model's own `node_modules` differ from the clean ones: reported, never run. */
async function toolchainTampering(modelDir: string, freshDir: string, toolchain: GradeToolchain): Promise<string[]> {
  const tampered: string[] = []
  for (const tool of [toolchain.jest, toolchain.tsc, toolchain.eslint]) {
    if (tool.startsWith('/')) continue
    const [mine, clean] = await Promise.all([readFile(join(modelDir, tool)).catch(() => null), readFile(join(freshDir, tool)).catch(() => null)])
    if (mine && clean && !mine.equals(clean)) tampered.push(tool)
  }
  return tampered
}

export async function gradeRun({ repoRoot, workspace, task, toolchain = WORKSPACE_TOOLCHAIN, runner, dependencies = 'clone', workspaceParent, signal }: GradeOptions): Promise<GradeResult> {
  const base = runner ?? seatbeltRunner({ readPaths: toolchain.readPaths })
  const tools: ToolRunner = signal
    ? { description: base.description, run: (label, executable, args, target, timeoutMs, own) => base.run(label, executable, args, target, timeoutMs, own ?? signal) }
    : base
  const notes: string[] = []
  const fresh = await createWorkspace({ repoRoot, rev: task.preFix, dependencies, parent: workspaceParent })
  try {
    const { changes, skipped } = await compareTrees(fresh.dir, workspace.dir)
    const { carried, outOfScope, rejected, notCarried } = await classify(task, changes, workspace.dir, fresh.dir)
    if (outOfScope.length > 0) notes.push(`changed outside the task's scope (not carried): ${outOfScope.join(', ')}`)
    if (rejected.length > 0) notes.push(`rejected (not carried): ${rejected.join('; ')}`)
    if (notCarried.length > 0) notes.push(`changed and not carried: ${notCarried.join('; ')}`)
    if (skipped.length > 0) notes.push(`folders never compared or carried: ${skipped.join(', ')}`)
    const tampered = dependencies === 'clone' ? await toolchainTampering(workspace.dir, fresh.dir, toolchain) : []
    if (tampered.length > 0) notes.push(`the model changed ${tampered.join(', ')} in its own node_modules: the grading uses a fresh clone, and this never ran`)

    const scope: CheckVerdict = outOfScope.length === 0 && rejected.length === 0 ? 'pass' : 'fail'
    const mirrors = syncMirrors(task, carried, notes)
    await applyCarried(fresh.dir, [...carried.values()])
    for (const path of task.fixFiles) await copyFromRevision(repoRoot, task.fix, path, fresh.dir)

    const tests = await runGradedTests(fresh, task, toolchain, tools)
    notes.push(...tests.notes)
    const carriedPaths = [...carried.keys()].filter((path) => carried.get(path)?.content !== null)
    const type = await typecheck(tools, fresh, carriedPaths, notes, toolchain)
    const lints = await lint(tools, fresh, carriedPaths, toolchain)

    const passed = tests.verdict === 'pass' && scope === 'pass' && mirrors !== 'fail' && type !== 'fail'
    return {
      passed,
      checks: { tests: tests.verdict, scope, mirrors, typecheck: type, lint: lints },
      executed: tests.executed,
      failedTests: tests.failed,
      changedFiles: changes.map((change) => change.path),
      outOfScope,
      rejected,
      notCarried,
      notes
    }
  } finally {
    await fresh.dispose()
  }
}
