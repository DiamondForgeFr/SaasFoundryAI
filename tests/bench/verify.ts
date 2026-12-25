import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { gradeRun, isSpecPath, matchesAny, runGradedTests, type GradeToolchain } from './grade'
import { neededFoldersOf } from './protected'
import { seatbeltRunner, type ToolRunner } from './tool'
import type { BenchTask, TaskVerification } from './types'
import { copyFromRevision, createWorkspace, hasCommit } from './workspace'

const execFileAsync = promisify(execFile)

/** Where the second solutions live: one unified diff against the pre-fix commit of a task, `<ticket>.patch`. The bench is never packaged, and a model works at the pre-fix commit, which has no such folder. */
export const ALTERNATES_DIRECTORY = join(__dirname, 'alternates')

/** The second solution of a task, when there is one on file. */
export function alternatePatchOf(ticket: number, directory: string = ALTERNATES_DIRECTORY): string | null {
  const path = join(directory, `${ticket}.patch`)
  return existsSync(path) ? path : null
}

/**
 * Verification of a corpus task, free of any model (#934): at the pre-fix commit, with the fix's test files copied in, the
 * graded tests must fail; at the fix commit they must pass; and every message the tests pin must be in the task's text.
 * A task whose tests cannot run today, because of the installed dependencies for instance, is left out of the corpus.
 */

export interface VerifyResult {
  ticket: number
  ok: boolean
  problems: string[]
  verification: TaskVerification | null
}

async function fixText(repoRoot: string, task: BenchTask): Promise<string> {
  const parts: string[] = []
  for (const file of task.fixFiles) {
    const { stdout } = await execFileAsync('git', ['show', `${task.fix}:${file}`], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 })
    parts.push(stdout)
  }
  return parts.join('\n')
}

export interface VerifyOptions {
  log?: (line: string) => void
  /** How the graded tests start. Defaults to the Seatbelt profile of a real grading; only the specs pass another. */
  runner?: ToolRunner
  toolchain?: GradeToolchain
  dependencies?: 'clone' | 'none'
}

export async function verifyTask(repoRoot: string, task: BenchTask, options: VerifyOptions = {}): Promise<VerifyResult> {
  const log = options.log ?? (() => undefined)
  const runner = options.runner ?? seatbeltRunner({ readPaths: options.toolchain?.readPaths, allowLoopback: task.needsLoopback })
  const problems: string[] = []
  for (const rev of [task.preFix, task.fix]) {
    if (!(await hasCommit(repoRoot, rev))) problems.push(`commit ${rev.slice(0, 8)} is not in this checkout (a shallow clone?)`)
  }
  if (problems.length > 0) return { ticket: task.ticket, ok: false, problems, verification: null }

  const text = await fixText(repoRoot, task)
  for (const pinned of task.pinned) if (!text.includes(pinned)) problems.push(`${JSON.stringify(pinned)} is listed as pinned but no fix test file contains it`)
  // The model has to be able to write what the fix changed inside the scope: a scope under a path the host protects, or one that holds no file of the fix, is a task nobody can pass.
  const writable = await neededFoldersOf(repoRoot, [task])
  problems.push(...writable.problems)
  if (writable.problems.length === 0 && writable.directories.length === 0) problems.push('the fix changes no file inside the scope of the task: nothing a model could write would pass it')

  const measure = async (rev: string): Promise<{ executed: number; failed: number; verdict: string; notes: string[] }> => {
    const workspace = await createWorkspace({ repoRoot, rev, dependencies: options.dependencies ?? 'clone' })
    try {
      for (const file of task.fixFiles) await copyFromRevision(repoRoot, task.fix, file, workspace.dir)
      return await runGradedTests(workspace, task, options.toolchain, runner)
    } finally {
      await workspace.dispose()
    }
  }

  log(`#${task.ticket}: pre-fix ${task.preFix.slice(0, 8)}`)
  const before = await measure(task.preFix)
  if (before.failed < 1) problems.push('the graded tests do not fail at the pre-fix commit')
  if (before.executed < task.tests.reduce((sum, test) => sum + test.minExecuted, 0))
    problems.push(`only ${before.executed} graded test(s) executed at the pre-fix commit: the file does not compile or run before the fix`)
  log(`#${task.ticket}: fix ${task.fix.slice(0, 8)}`)
  const after = await measure(task.fix)
  if (after.failed > 0 || after.verdict !== 'pass') problems.push(`the graded tests do not pass at the fix commit: ${after.notes.join(' | ') || `${after.failed} failed`}`)

  const verification: TaskVerification = {
    date: new Date().toISOString().slice(0, 10),
    node: process.version,
    sandboxed: options.runner === undefined,
    before: { executed: before.executed, failed: before.failed },
    after: { executed: after.executed, failed: after.failed }
  }
  return { ticket: task.ticket, ok: problems.length === 0, problems, verification }
}

export interface AlternateResult {
  ticket: number
  ok: boolean
  problems: string[]
  /** The files the second solution changed, as the grading read them. */
  changedFiles: string[]
}

/**
 * The second solution of a task (#934), free of any model: another way to fix the ticket, written by the bench's author, applied to the pre-fix tree and graded as a
 * model's run is (scope, graded tests twice, type check). A task whose prompt only one implementation can satisfy, because the hidden specs read what the
 * prompt does not say, fails here, and so does a second solution that is the reference fix again.
 */
export async function verifyAlternate(repoRoot: string, task: BenchTask, patch: string, options: VerifyOptions = {}): Promise<AlternateResult> {
  const problems: string[] = []
  if (!(await hasCommit(repoRoot, task.preFix)) || !(await hasCommit(repoRoot, task.fix))) {
    return { ticket: task.ticket, ok: false, problems: ['the pre-fix or the fix commit is not in this checkout (a shallow clone?)'], changedFiles: [] }
  }
  const workspace = await createWorkspace({ repoRoot, rev: task.preFix, dependencies: 'none' })
  try {
    try {
      await execFileAsync('git', ['apply', '--whitespace=nowarn', patch], { cwd: workspace.dir, maxBuffer: 16 * 1024 * 1024 })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ticket: task.ticket, ok: false, problems: [`the second solution does not apply to the pre-fix commit: ${message.split('\n').slice(0, 3).join(' ')}`], changedFiles: [] }
    }
    const result = await gradeRun({ repoRoot, workspace, task, toolchain: options.toolchain, runner: options.runner, dependencies: options.dependencies ?? 'clone' })
    if (!result.passed) problems.push(`the second solution does not pass the grading: ${JSON.stringify(result.checks)} ${result.notes.join(' | ')}`)
    // Another solution, not the reference again: at least one source file of the scope it changed must read differently from the fix's. A spec added beside the
    // reference fix, or a file outside the scope, is no other solution.
    const mirrored = task.mirrors.flat()
    const sources = result.changedFiles.filter((path) => !isSpecPath(path) && !task.fixFiles.includes(path) && (matchesAny(path, task.inScope) || mirrored.includes(path)))
    let different = 0
    for (const path of sources) {
      const mine = await readFile(join(workspace.dir, path), 'utf8').catch(() => null)
      const theirs = await execFileAsync('git', ['show', `${task.fix}:${path}`], { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 }).then(
        (shown) => shown.stdout,
        () => null
      )
      if (mine !== theirs) different += 1
    }
    if (sources.length === 0) problems.push('the second solution changes no source file')
    else if (different === 0) problems.push('every file of the second solution is the reference fix, byte for byte: it is not another solution')
    return { ticket: task.ticket, ok: problems.length === 0, problems, changedFiles: result.changedFiles }
  } finally {
    await workspace.dispose()
  }
}
