import { realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { runSupervisedProcess } from '../docker/lifecycle/process'
import { LifecycleRuntimeError } from '../docker/lifecycle/types'
import type { SupervisedProcessResult } from '../docker/lifecycle/types'
import { hermeticPath, sandboxAvailable, sandboxedCommand, SandboxUnavailableError, toolBinaries, type SandboxPolicy } from './sandbox'
import { snapshotProcesses, sweepGradingProcesses, type Survivor } from './sweep'
import type { Workspace } from './workspace'

export interface ToolResult {
  status: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  /** What was still running under the grading folder when the command ended, and was killed before anything was read. */
  survivors?: Survivor[]
}

/** What a command needs beyond the grading folder, decided by the grader and never by the code that runs. */
export interface ToolRunOptions {
  /** Written to the standard input of the command, which a child of the command does not share. */
  stdin?: string
  /** Paths of the grading folder the command may read and not write. */
  lockedPaths?: string[]
  /** Folders inside a locked path that stay writable. */
  unlockedPaths?: string[]
}

/** How a command of the grader or of the verifier is started. The grader never starts one any other way. */
export interface ToolRunner {
  readonly description: string
  /** `signal` ends the command's whole process group when the bench is interrupted. */
  run(label: string, executable: string, args: readonly string[], workspace: Workspace, timeoutMs: number, signal?: AbortSignal, options?: ToolRunOptions): Promise<ToolResult>
}

/** The marker every process of a grading folder carries in its environment: what the sweep looks for. */
export const gradeMarker = (workspace: Workspace): string => `SF_BENCH_GRADE_ID=${basename(workspace.root)}`

/** The environment of a graded command: an allowlist, a private HOME, a hermetic PATH, no global git configuration. */
export function toolEnvironment(workspace: Workspace, path: string): Record<string, string> {
  return {
    HOME: join(workspace.root, 'home'),
    TMPDIR: workspace.tmp,
    PATH: path,
    LANG: 'C.UTF-8',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    SF_BENCH_GRADING: '1',
    SF_BENCH_GRADE_ID: basename(workspace.root)
  }
}

async function supervise(
  label: string,
  executable: string,
  args: readonly string[],
  workspace: Workspace,
  timeoutMs: number,
  env: Record<string, string>,
  signal?: AbortSignal,
  stdin?: string
): Promise<ToolResult> {
  // Who is there before the command: the sweep after it kills what the command created, never a process of this list, never a group that holds one.
  const before = await snapshotProcesses()
  const finish = async (result: ToolResult): Promise<ToolResult> => {
    // Nothing may outlive the command: what it started under the grading folder is killed before its output is read by anyone.
    const survivors = await sweepGradingProcesses({ root: workspace.root, marker: gradeMarker(workspace), before })
    return survivors.length > 0 ? { ...result, survivors } : result
  }
  try {
    const result = await runSupervisedProcess({
      label,
      executable,
      args,
      stdin,
      cwd: workspace.dir,
      env,
      deadline: Date.now() + timeoutMs,
      maxOutputBytes: 32 * 1024 * 1024,
      signal
    })
    return await finish({ status: result.status, stdout: result.stdout, stderr: result.stderr, timedOut: false })
  } catch (error) {
    if (error instanceof LifecycleRuntimeError && error.code === 'process-exit') {
      const result = (error as Error & { cause?: SupervisedProcessResult }).cause
      if (result) return await finish({ status: result.status, stdout: result.stdout, stderr: result.stderr, timedOut: false })
    }
    if (error instanceof LifecycleRuntimeError && error.code === 'deadline') return await finish({ status: null, stdout: '', stderr: error.message, timedOut: true })
    await sweepGradingProcesses({ root: workspace.root, marker: gradeMarker(workspace), before }).catch(() => undefined)
    throw error
  }
}

export interface SeatbeltOptions {
  /** Folders re-opened for reading. Empty for a real grading; the specs open the checkout's own `node_modules`. */
  readPaths?: string[]
  /** Loopback only, for a task whose tests start a local server. */
  allowLoopback?: boolean
  /** The PATH the binaries are looked up on. Defaults to the bench's own. */
  ambientPath?: string
  platform?: NodeJS.Platform
}

/**
 * Runs every command under `sandbox-exec`: no network, no read of the home, of the temporary folders or of the node install
 * folder, writes only in the grading folder, no Keychain. If the platform has no sandbox or the profile does not apply, it
 * throws: the bench never grades unsandboxed.
 */
export function seatbeltRunner(options: SeatbeltOptions = {}): ToolRunner {
  let binaries: string[] | undefined
  // Seatbelt matches the real path: a folder that is a link (a `node_modules` of a worktree that points at the main checkout's)
  // is re-opened under both names, or what is behind the link stays unreadable.
  const readPaths = options.readPaths?.flatMap((path) => {
    try {
      const real = realpathSync(path)
      return real === path ? [path] : [path, real]
    } catch {
      return [path]
    }
  })
  return {
    description: `sandbox-exec profile (no network${options.allowLoopback ? ', loopback allowed' : ''}; home, /private/tmp and the node install folder unreadable; writes only in the grading folder)`,
    async run(label, executable, args, workspace, timeoutMs, signal, run) {
      const available = await sandboxAvailable(options.platform)
      if (!available.ok) throw new SandboxUnavailableError(available.reason ?? 'no sandbox')
      binaries ??= await toolBinaries(options.ambientPath)
      await mkdir(join(workspace.root, 'home'), { recursive: true })
      const policy: SandboxPolicy = {
        root: workspace.root,
        binaries,
        readPaths,
        allowLoopback: options.allowLoopback,
        lockedPaths: run?.lockedPaths,
        unlockedPaths: run?.unlockedPaths
      }
      const command = sandboxedCommand(policy, executable, args)
      const result = await supervise(label, command.executable, command.args, workspace, timeoutMs, toolEnvironment(workspace, hermeticPath(binaries)), signal, run?.stdin)
      // `sandbox-exec` exits 71 and names itself when it cannot apply the profile: that is no test result, it is a refusal to grade.
      if (result.status === 71 && /sandbox-exec|sandbox_apply/.test(result.stderr)) throw new SandboxUnavailableError(`the profile could not be applied: ${result.stderr.split('\n')[0]}`)
      return result
    }
  }
}

/**
 * For the specs that test the grading LOGIC on a machine with no `sandbox-exec` (the Linux CI). The bench itself never uses
 * it: `cli.ts` and `runner.ts` are checked for that by a spec. The environment is still an allowlist.
 */
export const UNSANDBOXED_FOR_SPECS_ONLY: ToolRunner = {
  description: 'NO SANDBOX (specs only)',
  async run(label, executable, args, workspace, timeoutMs, signal, run) {
    await mkdir(join(workspace.root, 'home'), { recursive: true })
    return supervise(label, executable, args, workspace, timeoutMs, toolEnvironment(workspace, hermeticPath([process.execPath])), signal, run?.stdin)
  }
}

/** Runs one command in a workspace through a runner. */
export async function runTool(
  runner: ToolRunner,
  label: string,
  executable: string,
  args: readonly string[],
  workspace: Workspace,
  timeoutMs: number,
  signal?: AbortSignal,
  options?: ToolRunOptions
): Promise<ToolResult> {
  return runner.run(label, executable, args, workspace, timeoutMs, signal, options)
}
