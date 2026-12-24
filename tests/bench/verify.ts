import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { runGradedTests, type GradeToolchain } from './grade'
import { neededFoldersOf } from './protected'
import { seatbeltRunner, type ToolRunner } from './tool'
import type { BenchTask, TaskVerification } from './types'
import { copyFromRevision, createWorkspace, hasCommit } from './workspace'

const execFileAsync = promisify(execFile)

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
