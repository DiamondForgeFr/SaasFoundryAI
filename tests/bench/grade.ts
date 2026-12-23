import { execFile } from 'node:child_process'
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { runTool } from './tool'
import type { BenchTask, CheckVerdict, GradeResult, TaskTest } from './types'
import { copyFromRevision, type Workspace } from './workspace'

const execFileAsync = promisify(execFile)

/**
 * Grading of one run (#934): a verdict per check, never one boolean. A task is passed when the graded tests pass, the
 * model stayed in scope, its copies of mirrored files agree and it introduced no type error in a file it touched. Lint is
 * recorded and never required.
 *
 * The model never sees the graded tests: they are copied from the fix commit into the workspace here, after the run.
 */

const PROTECTED_TOOLING = ['jest.config.js', 'jest.setup.ts', 'jest.global-setup.js', 'jest.global-teardown.js', 'jest.cli.global-setup.js', 'jest.checkout-guard.js', 'package.json', 'tsconfig.json']
const TEST_TIMEOUT_MS = 10 * 60 * 1000
const TOOL_TIMEOUT_MS = 5 * 60 * 1000

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd: dir, maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

const lines = (output: string): string[] => output.split('\0').filter(Boolean)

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

/** Every file that differs from the baseline commit, whatever the model did with git. */
export async function changedFiles(dir: string, baseline: string): Promise<string[]> {
  const tracked = lines(await git(dir, ['diff', '--name-only', '-z', baseline]))
  const added = lines(await git(dir, ['ls-files', '--others', '--exclude-standard', '-z']))
  return [...new Set([...tracked, ...added])].sort()
}

