import { runSupervisedProcess } from '../docker/lifecycle/process'
import { LifecycleRuntimeError } from '../docker/lifecycle/types'
import type { SupervisedProcessResult } from '../docker/lifecycle/types'
import type { Workspace } from './workspace'

export interface ToolResult {
  status: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/**
 * Runs one command of the grader or of the verifier in a workspace, through the lifecycle supervisor of the Docker
 * tests: no shell, an environment built from an allowlist, a deadline that ends the whole process group. A non-zero
 * exit is a result here, not an exception.
 */
export async function runTool(label: string, executable: string, args: readonly string[], workspace: Workspace, timeoutMs: number): Promise<ToolResult> {
  try {
    const result = await runSupervisedProcess({
      label,
      executable,
      args,
      cwd: workspace.dir,
      // The developer's HOME is not the tests': no global git configuration, no token file.
      env: { HOME: workspace.tmp, TMPDIR: workspace.tmp, LANG: 'C.UTF-8' },
      deadline: Date.now() + timeoutMs,
      maxOutputBytes: 32 * 1024 * 1024
    })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, timedOut: false }
  } catch (error) {
    if (error instanceof LifecycleRuntimeError && error.code === 'process-exit') {
      const result = (error as Error & { cause?: SupervisedProcessResult }).cause
      if (result) return { status: result.status, stdout: result.stdout, stderr: result.stderr, timedOut: false }
    }
    if (error instanceof LifecycleRuntimeError && error.code === 'deadline') return { status: null, stdout: '', stderr: error.message, timedOut: true }
    throw error
  }
}