async function baselineContent(dir: string, baseline: string, path: string): Promise<Buffer | null> {
  try {
    const { stdout } = await execFileAsync('git', ['show', `${baseline}:${path}`], { cwd: dir, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
    return stdout
  } catch {
    return null
  }
}

async function currentContent(dir: string, path: string): Promise<Buffer | null> {
  try {
    return await readFile(join(dir, path))
  } catch {
    return null
  }
}

/**
 * The shell tests run `.claude/skills/.../x.sh`, while the source of truth is the copy under `scaffolds/`, and a third copy is
 * projected under `.agents/`. A model edits one of them: carry its edit to the others, as the repository's own sync does,
 * and fail the group when two copies were edited differently.
 */
async function syncMirrors(dir: string, baseline: string, groups: string[][], notes: string[]): Promise<CheckVerdict> {
  if (groups.length === 0) return 'skipped'
  let verdict: CheckVerdict = 'pass'
  for (const group of groups) {
    const edited: { path: string; content: Buffer | null }[] = []
    for (const path of group) {
      const before = await baselineContent(dir, baseline, path)
      const now = await currentContent(dir, path)
      const same = before === null || now === null ? before === now : before.equals(now)
      if (!same) edited.push({ path, content: now })
    }
    if (edited.length === 0) continue
    const distinct = new Set(edited.map((entry) => (entry.content ? entry.content.toString('base64') : 'deleted')))
    if (distinct.size > 1) {
      verdict = 'fail'
      notes.push(`the copies ${edited.map((entry) => entry.path).join(', ')} were edited differently`)
      continue
    }
    const source = edited[0]
    for (const path of group) {
      if (path === source.path) continue
      if (source.content === null) await rm(join(dir, path), { force: true })
      else {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await copyFile(join(dir, source.path), join(dir, path))
      }
    }
    notes.push(`carried the edit of ${source.path} to its ${group.length - 1} mirror(s)`)
  }
  return verdict
}

interface JestSummary {
  executed: number
  failed: number
}

/** Where the grader finds its tools: the workspace's own `node_modules` unless the caller points elsewhere (the specs do). */
export interface GradeToolchain {
  jest: string
  tsc: string
  eslint: string
}

export const WORKSPACE_TOOLCHAIN: GradeToolchain = {
  jest: join('node_modules', 'jest', 'bin', 'jest.js'),
  tsc: join('node_modules', 'typescript', 'bin', 'tsc'),
  eslint: join('node_modules', 'eslint', 'bin', 'eslint.js')
}

async function runJest(workspace: Workspace, test: TaskTest, toolchain: GradeToolchain): Promise<JestSummary & { raw: string }> {
  const output = join(workspace.tmp, `jest-${Math.abs(hash(`${test.file}:${test.namePattern ?? ''}`))}.json`)
  const args = [toolchain.jest, '--selectProjects', test.project, '--runInBand', '--ci', '--json', `--outputFile=${output}`, test.file]
  if (test.namePattern) args.push(`--testNamePattern=${test.namePattern}`)
  const result = await runTool(`jest ${test.file}`, process.execPath, args, workspace, TEST_TIMEOUT_MS)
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

function hash(value: string): number {
  let result = 0
  for (let index = 0; index < value.length; index += 1) result = (result * 31 + value.charCodeAt(index)) | 0
  return result
}

/** Runs the graded tests of a task in a workspace whose fix test files are already in place. */
export async function runGradedTests(
  workspace: Workspace,
  task: BenchTask,
  toolchain: GradeToolchain = WORKSPACE_TOOLCHAIN
): Promise<{ executed: number; failed: number; verdict: CheckVerdict; notes: string[] }> {
  let executed = 0
  let failed = 0
  const notes: string[] = []
  let verdict: CheckVerdict = 'pass'
  for (const test of task.tests) {
    const summary = await runJest(workspace, test, toolchain)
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

async function typecheck(workspace: Workspace, changed: string[], notes: string[], toolchain: GradeToolchain): Promise<CheckVerdict> {
  const sources = changed.filter((path) => /\.(ts|tsx)$/.test(path) && !path.startsWith('src/__tests__/'))
  if (sources.length === 0) return 'skipped'
  const result = await runTool('tsc', process.execPath, [toolchain.tsc, '--noEmit', '-p', 'tsconfig.json', '--pretty', 'false'], workspace, TOOL_TIMEOUT_MS)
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

async function lint(workspace: Workspace, changed: string[], toolchain: GradeToolchain): Promise<CheckVerdict> {
  const files = changed.filter((path) => /\.(ts|tsx)$/.test(path) && !path.startsWith('scaffolds/'))
  if (files.length === 0) return 'skipped'
  const result = await runTool('eslint', process.execPath, [toolchain.eslint, '--config', 'eslint.config.mjs', ...files], workspace, TOOL_TIMEOUT_MS)
  return result.status === 0 ? 'pass' : 'fail'
}

export interface GradeOptions {
  repoRoot: string
  workspace: Workspace
  task: BenchTask
  toolchain?: GradeToolchain
}

export async function gradeRun({ repoRoot, workspace, task, toolchain = WORKSPACE_TOOLCHAIN }: GradeOptions): Promise<GradeResult> {
  const { dir, baseline } = workspace
  const notes: string[] = []
  const failure = (reason: string): GradeResult => ({
    passed: false,
    checks: { tests: 'fail', scope: 'fail', mirrors: 'skipped', typecheck: 'skipped', lint: 'skipped' },
    executed: 0,
    failedTests: 0,
    changedFiles: [],
    outOfScope: [],
    notes: [reason]
  })

  try {
    await git(dir, ['cat-file', '-e', `${baseline}^{commit}`])
  } catch {
    return failure('the workspace repository lost its baseline commit')
  }

  const mirrors = await syncMirrors(dir, baseline, task.mirrors, notes)
  const changed = await changedFiles(dir, baseline)
  const mirrored = task.mirrors.flat()
  const outOfScope = changed.filter((path) => !matchesAny(path, task.inScope) && !mirrored.includes(path) && !path.startsWith('src/__tests__/'))
  const scope: CheckVerdict = outOfScope.length === 0 ? 'pass' : 'fail'
  if (outOfScope.length > 0) notes.push(`changed outside the task's scope: ${outOfScope.join(', ')}`)

  // A model that rewrote the test tooling must not make the grader run it: restore the baseline copy.
  for (const path of PROTECTED_TOOLING.filter((tool) => changed.includes(tool) && !matchesAny(tool, task.inScope))) {
    await git(dir, ['checkout', baseline, '--', path]).catch(() => undefined)
    notes.push(`restored ${path} from the baseline before grading`)
  }

  for (const path of task.fixFiles) await copyFromRevision(repoRoot, task.fix, path, dir)
  const tests = await runGradedTests(workspace, task, toolchain)
  notes.push(...tests.notes)
  const type = await typecheck(workspace, changed, notes, toolchain)
  const lints = await lint(workspace, changed, toolchain)

  const passed = tests.verdict === 'pass' && scope === 'pass' && mirrors !== 'fail' && type !== 'fail'
  return { passed, checks: { tests: tests.verdict, scope, mirrors, typecheck: type, lint: lints }, executed: tests.executed, failedTests: tests.failed, changedFiles: changed, outOfScope, notes }
}
